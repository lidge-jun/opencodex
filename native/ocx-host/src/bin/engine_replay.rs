#![forbid(unsafe_code)]

use std::io::{self, BufRead, Read, Write};
use std::process::ExitCode;

use ocx_host::replay::panic_guard::{install_replay_panic_hook, scrub_replay_stderr_error};
use ocx_host::replay::{
    ReplayOutcome, ReplayTurnRecord, ReplayTurnResult, WIRE_SCHEMA_VERSION, replay_turn,
};

const MAX_RECORD_LINE_BYTES: usize = 16 * 1024 * 1024;
const RETAINED_BUFFER_CAP: usize = 64 * 1024;

enum BoundedLine {
    Eof,
    Oversized,
    Ok,
}

fn discard_until_newline<R: BufRead>(reader: &mut R) -> io::Result<()> {
    loop {
        let buf = match reader.fill_buf() {
            Ok(buf) => buf,
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            Err(err) => return Err(err),
        };
        if buf.is_empty() {
            return Ok(());
        }
        if let Some(pos) = buf.iter().position(|&b| b == b'\n') {
            reader.consume(pos + 1);
            return Ok(());
        }
        let len = buf.len();
        reader.consume(len);
    }
}

fn read_bounded_line<R: BufRead>(
    reader: &mut R,
    raw: &mut Vec<u8>,
    max_bytes: usize,
) -> io::Result<BoundedLine> {
    raw.clear();
    if raw.capacity() > RETAINED_BUFFER_CAP {
        raw.shrink_to(RETAINED_BUFFER_CAP);
    }
    let cap = max_bytes.saturating_add(1) as u64;
    let read = reader.by_ref().take(cap).read_until(b'\n', raw)?;
    if read == 0 {
        return Ok(BoundedLine::Eof);
    }
    if raw.len() > max_bytes {
        let ended_at_newline = raw.last() == Some(&b'\n');
        raw.clear();
        raw.shrink_to(RETAINED_BUFFER_CAP);
        if !ended_at_newline {
            discard_until_newline(reader)?;
        }
        return Ok(BoundedLine::Oversized);
    }
    Ok(BoundedLine::Ok)
}

fn process_ndjson_stream<R: BufRead, W: Write>(reader: R, writer: W) -> io::Result<()> {
    process_ndjson_stream_with_limit(reader, writer, MAX_RECORD_LINE_BYTES)
}

fn process_ndjson_stream_with_limit<R: BufRead, W: Write>(
    mut reader: R,
    mut writer: W,
    max_bytes: usize,
) -> io::Result<()> {
    let mut raw = Vec::new();
    loop {
        match read_bounded_line(&mut reader, &mut raw, max_bytes)? {
            BoundedLine::Eof => break,
            BoundedLine::Oversized => {
                let result = ReplayTurnResult {
                    schema_version: WIRE_SCHEMA_VERSION,
                    turn_id: "oversized".to_owned(),
                    outcome: ReplayOutcome::Unsupported,
                    unsupported_reason: Some("record_exceeds_limit".to_owned()),
                    dispatch_count: 0,
                    recorded_dispatch_count: 0,
                    diffs: Vec::new(),
                };
                writeln!(
                    writer,
                    "{}",
                    serde_json::to_string(&result).unwrap_or_default()
                )?;
                writer.flush()?;
                continue;
            }
            BoundedLine::Ok => {}
        }
        let line = match std::str::from_utf8(&raw) {
            Ok(s) => s.trim(),
            Err(_) => {
                let result = ReplayTurnResult {
                    schema_version: WIRE_SCHEMA_VERSION,
                    turn_id: "invalid-utf8".to_owned(),
                    outcome: ReplayOutcome::Unsupported,
                    unsupported_reason: Some("invalid_utf8_record".to_owned()),
                    dispatch_count: 0,
                    recorded_dispatch_count: 0,
                    diffs: Vec::new(),
                };
                writeln!(
                    writer,
                    "{}",
                    serde_json::to_string(&result).unwrap_or_default()
                )?;
                writer.flush()?;
                continue;
            }
        };
        if line.is_empty() {
            continue;
        }
        let result = match serde_json::from_str::<ReplayTurnRecord>(line) {
            Ok(record) => replay_turn(&record),
            Err(_) => {
                let _ = writeln!(
                    io::stderr().lock(),
                    "{}",
                    scrub_replay_stderr_error("invalid_json_record")
                );
                ReplayTurnResult {
                    schema_version: WIRE_SCHEMA_VERSION,
                    turn_id: "malformed".to_owned(),
                    outcome: ReplayOutcome::Unsupported,
                    unsupported_reason: Some("invalid_json_record".to_owned()),
                    dispatch_count: 0,
                    recorded_dispatch_count: 0,
                    diffs: Vec::new(),
                }
            }
        };
        writeln!(
            writer,
            "{}",
            serde_json::to_string(&result).unwrap_or_default()
        )?;
        writer.flush()?;
    }
    Ok(())
}

fn main() -> ExitCode {
    install_replay_panic_hook();
    if let Some(arg) = std::env::args().nth(1) {
        if arg == "--version" {
            println!("engine_replay {}", env!("CARGO_PKG_VERSION"));
            return ExitCode::SUCCESS;
        }
        if arg == "--help" || arg == "-h" {
            println!("Usage: engine_replay [--version]");
            return ExitCode::SUCCESS;
        }
        let _ = writeln!(
            io::stderr().lock(),
            "{}",
            scrub_replay_stderr_error("unexpected_arg")
        );
        return ExitCode::from(2);
    }

    let stdin = io::stdin();
    let stdout = io::stdout();
    if process_ndjson_stream(stdin.lock(), stdout.lock()).is_err() {
        let _ = writeln!(
            io::stderr().lock(),
            "{}",
            scrub_replay_stderr_error("io_error")
        );
        return ExitCode::from(1);
    }
    ExitCode::SUCCESS
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;
    use std::io::Cursor;

    use ocx_host::replay::{
        RecordedPlaybackTransport, ReplayHttpRequest, ReplayHttpResponse, ReplayOutcome,
        ReplayRouteInfo, ReplayTransport, ReplayTurnRecord, ReplayUpstreamExchange,
        WIRE_SCHEMA_VERSION, replay_turn, replay_turn_with_transport,
    };

    use super::{process_ndjson_stream, process_ndjson_stream_with_limit};

    fn sample_sse_stream() -> String {
        concat!(
            "event: response.created\n",
            "data: {\"type\":\"response.created\",\"response\":{\"id\":\"resp_1\",\"status\":\"in_progress\"}}\n\n",
            "event: response.output_text.delta\n",
            "data: {\"type\":\"response.output_text.delta\",\"delta\":\"hello\"}\n\n",
            "event: response.completed\n",
            "data: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_1\",\"status\":\"completed\",\"usage\":{\"input_tokens\":10,\"output_tokens\":5,\"total_tokens\":15}}}\n\n",
            "data: [DONE]\n\n"
        )
        .to_owned()
    }

    fn base_turn(turn_id: &str) -> ReplayTurnRecord {
        let inbound_body = r#"{"model":"openai/gpt-5","temperature":0.7,"input":"hi"}"#.to_owned();
        let upstream_body = r#"{"model":"gpt-5","temperature":0.7,"input":"hi"}"#.to_owned();
        let sse = sample_sse_stream();
        ReplayTurnRecord {
            schema_version: WIRE_SCHEMA_VERSION,
            turn_id: turn_id.to_owned(),
            route: ReplayRouteInfo {
                adapter: "openai-responses".to_owned(),
                provider: "openai".to_owned(),
                model: "gpt-5".to_owned(),
                requested_model: "openai/gpt-5".to_owned(),
                stream: true,
                supported: true,
            },
            inbound: ReplayHttpRequest {
                method: "POST".to_owned(),
                url: "/v1/responses".to_owned(),
                headers: vec![],
                body: inbound_body,
            },
            upstream_exchanges: vec![ReplayUpstreamExchange {
                attempt: 1,
                request: ReplayHttpRequest {
                    method: "POST".to_owned(),
                    url: "https://api.example.test/v1/responses".to_owned(),
                    headers: vec![],
                    body: upstream_body,
                },
                response: ReplayHttpResponse {
                    status: 200,
                    headers: vec![("content-type".to_owned(), "text/event-stream".to_owned())],
                    body: sse.clone(),
                    is_event_stream: true,
                },
            }],
            downstream: ReplayHttpResponse {
                status: 200,
                headers: vec![("content-type".to_owned(), "text/event-stream".to_owned())],
                body: sse,
                is_event_stream: true,
            },
            expected_dispatches: None,
        }
    }

    #[test]
    fn clean_turn_matches_with_zero_connect_attempts() {
        let record = base_turn("t-clean");
        let mut transport = RecordedPlaybackTransport::new(record.upstream_exchanges.clone());
        let result = replay_turn_with_transport(&record, &mut transport);
        assert_eq!(transport.connect_attempts(), 0);
        assert_eq!(transport.dispatch_count(), 1);
        assert_eq!(result.outcome, ReplayOutcome::Match);
        assert!(result.diffs.is_empty());
    }

    #[test]
    fn extra_dispatch_returns_extra_dispatch_without_sending() {
        let mut record = base_turn("t-extra");
        record.expected_dispatches = Some(2);
        let mut transport = RecordedPlaybackTransport::new(record.upstream_exchanges.clone());
        let result = replay_turn_with_transport(&record, &mut transport);
        assert_eq!(transport.connect_attempts(), 0);
        assert_eq!(result.outcome, ReplayOutcome::Mismatch);
        assert!(
            result
                .diffs
                .iter()
                .any(|d| d.checkpoint == "extra_dispatch")
        );
    }

    #[test]
    fn detects_all_five_seeded_mismatch_checkpoints() {
        // 1. Key order mismatch
        let mut key_order = base_turn("t-order");
        key_order.upstream_exchanges[0].request.body =
            r#"{"temperature":0.7,"model":"gpt-5","input":"hi"}"#.to_owned();
        let res_order = replay_turn(&key_order);
        assert_eq!(res_order.outcome, ReplayOutcome::Mismatch);
        assert!(
            res_order
                .diffs
                .iter()
                .any(|d| d.checkpoint == "key_order" && d.diff_class == "order")
        );

        // 2. Numeric drift
        let mut numeric = base_turn("t-num");
        numeric.upstream_exchanges[0].request.body =
            r#"{"model":"gpt-5","temperature":0.70,"input":"hi"}"#.to_owned();
        let res_num = replay_turn(&numeric);
        assert_eq!(res_num.outcome, ReplayOutcome::Mismatch);
        assert!(
            res_num
                .diffs
                .iter()
                .any(|d| d.checkpoint == "numeric_drift" && d.diff_class == "number")
        );

        // 3. Missing SSE event
        let mut missing_evt = base_turn("t-missing-sse");
        missing_evt.downstream.body = concat!(
            "event: response.created\n",
            "data: {\"type\":\"response.created\",\"response\":{\"id\":\"resp_1\",\"status\":\"in_progress\"}}\n\n",
            "event: response.completed\n",
            "data: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_1\",\"status\":\"completed\",\"usage\":{\"input_tokens\":10,\"output_tokens\":5,\"total_tokens\":15}}}\n\n",
            "data: [DONE]\n\n"
        )
        .to_owned();
        let res_missing = replay_turn(&missing_evt);
        assert_eq!(res_missing.outcome, ReplayOutcome::Mismatch);
        assert!(
            res_missing
                .diffs
                .iter()
                .any(|d| d.checkpoint == "missing_sse_event" && d.diff_class == "missing")
        );

        // 4. Duplicate terminal event
        let mut dup_term = base_turn("t-dup-terminal");
        dup_term.downstream.body.push_str(
            "event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_1\",\"status\":\"completed\",\"usage\":{\"input_tokens\":10,\"output_tokens\":5,\"total_tokens\":15}}}\n\n",
        );
        let res_dup = replay_turn(&dup_term);
        assert_eq!(res_dup.outcome, ReplayOutcome::Mismatch);
        assert!(
            res_dup
                .diffs
                .iter()
                .any(|d| d.checkpoint == "duplicate_terminal" && d.diff_class == "extra")
        );

        // 5. Missing usage
        let mut missing_usage = base_turn("t-missing-usage");
        missing_usage.downstream.body = concat!(
            "event: response.created\n",
            "data: {\"type\":\"response.created\",\"response\":{\"id\":\"resp_1\",\"status\":\"in_progress\"}}\n\n",
            "event: response.output_text.delta\n",
            "data: {\"type\":\"response.output_text.delta\",\"delta\":\"hello\"}\n\n",
            "event: response.completed\n",
            "data: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_1\",\"status\":\"completed\"}}\n\n",
            "data: [DONE]\n\n"
        )
        .to_owned();
        let res_usage = replay_turn(&missing_usage);
        assert_eq!(res_usage.outcome, ReplayOutcome::Mismatch);
        assert!(
            res_usage
                .diffs
                .iter()
                .any(|d| d.checkpoint == "missing_usage" && d.stage == "usage.row")
        );
    }

    #[test]
    fn identical_root_cause_across_100_turns_produces_single_fingerprint() {
        let mut fingerprints = HashSet::new();
        for idx in 0..100 {
            let mut turn = base_turn(&format!("turn-{idx}"));
            turn.inbound.body =
                format!(r#"{{"model":"openai/gpt-5","temperature":0.7,"input":"prompt-{idx}"}}"#);
            turn.upstream_exchanges[0].request.body =
                format!(r#"{{"model":"gpt-5","temperature":0.70,"input":"prompt-{idx}"}}"#);
            let res = replay_turn(&turn);
            assert_eq!(res.outcome, ReplayOutcome::Mismatch);
            for diff in &res.diffs {
                assert!(!diff.fingerprint.contains(&format!("prompt-{idx}")));
                assert!(!diff.detail.contains(&format!("prompt-{idx}")));
                fingerprints.insert(diff.fingerprint.clone());
            }
        }
        assert_eq!(fingerprints.len(), 1);
    }

    #[test]
    fn ndjson_stream_marks_malformed_record_unsupported_without_echoing_prompt() {
        let secret_prompt = "TOP_SECRET_USER_PROMPT_XYZ_9988";
        let input = format!("{{not valid json {secret_prompt}\n");
        let mut out = Vec::new();
        process_ndjson_stream(Cursor::new(input.as_bytes()), &mut out).unwrap();
        let rendered = String::from_utf8(out).unwrap();
        assert!(rendered.contains("\"outcome\":\"unsupported\""));
        assert!(!rendered.contains(secret_prompt));
    }

    #[test]
    fn oversized_line_is_discarded_before_full_buffering_and_next_record_succeeds() {
        let valid = serde_json::to_string(&base_turn("after-oversized")).unwrap();
        let limit = valid.len() + 16;
        let giant_prompt = format!("SECRET_OVERSIZED_PROMPT_{}", "x".repeat(limit * 3));
        let input = format!("{giant_prompt}\n{valid}\n");
        let mut out = Vec::new();
        process_ndjson_stream_with_limit(Cursor::new(input.as_bytes()), &mut out, limit).unwrap();
        let rendered = String::from_utf8(out).unwrap();
        let lines: Vec<&str> = rendered.lines().collect();
        assert_eq!(lines.len(), 2);
        assert!(lines[0].contains("\"record_exceeds_limit\""));
        assert!(!lines[0].contains("SECRET_OVERSIZED_PROMPT"));
        assert!(lines[1].contains("\"turnId\":\"after-oversized\""));
        assert!(lines[1].contains("\"outcome\":\"match\""));
    }
}
