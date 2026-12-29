/** Source ownership in structure/ is per directory (scripts/structure-ssot.ts `documentedArea`). */
import { expect, test } from "bun:test";
import { documentedArea, readManifest, renderIndex, type Manifest } from "../../scripts/structure-ssot";
import { repoRoot } from "../helpers/repo-root";

function manifest(): Manifest {
  const loaded = readManifest(repoRoot());
  if ("error" in loaded) throw new Error(loaded.error);
  return loaded.manifest;
}

test("a file inside a directory stands for that directory, and top-level modules for themselves", () => {
  expect(documentedArea("src/server/")).toBe("src/server/");
  expect(documentedArea("src/server/responses/core.ts")).toBe("src/server/responses/");
  expect(documentedArea("src/router.ts")).toBe("src/router.ts");
  expect(documentedArea("package.json")).toBe("package.json");
});

test("listing a file or its directory gives the same index", () => {
  const base = manifest();
  const withDocuments = (documents: string[]): Manifest => ({ ...base, docs: [{ ...base.docs[0]!, documents }] });
  expect(renderIndex(withDocuments(["src/lib/errors.ts", "src/lib/gone.ts"]))).toBe(renderIndex(withDocuments(["src/lib/"])));
});
