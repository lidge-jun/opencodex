#![forbid(unsafe_code)]

//! WASI (`wasm32-wasip1`) and native CLI JSON-in / JSON-out dispatcher for `ocx-core-wasm`.
//!
//! Reads one bounded UTF-8 JSON envelope from stdin and writes one JSON `AbiResponse`
//! line to stdout. Enforces a 4 MiB input ceiling so neither host nor WASM sandbox can
//! be exhausted by oversized requests.

use std::io::{Read, Write};
use std::process::ExitCode;

use ocx_core_wasm::abi::{ABI_VERSION, dispatch_json};

const MAX_STDIN_BYTES: u64 = 4 * 1024 * 1024;

fn main() -> ExitCode {
    let mut bytes = Vec::new();
    if std::io::stdin()
        .take(MAX_STDIN_BYTES + 1)
        .read_to_end(&mut bytes)
        .is_err()
    {
        return write_error("stdin_read_error", "failed to read request from stdin");
    }
    if bytes.len() as u64 > MAX_STDIN_BYTES {
        return write_error(
            "payload_too_large",
            "request exceeded 4 MiB stdin payload cap",
        );
    }
    let input = match String::from_utf8(bytes) {
        Ok(text) => text,
        Err(_) => return write_error("invalid_utf8", "request payload must be valid UTF-8"),
    };
    let output = dispatch_json(&input);
    if writeln!(std::io::stdout(), "{output}").is_err() {
        return ExitCode::FAILURE;
    }
    ExitCode::SUCCESS
}

fn write_error(code: &str, message: &str) -> ExitCode {
    let payload = serde_json::json!({
        "ok": false,
        "abiVersion": ABI_VERSION,
        "error": {
            "code": code,
            "message": message,
        }
    });
    let _ = writeln!(std::io::stdout(), "{payload}");
    ExitCode::from(2)
}
