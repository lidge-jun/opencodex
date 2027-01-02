import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_PROMPT_AGGREGATE_WARN_BYTES,
  HubPromptFenceError,
  HubSkillPathError,
  assertNoSymlinkInChain,
  assertSafeSkillDirectoryTree,
  calculateClientSkillVisibility,
  computeSkillFilesSha256,
  computeSkillTreeSha256,
  decodeStrictUtf8,
  detectAgentsOverrideShadow,
  findPromptFences,
  hubSkillDirForHome,
  isPathInsideRoot,
  listCanonicalSkills,
  normalizeAndValidateSkillFiles,
  normalizeVisibilityClientId,
  observeProjectedSkill,
  parsePromptProvenance,
  parseSkillFrontmatter,
  projectPromptFile,
  projectSkillToTarget,
  readCanonicalSkill,
  reconcilePromptFences,
  removeCanonicalSkill,
  removeProjectedSkill,
  removePromptFence,
  serializePromptProvenance,
  upsertPromptFence,
  validateSkillItemId,
  validateSkillRelativePath,
  writeCanonicalSkill,
} from "../../src/index";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let tempDir = "";

beforeEach(() => {
  tempDir = realpathSync(mkdtempSync(join(tmpdir(), "ocx-hub-skills-prompts-")));
});

afterEach(() => {
  if (tempDir) removeTreeWithRetry(tempDir);
});

describe("hub skill storage and path hardening (P11-14 T8-T10)", () => {
  test("stores, reads, lists, hashes deterministically, parses frontmatter, and removes canonical skills", () => {
    const homeDir = join(tempDir, "ocx-home");
    const filesA = [
      { relativePath: "references/guide.md", content: "# Guide\nUse atomic writes.\n" },
      {
        relativePath: "SKILL.md",
        content: "---\nname: code-review\ndescription: \"Strict review checklist\"\n---\n# Code Review\nCheck invariants.\n",
      },
    ];
    const filesB = [...filesA].reverse();

    const expectedSha = computeSkillFilesSha256(filesA);
    expect(computeSkillFilesSha256(filesB)).toBe(expectedSha);

    const stored = writeCanonicalSkill(homeDir, "code-review", filesA);
    expect(stored.skillDir).toBe(hubSkillDirForHome("code-review", homeDir));
    expect(stored.treeSha256).toBe(expectedSha);
    expect(stored.fileCount).toBe(2);
    expect(stored.files).toEqual(["SKILL.md", "references/guide.md"]);
    expect(computeSkillTreeSha256(stored.skillDir)).toBe(expectedSha);

    const loaded = readCanonicalSkill(homeDir, "code-review");
    expect(loaded).not.toBeNull();
    expect(loaded!.treeSha256).toBe(expectedSha);
    expect(loaded!.entries.map(e => e.relativePath)).toEqual(["SKILL.md", "references/guide.md"]);

    const frontmatter = parseSkillFrontmatter(Buffer.from(loaded!.entries[0]!.bytes).toString("utf8"));
    expect(frontmatter.hasFrontmatter).toBe(true);
    expect(frontmatter.fields.name).toBe("code-review");
    expect(frontmatter.fields.description).toBe("Strict review checklist");
    expect(frontmatter.body).toBe("# Code Review\nCheck invariants.\n");

    writeCanonicalSkill(homeDir, "alpha-skill", [{ relativePath: "SKILL.md", content: "# Alpha\n" }]);
    expect(listCanonicalSkills(homeDir)).toEqual(["alpha-skill", "code-review"]);

    expect(removeCanonicalSkill(homeDir, "alpha-skill")).toBe(true);
    expect(removeCanonicalSkill(homeDir, "alpha-skill")).toBe(false);
    expect(listCanonicalSkills(homeDir)).toEqual(["code-review"]);
  });

  test("rejects traversal, escapes, ADS colons, control chars, case/Unicode collisions, and Windows reserved names", () => {
    for (const badPath of [
      "",
      "/etc/passwd",
      "\\windows\\system32",
      "../escape.md",
      "sub/../../escape.md",
      "./SKILL.md",
      "sub//SKILL.md",
      "sub/SKILL.md/",
      "C:evil.md",
      "C:\\evil.md",
      "notes:stream.txt",
      "bad<name>.md",
      "bad|name?.md",
      "bad*name.md",
      "bad\x00name.md",
      "bad\nname.md",
    ]) {
      expect(() => validateSkillRelativePath(badPath)).toThrow(HubSkillPathError);
    }
    expect(isPathInsideRoot("/workspace/root", "/workspace/root/..cache")).toBe(true);
    expect(isPathInsideRoot("/workspace/root", "/workspace/other")).toBe(false);

    for (const reserved of [
      "CON",
      "con",
      "PRN",
      "AUX",
      "NUL",
      "COM1",
      "com9",
      "LPT1",
      "LPT9",
      "CON.txt",
      "LPT1.tar.gz",
      "AUX .md",
      "trailing.",
      "trailing ",
    ]) {
      expect(() => validateSkillRelativePath(`sub/${reserved}`)).toThrow(HubSkillPathError);
      expect(() => validateSkillItemId(reserved)).toThrow(HubSkillPathError);
    }

    expect(() =>
      normalizeAndValidateSkillFiles([
        { relativePath: "README.md", content: "a" },
        { relativePath: "readme.md", content: "b" },
      ]),
    ).toThrow(HubSkillPathError);

    expect(() =>
      normalizeAndValidateSkillFiles([
        { relativePath: "Docs/a.md", content: "a" },
        { relativePath: "docs/b.md", content: "b" },
      ]),
    ).toThrow(HubSkillPathError);

    const nfc = "caf\u00e9.md";
    const nfd = "cafe\u0301.md";
    expect(() =>
      normalizeAndValidateSkillFiles([
        { relativePath: nfc, content: "nfc" },
        { relativePath: nfd, content: "nfd" },
      ]),
    ).toThrow(HubSkillPathError);

    expect(() =>
      normalizeAndValidateSkillFiles([
        { relativePath: "docs", content: "file" },
        { relativePath: "docs/guide.md", content: "nested" },
      ]),
    ).toThrow(HubSkillPathError);
  });

  test("rejects symlinks inside skill trees, symlinked targets, and symlinked ancestor directories", () => {
    const outsideDir = join(tempDir, "outside");
    const skillsRoot = join(tempDir, "client-skills");
    mkdirSync(outsideDir, { recursive: true });
    mkdirSync(skillsRoot, { recursive: true });
    writeFileSync(join(outsideDir, "secret.txt"), "top-secret\n");

    const skillDir = join(skillsRoot, "linked-inside");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, "SKILL.md"), "# Skill\n");
    symlinkSync(join(outsideDir, "secret.txt"), join(skillDir, "leak.txt"));
    expect(() => assertSafeSkillDirectoryTree(skillDir)).toThrow(HubSkillPathError);
    expect(() => computeSkillTreeSha256(skillDir)).toThrow(HubSkillPathError);

    const symlinkTarget = join(skillsRoot, "symlink-skill");
    symlinkSync(outsideDir, symlinkTarget);
    expect(() =>
      projectSkillToTarget({
        skillName: "symlink-skill",
        targetRootDir: skillsRoot,
        files: [{ relativePath: "SKILL.md", content: "# Safe\n" }],
      }),
    ).toThrow(HubSkillPathError);
    expect(() =>
      removeProjectedSkill({
        skillName: "symlink-skill",
        targetRootDir: skillsRoot,
        expectedWrittenSha256: "0".repeat(64),
      }),
    ).toThrow(HubSkillPathError);

    const symlinkParent = join(tempDir, "linked-parent");
    symlinkSync(outsideDir, symlinkParent);
    mkdirSync(join(outsideDir, "skills", "existing"), { recursive: true });
    writeFileSync(join(outsideDir, "skills", "existing", "SKILL.md"), "# Outside\n");
    mkdirSync(join(outsideDir, "sub"), { recursive: true });
    writeFileSync(join(outsideDir, "sub", "AGENTS.md"), "# Outside agents\n");

    expect(() =>
      projectSkillToTarget({
        skillName: "escape-via-ancestor",
        targetRootDir: join(symlinkParent, "nested", "skills"),
        files: [{ relativePath: "SKILL.md", content: "# No escape\n" }],
      }),
    ).toThrow(HubSkillPathError);
    expect(() =>
      projectSkillToTarget({
        skillName: "escape-existing",
        targetRootDir: join(symlinkParent, "skills"),
        files: [{ relativePath: "SKILL.md", content: "# No escape\n" }],
      }),
    ).toThrow(HubSkillPathError);
    expect(() => observeProjectedSkill(join(symlinkParent, "skills"), "existing")).toThrow(HubSkillPathError);
    expect(() =>
      removeProjectedSkill({
        skillName: "existing",
        targetRootDir: join(symlinkParent, "skills"),
        expectedWrittenSha256: computeSkillTreeSha256(join(outsideDir, "skills", "existing")),
      }),
    ).toThrow(HubSkillPathError);
    expect(existsSync(join(outsideDir, "skills", "existing", "SKILL.md"))).toBe(true);
    expect(() =>
      writeCanonicalSkill(join(symlinkParent, "new-ocx-home"), "escape-skill", [{ relativePath: "SKILL.md", content: "# No\n" }]),
    ).toThrow(HubSkillPathError);

    const poisonedHome = join(tempDir, "poisoned-home");
    mkdirSync(poisonedHome, { recursive: true });
    symlinkSync(outsideDir, join(poisonedHome, "hub"));
    expect(() => listCanonicalSkills(poisonedHome)).toThrow(HubSkillPathError);
    expect(() => readCanonicalSkill(poisonedHome, "existing")).toThrow(HubSkillPathError);
    expect(() => removeCanonicalSkill(poisonedHome, "existing")).toThrow(HubSkillPathError);
    expect(existsSync(join(outsideDir, "skills", "existing", "SKILL.md"))).toBe(true);

    expect(() => assertNoSymlinkInChain(skillsRoot, outsideDir)).toThrow(HubSkillPathError);
  });
});

describe("hub atomic skill projection and hash-checked cleanup (P11-14)", () => {
  test("atomically deploys, updates, rolls back on promotion failure, and guards foreign/drifted skills", () => {
    const homeDir = join(tempDir, "ocx-home");
    const targetRoot = join(tempDir, "claude-skills");
    const v1Files = [
      { relativePath: "SKILL.md", content: "---\nname: deploy-check\n---\n# v1\n" },
      { relativePath: "scripts/check.txt", content: "v1-script\n" },
    ];
    const v2Files = [
      { relativePath: "SKILL.md", content: "---\nname: deploy-check\n---\n# v2\n" },
      { relativePath: "scripts/check.txt", content: "v2-script\n" },
    ];

    writeCanonicalSkill(homeDir, "deploy-check", v1Files);

    const created = projectSkillToTarget({
      skillName: "deploy-check",
      targetRootDir: targetRoot,
      allowedRootDir: tempDir,
      canonicalSource: { homeDir, itemId: "deploy-check" },
    });
    expect(created.action).toBe("create");
    expect(created.state).toBe("applied");
    expect(created.changed).toBe(true);
    expect(created.writtenSha256).toBe(computeSkillFilesSha256(v1Files));
    expect(readdirSync(targetRoot)).toEqual(["deploy-check"]);

    const idempotent = projectSkillToTarget({
      skillName: "deploy-check",
      targetRootDir: targetRoot,
      expectedWrittenSha256: created.writtenSha256,
      files: v1Files,
    });
    expect(idempotent.action).toBe("noop");
    expect(idempotent.changed).toBe(false);

    expect(() =>
      projectSkillToTarget({
        skillName: "deploy-check",
        targetRootDir: targetRoot,
        expectedWrittenSha256: created.writtenSha256,
        files: v2Files,
        onBeforePromoteRename: () => {
          throw new Error("simulated-promote-failure");
        },
      }),
    ).toThrow("simulated-promote-failure");

    expect(readFileSync(join(created.targetDir, "SKILL.md"), "utf8")).toContain("# v1");
    expect(readdirSync(targetRoot)).toEqual(["deploy-check"]);

    const updated = projectSkillToTarget({
      skillName: "deploy-check",
      targetRootDir: targetRoot,
      expectedWrittenSha256: created.writtenSha256,
      files: v2Files,
    });
    expect(updated.action).toBe("update");
    expect(updated.state).toBe("applied");
    expect(updated.writtenSha256).toBe(computeSkillFilesSha256(v2Files));
    expect(readFileSync(join(updated.targetDir, "SKILL.md"), "utf8")).toContain("# v2");

    const foreignAttempt = projectSkillToTarget({
      skillName: "deploy-check",
      targetRootDir: targetRoot,
      expectedWrittenSha256: null,
      files: v1Files,
    });
    expect(foreignAttempt.state).toBe("foreign");
    expect(foreignAttempt.action).toBe("noop");
    expect(readFileSync(join(updated.targetDir, "SKILL.md"), "utf8")).toContain("# v2");

    writeFileSync(join(updated.targetDir, "SKILL.md"), "# User hand-edited!\n");
    const driftedDisable = removeProjectedSkill({
      skillName: "deploy-check",
      targetRootDir: targetRoot,
      expectedWrittenSha256: updated.writtenSha256,
    });
    expect(driftedDisable.state).toBe("drifted");
    expect(driftedDisable.action).toBe("preserve");
    expect(driftedDisable.removed).toBe(false);
    expect(existsSync(updated.targetDir)).toBe(true);
    expect(readFileSync(join(updated.targetDir, "SKILL.md"), "utf8")).toBe("# User hand-edited!\n");

    const driftedUpdate = projectSkillToTarget({
      skillName: "deploy-check",
      targetRootDir: targetRoot,
      expectedWrittenSha256: updated.writtenSha256,
      files: v1Files,
    });
    expect(driftedUpdate.state).toBe("drifted");
    expect(driftedUpdate.action).toBe("preserve");
    expect(readFileSync(join(updated.targetDir, "SKILL.md"), "utf8")).toBe("# User hand-edited!\n");

    const observedEdited = observeProjectedSkill(targetRoot, "deploy-check");
    expect(observedEdited.exists).toBe(true);
    const cleanDisable = removeProjectedSkill({
      skillName: "deploy-check",
      targetRootDir: targetRoot,
      expectedWrittenSha256: observedEdited.observedSha256,
    });
    expect(cleanDisable.action).toBe("remove");
    expect(cleanDisable.state).toBe("absent");
    expect(cleanDisable.removed).toBe(true);
    expect(existsSync(updated.targetDir)).toBe(false);
    expect(readdirSync(targetRoot)).toEqual([]);

    // Create-race: foreign dir appearing after staging must be preserved and staging cleaned up.
    const racedForeign = projectSkillToTarget({
      skillName: "raced-create",
      targetRootDir: targetRoot,
      files: v1Files,
      onAfterStage: (_stageDir, targetDir) => {
        mkdirSync(targetDir, { recursive: true });
        writeFileSync(join(targetDir, "SKILL.md"), "# User foreign raced\n");
      },
    });
    expect(racedForeign.state).toBe("foreign");
    expect(racedForeign.action).toBe("noop");
    expect(readFileSync(join(targetRoot, "raced-create", "SKILL.md"), "utf8")).toBe("# User foreign raced\n");
    expect(readdirSync(targetRoot)).toEqual(["raced-create"]);

    // Update-race & remove-race: concurrent user edit after initial check triggers rollback & drift preservation.
    const deployed = projectSkillToTarget({ skillName: "raced-edit", targetRootDir: targetRoot, files: v1Files });
    const racedUpdate = projectSkillToTarget({
      skillName: "raced-edit",
      targetRootDir: targetRoot,
      expectedWrittenSha256: deployed.writtenSha256,
      files: v2Files,
      onAfterStage: (_stageDir, targetDir) => {
        writeFileSync(join(targetDir, "SKILL.md"), "# Concurrent edit before update\n");
      },
    });
    expect(racedUpdate.state).toBe("drifted");
    expect(racedUpdate.action).toBe("preserve");
    expect(readFileSync(join(deployed.targetDir, "SKILL.md"), "utf8")).toBe("# Concurrent edit before update\n");
    expect(readdirSync(targetRoot).filter(n => n.startsWith(".ocx-"))).toEqual([]);

    const freshForDelete = projectSkillToTarget({ skillName: "raced-del", targetRootDir: targetRoot, files: v1Files });
    const racedDelete = removeProjectedSkill({
      skillName: "raced-del",
      targetRootDir: targetRoot,
      expectedWrittenSha256: freshForDelete.writtenSha256,
      onBeforeTrashRename: targetDir => {
        writeFileSync(join(targetDir, "SKILL.md"), "# Concurrent edit before delete\n");
      },
    });
    expect(racedDelete.state).toBe("drifted");
    expect(racedDelete.removed).toBe(false);
    expect(readFileSync(join(freshForDelete.targetDir, "SKILL.md"), "utf8")).toBe("# Concurrent edit before delete\n");
    expect(readdirSync(targetRoot).filter(n => n.startsWith(".ocx-"))).toEqual([]);
  });
});

describe("hub client skill visibility calculator (P11-14)", () => {
  test("computes precedence, shadowing, cross-client bleed, case collisions, and symlink rejections", () => {
    const projectDir = join(tempDir, "repo");
    const userHome = join(tempDir, "home");

    projectSkillToTarget({
      skillName: "review",
      targetRootDir: join(projectDir, ".cursor", "skills"),
      files: [{ relativePath: "SKILL.md", content: "---\nname: review\ndescription: Cursor project review\n---\n" }],
    });
    projectSkillToTarget({
      skillName: "review",
      targetRootDir: join(projectDir, ".agents", "skills"),
      files: [{ relativePath: "SKILL.md", content: "---\nname: review\ndescription: Shared project review\n---\n" }],
    });
    projectSkillToTarget({
      skillName: "review",
      targetRootDir: join(userHome, ".codex", "skills"),
      files: [{ relativePath: "SKILL.md", content: "---\nname: review\ndescription: User codex review\n---\n" }],
    });
    projectSkillToTarget({
      skillName: "Review",
      targetRootDir: join(projectDir, ".claude", "skills"),
      files: [{ relativePath: "SKILL.md", content: "---\nname: Review\ndescription: Case variant\n---\n" }],
    });

    const rogueTarget = join(tempDir, "rogue");
    mkdirSync(join(rogueTarget, "skills", "leaked"), { recursive: true });
    writeFileSync(join(rogueTarget, "skills", "leaked", "SKILL.md"), "---\nname: leaked\n---\n");
    symlinkSync(rogueTarget, join(projectDir, ".claude", "skills", "symlinked-skill"));

    const symlinkMdDir = join(projectDir, ".claude", "skills", "linked-entrypoint");
    mkdirSync(symlinkMdDir, { recursive: true });
    symlinkSync(join(rogueTarget, "skills", "leaked", "SKILL.md"), join(symlinkMdDir, "SKILL.md"));

    // Symlinked intermediate root (.grok -> rogueTarget) must not traverse outside projectDir.
    symlinkSync(rogueTarget, join(projectDir, ".grok"));

    expect(normalizeVisibilityClientId("claude-code")).toBe("claude");

    const report = calculateClientSkillVisibility({
      projectDir,
      userHomeDir: userHome,
      clients: ["claude-code", "codex", "cursor", "gemini-cli", "grok"],
    });

    const cursorSummary = report.clients.cursor;
    expect(cursorSummary.visibleSkills.map(s => `${s.skillName}@${s.rootDir}`)).toEqual([
      `review@${join(projectDir, ".cursor", "skills")}`,
    ]);
    expect(cursorSummary.shadowedSkills).toHaveLength(1);
    expect(cursorSummary.shadowedSkills[0]!.rootDir).toBe(join(projectDir, ".agents", "skills"));
    expect(cursorSummary.shadowedSkills[0]!.shadowedBy?.rootDir).toBe(join(projectDir, ".cursor", "skills"));
    expect(cursorSummary.shadowedSkills[0]!.crossClientBleed).toEqual(["codex", "gemini-cli"]);
    expect(cursorSummary.collisionSkills).toHaveLength(1);
    expect(cursorSummary.collisionSkills[0]!.skillName).toBe("Review");

    const codexSummary = report.clients.codex;
    expect(codexSummary.visibleSkills).toHaveLength(1);
    expect(codexSummary.visibleSkills[0]!.rootDir).toBe(join(projectDir, ".agents", "skills"));
    expect(codexSummary.visibleSkills[0]!.crossClientBleed).toEqual(["cursor", "gemini-cli"]);
    expect(codexSummary.shadowedSkills).toHaveLength(1);
    expect(codexSummary.shadowedSkills[0]!.rootDir).toBe(join(userHome, ".codex", "skills"));

    const claudeSummary = report.clients.claude;
    expect(claudeSummary.visibleSkills.map(s => s.skillName)).toEqual(["Review"]);
    expect(claudeSummary.skills.find(s => s.skillName === "symlinked-skill")?.status).toBe("rejected-symlink");
    expect(claudeSummary.skills.find(s => s.skillName === "linked-entrypoint")?.status).toBe("rejected-symlink");
    expect(report.clients.grok.visibleSkills).toEqual([]);
  });
});

describe("hub managed prompt fences (P11-15 T11-T12)", () => {
  test("T11: refuses non-UTF-8 files without modifying a single byte and rejects unpaired surrogates/markers", () => {
    const cases: Array<[string, Uint8Array]> = [
      ["latin1-e-acute", Uint8Array.from([0x23, 0x20, 0x63, 0x61, 0x66, 0xe9, 0x0a])],
      ["truncated-multibyte", Uint8Array.from([0x23, 0x20, 0xc3])],
      ["overlong-slash", Uint8Array.from([0xc0, 0xaf, 0x0a])],
      ["utf8-encoded-surrogate", Uint8Array.from([0xed, 0xa0, 0x80, 0x0a])],
      ["binary-invalid-ff-fe", Uint8Array.from([0xff, 0xfe, 0x41, 0x00])],
    ];

    for (const [label, rawBytes] of cases) {
      expect(() => decodeStrictUtf8(rawBytes)).toThrow(HubPromptFenceError);
      const filePath = join(tempDir, `${label}.md`);
      writeFileSync(filePath, rawBytes);
      let caught: unknown;
      try {
        projectPromptFile({
          targetPath: filePath,
          entries: [{ id: "rule-1", content: "Never break UTF-8." }],
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(HubPromptFenceError);
      expect((caught as HubPromptFenceError).code).toBe("INVALID_UTF8");
      expect(Buffer.compare(readFileSync(filePath), Buffer.from(rawBytes))).toBe(0);
    }

    expect(() => upsertPromptFence("# ok\n", "bad", "lone \ud800 surrogate")).toThrow(HubPromptFenceError);
    expect(() =>
      upsertPromptFence("# ok\n", "bad", "inject\n<!-- opencodex:end -->\nsneaky"),
    ).toThrow(HubPromptFenceError);

    // Symlinked prompt target or intermediate ancestor must always throw HubPromptFenceError (even with allowedRootDir).
    const outsideDir = join(tempDir, "prompt-outside");
    mkdirSync(join(outsideDir, "sub"), { recursive: true });
    const outsideAgents = join(outsideDir, "sub", "AGENTS.md");
    writeFileSync(outsideAgents, "# Outside\n");
    const linkedParent = join(tempDir, "prompt-linked-parent");
    symlinkSync(outsideDir, linkedParent);
    const symlinkFile = join(tempDir, "symlink-agents.md");
    symlinkSync(outsideAgents, symlinkFile);

    for (const [targetPath, allowedRootDir] of [
      [join(linkedParent, "sub", "AGENTS.md"), undefined],
      [symlinkFile, tempDir],
    ] as const) {
      let caught: unknown;
      try {
        projectPromptFile({ targetPath, allowedRootDir, entries: [{ id: "r1", content: "hi" }] });
      } catch (err) { caught = err; }
      expect(caught).toBeInstanceOf(HubPromptFenceError);
      expect((caught as HubPromptFenceError).code).toBe("SYMLINK_REJECTED");
    }
    expect(readFileSync(outsideAgents, "utf8")).toBe("# Outside\n");
  });

  test("T12: guarantees exact 0-byte diff on ON->OFF round-trip across LF, no-EOF-newline, CRLF, BOM, empty, and new files", () => {
    const fileCases: Array<[string, Buffer]> = [
      ["lf-with-eol.md", Buffer.from("# Team Rules\nBe concise.\n", "utf8")],
      ["lf-no-eol.md", Buffer.from("# Team Rules\nNo trailing newline", "utf8")],
      ["crlf-with-eol.md", Buffer.from("# Win Rules\r\nLine 2\r\n", "utf8")],
      ["crlf-no-eol.md", Buffer.from("# Win Rules\r\nNo trailing CRLF", "utf8")],
      ["bom-no-eol.md", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("# BOM header\nBody", "utf8")])],
      ["bom-only.md", Buffer.from([0xef, 0xbb, 0xbf])],
      ["empty-preexisting.md", Buffer.alloc(0)],
    ];

    for (const [filename, originalBytes] of fileCases) {
      const filePath = join(tempDir, filename);
      writeFileSync(filePath, originalBytes);
      if (process.platform !== "win32") chmodSync(filePath, 0o644);

      const on1 = projectPromptFile({
        targetPath: filePath,
        entries: [{ id: "alpha", content: "Rule alpha\nLine 2" }],
      });
      expect(on1.changed).toBe(true);
      expect(on1.activeIds).toEqual(["alpha"]);

      const roundTrippedProv = parsePromptProvenance(serializePromptProvenance(on1.provenance));
      expect(roundTrippedProv).toEqual(on1.provenance);

      const on2 = projectPromptFile({
        targetPath: filePath,
        provenance: roundTrippedProv,
        entries: [
          { id: "alpha", content: "Rule alpha\nLine 2" },
          { id: "beta", content: "Rule beta" },
        ],
      });
      expect(on2.activeIds).toEqual(["alpha", "beta"]);

      const offAlpha = projectPromptFile({
        targetPath: filePath,
        provenance: on2.provenance,
        entries: [{ id: "beta", content: "Rule beta" }],
        removeIds: ["alpha"],
      });
      expect(offAlpha.activeIds).toEqual(["beta"]);

      const offAll = projectPromptFile({
        targetPath: filePath,
        provenance: offAlpha.provenance,
        entries: [],
        removeUnlisted: true,
      });
      expect(offAll.activeIds).toEqual([]);
      expect(offAll.deleted).toBe(false);
      expect(Buffer.compare(readFileSync(filePath), originalBytes)).toBe(0);
      if (process.platform !== "win32") {
        expect(statSync(filePath).mode & 0o777).toBe(0o644);
      }
    }

    const brandNewPath = join(tempDir, "brand-new", "CLAUDE.md");
    const createdOn = projectPromptFile({
      targetPath: brandNewPath,
      allowedRootDir: tempDir,
      entries: [{ id: "solo", content: "Created by ocx." }],
    });
    expect(createdOn.changed).toBe(true);
    expect(existsSync(brandNewPath)).toBe(true);

    const createdOff = projectPromptFile({
      targetPath: brandNewPath,
      allowedRootDir: tempDir,
      provenance: createdOn.provenance,
      entries: [],
      removeUnlisted: true,
    });
    expect(createdOff.deleted).toBe(true);
    expect(existsSync(brandNewPath)).toBe(false);
  });

  test("enforces deterministic ordering, reordering, malformed-fence refusal, and aggregate size warning threshold", () => {
    const initial = "# User Header\nKeep verbatim.\n\n# User Footer\n";
    const inserted = reconcilePromptFences(
      initial,
      [
        { id: "zeta", order: 20, content: "Zeta last" },
        { id: "beta", order: 10, content: "Beta tie-2" },
        { id: "alpha", order: 10, content: "Alpha tie-1" },
      ],
      { reorder: true },
    );
    expect(inserted.orderedIds).toEqual(["alpha", "beta", "zeta"]);
    expect(inserted.activeIds).toEqual(["alpha", "beta", "zeta"]);
    expect(inserted.warnings).toEqual([]);

    const reordered = reconcilePromptFences(
      inserted.text,
      [
        { id: "zeta", order: 1, content: "Zeta promoted" },
        { id: "alpha", order: 2, content: "Alpha second" },
        { id: "beta", order: 3, content: "Beta third" },
      ],
      { reorder: true, provenance: inserted.provenance },
    );
    expect(reordered.activeIds).toEqual(["zeta", "alpha", "beta"]);
    expect(reordered.text.indexOf("prompt=zeta")).toBeLessThan(reordered.text.indexOf("prompt=alpha"));
    expect(reordered.text.indexOf("prompt=alpha")).toBeLessThan(reordered.text.indexOf("prompt=beta"));
    expect(reordered.text).toContain("# User Header\nKeep verbatim.\n\n# User Footer\n");

    const cleaned = reconcilePromptFences(reordered.text, [], {
      removeUnlisted: true,
      reorder: true,
      provenance: reordered.provenance,
    });
    expect(cleaned.text).toBe(initial);

    const largeBody = "x".repeat(DEFAULT_PROMPT_AGGREGATE_WARN_BYTES + 128);
    const largeRes = reconcilePromptFences("# small\n", [{ id: "big", content: largeBody }]);
    expect(largeRes.warnings).toHaveLength(1);
    expect(largeRes.warnings[0]!.code).toBe("AGGREGATE_SIZE_WARNING");
    expect(largeRes.warnings[0]!.totalBytes).toBeGreaterThan(DEFAULT_PROMPT_AGGREGATE_WARN_BYTES);

    expect(() => findPromptFences("<!-- opencodex:begin prompt=a -->\nunclosed\n")).toThrow(HubPromptFenceError);
    expect(() => findPromptFences("<!-- opencodex:end -->\n")).toThrow(HubPromptFenceError);
    expect(() =>
      findPromptFences("<!-- opencodex:begin prompt=a -->\n<!-- opencodex:begin prompt=b -->\n<!-- opencodex:end -->\n"),
    ).toThrow(HubPromptFenceError);
    expect(() =>
      removePromptFence(
        "<!-- opencodex:begin prompt=dup -->\n1\n<!-- opencodex:end -->\n<!-- opencodex:begin prompt=dup -->\n2\n<!-- opencodex:end -->\n",
        "dup",
      ),
    ).toThrow(HubPromptFenceError);
  });

  test("detects AGENTS.override.md in same directory and ancestor directories and marks affected entries shadowed", () => {
    const repoRoot = join(tempDir, "workspace");
    const subDir = join(repoRoot, "packages", "core");
    mkdirSync(join(repoRoot, ".git"), { recursive: true });
    mkdirSync(subDir, { recursive: true });

    const subAgentsPath = join(subDir, "AGENTS.md");
    const originalContent = "# Subproject Agents\n";
    writeFileSync(subAgentsPath, originalContent);

    // A directory named AGENTS.override.md must NOT trigger shadowing.
    mkdirSync(join(subDir, "AGENTS.override.md"));
    const dirNotShadow = detectAgentsOverrideShadow(subAgentsPath, { projectRoot: repoRoot });
    expect(dirNotShadow.shadowed).toBe(false);

    // Ancestor AGENTS.override.md inside repoRoot shadows nested AGENTS.md.
    const ancestorOverride = join(repoRoot, "AGENTS.override.md");
    writeFileSync(ancestorOverride, "# Repo override\n");
    const ancestorShadow = detectAgentsOverrideShadow(subAgentsPath, { projectRoot: repoRoot });
    expect(ancestorShadow.shadowed).toBe(true);
    expect(ancestorShadow.shadowedByPath).toBe(ancestorOverride);
    expect(ancestorShadow.scope).toBe("ancestor");

    const shadowedProject = projectPromptFile({
      targetPath: subAgentsPath,
      entries: [{ id: "global-rule", content: "Do not clobber shadowed file." }],
      shadowOptions: { projectRoot: repoRoot },
    });
    expect(shadowedProject.shadowed).toBe(true);
    expect(shadowedProject.shadowedByPath).toBe(ancestorOverride);
    expect(shadowedProject.shadowScope).toBe("ancestor");
    expect(shadowedProject.changed).toBe(false);
    expect(shadowedProject.entries).toEqual([
      {
        id: "global-rule",
        enabled: true,
        order: 0,
        state: "shadowed",
        shadowedByPath: ancestorOverride,
        shadowScope: "ancestor",
      },
    ]);
    expect(readFileSync(subAgentsPath, "utf8")).toBe(originalContent);

    // Same-dir override takes precedence over ancestor override.
    const siblingDir = join(repoRoot, "packages", "app");
    mkdirSync(siblingDir, { recursive: true });
    const appAgents = join(siblingDir, "AGENTS.md");
    const sameDirOverride = join(siblingDir, "AGENTS.override.md");
    writeFileSync(appAgents, "# App\n");
    writeFileSync(sameDirOverride, "# Local override\n");

    const sameDirShadow = detectAgentsOverrideShadow(appAgents, { projectRoot: repoRoot });
    expect(sameDirShadow.shadowed).toBe(true);
    expect(sameDirShadow.shadowedByPath).toBe(sameDirOverride);
    expect(sameDirShadow.scope).toBe("same-dir");

    // Partial disable under AGENTS.override.md removes disabled fence while keeping active fence shadowed.
    const partialAgents = join(siblingDir, "AGENTS.md");
    const seeded = projectPromptFile({
      targetPath: partialAgents,
      writeWhenShadowed: true,
      entries: [
        { id: "a", content: "Rule A" },
        { id: "b", content: "Rule B" },
      ],
      shadowOptions: { projectRoot: repoRoot },
    });
    expect(seeded.activeIds).toEqual(["a", "b"]);

    const partialDisable = projectPromptFile({
      targetPath: partialAgents,
      provenance: seeded.provenance,
      entries: [
        { id: "a", enabled: false, content: "Rule A" },
        { id: "b", enabled: true, content: "Rule B" },
      ],
      shadowOptions: { projectRoot: repoRoot },
    });
    expect(partialDisable.changed).toBe(true);
    expect(partialDisable.activeIds).toEqual(["b"]);
    expect(partialDisable.entries).toEqual([
      { id: "a", enabled: false, order: 0, state: "absent", shadowedByPath: sameDirOverride, shadowScope: "same-dir" },
      { id: "b", enabled: true, order: 0, state: "shadowed", shadowedByPath: sameDirOverride, shadowScope: "same-dir" },
    ]);

    // Non-ancestor stopDir must not disable .git boundary and walk outside repoRoot.
    const unrelatedStop = join(tempDir, "unrelated");
    mkdirSync(unrelatedStop, { recursive: true });
    writeFileSync(join(tempDir, "AGENTS.override.md"), "# Above git root\n");
    const bounded = detectAgentsOverrideShadow(subAgentsPath, { stopDir: unrelatedStop });
    expect(bounded.shadowedByPath).toBe(ancestorOverride);

    // Non-AGENTS.md files (e.g. CLAUDE.md) are not shadowed by AGENTS.override.md.
    const claudeMd = join(siblingDir, "CLAUDE.md");
    expect(detectAgentsOverrideShadow(claudeMd, { projectRoot: repoRoot }).shadowed).toBe(false);
  });
});
