mod common;

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

use ocx_host::continuation::reasoning::{
    CredentialKind, NativeReasoningOwner, ReasoningReplayIdentity, ReasoningReplayScope,
    durable_replay_credential_identity, durable_replay_destination_identity, native_reasoning_tag,
    native_reasoning_tag_matches, reasoning_ciphertext_fingerprint,
};
use ocx_host::continuation::thought_signature::{
    ThoughtSignatureRememberResult, ThoughtSignatureStore,
};
use serde_json::Value;

struct TempHome {
    path: PathBuf,
}

impl TempHome {
    fn new(label: &str) -> Self {
        let mut suffix = [0u8; 8];
        getrandom::fill(&mut suffix).expect("csprng");
        let hex: String = suffix.iter().map(|b| format!("{b:02x}")).collect();
        let path = std::env::temp_dir().join(format!("ocx-p14-18-xeng-{label}-{hex}"));
        fs::create_dir_all(&path).expect("create temp home");
        Self { path }
    }
}

impl Drop for TempHome {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(Path::parent)
        .expect("repo root")
        .to_path_buf()
}

fn live_ts_runtime_available(root: &Path) -> bool {
    root.join("node_modules").is_dir()
        && common::process::command("bun")
            .arg("--version")
            .output()
            .is_ok_and(|out| out.status.success())
}

fn make_scope(
    thread: &str,
    dest_durable: &str,
    cred_durable: &str,
    model: &str,
) -> ReasoningReplayScope {
    ReasoningReplayScope {
        client_principal_id: None,
        client_thread_id: Some(thread.to_owned()),
        current: Some(ReasoningReplayIdentity {
            provider_name: "google".to_owned(),
            provider_destination_identity: format!("dest:{dest_durable}"),
            provider_destination_durable_identity: Some(dest_durable.to_owned()),
            adapter_name: "google".to_owned(),
            model_id: model.to_owned(),
            credential_identity: format!("cred:{cred_durable}"),
            credential_durable_identity: Some(cred_durable.to_owned()),
        }),
    }
}

#[test]
fn deterministic_ts_crypto_vectors_for_replay_identities_and_tags() {
    let salt = b"0123456789abcdef0123456789abcdef";
    let dest =
        durable_replay_destination_identity(Some("https://generativelanguage.googleapis.com/"))
            .unwrap();
    let mut headers = HashMap::new();
    headers.insert("X-Goog-Api-Key".to_owned(), "g-1".to_owned());
    let cred = durable_replay_credential_identity(
        CredentialKind::Key,
        Some("sk-gemini-account-a"),
        Some(&headers),
        Some(salt),
    )
    .unwrap();
    let tag = native_reasoning_tag(
        Some(&NativeReasoningOwner {
            destination: dest.clone(),
            credential: cred.clone(),
        }),
        "opaque-blob-xyz",
        Some(salt),
    )
    .unwrap();
    let fp = reasoning_ciphertext_fingerprint("opaque-blob-xyz");

    assert_eq!(
        dest,
        "destination:b913021dc8df42fc64e34986efa562ed9f8e2789d6a453e051019c8281a24581"
    );
    assert_eq!(
        cred,
        "credential:de5637ab17eca3965ead0eea9fba0a29e4d6ae7b7a771e97cdded6887b3270d3"
    );
    assert_eq!(
        tag,
        "4acd2588e5b3db68ead2233005160972df2e1d8dfa22e5f44a0ea3c31557c188"
    );
    assert_eq!(
        fp,
        "23b87465f99a95c5805965bad78ff4eaaee75820bcb7b2cd637002901e60aace"
    );
}

#[test]
fn cross_engine_ts_rust_ts_thought_signature_and_crypto_identities_parity() {
    let home = TempHome::new("roundtrip");
    let root = repo_root();
    if !live_ts_runtime_available(&root) {
        assert!(
            std::env::var_os("OCX_REQUIRE_TS_ROUNDTRIP").is_none(),
            "OCX_REQUIRE_TS_ROUNDTRIP set but bun/node_modules unavailable"
        );
        return;
    }

    let ts_stage1 = r#"
import {
  flushThoughtSignatureReplayForTests,
  rememberThoughtSignatureForReplay,
  resetThoughtSignatureReplayForTests,
  thoughtSignatureReplaySalt,
} from "./src/responses/thought-signature-replay.ts";
import {
  durableReplayCredentialIdentity,
  durableReplayDestinationIdentity,
  nativeReasoningTag,
  reasoningCiphertextFingerprint,
} from "./src/responses/reasoning-replay-cache.ts";

resetThoughtSignatureReplayForTests();
const salt = thoughtSignatureReplaySalt();
const dest = durableReplayDestinationIdentity("https://generativelanguage.googleapis.com/");
const credA = durableReplayCredentialIdentity("key", "sk-gemini-account-a", { "X-Goog-Api-Key": "g-1" }, salt);
const credB = durableReplayCredentialIdentity("key", "sk-gemini-account-b", undefined, salt);
const tag = nativeReasoningTag({ destination: dest!, credential: credA! }, "opaque-blob-xyz");
const fp = reasoningCiphertextFingerprint("opaque-blob-xyz");

const scopeA = {
  clientThreadId: "thread-switch",
  current: {
    providerName: "google",
    providerDestinationIdentity: "dest-local",
    providerDestinationDurableIdentity: dest,
    adapterName: "google",
    modelId: "gemini-3.6-flash",
    credentialIdentity: "cred-local",
    credentialDurableIdentity: credA,
  },
};
const res = rememberThoughtSignatureForReplay("call_ts_to_rs", "CiQAx-TS-TO-RUST-SIG-999", scopeA);
await res.durable;
await flushThoughtSignatureReplayForTests();
console.log(JSON.stringify({ dest, credA, credB, tag, fp, result: res.result }));
"#;
    let out1 = common::process::command("bun")
        .arg("-e")
        .arg(ts_stage1)
        .current_dir(&root)
        .env("OPENCODEX_HOME", &home.path)
        .output()
        .expect("run bun stage 1");
    assert!(
        out1.status.success(),
        "TS stage 1 failed: {}",
        String::from_utf8_lossy(&out1.stderr)
    );
    let ts1: Value = serde_json::from_slice(&out1.stdout).expect("stage 1 json");
    assert_eq!(ts1["result"].as_str(), Some("stored"));

    let mut store = ThoughtSignatureStore::new(&home.path);
    let salt = store.salt().expect("load TS salt").to_vec();
    let dest =
        durable_replay_destination_identity(Some("https://generativelanguage.googleapis.com/"))
            .unwrap();
    let mut headers = HashMap::new();
    headers.insert("X-Goog-Api-Key".to_owned(), "g-1".to_owned());
    let cred_a = durable_replay_credential_identity(
        CredentialKind::Key,
        Some("sk-gemini-account-a"),
        Some(&headers),
        Some(&salt),
    )
    .unwrap();
    let cred_b = durable_replay_credential_identity(
        CredentialKind::Key,
        Some("sk-gemini-account-b"),
        None,
        Some(&salt),
    )
    .unwrap();
    let tag = native_reasoning_tag(
        Some(&NativeReasoningOwner {
            destination: dest.clone(),
            credential: cred_a.clone(),
        }),
        "opaque-blob-xyz",
        Some(&salt),
    )
    .unwrap();
    let fp = reasoning_ciphertext_fingerprint("opaque-blob-xyz");

    assert_eq!(dest, ts1["dest"].as_str().unwrap());
    assert_eq!(cred_a, ts1["credA"].as_str().unwrap());
    assert_eq!(cred_b, ts1["credB"].as_str().unwrap());
    assert!(native_reasoning_tag_matches(
        Some(&tag),
        ts1["tag"].as_str()
    ));
    assert_eq!(fp, ts1["fp"].as_str().unwrap());

    let scope_a = make_scope("thread-switch", &dest, &cred_a, "gemini-3.6-flash");
    let scope_b = make_scope("thread-switch", &dest, &cred_b, "gemini-3.6-flash");
    assert_eq!(
        store.lookup("call_ts_to_rs", Some(&scope_a)).as_deref(),
        Some("CiQAx-TS-TO-RUST-SIG-999")
    );
    assert_eq!(store.lookup("call_ts_to_rs", Some(&scope_b)), None);
    assert_eq!(
        store.remember("call_rs_to_ts", "CiQAx-RUST-TO-TS-SIG-777", Some(&scope_a)),
        ThoughtSignatureRememberResult::Stored
    );

    let ts_stage3 = r#"
import {
  lookupReplayThoughtSignature,
  resetThoughtSignatureReplayForTests,
  thoughtSignatureReplaySalt,
} from "./src/responses/thought-signature-replay.ts";
import {
  durableReplayCredentialIdentity,
  durableReplayDestinationIdentity,
} from "./src/responses/reasoning-replay-cache.ts";

resetThoughtSignatureReplayForTests();
const salt = thoughtSignatureReplaySalt();
const dest = durableReplayDestinationIdentity("https://generativelanguage.googleapis.com/");
const credA = durableReplayCredentialIdentity("key", "sk-gemini-account-a", { "X-Goog-Api-Key": "g-1" }, salt);
const credB = durableReplayCredentialIdentity("key", "sk-gemini-account-b", undefined, salt);

const scopeA = {
  clientThreadId: "thread-switch",
  current: {
    providerName: "google",
    providerDestinationIdentity: "dest-local",
    providerDestinationDurableIdentity: dest,
    adapterName: "google",
    modelId: "gemini-3.6-flash",
    credentialIdentity: "cred-local",
    credentialDurableIdentity: credA,
  },
};
const scopeB = {
  ...scopeA,
  current: { ...scopeA.current, credentialDurableIdentity: credB },
};

console.log(JSON.stringify({
  fromTs: lookupReplayThoughtSignature("call_ts_to_rs", scopeA) ?? null,
  fromRs: lookupReplayThoughtSignature("call_rs_to_ts", scopeA) ?? null,
  wrongAccount: lookupReplayThoughtSignature("call_rs_to_ts", scopeB) ?? null,
}));
"#;
    let out3 = common::process::command("bun")
        .arg("-e")
        .arg(ts_stage3)
        .current_dir(&root)
        .env("OPENCODEX_HOME", &home.path)
        .output()
        .expect("run bun stage 3");
    assert!(
        out3.status.success(),
        "TS stage 3 failed: {}",
        String::from_utf8_lossy(&out3.stderr)
    );
    let ts3: Value = serde_json::from_slice(&out3.stdout).expect("stage 3 json");
    assert_eq!(ts3["fromTs"].as_str(), Some("CiQAx-TS-TO-RUST-SIG-999"));
    assert_eq!(ts3["fromRs"].as_str(), Some("CiQAx-RUST-TO-TS-SIG-777"));
    assert!(ts3["wrongAccount"].is_null());
}
