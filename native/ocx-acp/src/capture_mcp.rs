//! A Model Context Protocol server on stdio that shows tools and never runs them.
//!
//! A coding CLI starts this server so that its model can see the client's tools. The parent
//! process reads each call from the CLI's own output and hands it to the client, which applies
//! its approvals and sandbox. The server therefore leaves a valid call without an answer, and
//! the parent ends the CLI. Arguments that break the tool's JSON Schema or the size limits get
//! an error result, so the model can correct them.
//!
//! The server is a plain blocking loop without an async runtime, because one is started for
//! every turn. It keeps no state for open calls.

use std::collections::HashMap;
use std::io::{self, BufRead, Write};

use jsonschema::{PatternOptions, Validator};
use serde_json::{Value, json};

use crate::capture_catalog::{CaptureTool, measure};

/// The MCP revisions that begin with an `initialize` handshake, newest first.
const PROTOCOL_VERSIONS: [&str; 5] = [
    "2025-11-25",
    "2025-06-18",
    "2025-03-26",
    "2024-11-05",
    "2024-10-07",
];
const SERVER_NAME: &str = "opencodex-capture";

/// The size and shape limits of `src/adapters/agy-acp/client-tools.ts` for one call.
pub const MAX_ARGUMENT_BYTES: usize = 2 * 1024 * 1024;
const MAX_ARGUMENT_DEPTH: usize = 64;
const MAX_ARGUMENT_NODES: usize = 10_000;
/// Arguments of the allowed size fit even when every character is escaped.
const MAX_LINE_BYTES: usize = 6 * MAX_ARGUMENT_BYTES + 64 * 1024;
/// Memory kept for the next line. One huge message must not stay allocated.
const KEPT_LINE_BYTES: usize = 64 * 1024;
/// Steps one `pattern` may take, so that a schema cannot hang the server.
const PATTERN_STEP_LIMIT: usize = 100_000;
const MAX_REPORTED_PROBLEMS: usize = 5;
const MAX_PROBLEM_CHARS: usize = 200;

const PARSE_ERROR: i64 = -32700;
const INVALID_REQUEST: i64 = -32600;
const METHOD_NOT_FOUND: i64 = -32601;
const INVALID_PARAMS: i64 = -32602;

struct Tool {
    definition: CaptureTool,
    /// Built for the first call, because most turns call few of the tools. `None` when the
    /// schema cannot be compiled.
    validator: Option<Option<Validator>>,
}

/// The protocol logic, without I/O.
pub struct CaptureServer {
    tools: Vec<Tool>,
    index: HashMap<String, usize>,
}

impl CaptureServer {
    pub fn new(tools: Vec<CaptureTool>) -> Self {
        let index = tools
            .iter()
            .enumerate()
            .map(|(at, tool)| (tool.name.clone(), at))
            .collect();
        let tools = tools
            .into_iter()
            .map(|definition| Tool {
                definition,
                validator: None,
            })
            .collect();
        Self { tools, index }
    }

    /// The answer to one line of input. `None` for notifications and for captured calls.
    pub fn answer(&mut self, line: &[u8]) -> Option<String> {
        let Ok(message) = serde_json::from_slice::<Value>(line) else {
            return Some(error(
                &Value::Null,
                PARSE_ERROR,
                "the message is not valid JSON",
            ));
        };
        let invalid = |id: &Value| {
            let text = "the message is not a JSON-RPC 2.0 request";
            Some(error(id, INVALID_REQUEST, text))
        };
        if !message.is_object() {
            return invalid(&Value::Null);
        }
        let id = message.get("id");
        if id.is_some_and(|id| !(id.is_string() || id.is_i64() || id.is_u64())) {
            return invalid(&Value::Null);
        }
        let method = message.get("method").and_then(Value::as_str);
        if message.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
            return invalid(id.unwrap_or(&Value::Null));
        }
        // The server sends no requests, so an answer from the client belongs to nothing.
        let (Some(id), Some(method)) = (id, method) else {
            return None;
        };
        let params = message.get("params").unwrap_or(&Value::Null);
        match method {
            "initialize" => Some(result(id, &initialize(params))),
            "ping" => Some(result(id, &json!({}))),
            "tools/list" => Some(self.list(id)),
            "tools/call" => self.call(id, params),
            _ => Some(error(id, METHOD_NOT_FOUND, "method not found")),
        }
    }

    fn list(&self, id: &Value) -> String {
        let tools: Vec<_> = self.tools.iter().map(|tool| &tool.definition).collect();
        // Serialized from the definitions and not through `Value`, which would sort the keys.
        match serde_json::to_string(&tools) {
            Ok(tools) => format!(r#"{{"jsonrpc":"2.0","id":{id},"result":{{"tools":{tools}}}}}"#),
            Err(_) => error(id, -32603, "the tools could not be listed"),
        }
    }

    fn call(&mut self, id: &Value, params: &Value) -> Option<String> {
        let Some(name) = params.get("name").and_then(Value::as_str) else {
            return Some(error(id, INVALID_PARAMS, "the call names no tool"));
        };
        let Some(&at) = self.index.get(name) else {
            return Some(error(id, INVALID_PARAMS, "unknown isolated tool"));
        };
        let empty = json!({});
        let arguments = match params.get("arguments") {
            None => &empty,
            Some(arguments) if arguments.is_object() => arguments,
            Some(_) => {
                return Some(error(id, INVALID_PARAMS, "the arguments are not an object"));
            }
        };
        let problem = self.tools[at].problem(arguments)?;
        Some(result(
            id,
            &json!({ "content": [{ "type": "text", "text": problem }], "isError": true }),
        ))
    }
}

impl Tool {
    /// Why the client could not run a call with these arguments. `None` when it can.
    fn problem(&mut self, arguments: &Value) -> Option<String> {
        if measure(arguments, MAX_ARGUMENT_DEPTH, MAX_ARGUMENT_NODES).is_err() {
            return Some("The arguments are nested too deeply or have too many values.".into());
        }
        if arguments.to_string().len() > MAX_ARGUMENT_BYTES {
            return Some("The arguments are larger than 2 MiB.".into());
        }
        let definition = &self.definition;
        let validator = self
            .validator
            .get_or_insert_with(|| compile(&definition.schema()));
        let Some(validator) = validator else {
            // Without a check the call must not pass as a valid one.
            return Some(
                "The input schema of this tool is invalid, so it cannot be called.".into(),
            );
        };
        let problems: Vec<String> = validator
            .iter_errors(arguments)
            .take(MAX_REPORTED_PROBLEMS)
            .map(|err| {
                let place = err.instance_path().to_string();
                let place = if place.is_empty() { "/" } else { &place };
                // Masked: the text names the rule and the place and leaves the value out. Only
                // the model that wrote the arguments reads it, and it needs the place.
                let text = format!("- {place}: {}", err.masked());
                text.chars().take(MAX_PROBLEM_CHARS).collect()
            })
            .collect();
        (!problems.is_empty()).then(|| {
            format!(
                "The arguments do not match the tool's input schema:\n{}",
                problems.join("\n")
            )
        })
    }
}

/// Compile a schema under its own `$schema` dialect, or under 2020-12, the default of MCP.
/// References outside the schema are never fetched.
fn compile(schema: &Value) -> Option<Validator> {
    let compiled = jsonschema::options()
        .offline()
        .with_pattern_options(PatternOptions::fancy_regex().backtrack_limit(PATTERN_STEP_LIMIT))
        .build(schema);
    if compiled.is_err() {
        // Fixed text: the error could quote the client's schema.
        eprintln!("ocx-acp-capture-mcp: a tool has an input schema that cannot be compiled");
    }
    compiled.ok()
}

fn initialize(params: &Value) -> Value {
    let requested = params.get("protocolVersion").and_then(Value::as_str);
    let version = PROTOCOL_VERSIONS
        .into_iter()
        .find(|version| Some(*version) == requested)
        .unwrap_or(PROTOCOL_VERSIONS[0]);
    json!({
        "protocolVersion": version,
        "capabilities": { "tools": {} },
        "serverInfo": { "name": SERVER_NAME, "version": env!("CARGO_PKG_VERSION") },
    })
}

fn result(id: &Value, result: &Value) -> String {
    json!({ "jsonrpc": "2.0", "id": id, "result": result }).to_string()
}

fn error(id: &Value, code: i64, message: &str) -> String {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } }).to_string()
}

/// Serve until the input ends. A client that stops reading ends the server as well.
pub fn serve(
    server: &mut CaptureServer,
    mut input: impl BufRead,
    mut output: impl Write,
) -> io::Result<()> {
    let mut line = Vec::new();
    loop {
        line.clear();
        line.shrink_to(KEPT_LINE_BYTES);
        let answer = match read_line(&mut input, &mut line)? {
            Line::End => return Ok(()),
            Line::TooLong => Some(error(
                &Value::Null,
                INVALID_REQUEST,
                "the message is too large",
            )),
            Line::Complete if line.iter().all(u8::is_ascii_whitespace) => None,
            Line::Complete => server.answer(&line),
        };
        if let Some(mut answer) = answer {
            answer.push('\n');
            let written = output
                .write_all(answer.as_bytes())
                .and_then(|()| output.flush());
            match written {
                Err(err) if err.kind() == io::ErrorKind::BrokenPipe => return Ok(()),
                other => other?,
            }
        }
    }
}

enum Line {
    Complete,
    TooLong,
    End,
}

/// Read one line without its end. A line over the limit is read to its end and dropped.
fn read_line(input: &mut impl BufRead, line: &mut Vec<u8>) -> io::Result<Line> {
    let mut too_long = false;
    let mut started = false;
    loop {
        let chunk = match input.fill_buf() {
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            other => other?,
        };
        if chunk.is_empty() {
            // The last line may lack its end. A client can close its side right after it.
            return Ok(match (started, too_long) {
                (false, _) => Line::End,
                (true, false) => Line::Complete,
                (true, true) => Line::TooLong,
            });
        }
        started = true;
        let end = chunk.iter().position(|byte| *byte == b'\n');
        let part = &chunk[..end.unwrap_or(chunk.len())];
        if too_long || line.len() + part.len() > MAX_LINE_BYTES {
            too_long = true;
            line.clear();
        } else {
            line.extend_from_slice(part);
        }
        let used = part.len() + usize::from(end.is_some());
        input.consume(used);
        if end.is_some() {
            return Ok(if too_long {
                Line::TooLong
            } else {
                Line::Complete
            });
        }
    }
}

use crate::{AcpError, TurnEvent, TurnRequest, parse_catalog};
use std::collections::HashSet;
use std::path::Path;

pub struct RuntimeRequest {
    pub(crate) turn: TurnRequest,
    pub(crate) capture: Option<CaptureBatch>,
}

impl From<TurnRequest> for RuntimeRequest {
    fn from(turn: TurnRequest) -> Self {
        Self {
            turn,
            capture: None,
        }
    }
}

impl TurnRequest {
    pub fn with_capture_tools(mut self, catalog: &str) -> Result<RuntimeRequest, AcpError> {
        let tools = parse_catalog(catalog).map_err(|_| catalog_error())?;
        if tools.is_empty() {
            return Ok(self.into());
        }
        // A capture server and its staged catalog belong to exactly one workspace and turn.
        self.session_owner = None;
        let instruction = "Use mcp_opencodex_* for client tools. The client runs them in its own environment and supplies the results.";
        let prompt = self.system_prompt.get_or_insert_default();
        if !prompt.is_empty() {
            prompt.push_str("\n\n");
        }
        prompt.push_str(instruction);
        Ok(RuntimeRequest {
            turn: self,
            capture: Some(CaptureBatch {
                catalog: catalog.into(),
                server: CaptureServer::new(tools),
                seen: HashSet::new(),
                names: HashMap::new(),
                calls: Vec::new(),
                cancelled: false,
            }),
        })
    }
}

fn catalog_error() -> AcpError {
    AcpError::InvalidRequest {
        status: 400,
        code: "agy_acp_tool_catalog",
        message: "The ACP client tool catalog is invalid or unavailable.",
    }
}

pub(crate) struct CaptureBatch {
    catalog: String,
    server: CaptureServer,
    seen: HashSet<String>,
    names: HashMap<String, String>,
    calls: Vec<TurnEvent>,
    pub cancelled: bool,
}

impl CaptureBatch {
    pub fn stage(&self, workspace: &Path, program: Option<&Path>) -> Result<Value, AcpError> {
        use std::fs::OpenOptions;
        let command = program
            .filter(|p| p.is_absolute() && p.is_file())
            .and_then(Path::to_str)
            .ok_or_else(catalog_error)?;
        let path = workspace.join("client-tools.json");
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        options
            .open(&path)
            .and_then(|mut f| f.write_all(self.catalog.as_bytes()))
            .map_err(|_| catalog_error())?;
        let path = path.to_str().ok_or_else(catalog_error)?;
        Ok(json!({"name":"opencodex","command":command,"args":[path],"env":[]}))
    }

    pub fn collect(
        &mut self,
        call: &serde_json::Map<String, Value>,
        awaiting_cancel: bool,
    ) -> bool {
        let Some(id) = call
            .get("toolCallId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty() && s.len() <= 256 && !s.chars().any(char::is_control))
        else {
            return false;
        };
        let status = call.get("status").and_then(Value::as_str);
        let cancelled_sibling = awaiting_cancel
            && self.cancelled
            && !self.seen.contains(id)
            && call.get("sessionUpdate").and_then(Value::as_str) == Some("tool_call")
            && !call.contains_key("error")
            && !call.contains_key("content")
            && !call.contains_key("rawOutput")
            && call.contains_key("rawInput");
        if (status == Some("failed") && !cancelled_sibling)
            || (status == Some("cancelled") && !self.cancelled)
        {
            self.names.remove(id);
            self.seen.insert(id.into());
            self.calls
                .retain(|e| !matches!(e,TurnEvent::ToolCall{id:old,..} if old==id));
            return false;
        }
        if self.seen.contains(id) {
            return false;
        }
        if let Some(raw) = call.get("name") {
            let Some(name) = raw.as_str() else {
                return false;
            };
            let declared = name
                .strip_prefix("mcp_opencodex_")
                .is_some_and(|tool| self.server.index.contains_key(tool));
            if (!declared && name != "call_mcp_tool")
                || self.names.get(id).is_some_and(|prior| prior != name)
            {
                self.names.remove(id);
                self.seen.insert(id.into());
                return false;
            }
            self.names.insert(id.into(), name.into());
        }
        let Some(name) = self.names.get(id).map(String::as_str) else {
            return false;
        };
        let Some(input) = call
            .get("rawInput")
            .or_else(|| call.get("args"))
            .filter(|v| v.is_object())
        else {
            return false;
        };
        let (name, mut arguments) = if name == "call_mcp_tool" && input["ServerName"] == "opencodex"
        {
            let Some(name) = input["ToolName"].as_str() else {
                return false;
            };
            let name = if self.server.index.contains_key(name) {
                name
            } else if let Some(alias) = name.strip_prefix("mcp_opencodex_") {
                alias
            } else {
                return false;
            };
            (
                name,
                input.get("Arguments").cloned().unwrap_or_else(|| json!({})),
            )
        } else if let Some(name) = name.strip_prefix("mcp_opencodex_") {
            (name, input.clone())
        } else {
            return false;
        };
        let Some(&index) = self.server.index.get(name) else {
            return false;
        };
        let tool = &mut self.server.tools[index];
        let Some(obj) = arguments.as_object_mut() else {
            return false;
        };
        if obj.contains_key("toolSummary")
            && tool.definition.schema()["properties"]
                .get("toolSummary")
                .is_none()
        {
            obj.remove("toolSummary");
        }
        if tool.problem(&arguments).is_some() {
            return false;
        }
        self.seen.insert(id.into());
        self.calls.push(TurnEvent::ToolCall {
            id: id.into(),
            name: name.into(),
            arguments,
        });
        self.names.remove(id);
        let first = !self.cancelled;
        self.cancelled = true;
        first
    }

    pub fn finish(self) -> Result<Vec<TurnEvent>, AcpError> {
        if self.cancelled && self.calls.is_empty() {
            return Err(AcpError::failure(crate::AcpFailureCode::Cancelled, None));
        }
        Ok(self.calls)
    }
}
