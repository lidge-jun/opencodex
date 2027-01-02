//! Differential parity driver for Bun `JSON.parse` / `JSON.stringify` comparison.
//!
//! Reads line-delimited commands from stdin:
//!   `ROUNDTRIP\t<json>`
//!   `PRETTY\t<indent_len>\t<json>`
//!   `MERGE\t<base_json>\t<patch_json>`
//!   `SET\t<base_json>\t<key>\t<value_json>`
//!   `REMOVE\t<base_json>\t<key>`
//! Emits one result line per command:
//!   `OK\t<json>` or `ERR\t<error_message>`
#![forbid(unsafe_code)]

use std::io::{self, BufRead, Write};
use std::process::ExitCode;

use ocx_wire::JsonDoc;

fn main() -> ExitCode {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut out = io::BufWriter::new(stdout.lock());

    for line in stdin.lock().lines() {
        let Ok(line) = line else {
            return ExitCode::FAILURE;
        };
        if line.is_empty() {
            continue;
        }
        let response = handle_command(&line);
        if writeln!(out, "{response}").is_err() {
            return ExitCode::FAILURE;
        }
    }
    if out.flush().is_err() {
        return ExitCode::FAILURE;
    }
    ExitCode::SUCCESS
}

fn handle_command(line: &str) -> String {
    let mut parts = line.split('\t');
    let Some(cmd) = parts.next() else {
        return "ERR\tempty command".to_owned();
    };
    match cmd {
        "ROUNDTRIP" => {
            let Some(raw) = parts.next() else {
                return "ERR\tmissing payload".to_owned();
            };
            match JsonDoc::parse_str(raw) {
                Ok(doc) => format!("OK\t{}", doc.to_json_string()),
                Err(err) => format!("ERR\t{err}"),
            }
        }
        "PRETTY" => {
            let (Some(spaces), Some(raw)) = (parts.next(), parts.next()) else {
                return "ERR\tmissing arguments".to_owned();
            };
            let Ok(count) = spaces.parse::<usize>() else {
                return "ERR\tinvalid indent".to_owned();
            };
            let indent = " ".repeat(count);
            match JsonDoc::parse_str(raw) {
                Ok(doc) => format!(
                    "OK\t{}",
                    doc.to_json_string_pretty(&indent).replace('\n', "\\n")
                ),
                Err(err) => format!("ERR\t{err}"),
            }
        }
        "MERGE" => {
            let (Some(base_raw), Some(patch_raw)) = (parts.next(), parts.next()) else {
                return "ERR\tmissing arguments".to_owned();
            };
            match (JsonDoc::parse_str(base_raw), JsonDoc::parse_str(patch_raw)) {
                (Ok(mut base), Ok(patch)) => {
                    base.patch_merge_doc(&patch);
                    format!("OK\t{}", base.to_json_string())
                }
                (Err(err), _) | (_, Err(err)) => format!("ERR\t{err}"),
            }
        }
        "SET" => {
            let (Some(base_raw), Some(key), Some(val_raw)) =
                (parts.next(), parts.next(), parts.next())
            else {
                return "ERR\tmissing arguments".to_owned();
            };
            match (JsonDoc::parse_str(base_raw), JsonDoc::parse_str(val_raw)) {
                (Ok(mut base), Ok(val)) => match base.set(key, val.into_value()) {
                    Ok(_) => format!("OK\t{}", base.to_json_string()),
                    Err(err) => format!("ERR\t{err}"),
                },
                (Err(err), _) | (_, Err(err)) => format!("ERR\t{err}"),
            }
        }
        "REMOVE" => {
            let (Some(base_raw), Some(key)) = (parts.next(), parts.next()) else {
                return "ERR\tmissing arguments".to_owned();
            };
            match JsonDoc::parse_str(base_raw) {
                Ok(mut base) => match base.remove(key) {
                    Ok(_) => format!("OK\t{}", base.to_json_string()),
                    Err(err) => format!("ERR\t{err}"),
                },
                Err(err) => format!("ERR\t{err}"),
            }
        }
        other => format!("ERR\tunknown command: {other}"),
    }
}
