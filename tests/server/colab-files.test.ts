/** Files of a runtime: parts, folders and ranges, and where the token of a runtime may go. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { FILE_PART_MAX_BYTES } from "../../src/colab/files";
import { ColabHarness, MINUTE, settle, type FakeColab } from "../helpers/google-colab-server";
import { MARKER } from "../helpers/google-colab-fixture";

let colab: FakeColab;
let ocx: ColabHarness;
let id: string;

beforeEach(async () => {
  ocx = await ColabHarness.create();
  colab = ocx.colab;
  id = await ocx.ready();
});
afterEach(async () => { await ocx.dispose(); });

const files = () => `/api/colab/runtimes/${id}/files`;
const put = async (path: string, part: number, last: 0 | 1, bytes: string | Uint8Array, upload = "one", signal?: AbortSignal) => {
  const response = await ocx.raw("PUT", `${files()}?${new URLSearchParams({ path, part: String(part), last: String(last), upload, client: "client-a" })}`, { bytes: typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes, signal });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
};
const get = (path: string, offset: number, length: number, continuation?: string | null) =>
  ocx.raw("GET", `${files()}?${new URLSearchParams({ path, offset: String(offset), length: String(length) })}`, { continuation });
const stored = (path: string) => colab.runtimes.get(id)!.files.get(path)?.toString();
const names = () => [...colab.runtimes.get(id)!.files.keys()].sort();

describe("upload", () => {
  test("sends one part whole and several with Google's part numbers, and makes the folders", async () => {
    expect(await put("a b/ü.txt", 1, 1, "whole")).toEqual({ status: 200, body: { ok: true, path: "/content/a b/ü.txt", receivedBytes: 5 } });
    expect(stored("/content/a b/ü.txt")).toBe("whole");
    for (const [part, last, text] of [[1, 0, "one "], [2, 0, "two "], [3, 1, "three"]] as const) expect((await put("/tmp/x/y.bin", part, last, text)).status).toBe(200);
    expect(stored("/tmp/x/y.bin")).toBe("one two three");
    expect(colab.fileRequests.filter(request => request.body?.type === "file").map(request => request.body!.chunk)).toEqual([undefined, 1, 2, -1]);
    expect(colab.fileRequests.filter(request => request.body?.type === "directory").map(request => new URL(request.url).pathname)).toEqual([
      "/api/contents/content/a%20b", "/api/contents/tmp", "/api/contents/tmp/x",
    ]);
    // A new upload replaces the file.
    await put("/tmp/x/y.bin", 1, 1, "new");
    expect(stored("/tmp/x/y.bin")).toBe("new");
    for (const [part, last] of [[1, 0], [2, 1]] as const) expect((await put("/tmp/x/y.bin", part, last, "again ")).status).toBe(200);
    expect(stored("/tmp/x/y.bin")).toBe("again again ");
    expect(names()).toEqual(["/content/a b/ü.txt", "/tmp/x/y.bin"]);
  });

  test("that breaks off leaves the file that was there and nothing else", async () => {
    await put("model.bin", 1, 1, "complete old file");
    expect((await put("model.bin", 1, 0, "new ")).status).toBe(200);
    expect(stored("/content/model.bin")).toBe("complete old file");
    colab.onFile = (_url, method) => method === "PUT" ? new Response(MARKER, { status: 507 }) : undefined;
    expect(await put("model.bin", 2, 1, "file")).toMatchObject({ status: 502, body: { code: "transfer_failed", error: expect.stringContaining("Nothing at the remote path was changed") } });
    colab.onFile = undefined;
    await settle();
    expect([names(), stored("/content/model.bin")]).toEqual([["/content/model.bin"], "complete old file"]);
  });

  test("sent again while the first one still runs mixes with it nowhere, and the last complete one stays", async () => {
    await put("model.bin", 1, 1, "complete old file");
    const seen: (string | undefined)[] = [];
    for (const [upload, part, last] of [["a", 1, 0], ["a", 2, 0], ["b", 1, 0], ["a", 3, 1], ["b", 2, 0], ["b", 3, 1]] as const) {
      expect((await put("model.bin", part, last, `${upload}${part} `, upload)).status).toBe(200);
      seen.push(stored("/content/model.bin"));
    }
    expect(seen).toEqual([...Array(3).fill("complete old file"), "a1 a2 a3 ", "a1 a2 a3 ", "b1 b2 b3 "]);
    expect(names()).toEqual(["/content/model.bin"]);
  });

  test("that was cancelled gives nothing to the next one, also when its part arrives late", async () => {
    const answer = ocx.google.intercept!;
    const late = Promise.withResolvers<void>();
    const sent = Promise.withResolvers<void>();
    await put("m.bin", 1, 0, "OLD1 ", "old");
    ocx.google.intercept = async (url, init) => {
      sent.resolve();
      await late.promise;
      return answer(url, init);
    };
    const cancel = new AbortController();
    const cancelled = put("m.bin", 2, 1, "OLD2 ", "old", cancel.signal);
    await sent.promise;
    ocx.google.intercept = answer;
    cancel.abort();
    await put("m.bin", 1, 0, "NEW1 ", "new");
    late.resolve();
    expect((await cancelled).status).toBe(502);
    expect(stored("/content/m.bin")).toBeUndefined();
    await put("m.bin", 2, 1, "NEW2", "new");
    await settle();
    expect([names(), stored("/content/m.bin")]).toEqual([["/content/m.bin"], "NEW1 NEW2"]);
  });

  test("of several parts needs an ID that can stand in a file name", async () => {
    for (const query of ["", "&upload=", "&upload=..%2Fdata", `&upload=${"a".repeat(65)}`]) {
      const refused = await ocx.raw("PUT", `${files()}?path=a&part=1&last=0${query}`, { bytes: Buffer.from("x") });
      expect([refused.status, await refused.json()]).toEqual([400, { error: expect.stringContaining("upload must be"), code: "invalid_body" }]);
    }
    expect(colab.fileRequests).toEqual([]);
  });

  test("whose name cannot be given names the file that has arrived, and deletes no folder", async () => {
    const { files: stock, folders } = colab.runtimes.get(id)!;
    const partial = () => names().find(path => path.startsWith("/content/.ocx-upload-"))!;
    folders.add("/content/data");
    await put("data", 1, 0, "one ");
    const taken = await put("data", 2, 1, "two");
    expect(taken).toMatchObject({ status: 502, body: { code: "transfer_failed" } });
    expect(String(taken.body.error)).toContain(partial().slice("/content/".length));
    expect([folders.has("/content/data"), stored(partial())]).toEqual([true, "one two"]);

    stock.clear();
    await put("old", 1, 1, "old");
    await put("old", 1, 0, "one ");
    colab.onFile = (_url, method) => method === "PATCH" ? new Response(MARKER, { status: 500 }) : undefined;
    expect(await put("old", 2, 1, "two")).toMatchObject({ status: 502, body: { error: expect.stringContaining("HTTP 500") } });
    expect([stored("/content/old"), stored(partial())]).toEqual(["old", "one two"]);
  });

  test("a refused replacement keeps both files and reports their names without another rename", async () => {
    await put("m.bin", 1, 1, "old");
    await put("m.bin", 1, 0, "one ");
    let renames = 0;
    colab.onFile = (_url, method) => method === "PATCH" && ++renames === 3 ? new Response(MARKER, { status: 500 }) : undefined;
    const refused = await put("m.bin", 2, 1, "two");
    const saved = names().find(n => n.includes(".ocx-previous-"))!;
    expect(refused).toMatchObject({ status: 502, body: { code: "transfer_failed", error: expect.stringContaining(saved.slice("/content/".length)) } });
    expect(refused.body.error).toContain(".ocx-upload-one");
    expect([stored(saved), stored("/content/.ocx-upload-one")]).toEqual(["old", "one two"]);
    expect([names().length, renames]).toEqual([2, 3]);
    expect(colab.fileRequests.some(r => r.method === "DELETE")).toBe(false);
  });

  test("does not attempt a rollback over a competing file after a refused replacement", async () => {
    await put("m.bin", 1, 1, "old");
    await put("m.bin", 1, 0, "one ");
    let renames = 0;
    colab.onFile = (_url, method) => {
      if (method === "PATCH" && ++renames === 3) colab.runtimes.get(id)!.files.set("/content/m.bin", Buffer.from("other"));
      return undefined;
    };
    const refused = await put("m.bin", 2, 1, "two");
    const saved = names().find(n => n.includes(".ocx-previous-"))!;
    expect([stored("/content/m.bin"), stored(saved), stored("/content/.ocx-upload-one")]).toEqual(["other", "old", "one two"]);
    expect(refused.body.error).toContain(saved.slice("/content/".length));
    expect(renames).toBe(3);
  });

  test.each([2, 3])("a missing reply at rename %i reports both possible names and never deletes a copy", async lost => {
    await put("m.bin", 1, 1, "old");
    await put("m.bin", 1, 0, "one ");
    let renames = 0;
    colab.onFile = (_url, method) => {
      if (method === "PATCH" && ++renames === lost) throw new Error(`socket ${MARKER}`);
      return undefined;
    };
    const broken = await put("m.bin", 2, 1, "two");
    expect(renames).toBe(lost);
    const previous = names().find(n => !n.includes(".ocx-upload-"))!;
    expect([names().length, stored(previous), stored("/content/.ocx-upload-one")]).toEqual([2, "old", "one two"]);
    expect(broken).toMatchObject({ status: 502, body: { code: "transfer_failed", error: expect.stringContaining(".ocx-upload-one") } });
    expect(broken.body.error).toContain(".ocx-previous-");
    if (lost === 3) expect(broken.body.error).toContain(previous.slice("/content/".length));
    expect(colab.fileRequests.some(r => r.method === "DELETE")).toBe(false);
  });

  test("a failed cleanup reports the completed upload and the remaining old file", async () => {
    await put("m.bin", 1, 1, "old");
    await put("m.bin", 1, 0, "one ");
    colab.onFile = (_url, method) => method === "DELETE" ? new Response(null, { status: 500 }) : undefined;
    const result = await put("m.bin", 2, 1, "two");
    const previous = names().find(n => n.includes(".ocx-previous-"))!;
    expect([stored("/content/m.bin"), stored(previous)]).toEqual(["one two", "old"]);
    expect(result.body.error).toContain("Do not upload it again");
    expect(result.body.error).toContain(previous.slice("/content/".length));
  });

  test("takes a part of 16 MiB, refuses a larger one, a bad path and a refusing runtime", async () => {
    expect(await put("full", 1, 1, new Uint8Array(FILE_PART_MAX_BYTES))).toMatchObject({ status: 200, body: { receivedBytes: FILE_PART_MAX_BYTES } });
    colab.fileRequests.length = 0;
    expect(await put("big", 1, 1, new Uint8Array(FILE_PART_MAX_BYTES + 1))).toMatchObject({ status: 413, body: { code: "file_too_large" } });
    for (const path of ["", "folder/", "/", "a\u0000b"]) expect(await put(path, 1, 1, "x")).toMatchObject({ status: 400, body: { code: "invalid_body" } });
    expect(await put("a", 0, 1, "x")).toMatchObject({ status: 400, body: { code: "invalid_body" } });
    expect(colab.fileRequests).toEqual([]);
    colab.onFile = () => new Response(MARKER, { status: 507 });
    expect(await put("a", 1, 1, "x")).toMatchObject({ status: 502, body: { code: "transfer_failed", error: expect.stringContaining("HTTP 507") } });
  });

  test("a path cannot reach another service of the runtime", async () => {
    await put("../../api/kernels", 1, 1, "x");
    expect(colab.fileRequests.at(-1)!.url).toBe(`https://${id}.runtime.colab-fake.invalid/api/contents/api/kernels`);
    await get("../api/kernels?x=1#y", 0, 1);
    expect(new URL(colab.fileRequests.at(-1)!.url)).toMatchObject({ pathname: "/files/api/kernels%3Fx%3D1%23y", search: "", hash: "" });
  });
});

describe("download", () => {
  const next = (part: Response) => part.headers.get("x-ocx-colab-next");

  const part = (offset: number, ticket: string | null = null) => ocx.raw("GET",
    `${files()}?client=client-a&path=a&offset=${offset}&length=2&verification=defer`, { continuation: ticket });
  const verify = (ticket: string | null, size = 4, client = "client-a") => ocx.raw("GET",
    `${files()}?client=${client}&path=a&offset=${size}&verification=check`, { continuation: ticket });

  test("a separate verification stream checks the whole source once and binds its receipt", async () => {
    colab.runtimes.get(id)!.files.set("/content/a", Buffer.from("abcd"));
    const first = await part(0);
    expect((await verify(next(first))).status).toBe(404);
    const last = await part(2, next(first));
    expect(last.status).toBe(202);
    expect(await last.text()).toBe("cd");
    const ticket = last.headers.get("x-ocx-colab-verify");
    expect(ticket).toBeTruthy();
    expect(next(last)).toBeNull();
    const publish = () => ocx.raw("GET", "/api/colab?accessOnly=1&publish=1&client=client-a", { publication: ticket });
    expect((await publish()).status).toBe(404);
    expect((await verify(ticket, 3)).status).toBe(404);
    expect((await verify(ticket, 4, "client-b")).status).toBe(404);
    expect((await part(4, ticket)).status).toBe(404);
    expect(colab.fileRequests).toHaveLength(2);
    const proof = await verify(ticket);
    expect(proof.headers.get("x-ocx-colab-verified")).toBe("v1");
    expect(await proof.json()).toBe(true);
    expect((await publish()).status).toBe(200);
    expect((await verify(ticket)).status).toBe(404);
    expect(colab.fileRequests.map(r => r.range)).toEqual(["bytes=0-1", "bytes=2-3", "bytes=0-4"]);
  });

  test("a deferred check never confirms changed contents or survives loss of agent access", async () => {
    const stock = colab.runtimes.get(id)!.files;
    stock.set("/content/a", Buffer.from("abcd"));
    const result = async () => (await part(2, next(await part(0)))).headers.get("x-ocx-colab-verify");
    const first = await result();
    stock.set("/content/a", Buffer.from("ABCD"));
    expect(await (await verify(first)).json()).toBe(false);
    const second = await result();
    const entered = Promise.withResolvers<void>();
    const flush = Promise.withResolvers<void>();
    colab.onFile = () => new Response(new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(new TextEncoder().encode("AB"));
        entered.resolve();
        await flush.promise;
        controller.enqueue(new TextEncoder().encode("CD"));
        controller.close();
      },
    }));
    const proof = verify(second);
    await entered.promise;
    try {
      expect((await ocx.call("PUT", "/api/colab/settings", { agentAccess: false })).status).toBe(200);
    } finally { flush.resolve(); }
    expect(await (await proof).json()).toBe(false);
  });

  test("pins a strong ETag across all parts without an extra read", async () => {
    colab.runtimes.get(id)!.files.set("/content/a", Buffer.from("abcdef"));
    const answer = ocx.google.intercept!;
    const conditions: (string | null)[] = [];
    ocx.google.intercept = async (url, init) => {
      const response = await answer(url, init);
      if (url.pathname === "/files/content/a") {
        conditions.push(new Headers(init.headers).get("if-match"));
        response!.headers.set("etag", '"v1"');
      }
      return response;
    };
    const first = await get("a", 0, 2);
    const middle = await get("a", 2, 2, next(first));
    const last = await get("a", 4, 2, next(middle));
    expect([await first.text(), await middle.text(), await last.text(), next(last)]).toEqual(["ab", "cd", "ef", null]);
    expect(conditions).toEqual([null, '"v1"', '"v1"']);
  });

  test.each(["replaced", "missing", "refused", "early EOF"])("fails closed if the pinned version is %s", async reason => {
    colab.onFile = () => new Response("ab", { status: 206, headers: { etag: '"v1"', "content-range": "bytes 0-1/4" } });
    const ticket = next(await get("a", 0, 2));
    expect(ticket).toBeTruthy();
    colab.onFile = () => {
      if (reason === "refused") return new Response(null, { status: 412 });
      if (reason === "early EOF") return new Response(null, { status: 416, headers: { etag: '"v1"', "content-range": "bytes */2" } });
      return new Response("XY", { status: 206, headers: { "content-range": "bytes 2-3/4", ...(reason === "missing" ? {} : { etag: '"v2"' }) } });
    };
    const refused = await get("a", 2, 2, ticket);
    expect([refused.status, await refused.json(), next(refused)]).toEqual([502, expect.objectContaining({ code: "transfer_failed" }), null]);
    expect((await get("a", 2, 2, ticket)).status).toBe(404);
    expect(colab.fileRequests).toHaveLength(2);
  });

  test.each([true, false])("an exact EOF without an ETag revalidates a pinned source, unchanged=%s", async same => {
    const replies = [
      new Response("ab", { status: 206, headers: { etag: '"v1"', "content-range": "bytes 0-1/*" } }),
      new Response(null, { status: 416, headers: { "content-range": "bytes */2" } }),
      new Response("a", { status: 206, headers: { etag: same ? '"v1"' : '"v2"', "content-range": "bytes 0-0/2" } }),
    ];
    colab.onFile = () => replies.shift();
    const first = await get("a", 0, 2);
    const end = await get("a", 2, 2, next(first));
    expect(end.status).toBe(same ? 200 : 502);
    if (same) expect(await end.text()).toBe("");
    expect(next(end)).toBeNull();
    expect(colab.fileRequests.map(r => r.range)).toEqual(["bytes=0-1", "bytes=2-3", "bytes=0-0"]);
  });

  test.each([true, false])("without a validator reads back once before completion, same-size replacement=%s", async replace => {
    const stock = colab.runtimes.get(id)!.files;
    stock.set("/content/a", Buffer.from("abcdef"));
    const first = await get("a", 0, 2);
    if (replace) stock.set("/content/a", Buffer.from("ABCDEF"));
    const middle = await get("a", 2, 2, next(first));
    expect(await middle.text()).toBe(replace ? "CD" : "cd");
    const last = await get("a", 4, 2, next(middle));
    expect(next(last)).toBeNull();
    if (replace) expect([last.status, await last.json()]).toEqual([502, expect.objectContaining({ code: "transfer_failed" })]);
    else expect([last.status, await last.text()]).toEqual([200, "ef"]);
    expect(colab.fileRequests.map(request => request.range)).toEqual(["bytes=0-1", "bytes=2-3", "bytes=4-5", "bytes=0-6"]);
  });

  test("a weak ETag on a whole-file response cannot vouch for the parts", async () => {
    let contents = "abcd";
    colab.onFile = () => new Response(contents, { headers: { "content-length": "4", etag: 'W/"same"' } });
    const first = await get("a", 0, 2);
    contents = "ABCD";
    const last = await get("a", 2, 2, next(first));
    expect([last.status, await last.json()]).toEqual([502, expect.objectContaining({ code: "transfer_failed" })]);
  });

  test("an unknown total on readback can match an independently confirmed end", async () => {
    const part = () => new Response("ab", { status: 206, headers: { "content-range": "bytes 0-1/*" } });
    const replies = [part(), new Response(null, { status: 416, headers: { "content-range": "bytes */2" } }), part()];
    colab.onFile = () => replies.shift();
    const first = await get("a", 0, 2);
    const end = await get("a", 2, 2, next(first));
    expect([end.status, await end.text(), next(end)]).toEqual([200, "", null]);
    expect(replies).toHaveLength(0);
  });

  test("an unknown size still requires a complete readback at EOF", async () => {
    const replies = [
      new Response("ab", { status: 206, headers: { "content-range": "bytes 0-1/*" } }),
      new Response(null, { status: 416, headers: { "content-range": "bytes */2" } }),
      new Response("a", { status: 206, headers: { "content-range": "bytes 0-1/2" } }),
    ];
    colab.onFile = () => replies.shift();
    const first = await get("a", 0, 2);
    const end = await get("a", 2, 2, next(first));
    expect([end.status, await end.json()]).toEqual([502, expect.objectContaining({ code: "transfer_failed" })]);
    expect(replies).toHaveLength(0);
  });

  test("reads ranges until an empty answer", async () => {
    colab.runtimes.get(id)!.files.set("/content/data.csv", Buffer.from("0123456789"));
    const parts: string[] = [];
    for (let offset = 0; ; offset += 4) {
      const part = await get("data.csv", offset, 4);
      expect([part.status, part.headers.get("x-colab-file-size"), part.headers.get("content-type")]).toEqual([200, "10", "application/octet-stream"]);
      const text = await part.text();
      if (text === "") break;
      parts.push(text);
    }
    expect(parts).toEqual(["0123", "4567", "89"]);
  });

  test("cuts the range out of a whole file, and says when there is no file", async () => {
    colab.onFile = () => new Response("0123456789", { headers: { "content-length": "10" } });
    const part = await get("data.csv", 4, 3);
    expect([await part.text(), part.headers.get("x-colab-file-size")]).toEqual(["456", "10"]);
    colab.onFile = undefined;
    const missing = await get("missing", 0, 1);
    expect([missing.status, await missing.json()]).toEqual([404, { error: "The runtime has no such file.", code: "file_not_found" }]);
    expect((await get("data.csv", 0, FILE_PART_MAX_BYTES + 1)).status).toBe(400);
  });
});

describe("the token of a runtime", () => {
  test("is renewed before it ends and after a refusal, and used until then", async () => {
    colab.runtimes.get(id)!.files.set("/content/a", Buffer.from("a"));
    const lookups = () => colab.requests.filter(request => request === `GET runtimes/${id}`).length;
    await get("a", 0, 1);
    await get("a", 0, 1);
    expect(lookups()).toBe(1);
    const first = colab.fileRequests.at(-1)!.token;
    colab.runtimes.get(id)!.token = "FAKE-PROXY-replaced-MARKER";
    expect(await (await get("a", 0, 1)).text()).toBe("a");
    expect(lookups()).toBe(2);
    await ocx.call("POST", "/api/colab/run", { client: "client-a", code: "1", runtime: id, idleMinutes: 720, waitMs: 0 });
    await colab.clock.advance(59 * MINUTE);
    expect(await (await get("a", 0, 1)).text()).toBe("a");
    expect(lookups()).toBe(3);
    expect(colab.fileRequests.at(-1)!.token).not.toBe(first);
  });

  test("goes to the origin Google named and never after a redirect", async () => {
    colab.onFile = url => new Response(null, { status: 302, headers: { location: `https://attacker.invalid${url.pathname}` } });
    const moved = await get("a", 0, 1);
    expect([moved.status, await moved.json()]).toEqual([502, { error: "The runtime did not send the file (HTTP 302).", code: "transfer_failed" }]);
    expect(await put("a", 1, 1, "x")).toMatchObject({ status: 502, body: { code: "transfer_failed" } });
    expect(new Set(colab.fileRequests.map(request => new URL(request.url).origin))).toEqual(new Set([`https://${id}.runtime.colab-fake.invalid`]));
    expect(new Set(colab.fileRequests.map(request => request.redirect))).toEqual(new Set(["manual"]));
    // Nor does the Google token go there, or the runtime's token to Google.
    expect(ocx.google.calls.filter(call => call.url.includes("runtime.colab-fake")).every(call => call.authorization === null)).toBe(true);
  });

  test.each(["http://plain.runtime.colab-fake.invalid", ["https://user:pass", "x.runtime.colab-fake.invalid"].join("@"), "not a url"])("is not sent to %s", async origin => {
    colab.runtimes.get(id)!.origin = origin;
    const refused = await get("a", 0, 1);
    expect([refused.status, (await refused.json() as { code: string }).code]).toEqual([502, "unexpected_response"]);
    expect(colab.fileRequests).toEqual([]);
  });

  test("never appears in an error of the connection", async () => {
    colab.onFile = () => { throw new Error(`socket ${MARKER}`); };
    expect((await get("a", 0, 1)).status).toBe(502);
  });
});

test("a runtime that is gone is forgotten", async () => {
  colab.runtimes.clear();
  const gone = await get("a", 0, 1);
  expect([gone.status, await gone.json()]).toEqual([404, { error: expect.stringContaining("has stopped"), code: "runtime_not_found" }]);
  expect(ocx.ledger.runtimes).toEqual([]);
});
