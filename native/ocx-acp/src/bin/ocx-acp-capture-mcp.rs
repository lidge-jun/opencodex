#![forbid(unsafe_code)]

//! The capture-only MCP server as a program. Its only argument is the path of the tool
//! catalog, as for `src/adapters/codebuddy/mcp-server.ts`. It ends when its input ends.

use std::io;
use std::path::Path;
use std::process::ExitCode;

use ocx_acp::{CaptureServer, load_catalog, serve_capture};

fn main() -> ExitCode {
    let mut args = std::env::args_os().skip(1);
    let (Some(path), None) = (args.next(), args.next()) else {
        eprintln!("Usage: ocx-acp-capture-mcp <tool-catalog.json>");
        return ExitCode::from(2);
    };
    let tools = match load_catalog(Path::new(&path)) {
        Ok(tools) => tools,
        Err(err) => {
            eprintln!("ocx-acp-capture-mcp: {err}");
            return ExitCode::FAILURE;
        }
    };
    let mut server = CaptureServer::new(tools);
    match serve_capture(&mut server, io::stdin().lock(), io::stdout().lock()) {
        Ok(()) => ExitCode::SUCCESS,
        Err(_) => {
            eprintln!("ocx-acp-capture-mcp: stdio failed");
            ExitCode::FAILURE
        }
    }
}
