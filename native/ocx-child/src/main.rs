#![deny(unsafe_op_in_unsafe_fn)]

use std::process::ExitCode;

#[cfg(windows)]
fn keep_standard_pipes_local() -> std::io::Result<()> {
    use std::os::windows::io::{AsRawHandle, RawHandle};

    const FILE_TYPE_PIPE: u32 = 3;
    const HANDLE_FLAG_INHERIT: u32 = 1;
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetFileType(handle: RawHandle) -> u32;
        fn SetHandleInformation(handle: RawHandle, mask: u32, flags: u32) -> i32;
    }

    // Rust supplies fresh stdio for serve, but an inherited copy of the CLI's
    // output pipe can still keep the caller waiting for EOF until serve exits.
    // Do this once in the binary before threads start, never in a library caller.
    for handle in [
        std::io::stdin().as_raw_handle(),
        std::io::stdout().as_raw_handle(),
        std::io::stderr().as_raw_handle(),
    ] {
        // SAFETY: these process-owned handles are borrowed, never closed.
        // Non-pipe and absent handles require no change.
        if unsafe { GetFileType(handle) } == FILE_TYPE_PIPE
            && unsafe { SetHandleInformation(handle, HANDLE_FLAG_INHERIT, 0) } == 0
        {
            return Err(std::io::Error::last_os_error());
        }
    }
    Ok(())
}

fn main() -> ExitCode {
    #[cfg(windows)]
    if let Err(err) = keep_standard_pipes_local() {
        eprintln!("failed to isolate child CLI pipes: {err}");
        return ExitCode::FAILURE;
    }
    let args: Vec<String> = std::env::args().skip(1).collect();
    let code = ocx_child::cli::run_cli(&args);
    ExitCode::from(code)
}
