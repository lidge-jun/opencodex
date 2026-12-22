import { describe, expect, test } from "bun:test";
import { firstLoadTimePathTo } from "../helpers/import-graph";

describe("model feed downloader boundary", () => {
  test("request entrypoints cannot reach the downloader", () => {
    for (const entry of ["src/router.ts", "src/server/lifecycle.ts", "src/server/responses/core.ts"]) {
      expect(firstLoadTimePathTo(entry, path => path.endsWith("/src/model-feed/refresh.ts"))).toBeNull();
    }
  });
});
