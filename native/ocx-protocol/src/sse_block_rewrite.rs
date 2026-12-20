//! In-place SSE block rewrite for typed policy terminals, matching
//! `replaceSseDataPayload` (`src/server/sse-payload-rewrite.ts:232-258`) and
//! `rewritePolicyTerminalBlock` (`src/server/relay.ts:735-748`).

use crate::json_lite::sse_data_payload;

/// First line terminator in the block (`/\r\n|\r|\n/`), defaulting to `\n`.
fn line_ending(block: &str) -> &'static str {
    let bytes = block.as_bytes();
    match bytes.iter().position(|&b| b == b'\r' || b == b'\n') {
        Some(i) if bytes[i] == b'\r' && bytes.get(i + 1) == Some(&b'\n') => "\r\n",
        Some(i) if bytes[i] == b'\r' => "\r",
        _ => "\n",
    }
}

/// `block.split(/\r\n|\r|\n/)`.
fn split_lines(block: &str) -> Vec<&str> {
    let bytes = block.as_bytes();
    let mut lines = Vec::new();
    let mut start = 0;
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'\r' => {
                lines.push(&block[start..i]);
                i += if bytes.get(i + 1) == Some(&b'\n') {
                    2
                } else {
                    1
                };
                start = i;
            }
            b'\n' => {
                lines.push(&block[start..i]);
                i += 1;
                start = i;
            }
            _ => i += 1,
        }
    }
    lines.push(&block[start..]);
    lines
}

/// Replace the data field with `payload` and the first `event:` line with
/// `event: response.failed` (prepended when absent), keeping every other line
/// (`id:`, `retry:`, comments) and the block's newline style.
pub(crate) fn rewrite_policy_terminal_block(block: &str, payload: &str) -> String {
    let newline = line_ending(block);
    let mut lines: Vec<String> = Vec::new();
    if sse_data_payload(block).as_deref() == Some(payload) {
        lines.extend(split_lines(block).into_iter().map(str::to_owned));
    } else {
        let mut replaced = false;
        for line in split_lines(block) {
            if line != "data" && !line.starts_with("data:") {
                lines.push(line.to_owned());
            } else if !replaced {
                lines.extend(
                    split_lines(payload)
                        .into_iter()
                        .map(|p| format!("data: {p}")),
                );
                replaced = true;
            }
        }
    }
    match lines.iter_mut().find(|line| line.starts_with("event:")) {
        Some(line) => *line = "event: response.failed".to_owned(),
        None => lines.insert(0, "event: response.failed".to_owned()),
    }
    lines.join(newline)
}

#[cfg(test)]
mod tests {
    use super::rewrite_policy_terminal_block;

    #[test]
    fn keeps_non_data_lines_and_newline_style() {
        let out = rewrite_policy_terminal_block(
            "id: 3\r\nevent: error\r\ndata: {\"a\":\r\ndata: 1}\r\nretry: 5",
            "{\"type\":\"response.failed\"}",
        );
        assert_eq!(
            out,
            "id: 3\r\nevent: response.failed\r\ndata: {\"type\":\"response.failed\"}\r\nretry: 5"
        );
    }

    #[test]
    fn prepends_event_line_when_absent() {
        let out = rewrite_policy_terminal_block("data: {}", "{\"x\":1}");
        assert_eq!(out, "event: response.failed\ndata: {\"x\":1}");
    }
}
