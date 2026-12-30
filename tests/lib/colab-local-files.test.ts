/** Local files of the Colab tools: allowed folders, links, atomic downloads, and transfers that outlast one call. */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs/promises";
import { Database } from "bun:sqlite";
import { CREDENTIAL_FENCE_FILENAME } from "../../src/local-credentials/publication-fence";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import { pathToFileURL } from "node:url";
import {
  createLocalFile, FILE_PART_BYTES, LocalFileError, openLocalFile, readCodeFile, resolveAllowedFolders, type AllowedFolders,
} from "../../src/colab/local-files";
import { colabPolicyRevision } from "../../src/colab/file-policy";
import { updateColabSettings } from "../../src/colab/state";
import { prepareFilePublication, ColabToolError, type SendToColab } from "../../src/colab/mcp-proxy";
import * as mutation from "../../src/config/mutation-lock";
import { startDownload, startUpload, Transfers } from "../../src/colab/mcp-transfers";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let home: string;
let project: string;
let outside: string;
let openCodexHome: string;
let allowed: AllowedFolders;

type FolderSources = Parameters<typeof resolveAllowedFolders>[0];
const sources = (overrides: Partial<FolderSources> = {}): FolderSources => ({ roots: [], clientRoots: [], cwd: project, openCodexHome, home, ...overrides });
const codeOf = async (work: Promise<unknown>): Promise<string> => work.then(() => "no error", (error: unknown) => error instanceof LocalFileError || error instanceof ColabToolError ? error.code : String(error));

beforeEach(async () => {
  home = realpathSync.native(mkdtempSync(join(tmpdir(), "ocx-colab-files-")));
  [project, outside, openCodexHome] = [join(home, "project"), join(home, "outside"), join(home, "project", ".ocx")];
  for (const folder of [project, outside, openCodexHome]) mkdirSync(folder, { recursive: true });
  writeFileSync(join(outside, "private.txt"), "private");
  writeFileSync(join(project, "code.py"), "print(1)");
  allowed = await resolveAllowedFolders(sources());
});
afterEach(() => { removeTreeWithRetry(home); });

describe("allowed folders", () => {
  async function folderLookups(overrides: Partial<FolderSources>, platformName = process.platform) {
    const platform = platformName !== process.platform && Object.getOwnPropertyDescriptor(process, "platform");
    const lookup = spyOn(fs, "realpath").mockRejectedValue(new Error("no disk access"));
    try {
      if (platform) Object.defineProperty(process, "platform", { value: platformName });
      await resolveAllowedFolders(sources(overrides));
      return lookup.mock.calls.map(([path]) => path).filter(path => path !== openCodexHome && path !== home);
    } finally {
      if (platform) Object.defineProperty(process, "platform", platform);
      lookup.mockRestore();
    }
  }

  test("filters automatic Windows paths before any filesystem lookup", async () => {
    for (const cwd of [
      "\\\\server.invalid\\share\\project", "//server.invalid/share/project", "\\\\?\\C:\\project",
      "\\\\.\\pipe\\project", "\\project", "/project", "C:project", "C:", "project",
      "C:\\project:stream", "C:\\NUL.txt", "C:/project/COM1",
    ]) expect(await folderLookups({ cwd }, "win32")).toEqual([]);
    for (const cwd of ["C:\\project", "d:/my project/.env", "D:\\작업\\folder"]) expect(await folderLookups({ cwd }, "win32")).toEqual([cwd]);
  });

  test("drops remote file URLs without probing them or falling back to cwd", async () => {
    const remote = "file://server.invalid/share/project";
    const local = pathToFileURL(outside).href;
    expect(await folderLookups({ clientRoots: [remote] })).toEqual([]);
    expect(await folderLookups({ clientRoots: [remote, local] })).toEqual([outside]);
    for (const uri of ["file:////server.invalid/share", "file:///C:project", "file:///C:/project%3Astream"]) {
      expect(await folderLookups({ clientRoots: [uri] }, "win32")).toEqual([]);
    }
  });

  test("--root wins over the client's folders, those over the working directory", async () => {
    const offered = [pathToFileURL(outside).href, "https://example.com/", "file:///does/not/exist"];
    expect(allowed.folders).toEqual([project]);
    expect((await resolveAllowedFolders(sources({ clientRoots: offered }))).folders).toEqual([outside]);
    expect((await resolveAllowedFolders(sources({ clientRoots: offered, roots: [home] }))).folders).toEqual([home]);
    expect((await resolveAllowedFolders(sources({ clientRoots: offered, roots: [join(home, "gone")] }))).folders).toEqual([]);
  });

  test("a drive root, the home folder and the OpenCodex home are no project", async () => {
    for (const cwd of [parse(home).root, home, openCodexHome]) expect((await resolveAllowedFolders(sources({ cwd }))).folders).toEqual([]);
    const none = await resolveAllowedFolders(sources({ cwd: home }));
    expect(await codeOf(openLocalFile(join(project, "code.py"), none))).toBe("path_not_allowed");
  });

  test("rejects broad client roots without substituting the working directory", async () => {
    for (const folder of [parse(home).root, join(home, ".."), home, openCodexHome]) {
      const clientRoots = [pathToFileURL(folder).href];
      expect((await resolveAllowedFolders(sources({ clientRoots }))).folders).toEqual([]);
    }
    const missing = pathToFileURL(join(home, "no-longer-a-project")).href;
    expect((await resolveAllowedFolders(sources({ clientRoots: [missing] }))).folders).toEqual([]);
    const alias = join(project, "alias");
    symlinkSync(outside, alias, "junction");
    const clientRoots = [pathToFileURL(alias).href];
    expect((await resolveAllowedFolders(sources({ clientRoots, home: outside }))).folders).toEqual([]);
  });

  test("keeps only the client's projects in order and still honors an explicit home root", async () => {
    const clientRoots = [home, outside, parse(home).root, openCodexHome, project].map(folder => pathToFileURL(folder).href);
    const selected = await resolveAllowedFolders(sources({ clientRoots }));
    expect(selected.folders).toEqual([outside, project]);
    expect(await readCodeFile("private.txt", selected)).toBe("private");
    const explicit = await resolveAllowedFolders(sources({ clientRoots, roots: [home] }));
    expect(explicit.folders).toEqual([home]);
    expect(await codeOf(createLocalFile(join(openCodexHome, "blocked"), "x", false, explicit))).toBe("path_not_allowed");
  });

  test("the OpenCodex home stays closed inside an allowed folder", async () => {
    writeFileSync(join(openCodexHome, "auth.json"), "{}");
    expect(await codeOf(openLocalFile(".ocx/auth.json", allowed))).toBe("path_not_allowed");
    expect(await codeOf(createLocalFile(".ocx/auth.json", "x", true, allowed))).toBe("path_not_allowed");
  });
});

describe("reading", () => {
  test("follows a link that stays inside and refuses one that leads out", async () => {
    mkdirSync(join(project, "real"));
    writeFileSync(join(project, "real", "a.txt"), "inside");
    symlinkSync(join(project, "real"), join(project, "alias"), "junction");
    symlinkSync(outside, join(project, "escape"), "junction");
    const file = await openLocalFile("alias/a.txt", allowed);
    const bytes = new Uint8Array(file.size);
    await file.read(bytes, 0);
    await file.close();
    expect(new TextDecoder().decode(bytes)).toBe("inside");
    for (const path of ["escape/private.txt", "real/../escape/private.txt", join(outside, "private.txt"), "../outside/private.txt"]) {
      expect(await codeOf(openLocalFile(path, allowed))).toBe("path_not_allowed");
    }
  });

  test.skipIf(process.platform === "win32")("refuses a file link that leads out, and a pipe without waiting", async () => {
    symlinkSync(join(outside, "private.txt"), join(project, "notes.txt"));
    expect(await codeOf(openLocalFile("notes.txt", allowed))).toBe("path_not_allowed");
    expect(Bun.spawnSync(["mkfifo", join(project, "pipe")]).exitCode).toBe(0);
    expect(await codeOf(openLocalFile("pipe", allowed))).toBe("not_a_file");
  });

  test.skipIf(process.platform !== "win32")("refuses network paths, device paths and hidden streams", async () => {
    for (const path of ["\\\\127.0.0.1\\share\\a.txt", "//127.0.0.1/share/a.txt", `\\\\?\\${join(project, "code.py")}`, "code.py:hidden", join(project, "code.py:hidden")]) {
      expect(await codeOf(openLocalFile(path, allowed))).toBe("path_not_allowed");
    }
    const file = await openLocalFile(join(project, "code.py").toUpperCase(), allowed);
    expect(file.size).toBe(8);
    await file.close();
  });

  test("names what is wrong with a path or a code file", async () => {
    expect(await codeOf(openLocalFile("absent.txt", allowed))).toBe("file_not_found");
    expect(await codeOf(openLocalFile(".", allowed))).toBe("not_a_file");
    expect(await readCodeFile("code.py", allowed)).toBe("print(1)");
    writeFileSync(join(project, "binary.py"), new Uint8Array([0xff, 0xfe, 0x00]));
    writeFileSync(join(project, "long.py"), "x".repeat(1_000_001));
    expect(await codeOf(readCodeFile("binary.py", allowed))).toBe("code_file_invalid");
    expect(await codeOf(readCodeFile("long.py", allowed))).toBe("code_file_invalid");
  });
});

describe("writing", () => {
  const save = async (path: string, text: string, overwrite = false): Promise<string> => {
    const target = await createLocalFile(path, "remote-name.txt", overwrite, allowed);
    await target.write(new TextEncoder().encode(text));
    expect(existsSync(target.path) && readFileSync(target.path, "utf8") === text).toBe(false);
    await target.commit();
    await target.discard();
    return target.path;
  };

  test("gives the file its name only when it is complete, in folders it creates", async () => {
    expect(await save("new/deep/a.txt", "one")).toBe(join(project, "new", "deep", "a.txt"));
    expect(await save("new", "two")).toBe(join(project, "new", "remote-name.txt"));
    expect(readFileSync(join(project, "new", "deep", "a.txt"), "utf8")).toBe("one");
    expect(readdirSync(join(project, "new")).sort()).toEqual(["deep", "remote-name.txt"]);
  });

  test("replaces a file only when asked, also one that appeared meanwhile", async () => {
    await save("a.txt", "one");
    expect(await codeOf(save("a.txt", "two"))).toBe("file_exists");
    await save("a.txt", "three", true);
    expect(readFileSync(join(project, "a.txt"), "utf8")).toBe("three");
    const late = await createLocalFile("late.txt", "x", false, allowed);
    await late.write(new TextEncoder().encode("ours"));
    writeFileSync(join(project, "late.txt"), "theirs");
    expect(await codeOf(late.commit())).toBe("file_exists");
    expect(readFileSync(join(project, "late.txt"), "utf8")).toBe("theirs");
    expect(readdirSync(project).filter(name => name.endsWith(".part"))).toEqual([]);
  });

  describe("on a volume without hard links", () => {
    const path = () => join(project, "fresh.bin");
    const theirs = (): void => { rmSync(path(), { force: true }); writeFileSync(path(), "theirs"); };
    const ours = new Uint8Array(2_500_000).map((_, at) => at % 251);

    /** Saves `ours`. `meanwhile` happens as soon as the copy has its own file at the name. */
    async function save(meanwhile: (copy: fs.FileHandle, controller: AbortController) => void = () => {}): Promise<void> {
      const target = await createLocalFile("fresh.bin", "x", false, allowed);
      for (let at = 0; at < ours.length; at += 1_000_000) await target.write(ours.subarray(at, at + 1_000_000));
      const controller = new AbortController();
      const openFile = fs.open;
      const link = spyOn(fs, "link").mockRejectedValue(Object.assign(new Error("unsupported"), { code: "ENOTSUP" }));
      const opening = spyOn(fs, "open").mockImplementation((async (...args: Parameters<typeof openFile>) => {
        const handle = await openFile(...args);
        if (args[0] === path()) meanwhile(handle, controller);
        return handle;
      }) as typeof openFile);
      try {
        await target.commit(controller.signal);
      } finally {
        expect(link).toHaveBeenCalledTimes(1);
        link.mockRestore();
        opening.mockRestore();
        expect(readdirSync(project).filter(name => name.endsWith(".part"))).toEqual([]);
      }
    }

    test("a new file is saved whole", async () => {
      await save();
      expect(Buffer.compare(readFileSync(path()), ours)).toBe(0);
    });

    test("a file that another writer put there first stays as it is", async () => {
      const target = await createLocalFile("fresh.bin", "x", false, allowed);
      await target.write(ours);
      theirs();
      const link = spyOn(fs, "link").mockRejectedValueOnce(Object.assign(new Error("unsupported"), { code: "ENOTSUP" }));
      try { expect(await codeOf(target.commit())).toBe("file_exists"); }
      finally { link.mockRestore(); }
      expect(readFileSync(path(), "utf8")).toBe("theirs");
      expect(readdirSync(project).filter(name => name.endsWith(".part"))).toEqual([]);
    });

    const fails = (copy: fs.FileHandle): void => { copy.sync = () => Promise.reject(new Error(`disk full: ${path()}`)); };
    const incomplete = {
      code: "file_not_saved",
      message: "The download could not be saved. An empty or incomplete file may remain at the destination. Check it before retrying.",
    };

    test("a failed copy never requests removal by name, even if the name was ours at the last check", async () => {
      const remove = fs.rm;
      const removing = spyOn(fs, "rm").mockImplementation((async (...args: Parameters<typeof remove>) => {
        // Simulate a replacement after the last possible identity check, just before removal.
        if (args[0] === path()) theirs();
        return remove(...args);
      }) as typeof remove);
      try {
        await expect(save(fails)).rejects.toMatchObject(incomplete);
        expect(removing.mock.calls.some(([name]) => name === path())).toBe(false);
        expect(readFileSync(path()).byteLength).toBe(0);
      } finally { removing.mockRestore(); }
      expect(await codeOf(createLocalFile("fresh.bin", "x", false, allowed))).toBe("file_exists");
    });

    test("cancellation after exclusive creation warns about the empty file", async () => {
      await expect(save((_copy, controller) => controller.abort())).rejects.toMatchObject(incomplete);
      expect(readFileSync(path()).byteLength).toBe(0);
    });

    test("a failed copy warns even when the volume refuses to clear its bytes", async () => {
      await expect(save(copy => {
        fails(copy);
        copy.truncate = async () => { throw new Error("mapped"); };
      })).rejects.toMatchObject(incomplete);
      expect(Buffer.compare(readFileSync(path()), ours)).toBe(0);
    });

    test("emptying a failed copy leaves another writer's replacement intact", async () => {
      await expect(save(copy => { theirs(); fails(copy); })).rejects.toMatchObject(incomplete);
      expect(readFileSync(path(), "utf8")).toBe("theirs");
    });

    test("a replacement made while closing a failed copy survives", async () => {
      await expect(save(copy => {
        fails(copy);
        const close = copy.close.bind(copy);
        copy.close = async () => { await close(); theirs(); };
      })).rejects.toMatchObject(incomplete);
      expect(readFileSync(path(), "utf8")).toBe("theirs");
    });
  });

  test("a saved file counts as saved, also when its temporary file cannot be removed", async () => {
    const target = await createLocalFile("fresh.txt", "x", false, allowed);
    await target.write(new TextEncoder().encode("ours"));
    const removing = spyOn(fs, "rm").mockRejectedValueOnce(Object.assign(new Error("held"), { code: "EBUSY" }));
    try { expect(await codeOf(target.commit())).toBe("no error"); }
    finally { removing.mockRestore(); }
    expect(readFileSync(target.path, "utf8")).toBe("ours");
  });

  test("cancellation during the final flush cannot replace the previous file", async () => {
    const target = await createLocalFile("code.py", "x", true, allowed);
    await target.write(new TextEncoder().encode("incomplete"));
    const controller = new AbortController();
    const pending = target.commit(controller.signal);
    controller.abort();
    expect(await codeOf(pending)).toBe("file_not_saved");
    expect(readFileSync(target.path, "utf8")).toBe("print(1)");
    expect(readdirSync(project).filter(name => name.endsWith(".part"))).toEqual([]);
  });

  test("removes what a download that was ended hard left behind, and nothing else", async () => {
    const part = (digit: string) => `.ocx-colab-${digit.repeat(8)}-1111-4111-8111-111111111111.part`;
    const long = new Date(Date.now() - 60 * 60_000);
    for (const name of [part("a"), part("b"), ".ocx-colab-notes.part", "old.part"]) writeFileSync(join(project, name), "x");
    // The second one may belong to a download that is running in another process.
    for (const name of [part("a"), ".ocx-colab-notes.part", "old.part"]) utimesSync(join(project, name), long, long);
    await save("a.txt", "one");
    expect(readdirSync(project).filter(name => name.endsWith(".part")).sort()).toEqual([part("b"), ".ocx-colab-notes.part", "old.part"].sort());
  });

  test.skipIf(process.platform !== "win32")("refuses names that ordinary Windows programs cannot open", async () => {
    for (const path of ["NUL", "nul.txt", "sub/aux", "COM1", "trail.", "trail ", "sub /z.txt", "what?.txt"]) {
      expect({ path, code: await codeOf(createLocalFile(path, "x", false, allowed)) }).toEqual({ path, code: "name_not_usable" });
    }
    for (const name of ["NUL", "a:b.txt", "results."]) expect(await codeOf(createLocalFile(".", name, false, allowed))).toBe("name_not_usable");
    expect(readdirSync(project).sort()).toEqual([".ocx", "code.py"]);
    for (const path of ["console.txt", "nul-values.csv", "a.b.c", ".env"]) expect(await save(path, "x")).toBe(join(project, path));
  });

  test("a link never leads the file out", async () => {
    symlinkSync(outside, join(project, "escape"), "junction");
    for (const path of ["escape", "escape/a.txt", "escape/new/a.txt", "../outside/a.txt"]) {
      expect(await codeOf(createLocalFile(path, "a.txt", true, allowed))).toBe("path_not_allowed");
    }
    expect(readdirSync(outside)).toEqual(["private.txt"]);
  });

  test.skipIf(process.platform === "win32")("notices a folder that became a link during the download", async () => {
    mkdirSync(join(project, "out"));
    const target = await createLocalFile("out/a.txt", "a.txt", false, allowed);
    await target.write(new TextEncoder().encode("data"));
    renameSync(join(project, "out"), join(project, "moved"));
    symlinkSync(outside, join(project, "out"));
    expect(await codeOf(target.commit())).toBe("file_changed");
    expect(readdirSync(outside)).toEqual(["private.txt"]);
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("says when a folder cannot be written", async () => {
    mkdirSync(join(project, "locked"));
    chmodSync(join(project, "locked"), 0o500);
    expect(await codeOf(createLocalFile("locked/a.txt", "a.txt", false, allowed))).toBe("file_not_saved");
  });
});

describe("a transfer that takes longer than one call", () => {
  let previous: string | undefined;
  beforeEach(() => {
    previous = process.env.OPENCODEX_HOME;
    process.env.OPENCODEX_HOME = openCodexHome;
    writeFileSync(join(openCodexHome, "colab.json"), JSON.stringify({ version: 1, agentAccess: true, limits: {} }));
    writeFileSync(join(openCodexHome, "auth.json"), "{}");
  });
  afterEach(() => {
    if (previous === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previous;
  });
  const origin = { client: "a", receipt: "synthetic-receipt" };
  const complete = () => new Response("ok", { headers: { "x-colab-file-size": "2", "x-ocx-colab-publish": origin.receipt } });
  const grant = () => Response.json({ agentAccess: true, revision: colabPolicyRevision(openCodexHome), bound: true });

  test("answers in_progress, goes on, and gives its result to a later call", async () => {
    const release = Promise.withResolvers<void>();
    const send: SendToColab = async () => { await release.promise; return Response.json({ path: "/content/code.py" }); };
    const transfers = new Transfers();
    const id = await startUpload(transfers, send, { path: "code.py", runtime: "ocx-one", client: "a" }, allowed);
    expect(Transfers.owns(id)).toBe(true);
    const first = await transfers.wait(id, 20);
    expect(first).toMatchObject({ status: "in_progress", job_id: id, kind: "upload", transferred_bytes: 0, total_bytes: 8, next_call_arguments: { job_id: id } });
    expect(transfers.running()).toMatchObject([{ job_id: id, runtime: "ocx-one" }]);
    release.resolve();
    expect(await transfers.wait(id, 5_000)).toEqual({ status: "done", job_id: id, remote_path: "/content/code.py", bytes: 8 });
    expect(transfers.running()).toEqual([]);
    expect(await codeOf(transfers.wait("transfer-unknown", 1))).toBe("job_not_found");
  });

  test("a missing final upload reply calls for checking the file before retrying", async () => {
    writeFileSync(join(project, "big.bin"), new Uint8Array(FILE_PART_BYTES + 1));
    const transfers = new Transfers();
    const upload = (send: SendToColab) => startUpload(transfers, send, { path: "big.bin", remotePath: "out/big.bin", runtime: "ocx-one", client: "a" }, allowed);
    const second = Promise.withResolvers<void>();
    const then = (answer: (signal: AbortSignal) => Promise<Response>): SendToColab => async (path, { signal }) => {
      if (path.includes("part=1&")) return Response.json({ path: "/content/out/big.bin" });
      second.resolve();
      return answer(signal!);
    };
    const hanging = await upload(then(signal => new Promise((_resolve, reject) => { signal.addEventListener("abort", () => reject(signal.reason)); })));
    await second.promise;
    transfers.cancel(hanging);
    expect(await transfers.wait(hanging, 5_000)).toMatchObject({ status: "cancelled", transferred_bytes: FILE_PART_BYTES, remote_path: "out/big.bin", note: expect.stringContaining("Check the remote file before retrying") });

    const messageOf = async (error: Error) => {
      const id = await upload(then(async () => { throw error; }));
      return transfers.wait(id, 5_000).then(() => "no error", (failure: Error) => failure.message);
    };
    expect(await messageOf(new ColabToolError("no_answer", "OpenCodex did not answer in time."))).toMatch(/^OpenCodex did not answer in time\. .*Check the remote file before retrying/);
    expect(await messageOf(new LocalFileError("file_changed", "big.bin became shorter."))).toContain("Check the remote file before retrying");
    for (const body of ['{"path":', "null", "{}", '{"path":""}']) {
      let attempts = 0;
      const id = await upload(then(async () => { attempts++; return new Response(body); }));
      await expect(transfers.wait(id, 5_000)).rejects.toMatchObject({
        code: "no_answer", message: expect.stringContaining("Check the remote file before retrying"),
      });
      expect(attempts).toBe(1);
    }
    expect(await messageOf(new ColabToolError("transfer_failed", "The runtime refused the last part."))).toBe("The runtime refused the last part.");
  });

  test.each(["new", "overwrite"])("a pause after the last access reply blocks the pending %s", async mode => {
    const transfers = new Transfers();
    const name = mode === "new" ? "new.txt" : "code.py";
    const send: SendToColab = async url => {
      if (!url.includes("accessOnly=1")) return complete();
      const decision = grant();
      // The proxy approved the old file. Change the policy before MCP can publish it.
      updateColabSettings({ agentAccess: false });
      return decision;
    };
    const id = await startDownload(transfers, send,
      { remotePath: "result", path: name, runtime: "ocx-one", client: "a", overwrite: mode === "overwrite" }, allowed);
    expect(await codeOf(transfers.wait(id, 5_000))).toBe("access_unverified");
    expect(readFileSync(join(project, "code.py"), "utf8")).toBe("print(1)");
    expect(readdirSync(project).sort()).toEqual([".ocx", "code.py"]);
  });

  test.skipIf(process.platform === "win32")("the policy revision follows a settings symlink and rejects a missing or non-file target", () => {
    const nested = join(openCodexHome, "managed");
    const settings = join(openCodexHome, "colab.json");
    const target = join(openCodexHome, "target.json");
    renameSync(settings, target);
    symlinkSync(target, settings);
    const first = colabPolicyRevision(openCodexHome);
    expect(first).toMatch(/^[a-f0-9]{64}$/);
    writeFileSync(nested, JSON.stringify({ version: 1, limits: {}, agentAccess: false }));
    renameSync(nested, target);
    expect(colabPolicyRevision(openCodexHome)).not.toBe(first);
    renameSync(target, nested);
    expect(colabPolicyRevision(openCodexHome)).toBeUndefined();
    mkdirSync(target);
    expect(colabPolicyRevision(openCodexHome)).toBeUndefined();
  });

  function changeSelection(serial: number) {
    const update = join(openCodexHome, "auth.next");
    writeFileSync(update, JSON.stringify({ selected: serial }));
    renameSync(update, join(openCodexHome, "auth.json"));
  }

  test.each(["new", "overwrite"])("an account switch refreshes only the grant for a staged %s", async mode => {
    const transfers = new Transfers();
    const path = mode === "new" ? "new.txt" : "code.py";
    let reads = 0, checks = 0;
    const link = spyOn(fs, "link");
    const replace = spyOn(fs, "rename");
    const send: SendToColab = async (url, request) => {
      if (!url.includes("accessOnly=1")) { reads++; return complete(); }
      expect(request.publication).toBe(origin.receipt);
      expect(new URL(url, "http://localhost").searchParams.get("client")).toBe(origin.client);
      const decision = grant();
      if (++checks === 1) changeSelection(1);
      return decision;
    };
    try {
      const id = await startDownload(transfers, send,
        { remotePath: "result", path, runtime: "ocx-one", client: origin.client, overwrite: mode === "overwrite" }, allowed);
      expect(await transfers.wait(id, 5_000)).toMatchObject({ status: "done", bytes: 2 });
      expect([reads, checks]).toEqual([1, 2]);
      expect(link.mock.calls.length + replace.mock.calls.length).toBe(1);
      expect(readFileSync(join(project, path), "utf8")).toBe("ok");
      expect(readdirSync(project).filter(name => name.endsWith(".part"))).toEqual([]);
    } finally { link.mockRestore(); replace.mockRestore(); }
  });

  test.each(["second change", "pause", "new stage", "cancel"])("a grant refresh still refuses %s", async reason => {
    const transfers = new Transfers();
    let checks = 0, reads = 0;
    const send: SendToColab = async (url, req) => {
      if (!url.includes("accessOnly=1")) { reads++; return complete(); }
      expect(req.publication).toBe(origin.receipt);
      if (++checks === 1) {
        const decision = grant();
        changeSelection(1);
        return decision;
      }
      if (reason === "pause") {
        updateColabSettings({ agentAccess: false });
        updateColabSettings({ agentAccess: true });
      }
      if (reason === "new stage") {
        const part = join(project, readdirSync(project).find(name => name.endsWith(".part"))!);
        renameSync(part, join(project, "moved"));
        writeFileSync(part, "unrelated");
      }
      if (reason === "cancel") transfers.cancel(id);
      const decision = grant();
      if (reason === "second change") changeSelection(2);
      return decision;
    };
    const id = await startDownload(transfers, send,
      { remotePath: "result", path: "code.py", runtime: "ocx-one", client: origin.client, overwrite: true }, allowed);
    const outcome = transfers.wait(id, 5_000);
    if (reason === "cancel") expect(await outcome).toMatchObject({ status: "cancelled" });
    else expect(await codeOf(outcome)).toBe(reason === "new stage" ? "file_changed" : "access_unverified");
    expect([reads, checks]).toEqual([1, 2]);
    expect(readFileSync(join(project, "code.py"), "utf8")).toBe("print(1)");
    const remaining = readdirSync(project).filter(name => name.endsWith(".part"));
    if (reason === "new stage") expect(readFileSync(join(project, remaining[0]!), "utf8")).toBe("unrelated");
    else expect(remaining).toEqual([]);
  });

  test("a sign-out after the proxy grant blocks the save even if other accounts remain", async () => {
    const transfers = new Transfers();
    let checks = 0;
    const send: SendToColab = async (url, request) => {
      if (!url.includes("accessOnly=1")) return complete();
      expect(request.publication).toBe(origin.receipt);
      expect(url).not.toContain(origin.receipt);
      if (++checks > 1) return Response.json({ agentAccess: true, signIn: { state: "signed_out" } });
      const decision = grant();
      const update = join(openCodexHome, "auth.next");
      writeFileSync(update, "{}");
      renameSync(update, join(openCodexHome, "auth.json"));
      return decision;
    };
    const id = await startDownload(transfers, send,
      { remotePath: "result", path: "code.py", runtime: "ocx-one", client: origin.client, overwrite: true }, allowed);
    expect(await codeOf(transfers.wait(id, 5_000))).toBe("access_unverified");
    expect(checks).toBe(2);
    expect(readFileSync(join(project, "code.py"), "utf8")).toBe("print(1)");
    expect(readdirSync(project).filter(name => name.endsWith(".part"))).toEqual([]);
  });

  test.each(["switch", "removal", "settings", "cancel"])("a credential writer overlaps a staged download: %s", async reason => {
    const db = new Database(join(openCodexHome, CREDENTIAL_FENCE_FILENAME), { create: true });
    const transfers = new Transfers();
    const replace = spyOn(fs, "rename");
    const locked = mutation.withConfigMutationLockSync;
    let reads = 0, checks = 0, busy = false;
    const observed = Promise.withResolvers<void>();
    const watch = spyOn(mutation, "withConfigMutationLockSync").mockImplementation((run, dir) => {
      try { return locked(run, dir); }
      catch (error) {
        if (busy) observed.resolve();
        throw error;
      }
    });
    const send: SendToColab = async (url, request) => {
      if (!url.includes("accessOnly=1")) { reads++; return complete(); }
      expect(request.publication).toBe(origin.receipt);
      if (++checks === 1) {
        const decision = grant();
        db.exec("BEGIN EXCLUSIVE");
        busy = true;
        return decision;
      }
      expect(busy).toBe(false);
      if (reason === "removal") throw new ColabToolError("access_unverified", "Original registration is gone");
      return grant();
    };
    try {
      const id = await startDownload(transfers, send,
        { remotePath: "result", path: "code.py", runtime: "ocx-one", client: origin.client, overwrite: true }, allowed);
      const outcome = transfers.wait(id, 5_000);
      const result = codeOf(outcome);
      await Promise.race([observed.promise, result]);
      expect(busy).toBe(true);
      expect(replace).not.toHaveBeenCalled();
      changeSelection(1);
      if (reason === "settings") {
        updateColabSettings({ agentAccess: false });
        updateColabSettings({ agentAccess: true });
      }
      if (reason === "cancel") transfers.cancel(id);
      db.exec("ROLLBACK");
      busy = false;
      if (reason === "switch") expect(await outcome).toMatchObject({ status: "done", bytes: 2 });
      else if (reason === "cancel") expect(await outcome).toMatchObject({ status: "cancelled" });
      else expect(await result).toBe("access_unverified");
      expect(reads).toBe(1);
      expect(checks).toBe(reason === "cancel" ? 1 : 2);
      expect(replace).toHaveBeenCalledTimes(reason === "switch" ? 1 : 0);
      expect(readFileSync(join(project, "code.py"), "utf8")).toBe(reason === "switch" ? "ok" : "print(1)");
      expect(readdirSync(project).filter(name => name.endsWith(".part"))).toEqual([]);
    } finally { watch.mockRestore(); replace.mockRestore(); db.close(); }
  });

  test("a credential writer blocks a grant without submitting the filesystem operation", async () => {
    const authorize = await prepareFilePublication(async () => grant(), new AbortController().signal, origin);
    const submit = await authorize();
    const db = new Database(join(openCodexHome, CREDENTIAL_FENCE_FILENAME), { create: true });
    const issued: number[] = [];
    try {
      db.exec("BEGIN EXCLUSIVE");
      const issue = async () => { issued.push(1); };
      expect(submit(issue)).toBe("refresh");
      expect(issued).toHaveLength(0);
      db.exec("ROLLBACK");
      const retry = await authorize();
      db.exec("BEGIN EXCLUSIVE");
      expect(() => retry(issue)).toThrow("could not confirm permission");
      expect(issued).toHaveLength(0);
    } finally { db.close(); }
  });

  test("a stalled writer cannot consume a second grant or publish the file", async () => {
    let checks = 0;
    const authorize = await prepareFilePublication(async () => { checks++; return grant(); }, new AbortController().signal, origin);
    const submit = await authorize();
    const db = new Database(join(openCodexHome, CREDENTIAL_FENCE_FILENAME), { create: true });
    try {
      db.exec("BEGIN EXCLUSIVE");
      expect(submit(async () => { throw new Error("unexpected submission"); })).toBe("refresh");
      expect(await codeOf(authorize())).toBe("access_unverified");
      expect(checks).toBe(1);
    } finally { db.close(); }
  });

  test("a lock-release error cannot mask a submission or start a second operation", async () => {
    const locked = mutation.withConfigMutationLockSync;
    const spy = spyOn(mutation, "withConfigMutationLockSync").mockImplementation((run, dir) => {
      locked(run, dir);
      throw new Error("release failed");
    });
    let count = 0;
    try {
      const authorize = await prepareFilePublication(async () => grant(), new AbortController().signal, origin);
      const submit = await authorize();
      const outcome = submit(() => {
        mutation.readConfigGenerationInCurrentMutationTransaction();
        count++;
        return Promise.resolve("submitted");
      });
      expect(await outcome).toBe("submitted");
      expect(spy).toHaveBeenCalledTimes(1);
      expect(count).toBe(1);
    } finally { spy.mockRestore(); }
  });

  test("a pause and resume while falling back to a copy invalidates the first settings snapshot", async () => {
    const transfers = new Transfers();
    const link = spyOn(fs, "link").mockImplementationOnce(async () => {
      updateColabSettings({ agentAccess: false });
      updateColabSettings({ agentAccess: true });
      throw Object.assign(new Error("unsupported"), { code: "ENOTSUP" });
    });
    let checks = 0;
    const send: SendToColab = async url => {
      if (!url.includes("accessOnly=1")) return complete();
      checks++;
      return grant();
    };
    try {
      const id = await startDownload(transfers, send,
        { remotePath: "result", path: "copy.txt", runtime: "ocx-one", client: origin.client, overwrite: false }, allowed);
      expect(await codeOf(transfers.wait(id, 5_000))).toBe("access_unverified");
      expect([checks, link.mock.calls.length]).toEqual([2, 1]);
      expect(existsSync(join(project, "copy.txt"))).toBe(false);
      expect(readdirSync(project).some(name => name.endsWith(".part"))).toBe(false);
    } finally { link.mockRestore(); }
  });

  test("fallback to an exclusive copy needs a fresh grant before creating the name", async () => {
    const transfers = new Transfers();
    const link = spyOn(fs, "link").mockRejectedValueOnce(Object.assign(new Error("unsupported"), { code: "ENOTSUP" }));
    let checks = 0;
    const send: SendToColab = async path => {
      if (path.includes("accessOnly=1")) return ++checks === 1 ? grant() : Response.json({ agentAccess: false });
      return complete();
    };
    try {
      const id = await startDownload(transfers, send,
        { remotePath: "result", path: "copy.txt", runtime: "ocx-one", client: "a", overwrite: false }, allowed);
      expect(await codeOf(transfers.wait(id, 5_000))).toBe("agent_access_off");
      expect(link).toHaveBeenCalledTimes(1);
      expect(checks).toBe(2);
      expect(existsSync(join(project, "copy.txt"))).toBe(false);
      expect(readdirSync(project).filter(name => name.endsWith(".part"))).toEqual([]);
    } finally { link.mockRestore(); }
  });

  test("a later poll reports the final access error without replacing the file or resending the part", async () => {
    const transfers = new Transfers();
    const reply = Promise.withResolvers<void>();
    let reads = 0;
    const send: SendToColab = async (path, request) => {
      if (path.includes("accessOnly=1")) {
        expect(request.continuation).toBeUndefined();
        await reply.promise;
        throw new ColabToolError("proxy_unreachable", "Offline");
      }
      reads++;
      return complete();
    };
    const id = await startDownload(transfers, send,
      { remotePath: "result", path: "code.py", runtime: "ocx-one", client: "a", overwrite: true }, allowed);
    try { expect((await transfers.wait(id, 20)).status).toBe("in_progress"); }
    finally { reply.resolve(); }
    expect(await codeOf(transfers.wait(id, 5_000))).toBe("proxy_unreachable");
    expect(reads).toBe(1);
    expect(readFileSync(join(project, "code.py"), "utf8")).toBe("print(1)");
    expect(readdirSync(project).filter(name => name.endsWith(".part"))).toEqual([]);
  });

  test("cancelling a pending source check discards the stage even if a positive answer arrives", async () => {
    const transfers = new Transfers();
    const sent = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const send: SendToColab = async (path, { continuation }) => {
      if (!path.includes("verification=check")) {
        return new Response("next", { status: 202, headers: { "x-colab-file-size": "4", "x-ocx-colab-verify": "one" } });
      }
      expect(continuation).toBe("one");
      sent.resolve();
      await release.promise;
      return new Response(" true", { headers: { "x-ocx-colab-verified": "v1" } });
    };
    const old = readFileSync(join(project, "code.py"));
    const id = await startDownload(transfers, send,
      { remotePath: "code.py", path: "code.py", runtime: "ocx-one", client: "a", overwrite: true }, allowed);
    try {
      await sent.promise;
      transfers.cancel(id);
    } finally { release.resolve(); }
    expect((await transfers.wait(id, 5_000)).status).toBe("cancelled");
    expect(readFileSync(join(project, "code.py"))).toEqual(old);
    expect(readdirSync(project).filter(name => name.endsWith(".part"))).toEqual([]);
  });

  test("a cancelled or closed download removes its unfinished file", async () => {
    // Answers the first part, then waits like a slow line until the request is given up.
    const send: SendToColab = async (path, { signal }) => {
      if (path.includes("offset=0&")) return new Response(new Uint8Array(10), { headers: { "x-colab-file-size": "1000" } });
      return new Promise((_resolve, reject) => { signal!.addEventListener("abort", () => reject(signal!.reason)); });
    };
    const transfers = new Transfers();
    const request = { remotePath: "big.bin", path: "big.bin", runtime: "ocx-one", overwrite: false, client: "a" };
    const id = await startDownload(transfers, send, request, allowed);
    expect((await transfers.wait(id, 50)).transferred_bytes).toBe(10);
    transfers.cancel(id);
    expect((await transfers.wait(id, 5_000)).status).toBe("cancelled");
    await startDownload(transfers, send, request, allowed);
    expect(readdirSync(project).filter(name => name.endsWith(".part"))).toHaveLength(1);
    await transfers.close();
    expect(readdirSync(project).sort()).toEqual([".ocx", "code.py"]);
  });

  test("shutdown rejects transfers that were still opening their files and closes both handles", async () => {
    const transfers = new Transfers();
    let sent = 0;
    const send: SendToColab = async () => { sent++; return new Response("unexpected"); };
    const shared = { runtime: "ocx-one", client: "a", path: "code.py" };
    const opened = [
      codeOf(startUpload(transfers, send, shared, allowed)),
      codeOf(startDownload(transfers, send, { ...shared, overwrite: true, remotePath: "a" }, allowed)),
    ];
    await transfers.close();
    expect(await Promise.all(opened)).toEqual(["call_ended", "call_ended"]);
    expect(sent).toBe(0);
    expect(transfers.running()).toEqual([]);
    expect(readdirSync(project).sort()).toEqual([".ocx", "code.py"]);
    expect(readFileSync(join(project, "code.py"), "utf8")).toBe("print(1)");
  });

  test.each(["", "123456", "1234567"])("a missing size header keeps the first total (tail %j)", async tail => {
    const transfers = new Transfers();
    let calls = 0;
    const send: SendToColab = async path => {
      if (path.includes("accessOnly=1")) return grant();
      return ++calls === 1 ? new Response("abcd", { headers: { "x-colab-file-size": "10" } })
        : new Response(tail, { headers: { "x-ocx-colab-publish": origin.receipt } });
    };
    const request = { remotePath: "a", path: "code.py", overwrite: true, runtime: "ocx-one", client: "a" };
    const id = await startDownload(transfers, send, request, allowed);
    const done = transfers.wait(id, 5_000);
    if (tail.length === 6) expect(await done).toMatchObject({ status: "done", bytes: 10 });
    else expect(await codeOf(done)).toBe("transfer_failed");
    expect(calls).toBe(2);
    expect(readFileSync(join(project, "code.py"), "utf8")).toBe(tail.length === 6 ? "abcd123456" : "print(1)");
    expect(readdirSync(project).filter(name => name.endsWith(".part"))).toEqual([]);
  });

  test("a file that changes on either side fails instead of arriving damaged", async () => {
    const transfers = new Transfers();
    writeFileSync(join(project, "log.txt"), "x".repeat(100));
    const never: SendToColab = async () => { throw new Error("nothing may be sent"); };
    const source = await openLocalFile("log.txt", allowed);
    truncateSync(join(project, "log.txt"), 10);
    expect(await codeOf(source.read(new Uint8Array(100), 0))).toBe("file_changed");
    await source.close();

    let size = 1_000;
    const growing: SendToColab = async () => { size += 1; return new Response(new Uint8Array(10), { headers: { "x-colab-file-size": String(size) } }); };
    const id = await startDownload(transfers, growing, { remotePath: "log", path: "copy.txt", runtime: "ocx-one", overwrite: false, client: "a" }, allowed);
    expect(await codeOf(transfers.wait(id, 5_000))).toBe("transfer_failed");
    expect(existsSync(join(project, "copy.txt"))).toBe(false);
    expect(await codeOf(startUpload(transfers, never, { path: "absent", runtime: "ocx-one", client: "a" }, allowed))).toBe("file_not_found");
  });
});
