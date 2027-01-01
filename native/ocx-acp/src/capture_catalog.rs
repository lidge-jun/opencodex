//! The tool catalog of the capture server, checked before anything is advertised.
//!
//! The rules and limits are those of `parseToolCatalog` in `src/adapters/codebuddy/mcp-server.ts`.
//! Schemas are kept as the text they arrived in, so the model sees the key order the client
//! chose.

use std::collections::HashSet;
use std::fmt;
use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use serde_json::{Value, json};

use crate::bounded_file::{FileError, read_regular_file};

pub const MAX_CATALOG_BYTES: usize = 2 * 1024 * 1024;
const MAX_TOOLS: usize = 128;
const MAX_NAME_CHARS: usize = 40;
const MAX_DESCRIPTION_BYTES: usize = 64 * 1024;
const MAX_PATTERN_BYTES: usize = 8 * 1024;
const MAX_SCHEMA_BYTES: usize = 224 * 1024;
const MAX_TOOL_BYTES: usize = 256 * 1024;
const MAX_SCHEMA_DEPTH: usize = 32;
const MAX_SCHEMA_NODES: usize = 4_096;

/// Why a catalog is refused. The texts are fixed, so a tool definition never reaches a log.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CatalogError {
    Unreadable,
    NotAFile,
    TooLarge,
    Changed,
    NotJson,
    NotAnArray,
    TooManyTools,
    InvalidDefinition,
    DuplicateNames,
    SchemaNotObject,
    SchemaTooLarge,
    SchemaTooManyNodes,
    SchemaTooDeep,
    OversizedDefinition,
}

impl fmt::Display for CatalogError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Unreadable => "tool catalog could not be read",
            Self::NotAFile => "tool catalog must be a regular file",
            Self::TooLarge => "tool catalog is too large",
            Self::Changed => "tool catalog changed while being read",
            Self::NotJson => "tool catalog is not valid JSON",
            Self::NotAnArray => "tool catalog must be an array",
            Self::TooManyTools => "tool catalog contains too many definitions",
            Self::InvalidDefinition => "tool catalog contains an invalid definition",
            Self::DuplicateNames => "tool catalog contains duplicate names",
            Self::SchemaNotObject => "tool input schema must have object type",
            Self::SchemaTooLarge => "tool input schema is too large",
            Self::SchemaTooManyNodes => "tool input schema has too many nodes",
            Self::SchemaTooDeep => "tool input schema is too deeply nested",
            Self::OversizedDefinition => "tool catalog contains an oversized definition",
        })
    }
}

impl std::error::Error for CatalogError {}

/// One advertised tool. Serializes to an MCP tool definition on a single line.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureTool {
    pub name: String,
    pub description: String,
    pub input_schema: Box<RawValue>,
}

impl CaptureTool {
    pub fn schema(&self) -> Value {
        serde_json::from_str(self.input_schema.get()).unwrap_or_default()
    }
}

/// Members other than these three are dropped, as the TypeScript server does.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Definition {
    name: String,
    description: String,
    input_schema: Box<RawValue>,
}

/// Read and check the catalog at `path`. The file must not change meanwhile.
pub fn load_catalog(path: &Path) -> Result<Vec<CaptureTool>, CatalogError> {
    let bytes = read_regular_file(path, MAX_CATALOG_BYTES).map_err(|err| match err {
        FileError::Missing | FileError::Unreadable => CatalogError::Unreadable,
        FileError::NotAFile => CatalogError::NotAFile,
        FileError::TooLarge => CatalogError::TooLarge,
        FileError::Changed => CatalogError::Changed,
    })?;
    let text = String::from_utf8(bytes).map_err(|_| CatalogError::NotJson)?;
    parse_catalog(&text)
}

/// Check the text of a catalog.
pub fn parse_catalog(text: &str) -> Result<Vec<CaptureTool>, CatalogError> {
    if text.len() > MAX_CATALOG_BYTES {
        return Err(CatalogError::TooLarge);
    }
    let entries: Vec<&RawValue> = match serde_json::from_str::<&RawValue>(text) {
        Err(_) => return Err(CatalogError::NotJson),
        Ok(value) => serde_json::from_str(value.get()).map_err(|_| CatalogError::NotAnArray)?,
    };
    if entries.len() > MAX_TOOLS {
        return Err(CatalogError::TooManyTools);
    }
    let mut names = HashSet::new();
    entries
        .into_iter()
        .map(|entry| {
            let tool = parse_tool(entry)?;
            if !names.insert(tool.name.clone()) {
                return Err(CatalogError::DuplicateNames);
            }
            check_schema(&tool)?;
            Ok(tool)
        })
        .collect()
}

fn parse_tool(entry: &RawValue) -> Result<CaptureTool, CatalogError> {
    let entry = Some(entry.get())
        .filter(|text| text.starts_with('{'))
        .and_then(|text| serde_json::from_str::<Definition>(text).ok())
        .ok_or(CatalogError::InvalidDefinition)?;
    let name_ok = (1..=MAX_NAME_CHARS).contains(&entry.name.len())
        && entry
            .name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'));
    let description_ok = (1..=MAX_DESCRIPTION_BYTES).contains(&entry.description.len())
        && !entry
            .description
            .chars()
            .any(|c| c.is_ascii_control() && !matches!(c, '\t' | '\n' | '\r'));
    if !name_ok || !description_ok || !entry.input_schema.get().starts_with('{') {
        return Err(CatalogError::InvalidDefinition);
    }
    Ok(CaptureTool {
        name: entry.name,
        description: entry.description,
        input_schema: single_line(entry.input_schema),
    })
}

/// JSON strings cannot hold a raw line break, so every one in the text is layout. A message has
/// to stay on one line.
fn single_line(raw: Box<RawValue>) -> Box<RawValue> {
    if !raw.get().contains(['\n', '\r']) {
        return raw;
    }
    let text = raw.get().replace(['\n', '\r'], " ");
    RawValue::from_string(text).unwrap_or(raw)
}

fn check_schema(tool: &CaptureTool) -> Result<(), CatalogError> {
    let schema: Value = serde_json::from_str(tool.input_schema.get())
        .map_err(|_| CatalogError::InvalidDefinition)?;
    if schema.get("type").and_then(Value::as_str) != Some("object") {
        return Err(CatalogError::SchemaNotObject);
    }
    if schema.to_string().len() > MAX_SCHEMA_BYTES {
        return Err(CatalogError::SchemaTooLarge);
    }
    match measure(&schema, MAX_SCHEMA_DEPTH, MAX_SCHEMA_NODES) {
        Ok(()) => {}
        Err(Excess::Nodes) => return Err(CatalogError::SchemaTooManyNodes),
        Err(Excess::Depth) => return Err(CatalogError::SchemaTooDeep),
    }
    check_patterns(&schema)?;
    // The limits count the definition without the layout of its text.
    let compact = json!({
        "name": tool.name, "description": tool.description, "inputSchema": schema,
    });
    if compact.to_string().len() > MAX_TOOL_BYTES {
        return Err(CatalogError::OversizedDefinition);
    }
    Ok(())
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Excess {
    Nodes,
    Depth,
}

/// Check that a value has at most `max_nodes` values and `max_depth` levels below the root.
pub(crate) fn measure(value: &Value, max_depth: usize, max_nodes: usize) -> Result<(), Excess> {
    let mut nodes = 0;
    let mut pending = vec![(0, value)];
    while let Some((depth, value)) = pending.pop() {
        nodes += 1;
        if nodes > max_nodes {
            return Err(Excess::Nodes);
        }
        if depth > max_depth {
            return Err(Excess::Depth);
        }
        match value {
            Value::Array(items) => pending.extend(items.iter().map(|item| (depth + 1, item))),
            Value::Object(members) => {
                pending.extend(members.values().map(|member| (depth + 1, member)));
            }
            _ => {}
        }
    }
    Ok(())
}

fn check_patterns(value: &Value) -> Result<(), CatalogError> {
    let Some(schema) = value.as_object() else {
        return Ok(());
    };
    for (key, child) in schema {
        match key.as_str() {
            "pattern" if child.as_str().is_none_or(|s| s.len() > MAX_PATTERN_BYTES) => {
                return Err(CatalogError::InvalidDefinition);
            }
            "properties" | "patternProperties" | "$defs" | "definitions" | "dependentSchemas"
            | "dependencies" => {
                if let Some(map) = child.as_object() {
                    for (name, inner) in map {
                        if key == "patternProperties" && name.len() > MAX_PATTERN_BYTES {
                            return Err(CatalogError::InvalidDefinition);
                        }
                        check_patterns(inner)?;
                    }
                }
            }
            "items" | "prefixItems" | "oneOf" | "allOf" | "anyOf" => {
                if let Some(items) = child.as_array() {
                    for inner in items {
                        check_patterns(inner)?;
                    }
                } else {
                    check_patterns(child)?;
                }
            }
            "if"
            | "then"
            | "else"
            | "not"
            | "additionalProperties"
            | "additionalItems"
            | "propertyNames"
            | "contains"
            | "unevaluatedProperties"
            | "unevaluatedItems"
            | "contentSchema" => check_patterns(child)?,
            _ => {}
        }
    }
    Ok(())
}
