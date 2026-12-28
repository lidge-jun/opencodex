//! state.json and codex-journal.json across a downgrade: this build writes what v2.100.38 reads,
//! keeps what a newer build wrote, and never replaces a record it cannot read.

mod common;
use common::*;

use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

use ocx_child::journal::read_journal;
use ocx_child::state::{StateReadError, StateReadOutcome, read_child_state, write_child_state};
use serde_json::{Value, json};

const LINK: &str = "lnk_0123456789abcdef";
const OTHER_LINK: &str = "lnk_fedcba9876543210";
const KEY_ID: &str = "link:rust-test";
const ORIGINAL_CONFIG: &[u8] = b"approval_policy = 'on-request'\n";

/// The record structs of v2.100.38 (d6ebcceb3), copied from its state.rs, codex_settings.rs,
/// journal.rs, platform.rs and toml_surgeon.rs. That release refuses any key it does not know.
#[allow(dead_code)]
mod v2_100_38 {
    use serde::Deserialize;

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    pub struct SubagentDefaults {
        pub model: String,
        pub reasoning_effort: Option<String>,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    pub struct HomeCodexSettings {
        pub fast_mode: Option<bool>,
        pub multi_agent_mode: Option<String>,
        pub web_search_sidecar_enabled: bool,
        pub subagent_defaults: Option<SubagentDefaults>,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    pub struct HomeIdentity {
        pub name: String,
        pub version: String,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    pub struct HomeCodexSettingsDocument {
        pub version: u32,
        pub home: HomeIdentity,
        pub settings: HomeCodexSettings,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    pub struct AppliedSettingsRecord {
        pub link_id: String,
        pub fetched_at: String,
        pub applied_at: String,
        pub applied_at_ms: u64,
        pub digest: String,
        pub document: HomeCodexSettingsDocument,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    pub struct ChildStateV1 {
        pub schema: String,
        pub link_id: String,
        pub api_key_id: String,
        pub token_fingerprint: String,
        pub tunnel_port: u16,
        pub listen_port: u16,
        pub connected_at: String,
        pub catalog_fingerprint: String,
        pub catalog_synced_at: String,
        pub daemon_pid: Option<u32>,
        pub daemon_started_at_ms: Option<u64>,
        pub shutdown_secret: String,
        pub parity_sequence: u64,
        pub pending_operation: Option<String>,
        pub applied_settings: Option<AppliedSettingsRecord>,
        #[serde(default)]
        pub daemon_generation: Option<String>,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    pub struct DirectoryIdentity {
        pub volume: u64,
        pub file_id: [u8; 16],
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    pub struct WrittenSubagentDefaults {
        pub default_subagent_model: String,
        pub default_subagent_reasoning_effort: Option<String>,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    pub struct ChildInjectedLedger {
        pub openai_base_url: Option<String>,
        pub experimental_realtime_ws_base_url: Option<String>,
        pub model_catalog_json: Option<String>,
        pub injected_web_search: Option<String>,
        pub replaced_user_web_search_line: Option<String>,
        pub wrote_fast_mode: Option<bool>,
        #[serde(default)]
        pub prior_user_fast_mode_line: Option<String>,
        pub wrote_multi_agent_v2: Option<bool>,
        #[serde(default)]
        pub prior_user_multi_agent_v2_line: Option<String>,
        pub wrote_subagent_defaults: Option<WrittenSubagentDefaults>,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    pub struct ChildJournalV1 {
        pub schema: String,
        pub link_id: String,
        pub api_key_id: String,
        pub opencodex_home: String,
        pub codex_home: String,
        #[serde(default)]
        pub opencodex_home_identity: Option<DirectoryIdentity>,
        #[serde(default)]
        pub codex_home_identity: Option<DirectoryIdentity>,
        pub catalog_path: String,
        pub pre_attach_config_existed: bool,
        pub pre_attach_config_bytes_b64: Option<String>,
        pub pre_attach_config_sha256: Option<String>,
        pub first_injected_config_sha256: String,
        pub latest_injected_config_sha256: String,
        #[serde(default)]
        pub previous_injected_config_sha256: Option<String>,
        pub untouched_by_external_writer: bool,
        pub pre_attach_catalog_existed: bool,
        pub pre_attach_catalog_bytes_b64: Option<String>,
        pub latest_catalog_sha256: String,
        #[serde(default)]
        pub previous_catalog_sha256: Option<String>,
        pub pre_attach_models_cache_existed: bool,
        pub pre_attach_models_cache_bytes_b64: Option<String>,
        pub latest_models_cache_sha256: Option<String>,
        #[serde(default)]
        pub previous_models_cache_sha256: Option<String>,
        #[serde(default)]
        pub retained_external_cache_entries: bool,
        pub ledger: ChildInjectedLedger,
    }
}

struct Homes {
    scratch: Scratch,
    ocx: PathBuf,
    codex: PathBuf,
    port: u16,
}

impl Homes {
    fn new(label: &str) -> Self {
        let scratch = Scratch::new(label);
        let (ocx, codex) = (scratch.0.join("ocx"), scratch.0.join("codex"));
        fs::create_dir_all(&ocx).unwrap();
        fs::create_dir_all(&codex).unwrap();
        fs::write(codex.join("config.toml"), ORIGINAL_CONFIG).unwrap();
        let port = unique_link_port();
        Self {
            scratch,
            ocx,
            codex,
            port,
        }
    }

    fn file(&self, name: &str) -> PathBuf {
        self.ocx.join("child").join(name)
    }

    fn json(&self, name: &str) -> Value {
        serde_json::from_slice(&fs::read(self.file(name)).unwrap()).unwrap()
    }

    fn command(&self, exe: Option<&Path>, args: &[&str]) -> Command {
        let mut cmd = child_command(&self.ocx, &self.codex, self.port, args);
        if let Some(exe) = exe {
            let mut other = common::process::command(exe);
            other
                .args(args)
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            for (key, value) in cmd.get_envs() {
                if let Some(value) = value {
                    other.env(key, value);
                }
            }
            cmd = other;
        }
        cmd.stdin(Stdio::null());
        cmd
    }

    fn run(&self, args: &[&str]) -> (i32, String, String) {
        self.run_with(None, args)
    }

    fn run_with(&self, exe: Option<&Path>, args: &[&str]) -> (i32, String, String) {
        let out = output_child(&mut self.command(exe, args)).unwrap();
        (
            out.status.code().unwrap_or(-1),
            String::from_utf8_lossy(&out.stdout).into_owned(),
            String::from_utf8_lossy(&out.stderr).into_owned(),
        )
    }

    fn attach_command(&self, home: &MockHomeServer, link: &str, daemon: bool) -> Command {
        let (tunnel, listen) = (home.port.to_string(), self.port.to_string());
        let mut args = attach_args(&tunnel, link, &listen);
        if !daemon {
            args.push("--no-daemon");
        }
        self.command(None, &args)
    }

    fn try_attach(&self, home: &MockHomeServer, link: &str, daemon: bool) -> (i32, String) {
        let mut cmd = self.attach_command(home, link, daemon);
        let mut child = spawn_child(cmd.stdin(Stdio::piped())).unwrap();
        send_credential(&mut child);
        let out = child.wait_with_output().unwrap();
        (
            out.status.code().unwrap_or(-1),
            String::from_utf8_lossy(&out.stderr).into_owned(),
        )
    }

    fn attach(&self, daemon: bool) -> MockHomeServer {
        let home = mock_home(LINK);
        let (code, err) = self.try_attach(&home, LINK, daemon);
        assert_eq!(code, 0, "{err}");
        home
    }

    /// Kill an attach at `barrier`, as a crash or a power loss there would.
    fn crash_attach(&self, home: &MockHomeServer, barrier: &str) {
        let hold = Barrier::new(&self.scratch.0, barrier);
        let mut cmd = self.attach_command(home, LINK, true);
        hold.apply(&mut cmd, barrier);
        let mut child = spawn_child(cmd.stdin(Stdio::piped())).unwrap();
        send_credential(&mut child);
        assert!(
            hold.wait_reached(barrier, Duration::from_secs(20)),
            "attach never reached {barrier}"
        );
        child.kill().unwrap();
        child.wait().unwrap();
    }

    /// v2.100.38 can read both records. Returns the first reason it could not.
    fn strict(&self) -> Result<(), String> {
        let read = |name| fs::read(self.file(name)).map_err(|e| format!("{name}: {e}"));
        serde_json::from_slice::<v2_100_38::ChildStateV1>(&read("state.json")?)
            .map_err(|e| format!("state.json: {e}"))?;
        serde_json::from_slice::<v2_100_38::ChildJournalV1>(&read("codex-journal.json")?)
            .map_err(|e| format!("codex-journal.json: {e}"))?;
        Ok(())
    }
}

fn mock_home(link: &str) -> MockHomeServer {
    MockHomeServer::start(&format!("ocx_data_{}", "a".repeat(40)), KEY_ID, link)
}

fn send_credential(child: &mut std::process::Child) {
    use std::io::Write;
    let body = format!(
        r#"{{"apiKeyId":"{KEY_ID}","key":"ocx_data_{}"}}"#,
        "a".repeat(40)
    );
    let mut stdin = child.stdin.take().unwrap();
    stdin.write_all(body.as_bytes()).unwrap();
}

/// Every object of both v1 records, as JSON pointers: a newer build may add a key to any of them.
const STATE_OBJECTS: [&str; 6] = [
    "",
    "/appliedSettings",
    "/appliedSettings/document",
    "/appliedSettings/document/home",
    "/appliedSettings/document/settings",
    "/appliedSettings/document/settings/subagentDefaults",
];
const JOURNAL_OBJECTS: [&str; 5] = [
    "",
    "/opencodexHomeIdentity",
    "/codexHomeIdentity",
    "/ledger",
    "/ledger/wroteSubagentDefaults",
];

fn future(pointer: &str) -> Value {
    json!({ "at": pointer, "list": [1, "two", null, 3.5], "big": u64::MAX })
}

/// Write the field a newer build would add into each object of the record.
fn as_written_by_a_newer_build(path: &Path, objects: &[&str]) {
    let mut record: Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
    for pointer in objects {
        let object = record.pointer_mut(pointer).and_then(Value::as_object_mut);
        object
            .unwrap_or_else(|| panic!("no object at {pointer:?} in {}", path.display()))
            .insert("fromANewerBuild".to_owned(), future(pointer));
    }
    fs::write(path, serde_json::to_vec_pretty(&record).unwrap()).unwrap();
}

fn assert_newer_fields(record: &Value, objects: &[&str], step: &str) {
    for pointer in objects {
        assert_eq!(
            record.pointer(&format!("{pointer}/fromANewerBuild")),
            Some(&future(pointer)),
            "{step} lost the newer field at {pointer:?}"
        );
    }
}

#[test]
fn every_record_this_build_writes_is_readable_by_v2_100_38() {
    let homes = Homes::new("n1-strict");
    let home = homes.attach(true);
    homes.strict().unwrap();
    // Changed settings and catalog rewrite every part of both records.
    *home.state.fast_mode.lock().unwrap() = Some(true);
    *home.state.catalog_slug.lock().unwrap() = "home-second".to_owned();
    for args in [&["sync"][..], &["restart"]] {
        let (code, _, err) = homes.run(args);
        assert_eq!(code, 0, "{args:?}: {err}");
        homes.strict().unwrap_or_else(|e| panic!("{args:?}: {e}"));
    }

    // The oracle is real: one more key anywhere is what v2.100.38 refuses.
    for (name, objects) in [
        ("state.json", &STATE_OBJECTS[..]),
        ("codex-journal.json", &JOURNAL_OBJECTS[..]),
    ] {
        let good = fs::read(homes.file(name)).unwrap();
        for pointer in objects {
            as_written_by_a_newer_build(&homes.file(name), &[pointer]);
            let refused = homes.strict().unwrap_err();
            assert!(refused.contains("unknown field"), "{pointer}: {refused}");
        }
        fs::write(homes.file(name), good).unwrap();
    }
    assert_eq!(homes.run(&["detach"]).0, 0);
}

#[test]
fn records_left_by_a_crash_are_readable_by_v2_100_38() {
    // Before the daemon exists, and with the daemon recorded but not yet allowed to serve.
    for barrier in ["attach-before-daemon-start", "daemon-before-commit"] {
        let homes = Homes::new(&format!("n1-crash-{barrier}"));
        homes.crash_attach(&mock_home(LINK), barrier);
        homes.strict().unwrap_or_else(|e| panic!("{barrier}: {e}"));
    }
    for fault in [
        "AfterJournalWrite",
        "AfterCatalogWrite",
        "AfterCacheWrite",
        "AfterConfigWrite",
    ] {
        let homes = Homes::new(&format!("n1-crash-{fault}"));
        let home = homes.attach(false);
        *home.state.catalog_slug.lock().unwrap() = "home-second".to_owned();
        let mut sync = homes.command(None, &["sync"]);
        sync.env("OCX_CHILD_TEST_SYNC_FAULT", fault);
        assert_ne!(output_child(&mut sync).unwrap().status.code(), Some(0));
        homes.strict().unwrap_or_else(|e| panic!("{fault}: {e}"));
    }
}

#[test]
fn a_newer_builds_fields_survive_every_rewrite_at_every_depth() {
    let homes = Homes::new("n1-unknown");
    let home = homes.attach(true);
    as_written_by_a_newer_build(&homes.file("state.json"), &STATE_OBJECTS);
    as_written_by_a_newer_build(&homes.file("codex-journal.json"), &JOURNAL_OBJECTS);
    let check = |step: &str| {
        assert_newer_fields(&homes.json("state.json"), &STATE_OBJECTS, step);
        assert_newer_fields(&homes.json("codex-journal.json"), &JOURNAL_OBJECTS, step);
    };
    let ok = |args: &[&str], step: &str| {
        let (code, _, err) = homes.run(args);
        assert_eq!(code, 0, "{step}: {err}");
        check(step);
    };
    ok(&["sync"], "a sync that changes nothing");
    *home.state.fast_mode.lock().unwrap() = Some(true);
    *home.state.catalog_slug.lock().unwrap() = "home-second".to_owned();
    ok(&["sync"], "a sync that applies new settings");
    // The Home is down: the settings kept in state.json are applied again.
    home.state
        .catalog_status
        .store(503, std::sync::atomic::Ordering::SeqCst);
    home.state
        .settings_status
        .store(503, std::sync::atomic::Ordering::SeqCst);
    ok(&["sync"], "a stale sync");
    ok(&["restart"], "a restart");
    home.state
        .catalog_status
        .store(200, std::sync::atomic::Ordering::SeqCst);
    home.state
        .settings_status
        .store(200, std::sync::atomic::Ordering::SeqCst);
    let (code, err) = homes.try_attach(&home, LINK, true);
    assert_eq!(code, 0, "{err}");
    check("attaching the same link again");

    // The known fields around them did change, and detach still restores the user's config.
    assert_eq!(
        homes.json("state.json")["appliedSettings"]["document"]["settings"]["fastMode"],
        true
    );
    let (code, _, err) = homes.run(&["detach"]);
    assert_eq!(code, 0, "{err}");
    assert_eq!(
        fs::read(homes.codex.join("config.toml")).unwrap(),
        ORIGINAL_CONFIG
    );
}

#[test]
fn another_link_does_not_inherit_the_state_fields_of_the_one_it_replaces() {
    let homes = Homes::new("n1-other-link");
    let _home = homes.attach(false);
    as_written_by_a_newer_build(&homes.file("state.json"), &STATE_OBJECTS);
    as_written_by_a_newer_build(&homes.file("codex-journal.json"), &JOURNAL_OBJECTS);
    let other = mock_home(OTHER_LINK);
    let (code, err) = homes.try_attach(&other, OTHER_LINK, false);
    assert_eq!(code, 0, "{err}");
    let state = fs::read_to_string(homes.file("state.json")).unwrap();
    assert!(!state.contains("fromANewerBuild"), "{state}");
    // The journal is about the Codex home, not the link: detach still restores from it.
    assert_newer_fields(
        &homes.json("codex-journal.json"),
        &JOURNAL_OBJECTS,
        "a replacement link",
    );
}

#[test]
fn a_newer_builds_fields_are_never_printed() {
    let homes = Homes::new("n1-debug");
    let _home = homes.attach(false);
    as_written_by_a_newer_build(&homes.file("state.json"), &STATE_OBJECTS);
    let StateReadOutcome::Valid(state) = read_child_state(&homes.file("state.json")) else {
        panic!("a state with newer fields must be readable");
    };
    let printed = format!("{state:?}");
    assert!(printed.contains("UnknownFields(1)"), "{printed}");
    assert!(!printed.contains("fromANewerBuild"), "{printed}");
}

#[test]
fn a_directory_identity_with_newer_fields_is_still_the_same_directory() {
    let homes = Homes::new("n1-identity");
    let plain = ocx_child::platform::directory_identity(&homes.ocx).unwrap();
    let mut value = serde_json::to_value(&plain).unwrap();
    value["fromANewerBuild"] = json!(1);
    let newer: ocx_child::platform::DirectoryIdentity = serde_json::from_value(value).unwrap();
    assert_eq!(plain, newer);
    let other = ocx_child::platform::directory_identity(&homes.codex).unwrap();
    assert_ne!(newer, other);
}

#[test]
fn what_the_home_sends_stays_strict() {
    let good = json!({ "version": 1, "home": { "name": "h", "version": "2.98.0" }, "settings": {
        "fastMode": null, "multiAgentMode": "v1", "webSearchSidecarEnabled": true,
        "subagentDefaults": { "model": "m", "reasoningEffort": null } } });
    let parse = |v: &Value| {
        ocx_child::codex_settings::parse_home_codex_settings_document(
            &serde_json::to_vec(v).unwrap(),
        )
    };
    assert!(parse(&good).is_some());
    for pointer in ["", "/home", "/settings", "/settings/subagentDefaults"] {
        let mut bad = good.clone();
        let object = bad.pointer_mut(pointer).unwrap().as_object_mut().unwrap();
        object.insert("fromANewerBuild".to_owned(), json!(1));
        assert!(parse(&bad).is_none(), "accepted a new key at {pointer:?}");
        assert!(
            serde_json::from_value::<ocx_child::codex_settings::HomeCodexSettingsDocument>(bad)
                .is_err(),
            "the wire type accepted a new key at {pointer:?}"
        );
    }
}

fn all_files(dir: &Path, out: &mut std::collections::BTreeMap<PathBuf, Vec<u8>>) {
    for entry in fs::read_dir(dir).unwrap().map(Result::unwrap) {
        let path = entry.path();
        if entry.file_type().unwrap().is_dir() {
            all_files(&path, out);
        } else if !path.to_string_lossy().ends_with(".lock") {
            out.insert(path.clone(), fs::read(&path).unwrap());
        }
    }
}

#[test]
fn a_state_that_cannot_be_read_stops_every_command_and_stays() {
    let homes = Homes::new("n1-unreadable");
    let _first = homes.attach(false);
    let path = homes.file("state.json");
    let good = fs::read_to_string(&path).unwrap();
    let other = mock_home(OTHER_LINK);
    for (bad, code) in [
        ("{not json".to_owned(), "child_state_corrupt"),
        (String::new(), "child_state_corrupt"),
        (
            good.replacen("\"linkId\"", "\"link\"", 1),
            "child_state_corrupt",
        ),
        // A v2 record is complete and valid for the build that wrote it, never "corrupt".
        (
            r#"{"schema":"ocx.child.state/2","all":"different"}"#.to_owned(),
            "child_state_unsupported",
        ),
    ] {
        fs::write(&path, &bad).unwrap();
        let mut before = Default::default();
        all_files(&homes.scratch.0, &mut before);
        let unchanged = |step: &str| {
            let mut now = Default::default();
            all_files(&homes.scratch.0, &mut now);
            assert!(before == now, "{step} changed a file over {bad:?}");
        };
        let expected = format!("ocx-child-conflict:{code}: ");
        for link in [LINK, OTHER_LINK] {
            let (exit, err) = homes.try_attach(&other, link, false);
            assert_eq!(exit, 1, "{err}");
            assert!(
                err.starts_with(&format!("{expected}attach refused")),
                "{err}"
            );
            unchanged("attach");
        }
        for (args, exit) in [
            (&["sync"][..], 1),
            (&["restart"], 1),
            (&["serve", "--foreground"], 1),
        ] {
            let (got, _, err) = homes.run(args);
            assert_eq!(got, exit, "{args:?}: {err}");
            assert!(err.contains(&expected), "{args:?}: {err}");
            assert!(err.contains("was kept"), "{args:?}: {err}");
            unchanged(args[0]);
        }
        let (got, _, err) = homes.run(&["sync", "--expect-link", LINK]);
        assert_eq!(got, 5, "{err}");
        assert!(err.contains(r#""reason":"invalid_state""#), "{err}");
        let (got, _, err) = homes.run(&["detach", "--expect-link", LINK]);
        assert_eq!(got, 5, "{err}");
        let (got, _, err) = homes.run(&["detach"]);
        assert_eq!(got, 1, "{err}");
        assert!(err.contains(&expected), "{err}");
        unchanged("detach");
    }

    // The way out the message names: restore the record and everything works again.
    fs::write(&path, good).unwrap();
    for args in [&["restart"][..], &["detach"]] {
        let (code, _, err) = homes.run(args);
        assert_eq!(code, 0, "{args:?}: {err}");
    }
    assert_eq!(
        fs::read(homes.codex.join("config.toml")).unwrap(),
        ORIGINAL_CONFIG
    );
}

#[test]
fn a_corrupt_state_moved_aside_lets_the_child_attach_again() {
    let homes = Homes::new("n1-aside");
    let home = homes.attach(false);
    let path = homes.file("state.json");
    fs::write(&path, b"{not json").unwrap();
    fs::rename(&path, homes.scratch.0.join("state.json.bad")).unwrap();
    let (code, err) = homes.try_attach(&home, LINK, false);
    assert_eq!(code, 0, "{err}");
    let (code, _, err) = homes.run(&["detach"]);
    assert_eq!(code, 0, "{err}");
    assert_eq!(
        fs::read(homes.codex.join("config.toml")).unwrap(),
        ORIGINAL_CONFIG
    );
}

#[test]
fn a_state_write_that_cannot_land_leaves_the_old_record() {
    let homes = Homes::new("n1-write");
    let _home = homes.attach(false);
    let path = homes.file("state.json");
    let StateReadOutcome::Valid(mut state) = read_child_state(&path) else {
        panic!("attached state must be readable");
    };
    let before = fs::read(&path).unwrap();
    state.parity_sequence += 1;
    // Windows refuses the rename while another process has the file open without sharing.
    #[cfg(windows)]
    let _open = {
        use std::os::windows::fs::OpenOptionsExt;
        let mut open = fs::OpenOptions::new();
        open.read(true).share_mode(1).open(&path).unwrap()
    };
    #[cfg(unix)]
    let aside = {
        // A directory in its place refuses the rename the same way.
        let aside = homes.scratch.0.join("aside");
        fs::rename(&path, &aside).unwrap();
        fs::create_dir(&path).unwrap();
        aside
    };
    assert!(write_child_state(&path, &state).is_err());
    #[cfg(unix)]
    {
        fs::remove_dir(&path).unwrap();
        fs::rename(aside, &path).unwrap();
    }
    assert_eq!(fs::read(&path).unwrap(), before);
    let temporary = fs::read_dir(homes.ocx.join("child")).unwrap();
    assert!(
        !temporary
            .map(|e| e.unwrap().file_name())
            .any(|n| n.to_string_lossy().contains(".tmp.")),
        "a failed write left its temporary file"
    );
}

#[test]
fn an_unreadable_file_is_told_apart_from_a_corrupt_one() {
    let homes = Homes::new("n1-kinds");
    let path = homes.file("state.json");
    fs::create_dir_all(&path).unwrap();
    assert!(matches!(
        read_child_state(&path),
        StateReadOutcome::Invalid(StateReadError::Unreadable(_))
    ));
    let journal = homes.file("codex-journal.json");
    fs::write(&journal, r#"{"schema":"ocx.child.journal/2","new":1}"#).unwrap();
    assert_eq!(
        read_journal(&journal).unwrap_err(),
        "unsupported journal schema: ocx.child.journal/2"
    );
}

#[cfg(unix)]
/// OCX_CHILD_N1_BIN names an ocx-child built from the tag: `cargo build --locked` of its
/// native/ocx-child.
fn n1_build() -> PathBuf {
    PathBuf::from(std::env::var_os("OCX_CHILD_N1_BIN").expect("OCX_CHILD_N1_BIN"))
}

#[cfg(unix)]
fn serving_pid(port: u16) -> Option<u32> {
    ocx_child::daemon::probe_local_healthz(port, Duration::from_millis(500)).map(|h| h.pid)
}

#[cfg(unix)]
#[test]
#[ignore = "needs OCX_CHILD_N1_BIN, an ocx-child built from v2.100.38"]
fn v2_100_38_starts_on_what_this_build_left_when_it_crashed() {
    let n1 = n1_build();
    // The relay and everything else of this build is gone; only its records are left.
    let homes = Homes::new("n1-real-crash");
    let home = homes.attach(true);
    let pid = serving_pid(homes.port).unwrap();
    assert!(
        common::process::command("kill")
            .args(["-9", &pid.to_string()])
            .status()
            .unwrap()
            .success()
    );
    assert!(wait_until(Duration::from_secs(5), || serving_pid(
        homes.port
    )
    .is_none()));
    let (code, _, err) = homes.run_with(Some(&n1), &["restart"]);
    assert_eq!(code, 0, "{err}");
    assert!(serving_pid(homes.port).is_some_and(|now| now != pid));
    *home.state.catalog_slug.lock().unwrap() = "home-second".to_owned();
    let (code, _, err) = homes.run_with(Some(&n1), &["sync"]);
    assert_eq!(code, 0, "{err}");
    // This build takes the records back, and v2.100.38 can end the attachment.
    assert_eq!(homes.run(&["sync"]).0, 0);
    let (code, _, err) = homes.run_with(Some(&n1), &["detach"]);
    assert_eq!(code, 0, "{err}");
    assert_eq!(
        fs::read(homes.codex.join("config.toml")).unwrap(),
        ORIGINAL_CONFIG
    );

    // An attach that never finished: v2.100.38 rolls it back.
    let homes = Homes::new("n1-real-attach");
    homes.crash_attach(&mock_home(LINK), "attach-before-daemon-start");
    let (code, _, err) = homes.run_with(Some(&n1), &["detach"]);
    assert_eq!(code, 0, "{err}");
    assert_eq!(
        fs::read(homes.codex.join("config.toml")).unwrap(),
        ORIGINAL_CONFIG
    );

    // The negative control: with one field more, the same binary refuses to start.
    let homes = Homes::new("n1-real-control");
    let _home = homes.attach(false);
    as_written_by_a_newer_build(&homes.file("state.json"), &[""]);
    assert_eq!(homes.run_with(Some(&n1), &["restart"]).0, 1);
    assert_eq!(homes.run(&["restart"]).0, 0, "this build reads it");
    assert_eq!(homes.run(&["detach"]).0, 0);
}
