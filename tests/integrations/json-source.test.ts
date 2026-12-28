import { describe, expect, test } from "bun:test";
import { patchJsonMembers } from "../../src/integrations/json-source";

const VALUE = { npm: "x", models: { "a/b": { limit: 1, list: [1, { deep: null }], empty: {} } } };
const PATH = ["provider", "opencodex"];
const add = (text: string) => patchJsonMembers(text, [], [{ path: PATH, value: VALUE }], () => true);
const remove = (text: string, containerIsUsers: boolean) => patchJsonMembers(text, [PATH], [], () => containerIsUsers);

describe("json source patching", () => {
  test.each([
    ["empty", "{}\n", false],
    ["indented", '{\n  "a": 1\n}\n', false],
    ["tabs, comments and a trailing comma", '{\n\t"a": 1, // note\n\t// tail\n}\n', false],
    ["minified", '{"a":1}', false],
    ["one line", '{ "a": 1 }', false],
    ["Windows line ends", '{\r\n  "a": 1\r\n}\r\n', false],
    ["a comment before the closing brace", '{\n  "a": 1\n  /* tail */ }', false],
    ["JSON5", "// top\n{\n  a: 'it\\'s', b: +.5,\n  provider: { mine: {} }, /* x */\n}\n", true],
    ["an empty container of the person's", '{\n  "provider": {}\n}\n', true],
    ["a container that holds only a comment", '{\n  "provider": {\n    // keep\n  }\n}\n', true],
    ["one line with only a comment", "{ /* mine */ }", false],
    ["an empty object with spaces", "{  }\n", false],
    ["an empty object over two lines", "{\n}\n", false],
    ["an empty object with empty lines", "{\n\n\t\n}\n", false],
    ["an empty container with spaces", '{"provider":{  }}\n', true],
    ["an empty container with empty lines", '{\n  "a": 1,\n  "provider": {\n\n  }\n}\n', true],
    ["Windows line ends in an empty container", '{\r\n  "provider": {\r\n  }\r\n}\r\n', true],
    ["braces and slashes in strings", '{"a":"}//{","b":"/*"}', false],
  ])("adds and removes a member in %s without a trace", (_name, text, containerIsUsers) => {
    const added = add(text)!.text;
    expect((Bun.JSON5.parse(added) as { provider: unknown }).provider).toMatchObject({ opencodex: VALUE });
    expect(remove(added, containerIsUsers)).toEqual({ text, retained: [] });
  });

  test("replaces a value where it stands", () => {
    const text = '{\n  "provider": {\n    "opencodex": { "old": 1 }, // ours\n    "mine": 1\n  }\n}\n';
    const { text: replaced } = patchJsonMembers(text, [PATH], [{ path: PATH, value: { now: 2 } }], () => true)!;
    expect(replaced).toBe('{\n  "provider": {\n    "opencodex": {\n      "now": 2\n    }, // ours\n    "mine": 1\n  }\n}\n');
  });

  test("empty lines somebody added around our only member stay", () => {
    expect(remove('{\n  "provider": {\n\n    "opencodex": {}\n\n  }\n}\n', true)!.text).toBe('{\n  "provider": {\n\n  }\n}\n');
  });

  test("removes a member between others and leaves every comment", () => {
    const text = '{\n  "provider": {\n    "a": 1, // a\n    // above ours\n    "opencodex": {}, // behind ours\n    "b": 2 // b\n  }\n}\n';
    expect(remove(text, true)!.text).toBe('{\n  "provider": {\n    "a": 1, // a\n    // above ours\n    // behind ours\n    "b": 2 // b\n  }\n}\n');
    const last = '{\n  "provider": {\n    "a": 1, // a\n    "opencodex": {}\n  }\n}\n';
    expect(remove(last, true)!.text).toBe('{\n  "provider": {\n    "a": 1 // a\n  }\n}\n');
  });

  test("keeps a container we made when somebody left a comment in it", () => {
    const text = '{\n  "provider": {\n    // mine\n    "opencodex": {}\n  }\n}\n';
    expect(remove(text, false)).toEqual({ text: '{\n  "provider": {\n    // mine\n  }\n}\n', retained: [["provider"]] });
  });

  test("gives up on what it cannot tell apart", () => {
    expect(remove('{"provider":{"opencodex":{/* mine */}}}', true)).toBeNull();
    expect(remove('{"provider":{"opencodex":1,"opencodex":2}}', true)).toBeNull();
    expect(add('{"provider":{},"provider":{}}')).toBeNull();
    expect(add("[1]")).toBeNull();
    expect(add('{"a":1')).toBeNull();
  });

  test("random documents keep their meaning and every comment", () => {
    // A fixed sequence, so a failure can be repeated.
    let seed = 20261228;
    const next = (limit: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 65536) % limit; };
    const pick = <T>(items: readonly T[]): T => items[next(items.length)]!;
    const gap = () => pick(["", " ", "\n", "\n  ", " /* c */ ", " // c\n", "\n\n\t"]);
    const value = (depth: number): string => depth === 0 || next(3) === 0
      ? pick(["1", "-0.5e3", "'q\\'}'", '"//"', "null", "true", "Infinity", "0xF"])
      : next(2) === 0 ? `[${gap()}${value(depth - 1)}${gap()}${pick(["", ","])}${gap()}]` : object(depth - 1, []);
    const object = (depth: number, extra: string[]): string => {
      const members = [...Array.from({ length: next(4) }, (_, index) => `${pick(["k", "'k ", '"k'])}${index}`)
        .map(key => key.startsWith("'") ? `${key}'` : key.startsWith('"') ? `${key}"` : key)
        .map(key => `${key}${gap()}:${gap()}${value(depth)}`), ...extra];
      return `{${gap()}${members.join(`${gap()},${gap()}`)}${gap()}${members.length > 0 ? pick(["", ","]) : ""}${gap()}}`;
    };
    for (let round = 0; round < 3_000; round += 1) {
      const mine = round % 2 === 0;
      const text = `${gap()}${object(2, mine ? [`provider:${gap()}${object(1, ["mine: 1"])}`] : [])}${gap()}`;
      const parsed = Bun.JSON5.parse(text) as { provider?: object };
      const added = add(text);
      expect({ text, added: added && Bun.JSON5.parse(added.text) })
        .toEqual({ text, added: { ...parsed, provider: { ...parsed.provider, opencodex: VALUE } } });
      const removed = remove(added!.text, mine);
      expect({ text, back: removed && Bun.JSON5.parse(removed.text), comments: removed?.text.match(/\/[/*] c/g)?.length })
        .toEqual({ text, back: parsed, comments: text.match(/\/[/*] c/g)?.length });
    }
  });
});
