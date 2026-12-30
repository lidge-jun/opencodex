"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  clean,
  extractSection,
  validateIssue,
  isPlaceholderOnlyValue,
  stripMediaTokens,
  isMediaOnly,
  countWords,
  hasConcreteDetail,
  hasActionableReproductionDetail,
} = require("./issue-quality.cjs");

function featureBodyWithGoal(goal) {
  return [
    "### Area",
    "CLI",
    "### What are you trying to accomplish?",
    goal,
    "### What prevents this today?",
    "Port resets to 10100 after every ocx stop command.",
    "### What should OpenCodex do?",
    "Persist the last used port in config across restarts.",
    "### Example usage or interface",
    "ocx start --port 8080 && ocx stop && ocx start",
  ].join("\n");
}

function featureBodyWithExample(example) {
  return [
    "### What are you trying to accomplish?",
    "Route voice requests to a configured fallback provider when the primary quota is exhausted.",
    "### What prevents this today?",
    "Voice mode is hard-wired to the primary Codex quota and cannot switch providers.",
    "### What should OpenCodex do?",
    "Expose a setting to choose the fallback voice model and provider.",
    "### Example usage or interface",
    example,
  ].join("\n");
}

describe("validateIssue - feature", () => {
  it("keeps nested sub-headings and fenced heading text inside a section (#541)", () => {
    const body = [
      "### What are you trying to accomplish?",
      "Route Studio models through the user's WordPress.com account.",
      "### What prevents this today?",
      "The provider needs two wire formats and one shared OAuth identity.",
      "### What should OpenCodex do?",
      "Add a first-class provider with model-specific transport selection.",
      "### Example usage or interface",
      "#### CLI flow",
      "```bash",
      "# This heading-shaped shell comment must stay inside the fence",
      "ocx login wordpress-studio",
      "```",
      "#### Dashboard flow",
      "Providers -> WordPress Studio Code -> Log in",
      "### Alternatives or workarounds",
      "Use Studio directly.",
    ].join("\n");

    const example = extractSection(body, "Example usage or interface");
    assert.match(example, /^#### CLI flow/);
    assert.match(example, /# This heading-shaped shell comment/);
    assert.match(example, /#### Dashboard flow/);
    assert.doesNotMatch(example, /Alternatives or workarounds/);

    const result = validateIssue({ title: "Add WordPress Studio provider", body, labels: ["enhancement"] });
    assert.equal(result.kind, "feature");
    assert.equal(result.valid, true, `Expected valid but got reasons: ${result.reasons.join(", ")}`);
  });

  it("ignores markdown headings inside backtick and tilde fences when finding section boundaries (#541)", () => {
    for (const fence of ["```", "~~~~"]) {
      const body = [
        "### Example usage or interface",
        fence,
        "### pasted heading",
        "real example content",
        fence,
        "### Next sibling",
        "outside",
      ].join("\n");
      assert.equal(
        extractSection(body, "Example usage or interface"),
        [fence, "### pasted heading", "real example content", fence].join("\n"),
      );
    }
  });

  it("rejects issue #208-style duplicate content", () => {
    const repeated = "Add support for streaming responses in the proxy";
    const body = [
      "### What are you trying to accomplish?",
      repeated,
      "### What prevents this today?",
      repeated,
      "### What should OpenCodex do?",
      repeated,
      "### Example usage or interface",
      repeated,
    ].join("\n");
    const result = validateIssue({ title: repeated, body, labels: ["enhancement"] });
    assert.equal(result.kind, "feature");
    assert.equal(result.valid, false);
    assert.ok(result.reasons.length > 0);
  });

  it("rejects an image-only goal section that hides repeated prose (#1098)", () => {
    // Regression for #1098: an HTML <img> in the goal section made the goal
    // look non-empty, so the repeated identical sentences in the other three
    // sections were not caught as duplicates and the issue passed validation.
    const repeated =
      "It is hoped that the usage query will support time-based queries and statistics, as well as key-based queries and statistics";
    const img =
      '<img width="2474" height="1071" alt="Image" src="https://github.com/user-attachments/assets/17ea27a8-cec6-4591-aa09-a0ce36f1211f" />';
    const body = [
      "### Area",
      "CLI",
      "### What are you trying to accomplish?",
      img,
      "### What prevents this today?",
      repeated,
      "### What should OpenCodex do?",
      repeated,
      "### Example usage or interface",
      repeated,
    ].join("\n");
    const result = validateIssue({ title: repeated, body, labels: ["enhancement"] });
    assert.equal(result.kind, "feature");
    assert.equal(result.valid, false);
    assert.ok(
      result.reasons.some((r) => /missing or empty/i.test(r)),
      `Expected missing/empty reason, got: ${result.reasons.join("; ")}`,
    );
    assert.ok(
      result.reasons.some((r) => /same content/i.test(r)),
      `Expected duplicate-content reason, got: ${result.reasons.join("; ")}`,
    );
    assert.ok(
      result.reasons.some((r) => /repeat the issue title/i.test(r)),
      `Expected repeated-title reason, got: ${result.reasons.join("; ")}`,
    );
  });

  it("rejects a markdown-image-only goal section with repeated prose (#1098)", () => {
    const repeated =
      "It is hoped that the usage query will support time-based queries and statistics, as well as key-based queries and statistics";
    const mdImg = "![Image](https://github.com/user-attachments/assets/17ea27a8-cec6-4591-aa09-a0ce36f1211f)";
    const body = [
      "### What are you trying to accomplish?",
      mdImg,
      "### What prevents this today?",
      repeated,
      "### What should OpenCodex do?",
      repeated,
      "### Example usage or interface",
      repeated,
    ].join("\n");
    const result = validateIssue({ title: repeated, body, labels: ["enhancement"] });
    assert.equal(result.kind, "feature");
    assert.equal(result.valid, false);
    assert.ok(
      result.reasons.some((r) => /missing or empty/i.test(r)),
      `Expected missing/empty reason, got: ${result.reasons.join("; ")}`,
    );
  });

  it("rejects a markdown image with bracketed alt text in the goal (#1098)", () => {
    const repeated =
      "It is hoped that the usage query will support time-based queries and statistics, as well as key-based queries and statistics";
    // GitHub permits balanced brackets inside image alt text, e.g.
    // ![Image [screenshot]](url). The stripper must still treat it as
    // media-only so it cannot hide repeated prose.
    const mdImg = "![Image [screenshot]](https://example.com/x.png)";
    const body = [
      "### What are you trying to accomplish?",
      mdImg,
      "### What prevents this today?",
      repeated,
      "### What should OpenCodex do?",
      repeated,
      "### Example usage or interface",
      repeated,
    ].join("\n");
    const result = validateIssue({ title: repeated, body, labels: ["enhancement"] });
    assert.equal(result.kind, "feature");
    assert.equal(result.valid, false);
    assert.ok(
      result.reasons.some((r) => /missing or empty/i.test(r)),
      `Expected missing/empty reason, got: ${result.reasons.join("; ")}`,
    );
  });

  it("rejects a markdown image whose URL contains balanced parentheses (#1098)", () => {
    const repeated =
      "It is hoped that the usage query will support time-based queries and statistics, as well as key-based queries and statistics";
    // Markdown destinations may contain balanced parentheses, e.g.
    // ![diagram](https://example.com/image_(final).png). The stripper must
    // still treat it as media-only so it cannot hide repeated prose.
    const mdImg = "![diagram](https://example.com/image_(final).png)";
    const body = [
      "### What are you trying to accomplish?",
      mdImg,
      "### What prevents this today?",
      repeated,
      "### What should OpenCodex do?",
      repeated,
      "### Example usage or interface",
      repeated,
    ].join("\n");
    const result = validateIssue({ title: repeated, body, labels: ["enhancement"] });
    assert.equal(result.kind, "feature");
    assert.equal(result.valid, false);
    assert.ok(
      result.reasons.some((r) => /missing or empty/i.test(r)),
      `Expected missing/empty reason, got: ${result.reasons.join("; ")}`,
    );
  });

  it("preserves a goal section that mixes an image with real text", () => {
    const goal = [
      "![Screenshot](https://example.com/shot.png)",
      "Route voice requests to a configured fallback provider when the primary quota is exhausted.",
    ].join("\n");
    const result = validateIssue({
      title: "Voice fallback routing",
      body: featureBodyWithGoal(goal),
      labels: ["enhancement"],
    });
    assert.equal(result.kind, "feature");
    assert.equal(result.valid, true);
  });

  it("treats image/media-only sections as empty via isMediaOnly", () => {
    assert.equal(isMediaOnly('<img src="x.png" />'), true);
    assert.equal(isMediaOnly("![alt](https://example.com/x.png)"), true);
    assert.equal(isMediaOnly("![alt [with bracket]](https://example.com/x.png)"), true);
    assert.equal(isMediaOnly("![diagram](https://example.com/image_(final).png)"), true);
    assert.equal(isMediaOnly('![alt](https://example.com/image_(final).png "title")'), true);
    assert.equal(isMediaOnly("![bad](https://example.com/a)b.png)"), false);
    assert.equal(isMediaOnly("\\![escaped](url)"), false);
    // Reference-style images (Codex bot finding): inline ref + definition.
    assert.equal(isMediaOnly("![Image][shot]\n\n[shot]: https://example.com/x.png"), true);
    assert.equal(isMediaOnly("![Image][]\n\n[Image]: https://example.com/x.png"), true);
    assert.equal(isMediaOnly("![Image][shot]\n\n[shot]: https://example.com/x.png\ncaption"), false);
    // Fallback prose inside media blocks is preserved (Codex bot finding).
    assert.equal(
      isMediaOnly("<video controls>Route voice requests through the configured fallback provider when quota is exhausted.</video>"),
      false,
    );
    assert.equal(isMediaOnly('<audio src="a.mp3"></audio>'), true);
    assert.equal(isMediaOnly("<picture>Fallback image description</picture>"), false);
    // Indented code blocks render as literal code, not images (Codex bot finding).
    assert.equal(isMediaOnly("    ![provider status](https://example.com/status.png)"), false);
    assert.equal(isMediaOnly("\t![provider status](https://example.com/status.png)"), false);
    // HTML media inside indented code is also literal code (CodeRabbit finding).
    assert.equal(isMediaOnly('    <img src="x.png">'), false);
    assert.equal(isMediaOnly('    <video src="v.mp4"></video>'), false);
    assert.equal(isMediaOnly('\t<img src="x.png">'), false);
    // Reference labels with nested alt brackets (CodeRabbit finding).
    assert.equal(isMediaOnly("![Image [screenshot]][shot]\n\n[shot]: https://example.com/x.png"), true);
    assert.equal(
      isMediaOnly("![Image [screenshot]][shot]\n\n[shot]: https://example.com/x.png\ncaption"),
      false,
    );
    assert.equal(isMediaOnly('<picture><source srcset="x.webp"><img src="x.png"></picture>'), true);
    assert.equal(isMediaOnly('<video>No response</video>'), true);
    assert.equal(isMediaOnly('<audio> _No response_ </audio>'), true);
    assert.equal(isMediaOnly('<video><p><em>No response</em></p></video>'), true);
    assert.equal(clean('<video>No response</video>'), "");
    for (const caption of [
      "TBD",
      "N/A",
      "None",
      "설명 없음",
      "🎬",
      "demo.mp4",
      "https://example.com/demo.mp4",
    ]) {
      const media = `<video>${caption}</video>`;
      assert.equal(stripMediaTokens(media), media, `caption must survive: ${caption}`);
      assert.equal(isMediaOnly(media), false, `caption must be substantive: ${caption}`);
      assert.equal(clean(media), media, `caption must survive cleaning: ${caption}`);
    }
    assert.equal(
      isMediaOnly('<picture>\n    <source srcset="x.webp">\n    <img src="x.png">\n</picture>'),
      true,
    );
    assert.equal(
      isMediaOnly('<video>\n    <source src="clip.mp4">\n    Real fallback caption\n</video>'),
      false,
    );
    assert.equal(
      isMediaOnly([
        "<picture",
        '    data-kind="responsive"',
        ">",
        '    <source srcset="x.webp">',
        '    <img src="x.png">',
        "</picture>",
      ].join("\n")),
      true,
    );
    assert.equal(isMediaOnly('<video src="clip.mp4"></video>'), true);
    assert.equal(isMediaOnly('<img src="x.png" />\nCaption text'), false);
    assert.equal(isMediaOnly("Some real description."), false);
    assert.equal(stripMediaTokens('<img src="x.png" />').trim(), "");
    assert.equal(stripMediaTokens('![alt](url "title")').trim(), "");
    assert.equal(stripMediaTokens('before ![alt](url) after').replace(/\s+/g, " ").trim(), "before after");

    const fencedMediaExample = [
      "```html",
      "<video>No response</video>",
      "```",
    ].join("\n");
    assert.equal(stripMediaTokens(fencedMediaExample), fencedMediaExample);
    assert.equal(isMediaOnly(fencedMediaExample), false);

    const protectedAroundMedia = [
      "    ![before](url)",
      "<video>",
      '    <source src="clip.mp4">',
      "</video>",
      "    ![after](url)",
    ].join("\n");
    const strippedAroundMedia = stripMediaTokens(protectedAroundMedia);
    assert.ok(strippedAroundMedia.includes("    ![before](url)"));
    assert.ok(strippedAroundMedia.includes("    ![after](url)"));
    assert.equal(strippedAroundMedia.includes("<video>"), false);
    assert.equal(strippedAroundMedia.includes("<source"), false);
    assert.equal(strippedAroundMedia.includes("\u0000"), false);
  });

  it("accepts a concise but actionable feature", () => {
    const body = [
      "### Area",
      "CLI",
      "### What are you trying to accomplish?",
      "Pin the proxy port across restarts.",
      "### What prevents this today?",
      "Port resets to 10100 after ocx stop.",
      "### What should OpenCodex do?",
      "Remember the last used port in config.",
      "### Example usage or interface",
      "ocx start --port 8080 && ocx stop && ocx start  # still 8080",
    ].join("\n");
    const result = validateIssue({ title: "Persist port across restarts", body, labels: ["enhancement"] });
    assert.equal(result.kind, "feature");
    assert.equal(result.valid, true);
  });

  it("rejects issue #401-style low-effort feature with placeholder example", () => {
    const body = [
      "### Area",
      "Proxy and routing",
      "### What are you trying to accomplish?",
      "Quota for Chatgpt running out that can no longer use voice mode. Would like to change other model for that",
      "### What prevents this today?",
      "No usage without codex quota",
      "### What should OpenCodex do?",
      "Change another voice model",
      "### Example usage or interface",
      "NA",
    ].join("\n");
    const result = validateIssue({
      title: "Change voice chat to different model",
      body,
      labels: ["enhancement"],
    });
    assert.equal(result.kind, "feature");
    assert.equal(result.valid, false);
    assert.ok(result.reasons.some((r) => r.includes("placeholder")));
    assert.ok(result.reasons.some((r) => r.includes("expected behaviour")));
  });

  it("rejects feature reports with placeholder example variants", () => {
    const placeholders = [
      "NA",
      "N/A",
      "_N/A_",
      "NA.",
      "N/A.",
      "Not applicable",
      "Not applicable.",
      "Not available!",
    ];
    for (const example of placeholders) {
      const body = [
        "### What are you trying to accomplish?",
        "Route voice requests to a configured fallback provider when the primary quota is exhausted.",
        "### What prevents this today?",
        "Voice mode is hard-wired to the primary Codex quota and cannot switch providers.",
        "### What should OpenCodex do?",
        "Expose a setting to choose the fallback voice model and provider.",
        "### Example usage or interface",
        example,
      ].join("\n");
      const result = validateIssue({ title: "Voice fallback routing", body, labels: ["enhancement"] });
      assert.equal(result.valid, false, `Expected placeholder example "${example}" to be invalid`);
      assert.ok(
        result.reasons.some((r) => r.includes("placeholder")),
        `Expected placeholder reason for "${example}", got: ${result.reasons.join("; ")}`,
      );
      assert.ok(!result.reasons.some((r) => r.includes("example usage")));
    }
  });

  it("reports blank example usage as missing, not placeholder", () => {
    const body = [
      "### What are you trying to accomplish?",
      "Route voice requests to a configured fallback provider when the primary quota is exhausted.",
      "### What prevents this today?",
      "Voice mode is hard-wired to the primary Codex quota and cannot switch providers.",
      "### What should OpenCodex do?",
      "Expose a setting to choose the fallback voice model and provider.",
      "### Example usage or interface",
      "",
    ].join("\n");
    const result = validateIssue({ title: "Voice fallback routing", body, labels: ["enhancement"] });
    assert.equal(result.valid, false);
    assert.ok(result.reasons.some((r) => r.includes("example usage")));
    assert.ok(!result.reasons.some((r) => r.includes("placeholder")));
  });

  it("accepts a valid legacy feature request without blocker/example headings", () => {
    const body = [
      "### Problem to solve",
      "No way to set a custom timeout per provider in the proxy config.",
      "### Proposed solution",
      "Add a per-provider timeout field in the config JSON.",
    ].join("\n");
    const result = validateIssue({ title: "[Feature]: per-provider timeout", body, labels: ["enhancement"] });
    assert.equal(result.kind, "feature");
    assert.equal(result.valid, true, `Expected valid but got reasons: ${result.reasons.join(", ")}`);
  });

  it("accepts a detailed CJK submission", () => {
    const body = [
      "### Area",
      "Proxy and routing",
      "### What are you trying to accomplish?",
      "\u4ee3\u7406\u670d\u52a1\u5668\u9700\u8981\u652f\u6301\u591a\u4e2a\u4e0a\u6e38\u63d0\u4f9b\u5546\u7684\u81ea\u52a8\u6545\u969c\u8f6c\u79fb\uff0c\u5f53\u4e3b\u63d0\u4f9b\u5546\u8fd4\u56de\u9519\u8bef\u65f6\u81ea\u52a8\u5207\u6362\u5230\u5907\u7528\u63d0\u4f9b\u5546\u3002",
      "### What prevents this today?",
      "\u76ee\u524d\u4ee3\u7406\u4e0d\u652f\u6301\u6545\u969c\u8f6c\u79fb\uff0c\u9700\u8981\u624b\u52a8\u91cd\u542f\u5e76\u66f4\u6539\u914d\u7f6e\u3002",
      "### What should OpenCodex do?",
      "\u5f53\u4e3b\u63d0\u4f9b\u5546\u8fd4\u56de 5xx \u6216\u8d85\u65f6\u65f6\uff0c\u81ea\u52a8\u5c06\u8bf7\u6c42\u8f6c\u53d1\u5230\u914d\u7f6e\u7684\u5907\u7528\u63d0\u4f9b\u5546\u3002",
      "### Example usage or interface",
      "```json\n{\"routing\":{\"fallback_provider\":\"anthropic\"}}\n```",
    ].join("\n");
    const result = validateIssue({ title: "\u652f\u6301\u591a\u63d0\u4f9b\u5546\u6545\u969c\u8f6c\u79fb", body, labels: ["enhancement"] });
    assert.equal(result.kind, "feature");
    assert.equal(result.valid, true);
  });

  it("rejects terse goal sections that only contain a keyword, digit, or punctuation", () => {
    const terseGoals = ["API", "provider", "1", "/", "use CLI", "route 1"];
    for (const goal of terseGoals) {
      const result = validateIssue({
        title: "Improve feature request quality",
        body: featureBodyWithGoal(goal),
        labels: ["enhancement"],
      });
      assert.equal(result.kind, "feature");
      assert.equal(result.valid, false, `Expected terse goal "${goal}" to be invalid`);
      assert.ok(
        result.reasons.some((r) => r.includes("too vague") || /missing or empty/i.test(r)),
        `Expected too vague or empty reason for "${goal}", got: ${result.reasons.join(", ")}`,
      );
    }
  });

  it("rejects a single long non-CJK word as overly terse", () => {
    const terseGoals = [
      "провайдер",
      "маршрут",
      "πάροχος",
      "واجهة",
    ];
    for (const goal of terseGoals) {
      assert.equal(countWords(goal), 1, `Expected "${goal}" to count as one word`);
      const result = validateIssue({
        title: "Improve feature request quality",
        body: featureBodyWithGoal(goal),
        labels: ["enhancement"],
      });
      assert.equal(result.kind, "feature");
      assert.equal(result.valid, false, `Expected terse goal "${goal}" to be invalid`);
      assert.ok(
        result.reasons.some((r) => r.includes("too vague")),
        `Expected too vague reason for "${goal}", got: ${result.reasons.join(", ")}`,
      );
    }
  });

  it("counts mixed-script CJK text without inflating non-CJK letter length", () => {
    assert.equal(countWords("provider中"), 2);
    assert.equal(countWords("провайдер中"), 2);
    assert.equal(countWords("configuration中"), 2);
    assert.equal(countWords("中provider文"), 3);
  });

  it("rejects mixed-script CJK stubs that only inflate letter counts", () => {
    const terseGoals = ["provider中", "провайдер中", "configuration中"];
    for (const goal of terseGoals) {
      assert.ok(countWords(goal) < 8, `Expected "${goal}" to stay under 8 units`);
      const result = validateIssue({
        title: "Improve feature request quality",
        body: featureBodyWithGoal(goal),
        labels: ["enhancement"],
      });
      assert.equal(result.kind, "feature");
      assert.equal(result.valid, false, `Expected terse goal "${goal}" to be invalid`);
      assert.ok(
        result.reasons.some((r) => r.includes("too vague")),
        `Expected too vague reason for "${goal}", got: ${result.reasons.join(", ")}`,
      );
    }
  });

  it("accepts sufficiently detailed goal sections", () => {
    const detailedGoal =
      "Expose a dashboard setting to choose the fallback voice model and provider.";
    const detailedResult = validateIssue({
      title: "Voice fallback routing",
      body: featureBodyWithGoal(detailedGoal),
      labels: ["enhancement"],
    });
    assert.equal(detailedResult.kind, "feature");
    assert.equal(detailedResult.valid, true);
    assert.ok(countWords(detailedGoal) >= 8);
  });

  it("accepts a 6-7 word goal when it includes concrete technical detail", () => {
    const concreteGoal = "Route requests through the configured API provider.";
    assert.equal(countWords(concreteGoal), 7);
    assert.ok(countWords(concreteGoal) < 8);
    assert.ok(countWords(concreteGoal) >= 6);
    assert.equal(hasConcreteDetail(concreteGoal), true);

    const concreteResult = validateIssue({
      title: "Voice fallback routing",
      body: featureBodyWithGoal(concreteGoal),
      labels: ["enhancement"],
    });
    assert.equal(concreteResult.kind, "feature");
    assert.equal(concreteResult.valid, true);
  });

  it("rejects a 6-7 word goal that lacks concrete technical detail", () => {
    // Avoid keywords that count as concrete detail (api/provider/workflow/…).
    const vagueGoal = "Make this process easier for all users.";
    assert.equal(countWords(vagueGoal), 7);
    assert.equal(hasConcreteDetail(vagueGoal), false);

    const vagueResult = validateIssue({
      title: "Voice fallback routing",
      body: featureBodyWithGoal(vagueGoal),
      labels: ["enhancement"],
    });
    assert.equal(vagueResult.kind, "feature");
    assert.equal(vagueResult.valid, false);
    assert.ok(vagueResult.reasons.some((r) => r.includes("too vague")));
  });

  it("treats only commands, errors, paths, or exact actions as actionable reproduction detail", () => {
    assert.equal(hasActionableReproductionDetail("1. choose model deepseek\n2. send a message in codex plugin"), false);
    assert.equal(hasActionableReproductionDetail("I want to work with deepseek in VSCode, but it dont reply"), false);
    assert.equal(hasActionableReproductionDetail("1. ocx start --port 10100\n2. Send a request"), true);
    assert.equal(hasActionableReproductionDetail("Run ocx start and send any streaming request."), true);
    assert.equal(hasActionableReproductionDetail("ocx start on Raspberry Pi 4, send any streaming request."), true);
    assert.equal(hasActionableReproductionDetail("send a request"), false);
    assert.equal(hasActionableReproductionDetail("make a call"), false);
    assert.equal(hasActionableReproductionDetail("post a command"), false);
    assert.equal(hasActionableReproductionDetail("make an API call"), true);
    assert.equal(hasActionableReproductionDetail("send an HTTP request"), true);
    assert.equal(hasActionableReproductionDetail("send a request to /v1/responses"), true);
    assert.equal(hasActionableReproductionDetail("The proxy returns HTTP 502 after the first streaming chunk."), true);
    assert.equal(hasActionableReproductionDetail("Paste ~/.codex/config.toml, then restart the proxy."), true);
    assert.equal(hasActionableReproductionDetail("```\n\n```"), false);
    assert.equal(hasActionableReproductionDetail("~~~\n\n~~~"), false);
    assert.equal(hasActionableReproductionDetail("```\nSIGSEGV at 0x0000\n```"), true);
  });

  it("bounds long non-matching reproduction path tokens", () => {
    const startedAt = performance.now();
    assert.equal(hasActionableReproductionDetail(`${"a".repeat(60_000)}.unknown`), false);
    assert.ok(performance.now() - startedAt < 500, "actionable reproduction check took too long");
    assert.equal(hasActionableReproductionDetail("CONFIG.JSON"), true);
  });

  it("rejects fenced placeholder-only examples", () => {
    const fencedPlaceholders = [
      "```\nN/A\n```",
      "```text\nN/A\n```",
      "```json\nNot applicable.\n```",
      "~~~text\nN/A\n~~~",
    ];
    for (const example of fencedPlaceholders) {
      assert.equal(
        isPlaceholderOnlyValue(example),
        true,
        `Expected fenced placeholder to match: ${JSON.stringify(example)}`,
      );
      const result = validateIssue({
        title: "Voice fallback routing",
        body: featureBodyWithExample(example),
        labels: ["enhancement"],
      });
      assert.equal(result.valid, false, `Expected fenced placeholder to be invalid: ${JSON.stringify(example)}`);
      assert.ok(
        result.reasons.some((r) => r.includes("placeholder")),
        `Expected placeholder reason for ${JSON.stringify(example)}, got: ${result.reasons.join("; ")}`,
      );
    }
  });

  it("accepts real fenced examples that merely mention N/A", () => {
    const realExamples = [
      "```text\nThe API returns N/A when no provider is configured.\n```",
      '```json\n{"provider":"N/A","fallback":"anthropic"}\n```',
    ];
    for (const example of realExamples) {
      assert.equal(
        isPlaceholderOnlyValue(example),
        false,
        `Expected real example not to be placeholder-only: ${JSON.stringify(example)}`,
      );
      const result = validateIssue({
        title: "Voice fallback routing",
        body: featureBodyWithExample(example),
        labels: ["enhancement"],
      });
      assert.equal(
        result.valid,
        true,
        `Expected real fenced example to remain valid, got: ${result.reasons.join("; ")}`,
      );
    }
  });
});
