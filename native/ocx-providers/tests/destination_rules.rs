//! P15-31 integration tests: 5-cell destination matrix across all 9 destinations
//! (canonical, renamed custom row, lookalike host, wrong port, wrong path)
//! plus EOF / `[DONE]` / status-termination distinctions for Zed / OpenCode Go / DeepSeek.
#![forbid(unsafe_code)]

use ocx_providers::quirks::destination::agentrouter::{
    AGENTROUTER_LANGUAGE_PREAMBLE, agentrouter_default_headers, apply_agentrouter_language_framing,
};
use ocx_providers::quirks::destination::google::{
    build_google_thought_signature_extra_content, extract_chat_tool_call_google_thought_signature,
    is_likely_real_thought_signature,
};
use ocx_providers::quirks::destination::mistral::{
    apply_mistral_chat_policy, mistral_native_chat_effort,
};
use ocx_providers::quirks::destination::z_ai::protect_glm_summary_budget;
use ocx_providers::quirks::destination::{
    DestinationKind, StreamTerminationInput, StreamTerminationOutcome, StreamTerminationPolicy,
    classify_destination, evaluate_stream_termination,
};
use ocx_providers::quirks::schema::sanitize_chat_tools_in_doc;
use ocx_providers::{ProviderAuthKind, ProviderConfig};
use ocx_wire::JsonDoc;

fn cfg(base_url: &str) -> ProviderConfig {
    ProviderConfig {
        adapter: "openai-chat".to_owned(),
        base_url: base_url.to_owned(),
        auth_mode: Some(ProviderAuthKind::Key),
        ..Default::default()
    }
}

/// Verifies the 5-cell matrix (canonical, renamed custom row, lookalike host, wrong port, wrong path)
/// for every single one of the 9 P15-31 destinations.
#[test]
fn five_cell_matrix_across_all_nine_destinations() {
    struct MatrixCase {
        name: &'static str,
        expected: DestinationKind,
        canonical: &'static str,
        renamed_same_host: &'static str,
        lookalike_host: &'static str,
        wrong_port: &'static str,
        wrong_path: &'static str,
    }

    let cases = [
        MatrixCase {
            name: "deepseek",
            expected: DestinationKind::DeepSeek,
            canonical: "https://api.deepseek.com/v1",
            renamed_same_host: "https://api.deepseek.com:443/v1/",
            lookalike_host: "https://api.deepseek.com.evil.test/v1",
            wrong_port: "https://api.deepseek.com:8443/v1",
            wrong_path: "https://api.deepseek.com/wrong/v1",
        },
        MatrixCase {
            name: "z.ai",
            expected: DestinationKind::ZAi,
            canonical: "https://api.z.ai/api/coding/paas/v4",
            renamed_same_host: "https://z.ai/v1",
            lookalike_host: "https://evil-z.ai/v1",
            wrong_port: "https://api.z.ai:8443/v1",
            wrong_path: "https://api.z.ai/wrong/v4",
        },
        MatrixCase {
            name: "mistral",
            expected: DestinationKind::Mistral,
            canonical: "https://api.mistral.ai/v1",
            renamed_same_host: "https://api.mistral.ai/v1/",
            lookalike_host: "https://api.mistral.ai.evil.test/v1",
            wrong_port: "https://api.mistral.ai:8443/v1",
            wrong_path: "https://api.mistral.ai/v2",
        },
        MatrixCase {
            name: "kimi-moonshot",
            expected: DestinationKind::Moonshot,
            canonical: "https://api.moonshot.ai/v1",
            renamed_same_host: "https://api.kimi.com/coding/v1",
            lookalike_host: "https://api.moonshot.ai.evil.test/v1",
            wrong_port: "https://api.moonshot.ai:8443/v1",
            wrong_path: "https://api.moonshot.ai/v2",
        },
        MatrixCase {
            name: "volcengine-ark",
            expected: DestinationKind::VolcengineArkPayg,
            canonical: "https://ark.cn-beijing.volces.com/api/v3",
            renamed_same_host: "https://ark.ap-southeast.volces.com/api/v3/",
            lookalike_host: "https://ark.cn-beijing.volces.com.evil.test/api/v3",
            wrong_port: "https://ark.cn-beijing.volces.com:8443/api/v3",
            wrong_path: "https://ark.cn-beijing.volces.com/api/coding/v3",
        },
        MatrixCase {
            name: "opencode-zen",
            expected: DestinationKind::OpenCodeZen,
            canonical: "https://opencode.ai/zen/v1",
            renamed_same_host: "https://opencode.ai/inference/v1",
            lookalike_host: "https://opencode.ai.evil.test/zen/v1",
            wrong_port: "https://opencode.ai:8443/zen/v1",
            wrong_path: "https://opencode.ai/other/v1",
        },
        MatrixCase {
            name: "opencode-go",
            expected: DestinationKind::OpenCodeGo,
            canonical: "https://opencode.ai/zen/go/v1",
            renamed_same_host: "https://opencode.ai/inference/go/v1",
            lookalike_host: "https://evil-opencode.ai/zen/go/v1",
            wrong_port: "https://opencode.ai:8443/zen/go/v1",
            wrong_path: "https://opencode.ai/zen/go/v2",
        },
        MatrixCase {
            name: "azure",
            expected: DestinationKind::Azure,
            canonical: "https://my-res.openai.azure.com/openai/v1",
            renamed_same_host: "https://foundry.services.ai.azure.com/models",
            lookalike_host: "https://my-res.openai.azure.com.evil.test/openai/v1",
            wrong_port: "https://my-res.openai.azure.com:8443/openai/v1",
            wrong_path: "https://my-res.openai.azure.com/wrong/path",
        },
        MatrixCase {
            name: "google-compat",
            expected: DestinationKind::GoogleOpenAiCompat,
            canonical: "https://generativelanguage.googleapis.com/v1beta/openai",
            renamed_same_host: "https://us-central1-aiplatform.googleapis.com/v1/projects/p/locations/us-central1/endpoints/openapi",
            lookalike_host: "https://generativelanguage.googleapis.com.evil.test/v1beta/openai",
            wrong_port: "https://generativelanguage.googleapis.com:8443/v1beta/openai",
            wrong_path: "https://generativelanguage.googleapis.com/wrong/openai",
        },
        MatrixCase {
            name: "agentrouter",
            expected: DestinationKind::AgentRouter,
            canonical: "https://agentrouter.org/v1",
            renamed_same_host: "https://edge.agentrouter.org/v1",
            lookalike_host: "https://evilagentrouter.org/v1",
            wrong_port: "https://agentrouter.org:8443/v1",
            wrong_path: "https://agentrouter.org/v2",
        },
    ];

    for c in cases {
        assert_eq!(
            classify_destination(&cfg(c.canonical)),
            c.expected,
            "{}: canonical failed",
            c.name
        );
        assert_eq!(
            classify_destination(&cfg(c.renamed_same_host)),
            c.expected,
            "{}: renamed same host failed",
            c.name
        );
        assert_eq!(
            classify_destination(&cfg(c.lookalike_host)),
            DestinationKind::Unknown,
            "{}: lookalike host MUST NOT match",
            c.name
        );
        assert_eq!(
            classify_destination(&cfg(c.wrong_port)),
            DestinationKind::Unknown,
            "{}: wrong port MUST NOT match",
            c.name
        );
        assert_eq!(
            classify_destination(&cfg(c.wrong_path)),
            DestinationKind::Unknown,
            "{}: wrong path MUST NOT match",
            c.name
        );
    }

    // Degenerate leading-dot subdomains MUST NOT match any destination
    for degenerate in [
        "https://.z.ai/v1",
        "https://.openai.azure.com/openai/v1",
        "https://.agentrouter.org/v1",
    ] {
        assert_eq!(
            classify_destination(&cfg(degenerate)),
            DestinationKind::Unknown,
            "degenerate leading-dot host {degenerate} MUST NOT match"
        );
    }
}

#[test]
fn destination_specific_behaviors_apply_on_canonical_and_noop_on_lookalike() {
    // 1. DeepSeek Artifact relaxation
    let ds_raw = r#"{"tools":[{"type":"function","function":{"name":"Artifact","strict":true,"parameters":{"type":"object","properties":{"code":{"type":"string","pattern":"^[a-z]+$"}},"anyOf":[{"required":["code"]}]}}}]}"#;
    let mut ds_pos = JsonDoc::parse_str(ds_raw).unwrap();
    assert!(sanitize_chat_tools_in_doc(
        &mut ds_pos,
        &cfg("https://api.deepseek.com/v1"),
        "deepseek-chat"
    ));
    let ds_out = ds_pos.to_json_string();
    assert!(!ds_out.contains("pattern") && !ds_out.contains("anyOf") && !ds_out.contains("strict"));

    let mut ds_neg = JsonDoc::parse_str(ds_raw).unwrap();
    assert!(!sanitize_chat_tools_in_doc(
        &mut ds_neg,
        &cfg("https://api.deepseek.com.evil.test/v1"),
        "deepseek-chat"
    ));
    assert_eq!(ds_neg.to_json_string(), ds_raw);

    // 2. Z.AI GLM-5.3-Flash checkpoint budget protection
    let long_conv = format!("<conversation>{}</conversation>", "x".repeat(2050));
    let zai_raw = format!(
        r#"{{"model":"glm-5.3-flash","max_tokens":512,"messages":[{{"role":"system","content":"Create a checkpoint summary."}},{{"role":"user","content":"{long_conv}"}}]}}"#
    );
    let mut zai_pos = JsonDoc::parse_str(&zai_raw).unwrap();
    assert!(protect_glm_summary_budget(
        &mut zai_pos,
        "https://api.z.ai/api/coding/paas/v4",
        Some("high")
    ));
    assert_eq!(
        zai_pos.get("max_tokens").and_then(|v| v.as_f64()),
        Some(8192.0)
    );

    let mut zai_neg = JsonDoc::parse_str(&zai_raw).unwrap();
    assert!(!protect_glm_summary_budget(
        &mut zai_neg,
        "https://evil-z.ai/api/coding/paas/v4",
        Some("high")
    ));
    assert_eq!(zai_neg.to_json_string(), zai_raw);

    // 3. Mistral policy rename/omit/message-strip & effort clamping
    let mistral_raw = r#"{"model":"mistral-large-4","max_completion_tokens":2048,"user":"u1","store":true,"top_k":40,"messages":[{"role":"assistant","content":"hi","reasoning_content":"secret"}]}"#;
    let mut m_cfg = cfg("https://api.mistral.ai/v1");
    m_cfg.reasoning_efforts = Some(vec!["low".to_owned(), "high".to_owned()]);
    let mut m_pos = JsonDoc::parse_str(mistral_raw).unwrap();
    assert!(apply_mistral_chat_policy(&mut m_pos, &m_cfg));
    assert_eq!(
        m_pos.get("max_tokens").and_then(|v| v.as_f64()),
        Some(2048.0)
    );
    assert!(m_pos.get("max_completion_tokens").is_none());
    assert!(m_pos.get("user").is_none());
    assert!(m_pos.get("store").is_none());
    assert!(m_pos.get("top_k").is_none());
    assert!(
        m_pos.get("messages").unwrap().as_array().unwrap()[0]
            .as_object()
            .unwrap()
            .get("reasoning_content")
            .is_none()
    );
    assert_eq!(
        mistral_native_chat_effort(&m_cfg, "mistral-large-4", "medium").as_deref(),
        Some("low")
    );
    assert_eq!(
        mistral_native_chat_effort(&m_cfg, "mistral-large-4", "none").as_deref(),
        Some("none")
    );

    let mut m_neg = JsonDoc::parse_str(mistral_raw).unwrap();
    assert!(!apply_mistral_chat_policy(
        &mut m_neg,
        &cfg("https://api.mistral.ai:8443/v1")
    ));
    assert_eq!(m_neg.to_json_string(), mistral_raw);

    // 4. Moonshot $ref + siblings expansion + MFJS type inference
    let moon_raw = r##"{"tools":[{"type":"function","function":{"name":"run","parameters":{"type":"object","$defs":{"item":{"type":"string","minLength":2}},"properties":{"x":{"$ref":"#/$defs/item","minLength":5,"maxLength":10},"mode":{"enum":["a","b"]}}}}}]}"##;
    let mut moon_pos = JsonDoc::parse_str(moon_raw).unwrap();
    assert!(sanitize_chat_tools_in_doc(
        &mut moon_pos,
        &cfg("https://api.moonshot.ai/v1"),
        "kimi-k2"
    ));
    let moon_s = moon_pos.to_json_string();
    assert!(moon_s.contains(r#""minLength":5"#));
    assert!(moon_s.contains(r#""mode":{"enum":["a","b"],"type":"string"}"#));

    // 5. Azure strips root union and strict
    let az_raw = r#"{"tools":[{"type":"function","function":{"name":"t","strict":true,"parameters":{"oneOf":[{"type":"object","properties":{"a":{"type":"string"}}}]}}}]}"#;
    let mut az_pos = JsonDoc::parse_str(az_raw).unwrap();
    assert!(sanitize_chat_tools_in_doc(
        &mut az_pos,
        &cfg("https://res.openai.azure.com/openai/v1"),
        "gpt-5"
    ));
    assert!(!az_pos.to_json_string().contains("oneOf"));
    assert!(!az_pos.to_json_string().contains("strict"));

    // 6. Google thought signature
    let sig = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789+/==";
    assert!(is_likely_real_thought_signature(sig));
    assert!(!is_likely_real_thought_signature("call_1234567890123456"));
    assert!(!is_likely_real_thought_signature(
        "skip_thought_signature_validator"
    ));
    let extra = build_google_thought_signature_extra_content(
        sig,
        "https://generativelanguage.googleapis.com/v1beta/openai",
    )
    .expect("google canonical");
    let mut tc = ocx_wire::JsonObject::new();
    tc.set("extra_content", ocx_wire::JsonValue::Object(extra));
    assert_eq!(
        extract_chat_tool_call_google_thought_signature(
            &tc,
            "https://generativelanguage.googleapis.com/v1beta/openai"
        )
        .as_deref(),
        Some(sig)
    );
    assert!(
        extract_chat_tool_call_google_thought_signature(
            &tc,
            "https://generativelanguage.googleapis.com.evil.test/v1beta/openai"
        )
        .is_none()
    );

    // 7. AgentRouter headers + preamble framing
    let ar_hdrs = agentrouter_default_headers("https://agentrouter.org/v1", None);
    assert_eq!(
        ar_hdrs.get("originator").map(String::as_str),
        Some("codex_cli_rs")
    );
    assert!(agentrouter_default_headers("https://evilagentrouter.org/v1", None).is_empty());

    let ar_raw = r#"{"messages":[{"role":"user","content":"hello"}]}"#;
    let mut ar_doc = JsonDoc::parse_str(ar_raw).unwrap();
    assert!(apply_agentrouter_language_framing(
        &mut ar_doc,
        "https://agentrouter.org/v1"
    ));
    assert!(
        ar_doc
            .to_json_string()
            .contains(AGENTROUTER_LANGUAGE_PREAMBLE)
    );
    // Idempotent second call
    assert!(!apply_agentrouter_language_framing(
        &mut ar_doc,
        "https://agentrouter.org/v1"
    ));
}

#[test]
fn stream_termination_distinctions_zed_opencode_go_and_deepseek() {
    // OpenCode Go (EOF tolerant): complete JSON object tool args recover cleanly on EOF without [DONE]
    assert_eq!(
        evaluate_stream_termination(
            StreamTerminationPolicy::OpenAiChatEofTolerant,
            &StreamTerminationInput {
                pending_tool_call_arguments: &[r#"{"path":"README.md"}"#],
                ..Default::default()
            }
        ),
        StreamTerminationOutcome::Complete
    );
    // OpenCode Go: truncated or non-object JSON args MUST fail even with EOF tolerance!
    assert!(matches!(
        evaluate_stream_termination(
            StreamTerminationPolicy::OpenAiChatEofTolerant,
            &StreamTerminationInput {
                pending_tool_call_arguments: &[r#"{"path":"README"#],
                ..Default::default()
            }
        ),
        StreamTerminationOutcome::Error(_)
    ));
    assert!(matches!(
        evaluate_stream_termination(
            StreamTerminationPolicy::OpenAiChatEofTolerant,
            &StreamTerminationInput {
                pending_tool_call_arguments: &["[1,2,3]"],
                ..Default::default()
            }
        ),
        StreamTerminationOutcome::Error(_)
    ));

    // DeepSeek Chat (strict): even complete JSON object tool args MUST fail on EOF without [DONE]/finish_reason
    assert!(matches!(
        evaluate_stream_termination(
            StreamTerminationPolicy::StrictOpenAiChat,
            &StreamTerminationInput {
                pending_tool_call_arguments: &[r#"{"path":"README.md"}"#],
                ..Default::default()
            }
        ),
        StreamTerminationOutcome::Error(_)
    ));
    // DeepSeek Chat with [DONE] succeeds
    assert_eq!(
        evaluate_stream_termination(
            StreamTerminationPolicy::StrictOpenAiChat,
            &StreamTerminationInput {
                saw_done_sentinel: true,
                pending_tool_call_arguments: &[r#"{"path":"README.md"}"#],
                ..Default::default()
            }
        ),
        StreamTerminationOutcome::Complete
    );

    // DeepSeek / OpenCode Go Responses terminal repair (graceMs = 5000)
    assert_eq!(
        evaluate_stream_termination(
            StreamTerminationPolicy::ResponsesTerminalRepair { grace_ms: 5000 },
            &StreamTerminationInput {
                responses_graph_complete: true,
                quiet_elapsed_ms: 4999,
                ..Default::default()
            }
        ),
        StreamTerminationOutcome::Pending
    );
    assert_eq!(
        evaluate_stream_termination(
            StreamTerminationPolicy::ResponsesTerminalRepair { grace_ms: 5000 },
            &StreamTerminationInput {
                responses_graph_complete: true,
                quiet_elapsed_ms: 5000,
                ..Default::default()
            }
        ),
        StreamTerminationOutcome::SynthesizeCompleted
    );

    // Zed Hosted AI: `args_done` without item status/response.completed emits Incomplete("adapter_eof")
    assert_eq!(
        evaluate_stream_termination(
            StreamTerminationPolicy::ZedStatusTermination,
            &StreamTerminationInput {
                saw_done_sentinel: true,
                has_unclosed_args_done_calls: true,
                all_calls_status_closed: false,
                ..Default::default()
            }
        ),
        StreamTerminationOutcome::Incomplete {
            reason: "adapter_eof"
        }
    );
    assert_eq!(
        evaluate_stream_termination(
            StreamTerminationPolicy::ZedStatusTermination,
            &StreamTerminationInput {
                all_calls_status_closed: true,
                has_unclosed_args_done_calls: false,
                ..Default::default()
            }
        ),
        StreamTerminationOutcome::Complete
    );
}
