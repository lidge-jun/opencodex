//! Integration tests for `client_project` (`mcp`, `frontmatter`, `fence`),
//! `client_link` (`ocx://v1/import`), and their versioned WASM JSON ABI ops.

use std::collections::BTreeMap;

use ocx_core_wasm::abi::{ABI_VERSION, dispatch_json};
use ocx_core_wasm::client_link::{
    DEEP_LINK_PREFIX, ImportItem, LinkErrorCode, MAX_DECODED_BYTES, parse_import_link,
};
use ocx_core_wasm::client_patch::missing_line_end_fingerprint;
use ocx_core_wasm::client_project::{
    CanonicalMcpServer, McpClientId, McpConfigFormat, McpTransport, ProjectErrorCode,
    SkillEntryKind, SkillPathEntry, parse_canonical_mcp_server, parse_client_mcp_entry,
    parse_skill_frontmatter, project_mcp_server, remove_prompt_fence, upsert_prompt_fence,
    validate_relative_path, validate_skill_paths,
};
use serde_json::{Value, json};

fn call_abi(op: &str, payload: Value) -> Value {
    let raw = dispatch_json(&json!({ "op": op, "payload": payload }).to_string());
    serde_json::from_str(&raw).unwrap()
}

fn b64url_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let triple = ((chunk[0] as u32) << 16)
            | ((*chunk.get(1).unwrap_or(&0) as u32) << 8)
            | (*chunk.get(2).unwrap_or(&0) as u32);
        out.push(TABLE[((triple >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((triple >> 6) & 0x3f) as usize] as char);
        }
        if chunk.len() > 2 {
            out.push(TABLE[(triple & 0x3f) as usize] as char);
        }
    }
    out
}

fn link_from_json(value: &Value) -> String {
    format!(
        "{DEEP_LINK_PREFIX}data={}",
        b64url_encode(value.to_string().as_bytes())
    )
}

fn sample_stdio(cwd: Option<&str>) -> CanonicalMcpServer {
    CanonicalMcpServer {
        transport: McpTransport::Stdio,
        command: Some("npx".to_string()),
        args: vec!["-y".to_string(), "@acme/mcp-server".to_string()],
        env: BTreeMap::from([("API_MODE".to_string(), "sandbox".to_string())]),
        cwd: cwd.map(str::to_string),
        url: None,
        headers: BTreeMap::new(),
        enabled: None,
    }
}

fn sample_remote(transport: McpTransport) -> CanonicalMcpServer {
    CanonicalMcpServer {
        transport,
        command: None,
        args: Vec::new(),
        env: BTreeMap::new(),
        cwd: None,
        url: Some("https://mcp.example.com/v1".to_string()),
        headers: BTreeMap::from([("X-Workspace".to_string(), "demo".to_string())]),
        enabled: None,
    }
}

fn entry(path: &str, kind: SkillEntryKind) -> SkillPathEntry {
    SkillPathEntry {
        path: path.to_string(),
        kind,
    }
}

#[test]
fn mcp_projection_covers_all_eight_clients_and_round_trips() {
    let stdio = sample_stdio(None);
    let http = sample_remote(McpTransport::Http);
    let sse = sample_remote(McpTransport::Sse);

    let claude_stdio = project_mcp_server(McpClientId::Claude, "srv", &stdio).unwrap();
    assert_eq!(claude_stdio.format, McpConfigFormat::Json);
    assert_eq!(claude_stdio.target_path, vec!["mcpServers", "srv"]);
    assert_eq!(claude_stdio.entry["type"], json!("stdio"));
    assert_eq!(
        parse_client_mcp_entry(McpClientId::Claude, &claude_stdio.entry).unwrap(),
        stdio
    );

    let claude_http = project_mcp_server(McpClientId::Claude, "srv", &http).unwrap();
    assert_eq!(claude_http.entry["type"], json!("http"));
    assert_eq!(
        parse_client_mcp_entry(McpClientId::Claude, &claude_http.entry).unwrap(),
        http
    );

    let claude_sse = project_mcp_server(McpClientId::Claude, "srv", &sse).unwrap();
    assert_eq!(claude_sse.entry["type"], json!("sse"));
    assert_eq!(
        parse_client_mcp_entry(McpClientId::Claude, &claude_sse.entry).unwrap(),
        sse
    );

    let codex_stdio =
        project_mcp_server(McpClientId::Codex, "srv", &sample_stdio(Some("/work"))).unwrap();
    assert_eq!(codex_stdio.format, McpConfigFormat::Toml);
    assert_eq!(codex_stdio.target_path, vec!["mcp_servers", "srv"]);
    assert!(codex_stdio.entry.get("type").is_none());
    assert_eq!(codex_stdio.entry["cwd"], json!("/work"));

    let codex_http = project_mcp_server(McpClientId::Codex, "srv", &http).unwrap();
    assert_eq!(
        codex_http.entry["http_headers"]["X-Workspace"],
        json!("demo")
    );
    assert!(codex_http.entry.get("headers").is_none());
    assert_eq!(
        parse_client_mcp_entry(McpClientId::Codex, &codex_http.entry).unwrap(),
        http
    );
    assert_eq!(
        project_mcp_server(McpClientId::Codex, "srv", &sse)
            .unwrap_err()
            .code,
        ProjectErrorCode::UnsupportedTransport
    );

    let gemini_http = project_mcp_server(McpClientId::GeminiCli, "srv", &http).unwrap();
    assert_eq!(gemini_http.target_path, vec!["mcpServers", "srv"]);
    assert_eq!(
        gemini_http.entry["httpUrl"],
        json!("https://mcp.example.com/v1")
    );
    assert!(gemini_http.entry.get("url").is_none());
    assert_eq!(
        parse_client_mcp_entry(McpClientId::GeminiCli, &gemini_http.entry).unwrap(),
        http
    );

    let gemini_sse = project_mcp_server(McpClientId::GeminiCli, "srv", &sse).unwrap();
    assert_eq!(gemini_sse.entry["url"], json!("https://mcp.example.com/v1"));
    assert!(gemini_sse.entry.get("httpUrl").is_none());
    assert_eq!(
        parse_client_mcp_entry(McpClientId::GeminiCli, &gemini_sse.entry).unwrap(),
        sse
    );

    let grok_sse = project_mcp_server(McpClientId::Grok, "srv", &sse).unwrap();
    assert_eq!(grok_sse.format, McpConfigFormat::Toml);
    assert_eq!(grok_sse.target_path, vec!["mcp_servers", "srv"]);
    assert_eq!(grok_sse.entry["transport"], json!("sse"));
    assert_eq!(
        parse_client_mcp_entry(McpClientId::Grok, &grok_sse.entry).unwrap(),
        sse
    );

    let opencode_stdio = project_mcp_server(McpClientId::OpenCode, "srv", &stdio).unwrap();
    assert_eq!(opencode_stdio.format, McpConfigFormat::Jsonc);
    assert_eq!(opencode_stdio.target_path, vec!["mcp", "srv"]);
    assert_eq!(opencode_stdio.entry["type"], json!("local"));
    assert_eq!(
        opencode_stdio.entry["command"],
        json!(["npx", "-y", "@acme/mcp-server"])
    );
    assert_eq!(
        opencode_stdio.entry["environment"]["API_MODE"],
        json!("sandbox")
    );
    assert!(opencode_stdio.entry.get("env").is_none());
    assert_eq!(
        parse_client_mcp_entry(McpClientId::OpenCode, &opencode_stdio.entry).unwrap(),
        stdio
    );

    let opencode_http = project_mcp_server(McpClientId::OpenCode, "srv", &http).unwrap();
    assert_eq!(opencode_http.entry["type"], json!("remote"));
    assert_eq!(
        parse_client_mcp_entry(McpClientId::OpenCode, &opencode_http.entry).unwrap(),
        http
    );

    let openclaw_http = project_mcp_server(McpClientId::OpenClaw, "srv", &http).unwrap();
    assert_eq!(openclaw_http.format, McpConfigFormat::Json5);
    assert_eq!(openclaw_http.target_path, vec!["mcp", "servers", "srv"]);
    assert_eq!(openclaw_http.entry["transport"], json!("streamable-http"));
    assert_eq!(
        parse_client_mcp_entry(McpClientId::OpenClaw, &openclaw_http.entry).unwrap(),
        http
    );

    let openclaw_sse = project_mcp_server(McpClientId::OpenClaw, "srv", &sse).unwrap();
    assert_eq!(openclaw_sse.entry["transport"], json!("sse"));
    assert_eq!(
        parse_client_mcp_entry(McpClientId::OpenClaw, &openclaw_sse.entry).unwrap(),
        sse
    );

    let hermes_http = project_mcp_server(McpClientId::Hermes, "srv", &http).unwrap();
    assert_eq!(hermes_http.format, McpConfigFormat::Yaml);
    assert_eq!(hermes_http.target_path, vec!["mcp_servers", "srv"]);
    assert_eq!(
        parse_client_mcp_entry(McpClientId::Hermes, &hermes_http.entry).unwrap(),
        http
    );

    let kimi_http = project_mcp_server(McpClientId::Kimi, "srv", &http).unwrap();
    assert_eq!(kimi_http.format, McpConfigFormat::Json);
    assert_eq!(kimi_http.target_path, vec!["mcpServers", "srv"]);
    assert_eq!(kimi_http.entry["transport"], json!("http"));
    assert_eq!(
        parse_client_mcp_entry(McpClientId::Kimi, &kimi_http.entry).unwrap(),
        http
    );
}

#[test]
fn mcp_rejects_unknown_keys_mixed_transport_and_unsupported_fields() {
    assert_eq!(
        parse_canonical_mcp_server(&json!({ "transport": "stdio", "command": "npx", "extra": 1 }))
            .unwrap_err()
            .code,
        ProjectErrorCode::UnknownKey
    );
    assert_eq!(
        parse_canonical_mcp_server(
            &json!({ "transport": "stdio", "command": "npx", "url": "https://a.example" })
        )
        .unwrap_err()
        .code,
        ProjectErrorCode::MixedTransportKeys
    );
    assert_eq!(
        parse_client_mcp_entry(
            McpClientId::GeminiCli,
            &json!({ "httpUrl": "https://a.example", "url": "https://b.example" })
        )
        .unwrap_err()
        .code,
        ProjectErrorCode::MixedTransportKeys
    );
    assert_eq!(
        parse_client_mcp_entry(
            McpClientId::Claude,
            &json!({ "type": "stdio", "command": "npx", "extraKey": 1 })
        )
        .unwrap_err()
        .code,
        ProjectErrorCode::UnknownKey
    );

    let with_cwd = sample_stdio(Some("/tmp/work"));
    for client in [
        McpClientId::Claude,
        McpClientId::OpenCode,
        McpClientId::Hermes,
        McpClientId::Kimi,
    ] {
        assert_eq!(
            project_mcp_server(client, "srv", &with_cwd)
                .unwrap_err()
                .code,
            ProjectErrorCode::UnsupportedField
        );
    }

    let mut disabled = sample_stdio(None);
    disabled.enabled = Some(false);
    for client in [
        McpClientId::Claude,
        McpClientId::GeminiCli,
        McpClientId::Hermes,
        McpClientId::Kimi,
    ] {
        assert_eq!(
            project_mcp_server(client, "srv", &disabled)
                .unwrap_err()
                .code,
            ProjectErrorCode::UnsupportedField
        );
    }
}

#[test]
fn skill_frontmatter_parses_valid_markdown_and_rejects_malformed() {
    let md = "\u{FEFF}---\r\nname: code-review\r\ndescription: >-\r\n  Reviews pull requests\r\n  for correctness\r\nlicense: \"MIT\"\r\nallowed-tools:\r\n  - Read\r\n  - Grep\r\nmetadata:\r\n  author: opencodex\r\n---\r\n# Instructions\r\nCheck everything.\r\n";
    let parsed = parse_skill_frontmatter(md).unwrap();
    assert_eq!(parsed.name, "code-review");
    assert_eq!(parsed.description, "Reviews pull requests for correctness");
    assert_eq!(parsed.license.as_deref(), Some("MIT"));
    assert_eq!(parsed.allowed_tools, vec!["Read", "Grep"]);
    assert_eq!(
        parsed.metadata.get("author").map(String::as_str),
        Some("opencodex")
    );
    assert_eq!(parsed.body, "# Instructions\r\nCheck everything.\r\n");

    let md2 = "---\nname: git_ops\ndescription: 'Handles ''git'' tasks'\nallowed_tools: [Bash, Read]\n---\nBody\n";
    let parsed2 = parse_skill_frontmatter(md2).unwrap();
    assert_eq!(parsed2.description, "Handles 'git' tasks");
    assert_eq!(parsed2.allowed_tools, vec!["Bash", "Read"]);

    for (bad_fm, code) in [
        (
            "---\nname: a\nname: b\ndescription: x\n---\n",
            ProjectErrorCode::DuplicateKey,
        ),
        (
            "---\nname: a\ndescription: &anchor x\n---\n",
            ProjectErrorCode::InvalidFrontmatter,
        ),
        (
            "---\nname: con\ndescription: x\n---\n",
            ProjectErrorCode::ReservedName,
        ),
        (
            "---\nname: ok\ndescription: x\nunknown: 1\n---\n",
            ProjectErrorCode::UnknownKey,
        ),
        (
            "---\nname: ok\ndescription: x\nallowed-tools: [Read]\nallowed_tools: [Bash]\n---\n",
            ProjectErrorCode::DuplicateKey,
        ),
        (
            "---\nname: ok\ndescription: \"foo\" \"bar\"\n---\n",
            ProjectErrorCode::InvalidFrontmatter,
        ),
        (
            "---\nname: ok\ndescription: x\nmetadata:\n  nested:\n    foo: bar\n---\n",
            ProjectErrorCode::InvalidFrontmatter,
        ),
        ("# No frontmatter\n", ProjectErrorCode::InvalidFrontmatter),
    ] {
        assert_eq!(parse_skill_frontmatter(bad_fm).unwrap_err().code, code);
    }
}

#[test]
fn skill_path_validator_blocks_symlinks_traversal_reserved_names_and_case_collisions() {
    assert!(
        validate_skill_paths(&[
            entry("SKILL.md", SkillEntryKind::File),
            entry("scripts", SkillEntryKind::Directory),
            entry("scripts/check.py", SkillEntryKind::File),
        ])
        .is_ok()
    );

    for bad_path in [
        "",
        "/etc/passwd",
        "\\\\server\\share\\x",
        "//server/share",
        "C:/Windows/win.ini",
        "a\\b.txt",
        "../escape.txt",
        "a/../b.txt",
        "a/./b.txt",
        "a//b.txt",
        "trailing.",
        "trailing ",
        "bad:name.txt",
        "bad*glob.txt",
    ] {
        assert_eq!(
            validate_relative_path(bad_path).unwrap_err().code,
            ProjectErrorCode::InvalidPath,
            "{bad_path:?}"
        );
    }

    for reserved in [
        "CON",
        "con.txt",
        "CON .txt",
        "dir/NUL .md",
        "dir/NUL.md",
        "PRN",
        "aux.json",
        "COM1",
        "com0.txt",
        "LPT9.yaml",
        "COM\u{00B9}.txt",
        "LPT\u{00B3}",
    ] {
        assert_eq!(
            validate_relative_path(reserved).unwrap_err().code,
            ProjectErrorCode::ReservedName,
            "{reserved:?}"
        );
    }

    assert_eq!(
        validate_skill_paths(&[entry("link.md", SkillEntryKind::Symlink)])
            .unwrap_err()
            .code,
        ProjectErrorCode::SymlinkNotAllowed
    );
    for collision in [
        vec![
            entry("SKILL.md", SkillEntryKind::File),
            entry("skill.md", SkillEntryKind::File),
        ],
        vec![
            entry("scripts/a.txt", SkillEntryKind::File),
            entry("SCRIPTS/b.txt", SkillEntryKind::File),
        ],
        vec![
            entry("scripts", SkillEntryKind::File),
            entry("SCRIPTS/run.sh", SkillEntryKind::File),
        ],
    ] {
        assert_eq!(
            validate_skill_paths(&collision).unwrap_err().code,
            ProjectErrorCode::CaseCollision
        );
    }
}

#[test]
fn prompt_fence_preserves_utf8_and_round_trips_zero_byte_diff() {
    let cases = [
        "",
        "# User Rules\nKeep edits small.\n",
        "\u{FEFF}# 한글 제목 🚀\r\nLine two.\r\n",
        "# No trailing newline — café",
    ];
    for original in cases {
        let fp = missing_line_end_fingerprint(original);
        let inserted = upsert_prompt_fence(original, "team-style", "Use strict types.").unwrap();
        assert!(inserted.changed);
        assert!(
            inserted
                .text
                .contains("<!-- opencodex:begin prompt=team-style -->")
        );
        assert!(inserted.text.contains("<!-- opencodex:end -->"));

        let repeat =
            upsert_prompt_fence(&inserted.text, "team-style", "Use strict types.").unwrap();
        assert!(!repeat.changed);
        assert_eq!(repeat.text, inserted.text);

        let updated = upsert_prompt_fence(&inserted.text, "team-style", "Updated body.").unwrap();
        assert!(updated.changed);
        assert!(updated.text.contains("Updated body."));

        let removed = remove_prompt_fence(&updated.text, "team-style", fp.as_deref()).unwrap();
        assert!(removed.changed);
        assert_eq!(removed.text.as_bytes(), original.as_bytes());
    }

    let base = "Top\n<!-- opencodex:begin prompt=p1 -->\nFirst\n<!-- opencodex:end -->\nMiddle\n<!-- opencodex:begin prompt=p2 -->\nSecond\n<!-- opencodex:end -->\nBottom\n";
    let edited = upsert_prompt_fence(base, "p1", "First-v2").unwrap();
    let stripped = remove_prompt_fence(&edited.text, "p1", None).unwrap();
    assert_eq!(
        stripped.text,
        "Top\nMiddle\n<!-- opencodex:begin prompt=p2 -->\nSecond\n<!-- opencodex:end -->\nBottom\n"
    );

    assert_eq!(
        upsert_prompt_fence("<!-- opencodex:begin prompt=a -->\nunclosed\n", "b", "x")
            .unwrap_err()
            .code,
        ProjectErrorCode::MalformedFence
    );
    assert_eq!(
        upsert_prompt_fence("<!-- opencodex:end -->\n", "b", "x")
            .unwrap_err()
            .code,
        ProjectErrorCode::MalformedFence
    );
    assert_eq!(
        upsert_prompt_fence("", "a", "breakout\n<!-- opencodex:end -->")
            .unwrap_err()
            .code,
        ProjectErrorCode::InvalidField
    );
}

#[test]
fn deep_link_accepts_valid_items_of_all_four_kinds() {
    let sha = "0123456789abcdef0123456789abcdef01234567";
    let payload = json!({
        "schema": 1,
        "items": [
            { "kind": "mcp", "id": "local-fs", "transport": "stdio", "command": "npx", "args": ["-y", "@acme/fs"], "cwd": "/workspace/project", "env": ["FS_ROOT", "LOG_LEVEL"] },
            { "kind": "mcp", "id": "remote-docs", "transport": "http", "url": "https://mcp.example.com/v1", "headers": ["Authorization", "X-Tenant"] },
            { "kind": "skill", "id": "rust-audit", "source": { "host": "github.com", "repo": "opencodex-org/skills", "commit": sha, "path": "skills/rust-audit" } },
            { "kind": "prompt", "id": "review-rules", "title": "Review Rules", "content": "Always verify edge cases.\nKeep diffs minimal." },
            { "kind": "provider", "id": "custom-gw", "baseUrl": "https://gateway.example.com/v1", "protocol": "openai-responses", "models": ["model-a"], "headers": ["X-Api-Key"], "env": ["CUSTOM_GW_KEY"] }
        ]
    });

    let env = parse_import_link(&link_from_json(&payload)).unwrap();
    assert_eq!(env.schema, 1);
    assert_eq!(env.items.len(), 5);
    assert!(matches!(&env.items[0], ImportItem::Mcp { id, .. } if id == "local-fs"));
    assert!(matches!(&env.items[2], ImportItem::Skill { id, .. } if id == "rust-audit"));
    assert!(matches!(&env.items[3], ImportItem::Prompt { id, .. } if id == "review-rules"));
    assert!(matches!(&env.items[4], ImportItem::Provider { id, .. } if id == "custom-gw"));
}

#[test]
fn deep_link_enforces_all_security_rules_without_echoing_untrusted_values() {
    let canary = "SECRET_CANARY_VALUE_999111";
    let assert_rejected = |uri: &str, expected: LinkErrorCode| {
        let err = parse_import_link(uri).expect_err("expected deep link rejection");
        assert_eq!(err.code, expected, "unexpected code for: {}", err.message);
        assert!(
            !err.message.contains(canary),
            "rejection leaked untrusted input: {}",
            err.message
        );
    };

    assert_rejected("http://v1/import?data=e30", LinkErrorCode::InvalidUri);
    assert_rejected("ocx://v1/import?data=e30#frag", LinkErrorCode::InvalidUri);
    assert_rejected(
        "ocx://v1/import?data=e30&data=e30",
        LinkErrorCode::DuplicateQueryParam,
    );
    assert_rejected(
        "ocx://v1/import?data=e30&extra=1",
        LinkErrorCode::UnknownQueryParam,
    );
    assert_rejected(
        "ocx://v1/import?data=not+valid/b64",
        LinkErrorCode::InvalidBase64,
    );
    assert_rejected(
        &format!(
            "{DEEP_LINK_PREFIX}data={}",
            b64url_encode(&[0xff, 0xfe, 0xfd])
        ),
        LinkErrorCode::InvalidUtf8,
    );

    let huge = "a".repeat(MAX_DECODED_BYTES + 1);
    assert_rejected(
        &format!("{DEEP_LINK_PREFIX}data={}", b64url_encode(huge.as_bytes())),
        LinkErrorCode::PayloadTooLarge,
    );
    assert_rejected(
        &format!(
            "{DEEP_LINK_PREFIX}data={}",
            b64url_encode(br#"{"schema":1,"schema":1,"items":[]}"#)
        ),
        LinkErrorCode::DuplicateKey,
    );

    assert_rejected(
        &link_from_json(
            &json!({ "schema": 2, "items": [{ "kind": "prompt", "id": "p", "content": "hi" }] }),
        ),
        LinkErrorCode::UnsupportedSchema,
    );
    assert_rejected(
        &link_from_json(&json!({ "schema": 1, "items": [] })),
        LinkErrorCode::InvalidItemCount,
    );
    let nine: Vec<Value> = (0..9)
        .map(|i| json!({ "kind": "prompt", "id": format!("p{i}"), "content": "ok" }))
        .collect();
    assert_rejected(
        &link_from_json(&json!({ "schema": 1, "items": nine })),
        LinkErrorCode::InvalidItemCount,
    );
    assert_rejected(
        &link_from_json(
            &json!({ "schema": 1, "extra": canary, "items": [{ "kind": "prompt", "id": "p", "content": "ok" }] }),
        ),
        LinkErrorCode::UnknownKey,
    );

    assert_rejected(
        &link_from_json(
            &json!({ "schema": 1, "enabled": true, "items": [{ "kind": "prompt", "id": "p", "content": "ok" }] }),
        ),
        LinkErrorCode::ForbiddenKey,
    );
    assert_rejected(
        &link_from_json(
            &json!({ "schema": 1, "items": [{ "kind": "mcp", "id": "s", "transport": "stdio", "command": "npx", "enabled": false }] }),
        ),
        LinkErrorCode::ForbiddenKey,
    );

    for forbidden_key in [
        "bearer_token_env_var",
        "env_http_headers",
        "http_headers_helper",
        "headersHelper",
        "env_vars",
        "authProviderType",
        "token_file",
        "tokenFilePath",
        "api_key_helper",
        "credentials_file",
    ] {
        let mut item = json!({ "kind": "mcp", "id": "s", "transport": "http", "url": "https://mcp.example.com" });
        item.as_object_mut()
            .unwrap()
            .insert(forbidden_key.to_string(), json!(canary));
        assert_rejected(
            &link_from_json(&json!({ "schema": 1, "items": [item] })),
            LinkErrorCode::ForbiddenKey,
        );
    }

    for expr in [
        format!("prefix ${{MY_SECRET}} {canary}"),
        format!("prefix $MY_SECRET {canary}"),
        format!("prefix %MY_SECRET% {canary}"),
        format!("prefix {{env:MY_SECRET}} {canary}"),
    ] {
        assert_rejected(
            &link_from_json(
                &json!({ "schema": 1, "items": [{ "kind": "prompt", "id": "p", "content": expr }] }),
            ),
            LinkErrorCode::ForbiddenEnvExpansion,
        );
    }

    for bad_unc in [
        format!("\\\\evil\\share\\{canary}"),
        format!("/\\evil\\share\\{canary}"),
        format!("\\/evil/share/{canary}"),
    ] {
        assert_rejected(
            &link_from_json(
                &json!({ "schema": 1, "items": [{ "kind": "mcp", "id": "s", "transport": "stdio", "command": bad_unc }] }),
            ),
            LinkErrorCode::InvalidPath,
        );
    }
    assert_rejected(
        &link_from_json(
            &json!({ "schema": 1, "items": [{ "kind": "mcp", "id": "s", "transport": "stdio", "command": "npx", "args": [format!(" \\\\evil\\share\\{canary}")] }] }),
        ),
        LinkErrorCode::InvalidPath,
    );
    for bad_cwd in [format!("/\\evil\\{canary}"), format!("./{canary}")] {
        assert_rejected(
            &link_from_json(
                &json!({ "schema": 1, "items": [{ "kind": "mcp", "id": "s", "transport": "stdio", "command": "npx", "cwd": bad_cwd }] }),
            ),
            LinkErrorCode::InvalidPath,
        );
    }
    for bad_url in [
        format!("file:///{canary}"),
        format!("https://user:{canary}@mcp.example.com/v1"),
        format!("https://evil.com\\?@{canary}"),
        format!("https://a:b:80/{canary}"),
        format!("https://example.com:0/{canary}"),
        format!("https://example.com:999999/{canary}"),
        format!("https://[not-ipv6!]/{canary}"),
        format!("https://example.com/\u{00A0}{canary}"),
    ] {
        assert_rejected(
            &link_from_json(
                &json!({ "schema": 1, "items": [{ "kind": "mcp", "id": "s", "transport": "http", "url": bad_url }] }),
            ),
            LinkErrorCode::InvalidUrl,
        );
    }

    assert_rejected(
        &link_from_json(
            &json!({ "schema": 1, "items": [{ "kind": "mcp", "id": "s", "transport": "stdio", "command": "npx", "env": { "API_KEY": canary } }] }),
        ),
        LinkErrorCode::SecretValueForbidden,
    );
    assert_rejected(
        &link_from_json(
            &json!({ "schema": 1, "items": [{ "kind": "mcp", "id": "s", "transport": "stdio", "command": "npx", "env": [format!("API_KEY={canary}")] }] }),
        ),
        LinkErrorCode::SecretValueForbidden,
    );
    assert_rejected(
        &link_from_json(
            &json!({ "schema": 1, "items": [{ "kind": "mcp", "id": "s", "transport": "http", "url": "https://mcp.example.com", "headers": { "Authorization": canary } }] }),
        ),
        LinkErrorCode::SecretValueForbidden,
    );
    assert_rejected(
        &link_from_json(
            &json!({ "schema": 1, "items": [{ "kind": "mcp", "id": "s", "transport": "http", "url": "https://mcp.example.com", "headers": [format!("Authorization: Bearer {canary}")] }] }),
        ),
        LinkErrorCode::SecretValueForbidden,
    );

    let sha = "0123456789abcdef0123456789abcdef01234567";
    assert_rejected(
        &link_from_json(
            &json!({ "schema": 1, "items": [{ "kind": "skill", "id": "s", "source": { "host": "evil.com", "repo": "a/b", "commit": sha, "path": "skills/s" } }] }),
        ),
        LinkErrorCode::InvalidSkillSource,
    );
    assert_rejected(
        &link_from_json(
            &json!({ "schema": 1, "items": [{ "kind": "skill", "id": "s", "source": { "host": "github.com", "repo": "a/b", "commit": "main", "path": "skills/s" } }] }),
        ),
        LinkErrorCode::InvalidSkillSource,
    );
    assert_rejected(
        &link_from_json(
            &json!({ "schema": 1, "items": [{ "kind": "skill", "id": "s", "source": { "host": "github.com", "repo": "a/b", "commit": sha, "path": "../escape" } }] }),
        ),
        LinkErrorCode::InvalidSkillSource,
    );
    assert_rejected(
        &link_from_json(
            &json!({ "schema": 1, "items": [{ "kind": "skill", "id": "s", "source": { "host": "github.com", "repo": "a/b", "commit": sha, "path": "skills/CON.txt" } }] }),
        ),
        LinkErrorCode::InvalidSkillSource,
    );

    for adversarial in [
        "",
        "ocx://",
        "ocx://v1/import?",
        "ocx://v1/import?data=",
        "ocx://v1/import?data=🚀🔥",
        &format!(
            "{DEEP_LINK_PREFIX}data={}",
            b64url_encode(&b"[".repeat(500))
        ),
        &format!("{DEEP_LINK_PREFIX}data={}", "A".repeat(100_000)),
    ] {
        assert!(parse_import_link(adversarial).is_err());
    }
}

#[test]
fn abi_dispatch_exposes_client_project_and_link_ops_with_v1_compatibility() {
    let proj = call_abi(
        "client_project_mcp",
        json!({
            "client": "opencode",
            "serverId": "docs",
            "server": { "transport": "stdio", "command": "npx", "args": ["-y", "@acme/docs"], "env": { "MODE": "read" } }
        }),
    );
    assert_eq!(proj["ok"], json!(true));
    assert_eq!(proj["abiVersion"], json!(ABI_VERSION));
    assert_eq!(proj["data"]["targetPath"], json!(["mcp", "docs"]));
    assert_eq!(proj["data"]["entry"]["type"], json!("local"));

    let parsed = call_abi(
        "client_parse_mcp",
        json!({ "client": "opencode", "entry": proj["data"]["entry"] }),
    );
    assert_eq!(parsed["ok"], json!(true));
    assert_eq!(parsed["data"]["transport"], json!("stdio"));

    let fm = call_abi(
        "client_parse_frontmatter",
        json!({ "markdown": "---\nname: demo\ndescription: Demo skill\n---\nHello\n" }),
    );
    assert_eq!(fm["ok"], json!(true));
    assert_eq!(fm["data"]["name"], json!("demo"));

    let paths_bad = call_abi(
        "client_validate_skill_paths",
        json!({ "entries": [{ "path": "CON.txt", "kind": "file" }] }),
    );
    assert_eq!(paths_bad["ok"], json!(false));
    assert_eq!(paths_bad["error"]["code"], json!("reserved_name"));

    let fenced = call_abi(
        "client_fence_prompt",
        json!({ "text": "# Header\n", "id": "p1", "op": "upsert", "content": "Rule 1" }),
    );
    assert_eq!(fenced["ok"], json!(true));
    assert_eq!(fenced["data"]["changed"], json!(true));

    let uri = link_from_json(
        &json!({ "schema": 1, "items": [{ "kind": "prompt", "id": "p1", "content": "Safe prompt" }] }),
    );
    let link_res = call_abi("client_parse_link", json!({ "uri": uri }));
    assert_eq!(link_res["ok"], json!(true));
    assert_eq!(link_res["data"]["schema"], json!(1));
}
