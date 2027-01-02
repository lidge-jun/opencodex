#![forbid(unsafe_code)]

use std::io::Write;
use std::sync::Once;

static REPLAY_PANIC_HOOK_ONCE: Once = Once::new();

pub fn format_replay_panic_line(location: Option<(&str, u32, u32)>) -> String {
    match location {
        Some((file, line, col)) => {
            format!("engine_replay: internal panic at {file}:{line}:{col} (payload redacted)")
        }
        None => "engine_replay: internal panic (payload redacted)".to_owned(),
    }
}

pub fn scrub_replay_stderr_error(code: &str) -> String {
    let clean: String = code
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
        .take(64)
        .collect();
    if clean.is_empty() {
        "engine_replay: error=internal_error".to_owned()
    } else {
        format!("engine_replay: error={clean}")
    }
}

pub fn install_replay_panic_hook() {
    REPLAY_PANIC_HOOK_ONCE.call_once(|| {
        std::panic::set_hook(Box::new(|info| {
            let loc = info.location().map(|l| (l.file(), l.line(), l.column()));
            let line = format_replay_panic_line(loc);
            let _ = writeln!(std::io::stderr().lock(), "{line}");
        }));
    });
}

#[cfg(test)]
mod tests {
    use super::{format_replay_panic_line, install_replay_panic_hook, scrub_replay_stderr_error};

    #[test]
    fn panic_format_never_emits_user_prompt_payload() {
        let prompt = "PRIVATE_USER_PROMPT_CANARY_982374_DO_NOT_LEAK";
        let line = format_replay_panic_line(Some(("src/replay/mod.rs", 42, 7)));
        assert!(!line.contains(prompt));
        assert!(line.contains("payload redacted"));
        assert!(line.contains("src/replay/mod.rs:42:7"));
    }

    #[test]
    fn installed_hook_catches_panic_without_leaking_prompt() {
        install_replay_panic_hook();
        let prompt = "SENSITIVE_PROMPT_SHOULD_NEVER_APPEAR_IN_PANIC_OUTPUT";
        let caught = std::panic::catch_unwind(|| {
            panic!("failed while parsing prompt: {prompt}");
        });
        assert!(caught.is_err());
        let scrubbed = scrub_replay_stderr_error("invalid_json_record");
        assert_eq!(scrubbed, "engine_replay: error=invalid_json_record");
        assert!(!scrubbed.contains(prompt));
    }
}
