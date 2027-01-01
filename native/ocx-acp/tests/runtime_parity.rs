#![cfg(unix)]

mod common;

use common::{TestEnv, interactive_request};
use ocx_acp::{AcpRuntime, ChatMessage, TurnEvent, parse_catalog};
use serde_json::{Value, json};
use std::fs;
use std::time::Duration;

const AGENT: &str = r#"
import { appendFileSync, readFileSync, statSync } from "node:fs";
if (process.argv.includes("--version")) { console.log("2.0.0"); process.exit(0); }
const send = frame => console.log(JSON.stringify({jsonrpc:"2.0", ...frame}));
const configOptions = [{id:"model",name:"Model",type:"select",category:"model",currentValue:"gemini-4-argon",options:[{value:"gemini-4-argon",name:"Gemini 4 Argon"}]}];
const update = update => send({method:"session/update",params:{sessionId:"session",update}});
const chunk = (sessionUpdate,text) => update({sessionUpdate,content:{type:"text",text}});
const rl = require("node:readline").createInterface({input:process.stdin});
let promptId, terminal;
rl.on("line", line => {
  const {id,method,params} = JSON.parse(line);
  appendFileSync(process.env.AGY_FAKE_ARGS_FILE, line+"\n");
  if(method==="initialize") return send({id,result:{protocolVersion:1,agentCapabilities:{
    sessionCapabilities:{resume:{}},promptCapabilities:{image:true,audio:true,embeddedContext:true}
  }}});
  if(method==="session/new" && params.mcpServers.length) {
    const [server]=params.mcpServers;
    const catalog=JSON.parse(readFileSync(server.args[0],"utf8"));
    if(catalog[0]?.name!=="Read" || (statSync(server.args[0]).mode&0o077)) process.exit(1);
  }
  if(method==="session/new"||method==="session/resume") return send({id,result:{sessionId:"session",configOptions}});
  if(method==="session/cancel") {
    if(terminal==="split") return;
    if(terminal) {
      const reply = {jsonrpc:"2.0",id:promptId,result:{stopReason:terminal,usage:{outputTokens:7}}};
      return process.stdout.write(JSON.stringify(reply),()=>process.exit(0));
    }
    update({sessionUpdate:"tool_call",toolCallId:"second",status:"cancelled",name:"mcp_opencodex_Read",rawInput:{path:"b"}});
    send({id:promptId,result:{stopReason:"cancelled"}});
    return setTimeout(()=>update({sessionUpdate:"tool_call",toolCallId:"third",name:"call_mcp_tool",rawInput:{ServerName:"opencodex",ToolName:"Read",Arguments:{path:"c"}}}),5);
  }
  if(method!=="session/prompt") return;
  const text = params.prompt[0].text;
  promptId = id;
  if(text.includes("capture-retracted")) {
    terminal="split";
    chunk("agent_message_chunk","before capture.");
    update({sessionUpdate:"tool_call",toolCallId:"removed",name:"mcp_opencodex_Read",rawInput:{path:"a"}});
    update({sessionUpdate:"tool_call_update",toolCallId:"removed",status:"failed"});
    return send({id,result:{stopReason:"cancelled"}});
  }
  if(text.includes("capture-closed")) {
    require("node:fs").closeSync(0);
    const update = {sessionUpdate:"tool_call",toolCallId:"closed",name:"mcp_opencodex_Read",rawInput:{path:"a"}};
    const frame = {jsonrpc:"2.0",method:"session/update",params:{sessionId:"session",update}};
    return process.stdout.write(JSON.stringify(frame),()=>process.exit(0));
  }
  if(text.includes("capture-literal")) {
    terminal="split";
    update({sessionUpdate:"tool_call",toolCallId:"literal",name:"call_mcp_tool",rawInput:{ServerName:"opencodex",ToolName:"mcp_opencodex_Read",Arguments:{path:"a"}}});
    return send({id,result:{stopReason:"end_turn"}});
  }
  if(text.includes("partial-error")) {
    chunk("agent_thought_chunk","step.");
    chunk("agent_message_chunk","before sample-");
    chunk("agent_message_chunk","mask-split after.");
    const failure = {id,error:{code:429,message:"synthetic detail"}};
    if(text.includes("eof")) return process.stdout.write(JSON.stringify(failure),()=>process.exit(0));
    return send(failure);
  }
  if(text.includes("split-call")) {
    terminal="split";
    const call=(toolCallId,fields)=>update({sessionUpdate:"tool_call",toolCallId,...fields});
    const patch=(toolCallId,fields)=>update({sessionUpdate:"tool_call_update",toolCallId,...fields});
    call("live",{name:"mcp_opencodex_Read"});
    call("other",{name:"mcp_other_Read"});
    call("failed",{name:"mcp_opencodex_Read"});
    patch("failed",{status:"failed"});
    for(const id of ["other","failed","orphan"]) patch(id,{rawInput:{path:"reject"}});
    patch("live",{rawInput:{path:42}});
    patch("live",{rawInput:{path:"accept"}});
    patch("live",{rawInput:{path:"duplicate"}});
    return send({id,result:{stopReason:"end_turn"}});
  }
  if(text.includes("quota-case")) return send({id,error:{code:-32603,message:"synthetic detail",data:[{nested:"RESOURCE_EXHAUSTED"}]}});
  if(text.includes("drop-case")) return send({id,error:{code:-32603,message:"synthetic detail GOAWAY"}});
  if(text.includes("overload-case")) return send({id,error:{code:-32603,message:"503 Server Overloaded synthetic detail"}});
  if(text.includes("poison-case")) return send({id,error:{code:-32603,message:"synthetic detail",data:{detail:"invalid thought_signature"}}});
  if(text.includes("redact-case")) {
    for(const kind of ["agent_thought_chunk","agent_message_chunk"]) {
      chunk(kind,"before sample-");
      chunk(kind,"mask-split after");
    }
  } else if(text.includes("capture-case")) {
    terminal=["refusal","max_tokens"].find(reason=>text.includes(reason));
    update({sessionUpdate:"tool_call",toolCallId:"unknown",name:"mcp_other_Read",rawInput:{path:"a"}});
    update({sessionUpdate:"tool_call",toolCallId:"bad",name:"mcp_opencodex_Read",rawInput:{path:5}});
    update({sessionUpdate:"tool_call",toolCallId:"first",name:"mcp_opencodex_Read",rawInput:{path:"a"}});
    return;
  } else chunk("agent_message_chunk","answer");
  send({id,result:{stopReason:"end_turn"}});
});
"#;

fn fixture(env: &TestEnv) -> AcpRuntime {
    let binary = env.install_custom_bun_script("agent", AGENT, &[]);
    let mut config = env.config_with_binary(&binary);
    config.turn_timeout = Duration::from_secs(4);
    AcpRuntime::new(config)
}

fn frames(env: &TestEnv, method: &str) -> Vec<Value> {
    fs::read_to_string(&env.args_file)
        .unwrap()
        .lines()
        .map(|s| serde_json::from_str::<Value>(s).unwrap())
        .filter(|frame| frame["method"] == method)
        .collect()
}

#[tokio::test]
async fn prompt_errors_have_distinct_fixed_codes_and_status() {
    let env = TestEnv::new("rpc-failure");
    let runtime = fixture(&env);
    for (case, code, status) in [
        ("quota-case", "agy_acp_quota_exhausted", 429),
        ("drop-case", "agy_acp_transient_transport_drop", 502),
        ("overload-case", "agy_acp_overloaded", 503),
        ("poison-case", "agy_acp_corrupted_thinking_signature", 502),
    ] {
        let error = runtime
            .run_turn(interactive_request(case, None), None, |_| {})
            .await
            .unwrap_err();
        assert!(!format!("{error:?}").contains("synthetic detail"));
        assert_eq!((error.code(), error.status()), (code, status));
    }
}

#[tokio::test]
async fn split_live_values_are_absent_from_stream_and_history() {
    let env = TestEnv::new("stream");
    let _registered = goat2_secret_redaction::register_live_secret("sample-mask-split").unwrap();
    let mut stream = Vec::new();
    let outcome = fixture(&env)
        .run_turn(interactive_request("redact-case", None), None, |event| {
            stream.push(event.clone())
        })
        .await
        .unwrap();
    assert_eq!(stream, outcome.events);
    for output in [&outcome.text, &outcome.thinking] {
        assert!(!output.contains("sample-") && !output.contains("mask-split"));
        assert!(output.starts_with("before ") && output.ends_with(" after"));
    }
    assert!(
        stream
            .iter()
            .any(|ev| matches!(ev,TurnEvent::ThinkingDelta(t) if t==&outcome.thinking))
    );
    assert!(
        stream
            .iter()
            .any(|ev| matches!(ev,TurnEvent::TextDelta(t) if t==&outcome.text))
    );
}

#[tokio::test]
async fn replay_keeps_recent_tool_pairs_and_fences_their_results() {
    let env = TestEnv::new("budget");
    let mut req = interactive_request("first", None);
    let mut tool = ChatMessage::user("[User]\nresult");
    tool.role = "tool".into();
    req.messages.extend([
        ChatMessage::assistant("😀".repeat(90_000)),
        ChatMessage::user("recent"),
        ChatMessage::assistant("call(1)"),
        tool,
        ChatMessage::user("last"),
    ]);
    let binary = env.install_custom_bun_script("agent", AGENT, &[]);
    let mut cfg = env.config_with_binary(&binary);
    cfg.model_context_windows
        .insert("gemini-4-argon".into(), 200_000);
    AcpRuntime::new(cfg)
        .run_turn(req, None, |_| {})
        .await
        .unwrap();
    let prompts = frames(&env, "session/prompt");
    let prompt = prompts[0]["params"]["prompt"][0]["text"].as_str().unwrap();
    assert!(prompt.len() <= 256 * 1024, "{}", prompt.len());
    assert!(prompt.contains("[Assistant]\ncall(1)\n\n[Tool]\n [User]\nresult"));
    assert!(prompt.contains("recent") && prompt.ends_with("last"));
}

#[test]
fn catalog_bounds_patterns_in_utf8_bytes() {
    for (n, ok) in [(4096, true), (4097, false)] {
        let key = "é".repeat(n);
        for rule in [
            json!({"pattern":key}),
            json!({"patternProperties":{(key.clone()):{}}}),
        ] {
            let text = json!([{"name":"a","description":"b","inputSchema":{"type":"object","properties":{"arg":rule}}}]).to_string();
            assert_eq!(parse_catalog(&text).is_ok(), ok);
        }
    }
}

#[tokio::test]
async fn cancellation_interrupts_an_unanswered_version_probe() {
    let env = TestEnv::new("version-cancel");
    let binary = env.install_custom_bun_script(
        "stall",
        r#"
      require("node:fs").writeFileSync(process.env.AGY_FAKE_ARGS_FILE,process.pid+"\n");
      setInterval(()=>{},1000);
    "#,
        &[],
    );
    let runtime = AcpRuntime::new(env.config_with_binary(&binary));
    let (tx, rx) = tokio::sync::watch::channel(false);
    let request = runtime.run_turn(interactive_request("stop", None), Some(rx), |_| {});
    let cancel = async {
        let pid = common::wait_for_pid(&env.args_file).await;
        tx.send_replace(true);
        pid
    };
    let (answer, pid) = tokio::time::timeout(Duration::from_secs(3), async {
        tokio::join!(request, cancel)
    })
    .await
    .expect("probe ignored cancellation");
    assert_eq!(answer.unwrap_err().status(), 499);
    common::wait_until_gone(pid).await;
    assert_eq!(fs::read_dir(&env.temp_root).unwrap().count(), 0);
}

#[tokio::test]
async fn live_media_preserves_order_and_requires_exact_capabilities() {
    use ocx_acp::AcpPromptBlock as Block;
    let env = TestEnv::new("media");
    let runtime = fixture(&env);
    let first = interactive_request("hello", Some("owner"));
    let result = runtime.run_turn(first.clone(), None, |_| {}).await.unwrap();
    let mut next = first;
    next.messages.push(ChatMessage::assistant(&result.text));
    next.messages.push(
        ChatMessage::user("see")
            .with_part(Block::inline("image/png", "QUJD").unwrap())
            .with_part(Block::document("details"))
            .with_part(Block::inline("audio/wav", "YQ==").unwrap()),
    );
    next.messages
        .push(ChatMessage::tool("done").with_part(Block::inline("image/jpeg", "YQ==").unwrap()));
    let tool = next.messages.pop().unwrap();
    next.messages.insert(2, tool);
    let answer = runtime.run_turn(next.clone(), None, |_| {}).await.unwrap();
    runtime.shutdown().await;
    assert!(answer.reused_live_process);
    let prompts = frames(&env, "session/prompt");
    assert_eq!(
        prompts[1]["params"]["prompt"],
        json!([
            {"type":"text","text":"[Tool]\ndone"},
            {"type":"image","mimeType":"image/jpeg","data":"YQ=="},
            {"type":"text","text":"\n\n[User]\nsee"},
            {"type":"image","mimeType":"image/png","data":"QUJD"},
            {"type":"text","text":"details"},
            {"type":"audio","mimeType":"audio/wav","data":"YQ=="}
        ])
    );
    let denied = TestEnv::new("denied");
    let binary = denied.install_custom_bun_script(
        "denied",
        &AGENT.replace("image:true,audio:true", "image:\"true\",audio:false"),
        &[],
    );
    let runtime = AcpRuntime::new(denied.config_with_binary(&binary));
    for mime in ["audio/wav", "image/png"] {
        next.messages =
            vec![ChatMessage::user("no").with_part(Block::inline(mime, "YQ==").unwrap())];
        let err = runtime
            .run_turn(next.clone(), None, |_| {})
            .await
            .unwrap_err();
        assert_eq!(
            (err.status(), err.code()),
            (400, "unsupported_input_modality")
        );
    }
    assert!(frames(&denied, "session/prompt").is_empty());
    for (mime, data) in [
        ("video/mp4", "YQ=="),
        ("image/png", "=="),
        ("image/png", "Z"),
        ("image/png", "AB=C"),
        ("audio/", "YQ=="),
        ("image/svg+xml;bad", "YQ=="),
    ] {
        assert_eq!(Block::inline(mime, data).unwrap_err().status(), 400);
    }
}

#[tokio::test]
async fn media_caps_apply_to_raw_blocks_and_combined_payload() {
    use ocx_acp::AcpPromptBlock as Block;
    let env = TestEnv::new("media-budget");
    let runtime = fixture(&env);
    let image = |n| Block::Image {
        data: "A".repeat(n),
        mime_type: "image/png".into(),
    };
    let mib = 1024 * 1024;
    for blocks in [
        vec![image(4 * mib + 4)],
        vec![image(4 * mib), image(2 * mib + 4)],
        vec![image(4); 101],
    ] {
        let mut request = interactive_request("invalid", None);
        request.messages[0].parts = blocks;
        let err = runtime.run_turn(request, None, |_| {}).await.unwrap_err();
        assert_eq!(err.code(), "unsupported_input_modality");
    }
    assert!(frames(&env, "session/prompt").is_empty());
}

fn capture_request(
    env: &TestEnv,
    prompt: &str,
) -> (AcpRuntime, ocx_acp::capture_mcp::RuntimeRequest) {
    let binary = env.install_custom_bun_script("agent", AGENT, &[]);
    let mut cfg = env.config_with_binary(&binary);
    cfg.capture_mcp_binary = Some(env!("CARGO_BIN_EXE_ocx-acp-capture-mcp").into());
    cfg.turn_timeout = Duration::from_secs(4);
    let runtime = AcpRuntime::new(cfg);
    let mut catalog = json!([{"name":"Read","description":"Read a file","inputSchema":{"type":"object","properties":{"path":{"type":"string"}},"required":["path"]}}]);
    if prompt == "capture-literal collision" {
        let mut literal = catalog[0].clone();
        literal["name"] = json!("mcp_opencodex_Read");
        catalog.as_array_mut().unwrap().push(literal);
    }
    let request = interactive_request(prompt, Some("owner"))
        .with_capture_tools(&catalog.to_string())
        .unwrap();
    (runtime, request)
}

#[tokio::test]
async fn capture_retraction_after_output_vetoes_replay() {
    let env = TestEnv::new("capture-retracted");
    let (rt, req) = capture_request(&env, "capture-retracted");
    let mut stream = vec![];
    let error = rt
        .run_turn(req, None, |event| stream.push(event.clone()))
        .await
        .unwrap_err();
    assert_eq!(
        stream,
        [
            TurnEvent::Heartbeat,
            TurnEvent::Heartbeat,
            TurnEvent::TextDelta("before capture.".into())
        ]
    );
    assert_eq!(error.code(), "agy_acp_cancelled");
    assert!(matches!(
        error,
        ocx_acp::AcpError::Failure {
            replay_unsafe: true,
            ..
        }
    ));
}

#[tokio::test]
async fn capture_closed_stdin_preserves_the_validated_call_at_eof() {
    let env = TestEnv::new("capture-closed");
    let (rt, req) = capture_request(&env, "capture-closed");
    let mut stream = vec![];
    let result = rt
        .run_turn(req, None, |event| stream.push(event.clone()))
        .await
        .unwrap();
    assert_eq!(result.stop_reason, ocx_acp::TurnStopReason::ToolUse);
    assert_eq!(result.events, stream);
    assert_eq!(
        stream,
        [
            TurnEvent::Heartbeat,
            TurnEvent::ToolCall {
                id: "closed".into(),
                name: "Read".into(),
                arguments: json!({"path":"a"})
            }
        ]
    );
}

#[tokio::test]
async fn capture_lazy_name_prefers_the_literal_catalog_entry_over_an_alias() {
    for (prompt, name) in [
        ("capture-literal collision", "mcp_opencodex_Read"),
        ("capture-literal alias", "Read"),
    ] {
        let env = TestEnv::new("capture-literal");
        let (rt, req) = capture_request(&env, prompt);
        let result = rt.run_turn(req, None, |_| {}).await.unwrap();
        assert_eq!(
            result.events,
            [
                TurnEvent::Heartbeat,
                TurnEvent::ToolCall {
                    id: "literal".into(),
                    name: name.into(),
                    arguments: json!({"path":"a"})
                }
            ]
        );
    }
}

#[tokio::test]
async fn capture_validates_calls_and_drains_siblings_after_cancel() {
    let env = TestEnv::new("capture");
    let (runtime, request) = capture_request(&env, "capture-case");
    let mut events = vec![];
    let outcome = runtime
        .run_turn(request, None, |ev| events.push(ev.clone()))
        .await
        .unwrap();
    assert_eq!(outcome.stop_reason, ocx_acp::TurnStopReason::ToolUse);
    assert_eq!(events, outcome.events);
    assert_eq!(
        events
            .iter()
            .filter(|e| matches!(e, TurnEvent::ToolCall { .. }))
            .cloned()
            .collect::<Vec<_>>(),
        [("first", "a"), ("second", "b"), ("third", "c")].map(|(id, path)| TurnEvent::ToolCall {
            id: id.into(),
            name: "Read".into(),
            arguments: json!({"path":path})
        })
    );
    assert_eq!(frames(&env, "session/cancel").len(), 1);
    let opened = frames(&env, "session/new");
    let server = &opened[0]["params"]["mcpServers"][0];
    assert_eq!(server["command"], env!("CARGO_BIN_EXE_ocx-acp-capture-mcp"));
    assert_eq!(server["name"], "opencodex");
    assert!(
        server["args"][0]
            .as_str()
            .unwrap()
            .ends_with("client-tools.json")
    );
    assert!(!outcome.workspace_dir.exists());
    assert_eq!(runtime.kept_session_count().await, 0);
    let disabled = &opened[0]["params"]["_meta"]["antigravity"]["disabledTools"];
    assert_eq!(
        disabled,
        &json!([
            "schedule",
            "read_file",
            "write_file",
            "edit_file",
            "run_command",
            "manage_task",
            "run_workflow",
            "define_subagent",
            "invoke_subagent",
            "manage_subagents",
            "send_message",
            "ask_question",
            "update_steps",
            "swarm",
            "list_resources",
            "read_resource"
        ])
    );
}

#[tokio::test]
async fn poisoned_session_ids_cannot_be_checked_out_by_another_history_key() {
    let env = TestEnv::new("retirement");
    let runtime = fixture(&env);
    let mut other = interactive_request("other", Some("owner"));
    let a = runtime.run_turn(other.clone(), None, |_| {}).await.unwrap();
    let error = runtime
        .run_turn(
            interactive_request("poison-case", Some("owner")),
            None,
            |_| {},
        )
        .await
        .unwrap_err();
    assert_eq!(error.code(), "agy_acp_corrupted_thinking_signature");
    other
        .messages
        .extend([ChatMessage::assistant(a.text), ChatMessage::user("next")]);
    let b = runtime.run_turn(other, None, |_| {}).await.unwrap();
    runtime.shutdown().await;
    assert!(!b.reused_live_process && !b.resumed_cold_session);
    assert_eq!(frames(&env, "session/new").len(), 3);
}

#[tokio::test]
async fn large_replay_preserves_the_early_manual_and_atomic_batches() {
    use ocx_acp::prompt_budget_bytes;
    assert_eq!(prompt_budget_bytes(None, None), 256 * 1024);
    assert_eq!(prompt_budget_bytes(Some(350_000), None), 640 * 1024);
    assert_eq!(prompt_budget_bytes(Some(1_000_000), Some("10")), 64 * 1024);
    assert_eq!(prompt_budget_bytes(None, Some("9000000")), 2 * 1024 * 1024);
    let env = TestEnv::new("large-replay");
    let runtime = fixture(&env);
    let mut req = interactive_request("start", None);
    let args = json!({"script":"a".repeat(50_000)}).to_string();
    req.messages.extend([
        ChatMessage::assistant("read"),
        ChatMessage::tool("SKILL.md: the early manual"),
        ChatMessage::user("next"),
        ChatMessage::assistant("b".repeat(400_000)),
        ChatMessage::user("run"),
        ChatMessage::assistant(args.clone()),
        ChatMessage::tool("a-result"),
        ChatMessage::system("reminder"),
        ChatMessage::tool("b-result"),
        ChatMessage::user("finish"),
    ]);
    runtime.run_turn(req.clone(), None, |_| {}).await.unwrap();
    req.messages[4] = ChatMessage::assistant("b".repeat(2_500_000));
    runtime.run_turn(req.clone(), None, |_| {}).await.unwrap();
    req.messages.pop();
    req.messages.push(ChatMessage::tool("r".repeat(1_100_000)));
    assert!(matches!(
        runtime.run_turn(req, None, |_| {}).await,
        Err(ocx_acp::AcpError::InvalidRequest {
            status: 400,
            code: "agy_acp_prompt_too_large",
            ..
        })
    ));
    let prompts = frames(&env, "session/prompt");
    assert_eq!(prompts.len(), 2);
    for (i, frame) in prompts.iter().enumerate() {
        let prompt = frame["params"]["prompt"][0]["text"].as_str().unwrap();
        assert_eq!(prompt.starts_with("[truncated]"), i == 1);
        assert!(prompt.len() <= 1024 * 1024);
        assert!(prompt.contains("SKILL.md: the early manual"));
        assert!(prompt.contains(&args));
        assert!(prompt.contains("[Tool]\na-result\n\n[System]\nreminder\n\n[Tool]\nb-result"));
        assert!(prompt.ends_with("[User]\nfinish"));
    }
}

#[tokio::test]
async fn capture_eof_preserves_terminal_refusal_and_max_tokens() {
    use ocx_acp::TurnStopReason;
    for (stop, expected) in [
        ("refusal", TurnStopReason::Refusal),
        ("max_tokens", TurnStopReason::MaxTokens),
    ] {
        let env = TestEnv::new("capture-eof");
        let (rt, req) = capture_request(&env, &format!("capture-case {stop}"));
        let mut calls = vec![];
        let result = rt
            .run_turn(req, None, |event| {
                if matches!(event, TurnEvent::ToolCall { .. }) {
                    calls.push(event.clone());
                }
            })
            .await
            .unwrap();
        assert_eq!(result.stop_reason, expected);
        assert_eq!(result.usage.unwrap().output_tokens, 7);
        assert!(calls.is_empty());
    }
}

#[tokio::test]
async fn capture_split_call_requires_matching_name_id_and_valid_input() {
    let env = TestEnv::new("capture-split");
    let (rt, req) = capture_request(&env, "split-call");
    let result = rt.run_turn(req, None, |_| {}).await.unwrap();
    assert_eq!(result.stop_reason, ocx_acp::TurnStopReason::ToolUse);
    assert_eq!(frames(&env, "session/cancel").len(), 1);
    assert_eq!(
        result
            .events
            .into_iter()
            .filter(|ev| matches!(ev, TurnEvent::ToolCall { .. }))
            .collect::<Vec<_>>(),
        vec![TurnEvent::ToolCall {
            id: "live".into(),
            name: "Read".into(),
            arguments: json!({"path":"accept"})
        }]
    );
}

#[tokio::test]
async fn rpc_failure_flushes_only_redacted_partial_output() {
    let _guard = goat2_secret_redaction::register_live_secret("sample-mask-split").unwrap();
    for prompt in ["partial-error", "partial-error eof"] {
        let env = TestEnv::new("failed-stream");
        let mut events = Vec::new();
        let error = fixture(&env)
            .run_turn(interactive_request(prompt, None), None, |ev| {
                events.push(ev.clone())
            })
            .await
            .unwrap_err();
        assert!(matches!(
            error,
            ocx_acp::AcpError::Failure {
                replay_unsafe: true,
                status: 429,
                ..
            }
        ));
        assert_eq!(
            events,
            vec![
                TurnEvent::ThinkingDelta("step.".into()),
                TurnEvent::TextDelta("before [REDACTED] after.".into())
            ]
        );
    }
}
