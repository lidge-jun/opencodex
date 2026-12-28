//! The tool catalog rules of the capture server, compared with the TypeScript server's.

mod common;

use std::fs;
use std::io::Write;
use std::process::Stdio;

use common::{TestEnv, repo_root, resolve_bun_binary};
use ocx_acp::{CatalogError, MAX_CATALOG_BYTES, load_catalog, parse_catalog};
use serde_json::{Value, json};

fn tool(name: &str) -> Value {
    json!({ "name": name, "description": "Does it", "inputSchema": { "type": "object" } })
}

fn with(key: &str, value: Value) -> Value {
    let mut tool = tool("lookup");
    tool[key] = value;
    json!([tool])
}

fn nested(levels: usize) -> Value {
    (0..levels).fold(json!({}), |inner, _| json!({ "nested": inner }))
}

fn schema(extra: Value) -> Value {
    with("inputSchema", json!({ "type": "object", "x": extra }))
}

/// Catalog texts with the expected refusal.
fn cases() -> Vec<(String, Option<CatalogError>)> {
    use CatalogError::*;
    let text = |bytes: usize| json!("d".repeat(bytes));
    // Several long members: together over the limit of a tool, each schema under its own.
    let mut oversized = tool("lookup");
    oversized["description"] = text(60 * 1024);
    oversized["inputSchema"]["x"] = text(200 * 1024);
    let many = |count: usize| {
        let tools: Vec<_> = (0..count).map(|n| tool(&format!("tool_{n}"))).collect();
        json!(tools)
    };
    let extra_member = json!([{ "name": "a", "description": "b", "extra": [1],
                                "inputSchema": { "type": "object" } }]);
    let mut cases: Vec<(Value, Option<CatalogError>)> = vec![
        (json!([]), None),
        (many(128), None),
        (many(129), Some(TooManyTools)),
        (json!({}), Some(NotAnArray)),
        (json!(null), Some(NotAnArray)),
        (json!([null]), Some(InvalidDefinition)),
        (
            json!([["lookup", "Does it", { "type": "object" }]]),
            Some(InvalidDefinition),
        ),
        (json!([tool("same"), tool("same")]), Some(DuplicateNames)),
        (extra_member, None),
        (with("name", json!("a".repeat(40))), None),
        (with("name", json!("a".repeat(41))), Some(InvalidDefinition)),
        (with("description", text(64 * 1024)), None),
        (
            with("description", text(64 * 1024 + 1)),
            Some(InvalidDefinition),
        ),
        (with("description", json!("a\tb\r\nc é 🦀")), None),
        (
            with("inputSchema", json!({ "type": "array" })),
            Some(SchemaNotObject),
        ),
        (
            with("inputSchema", json!({ "type": ["object"] })),
            Some(SchemaNotObject),
        ),
        (with("inputSchema", json!({})), Some(SchemaNotObject)),
        // The root and "x" are the first two of the 33 allowed levels.
        (schema(nested(31)), None),
        (schema(nested(32)), Some(SchemaTooDeep)),
        // The root, "type", "x" and the items.
        (schema(json!(vec![0; 4093])), None),
        (schema(json!(vec![0; 4094])), Some(SchemaTooManyNodes)),
        (schema(text(223 * 1024)), None),
        (schema(text(224 * 1024)), Some(SchemaTooLarge)),
        (json!([oversized]), Some(OversizedDefinition)),
    ];
    for name in [json!(""), json!("a b"), json!("é"), json!("a.b"), json!(1)] {
        cases.push((with("name", name), Some(InvalidDefinition)));
    }
    for description in [json!(""), json!("\u{1b}[2J"), json!("a\u{7f}"), json!(null)] {
        cases.push((with("description", description), Some(InvalidDefinition)));
    }
    for schema in [json!("object"), json!([]), json!(null)] {
        cases.push((with("inputSchema", schema), Some(InvalidDefinition)));
    }
    let padded = with("inputSchema", json!({ "type": "object" }))
        .to_string()
        .replace(
            "\"object\"",
            &format!("{}\"object\"", " \n".repeat(200 * 1024)),
        );
    cases
        .into_iter()
        .map(|(value, error)| (value.to_string(), error))
        .chain([
            (" ".repeat(MAX_CATALOG_BYTES + 1), Some(TooLarge)),
            // Layout does not count towards the limits of a schema or a tool.
            (padded, None),
        ])
        .collect()
}

#[test]
fn every_rule_has_a_named_refusal() {
    for (text, error) in cases() {
        let start: String = text.chars().take(120).collect();
        assert_eq!(parse_catalog(&text).err(), error, "{start}");
    }
    for text in ["", "[", "[{]"] {
        assert_eq!(parse_catalog(text).err(), Some(CatalogError::NotJson));
    }
}

#[test]
fn the_typescript_server_decides_the_same() {
    let env = TestEnv::new("capture-parity");
    let module = repo_root().join("src/adapters/codebuddy/mcp-server.ts");
    let script = env.root.join("compare.ts");
    fs::write(
        &script,
        format!(
            "import {{ parseToolCatalog }} from {};\n\
             const cases = JSON.parse(await Bun.stdin.text());\n\
             console.log(JSON.stringify(cases.map((text: string) => {{\n\
             try {{ parseToolCatalog(text); return null; }}\n\
             catch (error) {{ return (error as Error).message; }}\n}})));\n",
            json!(module.to_string_lossy())
        ),
    )
    .unwrap();
    let cases = cases();
    let texts: Vec<_> = cases.iter().map(|(text, _)| text).collect();
    let mut bun = common::process::command(resolve_bun_binary())
        .arg(&script)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let input = serde_json::to_vec(&texts).unwrap();
    bun.stdin.take().unwrap().write_all(&input).unwrap();
    let output = bun.wait_with_output().unwrap();
    assert!(output.status.success());
    let answers: Vec<Option<String>> = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(answers.len(), cases.len());
    for ((text, _), typescript) in cases.iter().zip(answers) {
        let rust = parse_catalog(text).err().map(|err| err.to_string());
        let start: String = text.chars().take(120).collect();
        assert_eq!(rust, typescript, "{start}");
    }
}

#[test]
fn schemas_keep_their_key_order_on_one_line() {
    let text = "[{\"name\":\"a\",\"description\":\"b\",\"inputSchema\":{\r\n  \"type\": \"object\",\n\
                \"properties\": {\"z\": {}, \"a\": {\"const\": \"x\\ny\"}}\n}}]";
    let tools = parse_catalog(text).unwrap();
    let line = serde_json::to_string(&tools[0]).unwrap();
    assert!(!line.contains(['\n', '\r']));
    assert!(line.find("\"z\"").unwrap() < line.find("\"a\":").unwrap());
    let schema = tools[0].schema();
    assert_eq!(schema["properties"]["a"]["const"], "x\ny");
}

#[test]
fn only_a_regular_readable_file_is_a_catalog() {
    let env = TestEnv::new("capture-file");
    let path = env.root.join("tools.json");
    assert_eq!(load_catalog(&path).err(), Some(CatalogError::Unreadable));
    assert_eq!(load_catalog(&env.root).err(), Some(CatalogError::NotAFile));
    fs::write(&path, json!([tool("lookup")]).to_string()).unwrap();
    assert_eq!(load_catalog(&path).unwrap()[0].name, "lookup");
    fs::write(&path, [0xff, 0xfe]).unwrap();
    assert_eq!(load_catalog(&path).err(), Some(CatalogError::NotJson));
    let mut full = b"[]".to_vec();
    full.resize(MAX_CATALOG_BYTES, b' ');
    fs::write(&path, &full).unwrap();
    assert!(load_catalog(&path).unwrap().is_empty());
    full.push(b' ');
    fs::write(&path, &full).unwrap();
    assert_eq!(load_catalog(&path).err(), Some(CatalogError::TooLarge));
}

#[cfg(unix)]
#[test]
fn a_pipe_is_refused_without_waiting_for_a_writer() {
    let env = TestEnv::new("capture-fifo");
    let path = env.root.join("pipe");
    assert!(
        common::process::command("mkfifo")
            .arg(&path)
            .status()
            .unwrap()
            .success()
    );
    assert_eq!(load_catalog(&path).err(), Some(CatalogError::NotAFile));
}
