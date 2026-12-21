mod common;
use common::*;
use ocx_child::{relay_auth::token_fingerprint_hex, state::ChildPaths};
use serde_json::Value;
use std::{
    fs, io::Write, path::Path, process::Stdio, sync::atomic::Ordering::SeqCst, time::Duration,
};

const LINK: &str = "lnk_0123456789abcdef";
const KEY_ID: &str = "link:routing-test";
const AUTH: &str = "f218c3aa8219b089cd37ecdf2f9bea9c8cc67244bdc561dbfc1e4a1526c738d6";
const DEFAULT: &str = "a2e1df2b0b9d56a93451ced069b94febaf10d07bd038b1b5ebacda849cea8378";
const ORIGINAL: &str = "# pre-attach\nmodel = 'example'\n";
struct Fixture {
    paths: ChildPaths,
    home: MockHomeServer,
    port: u16,
    token: String,
    _scratch: Scratch,
}
impl Fixture {
    fn new(mode: u8) -> Self {
        let scratch = Scratch::new("routing");
        let paths = ChildPaths::new(scratch.0.join("ocx"), scratch.0.join("codex"));
        fs::create_dir_all(&paths.codex_home).unwrap();
        fs::write(paths.codex_config_path(), ORIGINAL).unwrap();
        let token = format!("ocx_data_{}", ocx_child::platform::random_hex(20).unwrap());
        let home = MockHomeServer::start(&token, KEY_ID, LINK);
        home.state.routing_mode.store(mode, SeqCst);
        Self {
            paths,
            home,
            port: unique_link_port(),
            token,
            _scratch: scratch,
        }
    }
    fn command(&self, args: &[&str]) -> std::process::Command {
        child_command(
            &self.paths.opencodex_home,
            &self.paths.codex_home,
            self.port,
            args,
        )
    }
    fn run(&self, args: &[&str]) -> String {
        let out = self.command(args).output().unwrap();
        assert!(
            out.status.success(),
            "{args:?}: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8(out.stdout).unwrap()
    }
    fn attach(&self, daemon: bool) -> std::process::Output {
        self.spawn_attach(daemon, LINK, None)
            .wait_with_output()
            .unwrap()
    }
    fn spawn_attach(
        &self,
        daemon: bool,
        link: &str,
        pause: Option<(&Barrier, &str)>,
    ) -> std::process::Child {
        let mut cmd = self.command(&attach_args(
            &self.home.port.to_string(),
            link,
            &self.port.to_string(),
        ));
        if let Some((barrier, point)) = pause {
            barrier.apply(&mut cmd, point);
        }
        if !daemon {
            cmd.arg("--no-daemon");
        }
        let mut child = spawn_child(
            cmd.env("OCX_CHILD_TEST_FAST_PARITY", "1")
                .stdin(Stdio::piped()),
        )
        .unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(
                serde_json::json!({"apiKeyId":KEY_ID,"key":self.token})
                    .to_string()
                    .as_bytes(),
            )
            .unwrap();
        child
    }
    fn attached(mode: u8, daemon: bool) -> Self {
        let f = Self::new(mode);
        let out = f.attach(daemon);
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        f
    }
    fn config(&self) -> String {
        fs::read_to_string(self.paths.codex_config_path()).unwrap()
    }
    fn sidecar(&self) -> std::path::PathBuf {
        self.paths.child_dir.join("codex-routing.json")
    }
    fn status(&self) -> Value {
        serde_json::from_str(&self.run(&["status", "--json"])).unwrap()
    }
    fn mode(&self, mode: u8) {
        self.home.state.routing_mode.store(mode, SeqCst);
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        if let ocx_child::state::StateReadOutcome::Valid(st) =
            ocx_child::state::read_child_state(&self.paths.state_file)
            && st.daemon_pid.is_some()
        {
            let _ = ocx_child::daemon::stop_owned_daemon(&st);
        }
    }
}
fn assert_no_auth(path: &Path) {
    for entry in fs::read_dir(path).unwrap() {
        let path = entry.unwrap().path();
        assert_ne!(path.file_name().unwrap(), "auth.json");
        if path.is_dir() {
            assert_no_auth(&path);
        }
    }
}
#[test]
fn authless_attach_relay_and_exact_detach() {
    let f = Fixture::attached(2, true);
    let config = f.config();
    assert!(config.contains("model_provider = \"opencodex\""));
    assert!(config.contains("[model_providers.opencodex]"));
    assert!(!config.contains("openai_base_url"));
    assert!(!config.contains("experimental_realtime_ws_base_url"));
    for private in [&f.token, KEY_ID, &token_fingerprint_hex(&f.token)] {
        assert!(!config.contains(private));
    }
    assert_eq!(f.status()["appliedCodexRoutingDigest"], AUTH);
    let reports = f.home.state.parity_reports.lock().unwrap().clone();
    assert_eq!(
        serde_json::to_value(&reports[0]).unwrap()["appliedCodexRoutingDigest"],
        AUTH
    );
    let response = raw_http_exchange(
        f.port,
        &format!(
            "POST /v1/responses HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{{}}",
            f.port
        ),
    );
    assert!(response.contains("response.completed"), "{response}");
    let headers = f.home.state.responses_headers.lock().unwrap();
    let auth: Vec<_> = headers
        .iter()
        .filter(|(k, _)| {
            matches!(
                k.to_lowercase().as_str(),
                "authorization" | "x-api-key" | "x-opencodex-api-key" | "cookie"
            )
        })
        .collect();
    assert_eq!(auth.len(), 1);
    assert!(auth[0].1 == format!("Bearer {}", f.token));
    assert_no_auth(&f.paths.codex_home);
    f.run(&["detach"]);
    assert_eq!(f.config(), ORIGINAL);
    assert!(!f.sidecar().exists());
}
#[test]
fn routing_conflict_refuses_before_publication() {
    let f = Fixture::new(2);
    let config = "model_provider = 'openai'\r\n";
    fs::write(f.paths.codex_config_path(), config).unwrap();
    let out = f.attach(false);
    assert!(!out.status.success());
    assert!(
        String::from_utf8_lossy(&out.stderr)
            .contains("ocx-child-conflict:child_external_provider_conflict")
    );
    assert_eq!(f.config(), config);
    assert!(!f.sidecar().exists());
    assert!(!f.paths.journal_file.exists());
}

fn read_json(path: impl AsRef<Path>) -> Value {
    serde_json::from_slice(&fs::read(path).unwrap()).unwrap()
}

impl Fixture {
    fn snapshot(&self) -> std::collections::BTreeMap<std::path::PathBuf, Vec<u8>> {
        [
            &self.paths.state_file,
            &self.paths.journal_file,
            &self.paths.key_file,
            &self.paths.catalog_backup_file,
            &self.sidecar(),
            &self.paths.codex_config_path(),
            &self.paths.codex_models_cache_path(),
            &self.paths.codex_catalog_path(),
            &self.paths.codex_owner_path(),
        ]
        .into_iter()
        .map(|p| (p.clone(), fs::read(p).unwrap()))
        .collect()
    }
    fn refuses(&self, action: &str, reason: &str) {
        let snapshot = self.snapshot();
        let out = self.command(&[action]).output().unwrap();
        let err = String::from_utf8_lossy(&out.stderr);
        assert_eq!(
            out.status.code(),
            Some(if action == "detach" { 4 } else { 1 }),
            "{action}: {err}"
        );
        assert!(err.contains(reason), "{action}: {err}");
        assert!(
            snapshot == self.snapshot(),
            "{action} altered recovery material"
        );
    }
    fn fault(&self, point: &str) {
        let out = self
            .command(&["sync"])
            .env("OCX_CHILD_TEST_SYNC_FAULT", point)
            .output()
            .unwrap();
        assert!(!out.status.success());
        assert!(String::from_utf8_lossy(&out.stderr).contains(&format!("injected fault: {point}")));
        let record = read_json(self.sidecar());
        assert_eq!(record["schema"], "ocx.child.routing/1");
        assert_eq!(record["linkId"], LINK);
        assert!(record["applied"].is_null());
        assert!(record["pending"].is_object());
        assert_eq!(
            self.status().get("appliedCodexRoutingDigest"),
            Some(&Value::Null)
        );
    }
    fn heartbeat(&self, expected: Option<&str>, started: u64) {
        let reports = &self.home.state.parity_reports;
        reports.lock().unwrap().clear();
        // One in-flight report could already have read the old sidecar.
        assert!(wait_until(Duration::from_secs(4), || reports
            .lock()
            .unwrap()
            .len()
            >= 2));
        let reports = reports.lock().unwrap();
        let report = reports.last().unwrap();
        assert_eq!(report.applied_codex_routing_digest.as_deref(), expected);
        assert_eq!(report.runtime_started_at, started);
        assert!(
            report.sequence
                > read_json(&self.paths.state_file)["paritySequence"]
                    .as_u64()
                    .unwrap()
        );
    }
}
#[test]
fn routing_only_sync_keeps_runtime_and_refreshes_heartbeat() {
    let f = Fixture::attached(2, true);
    let initial = f.status();
    let started = initial["runtimeStartedAt"].as_u64().unwrap();
    assert!(initial["proxy"]["pid"].is_number());
    f.heartbeat(Some(AUTH), started);
    for (mode, digest) in [(1, DEFAULT), (2, AUTH)] {
        f.mode(mode);
        f.run(&["sync"]);
        let status = f.status();
        assert_eq!(status["lastApplyAt"], initial["lastApplyAt"]);
        assert_eq!(status["proxy"]["pid"], initial["proxy"]["pid"]);
        assert_eq!(status["runtimeStartedAt"], initial["runtimeStartedAt"]);
        assert_eq!(status["appliedCodexRoutingDigest"], digest);
        assert_eq!(f.config().contains("openai_base_url"), mode == 1);
        assert_eq!(
            f.config().contains("[model_providers.opencodex]"),
            mode == 2
        );
        f.heartbeat(Some(digest), started);
    }
    f.run(&["detach"]);
    assert_eq!(f.config(), ORIGINAL);
}
#[test]
fn legacy_home_and_downgrade_use_five_keys() {
    for mode in [0, 2] {
        let f = Fixture::attached(mode, true);
        if mode == 2 {
            f.mode(0);
            f.run(&["sync"]);
        }
        assert!(!f.sidecar().exists());
        assert!(f.config().contains("openai_base_url"));
        assert!(!f.config().contains("model_provider"));
        assert_eq!(
            f.status().get("appliedCodexRoutingDigest"),
            Some(&Value::Null)
        );
        let reports = f.home.state.parity_reports.lock().unwrap();
        assert_eq!(
            serde_json::to_value(reports.last().unwrap())
                .unwrap()
                .as_object()
                .unwrap()
                .len(),
            5
        );
        drop(reports);
        f.run(&["detach"]);
    }
}
#[test]
fn switches_recover_after_every_write_boundary() {
    for (from, to) in [(1, 2), (2, 1)] {
        for point in [
            "AfterJournalWrite",
            "AfterCatalogWrite",
            "AfterCacheWrite",
            "AfterConfigWrite",
        ] {
            for retry in [false, true] {
                let f = Fixture::attached(from, false);
                let old = f.config();
                f.mode(to);
                f.fault(point);
                let record = read_json(f.sidecar());
                assert_eq!(record["owned"]["authlessUnit"], from == 2);
                assert_eq!(record["pending"]["authlessUnit"], to == 2);
                let planned = &record["pending"]["configSha256"];
                if point == "AfterConfigWrite" {
                    assert_eq!(
                        *planned,
                        ocx_child::platform::sha256_hex(f.config().as_bytes())
                    );
                } else {
                    assert_eq!(f.config(), old);
                }
                if retry {
                    f.run(&["sync"]);
                    let committed = read_json(f.sidecar());
                    assert!(committed["pending"].is_null());
                    assert_eq!(committed["owned"]["authlessUnit"], to == 2);
                    assert_eq!(
                        committed["applied"]["digest"],
                        if to == 1 { DEFAULT } else { AUTH }
                    );
                    assert_eq!(f.config().contains("openai_base_url"), to == 1);
                    assert_eq!(f.config().contains("[model_providers.opencodex]"), to == 2);
                }
                f.run(&["detach"]);
                assert_eq!(f.config(), ORIGINAL);
                assert!(!f.sidecar().exists());
            }
        }
    }
}
#[test]
fn changed_pending_bytes_never_authorize_stripping() {
    for (from, to) in [(1, 2), (2, 1)] {
        let f = Fixture::attached(from, false);
        f.mode(to);
        f.fault("AfterConfigWrite");
        fs::write(
            f.paths.codex_config_path(),
            format!("{}\n# external edit\n", f.config()),
        )
        .unwrap();
        f.refuses("sync", "config.toml");
        f.refuses("detach", "config.toml");
    }
}
#[test]
fn unclaimed_matching_artifacts_are_never_removed() {
    for mode in [1, 2] {
        let f = Fixture::attached(mode, false);
        for marker in ["", "# Auto-injected by opencodex (undo: ocx restore)\n"] {
            let original = f.config();
            let edited = if mode == 2 {
                format!(
                    "{marker}openai_base_url = 'http://127.0.0.1:{}/v1'\n{original}",
                    f.port
                )
            } else {
                format!(
                    "{marker}model_provider='opencodex'\n{original}\n{marker}[model_providers.opencodex]\nname='OpenCodex'\nbase_url='http://127.0.0.1:{}/v1'\nwire_api='responses'\nrequires_openai_auth=false\n",
                    f.port
                )
            };
            fs::write(f.paths.codex_config_path(), edited).unwrap();
            f.refuses("sync", "config.toml");
            f.refuses("detach", "config.toml");
            fs::write(f.paths.codex_config_path(), original).unwrap();
        }
    }
}
#[test]
fn journal_first_crash_recovers_comment_stripped_urls_from_state() {
    let f = Fixture::attached(1, false);
    let stripped = f
        .config()
        .lines()
        .filter(|line| !line.starts_with('#'))
        .collect::<Vec<_>>()
        .join("\n");
    fs::write(
        f.paths.codex_config_path(),
        format!("# external\n{stripped}"),
    )
    .unwrap();
    f.mode(2);
    f.fault("AfterJournalWrite");
    let ledger = read_json(&f.paths.journal_file);
    assert_eq!(ledger["ledger"].get("openaiBaseUrl"), Some(&Value::Null));
    f.run(&["detach"]);
    assert!(!f.config().contains("base_url"));
    assert!(f.config().contains("# external"));
    assert!(!f.sidecar().exists());
}
#[test]
fn pending_routing_is_never_reported_or_reused_offline() {
    let f = Fixture::attached(2, true);
    f.mode(1);
    f.fault("AfterConfigWrite");
    f.heartbeat(None, f.status()["runtimeStartedAt"].as_u64().unwrap());
    f.home.state.catalog_status.store(503, SeqCst);
    f.home.state.settings_status.store(503, SeqCst);
    f.mode(3);
    f.refuses("sync", "routing change pending");
    f.run(&["detach"]);
}
#[test]
fn routing_errors_fail_closed_and_stale_sync_uses_committed_document() {
    for mode in [3, 4, 5, 6] {
        let f = Fixture::new(mode);
        assert!(!f.attach(false).status.success());
        assert_eq!(f.config(), ORIGINAL);
        assert!(!f.sidecar().exists());
    }
    let f = Fixture::attached(2, true);
    f.home.state.catalog_status.store(503, SeqCst);
    f.home.state.settings_status.store(503, SeqCst);
    f.mode(5);
    f.refuses("sync", "403");
    f.mode(3);
    f.run(&["sync"]);
    assert_eq!(f.status()["appliedCodexRoutingDigest"], AUTH);
    assert!(f.config().contains("[model_providers.opencodex]"));
    f.run(&["detach"]);
}

#[test]
fn edited_unit_blocks_downgrade_and_detach_without_mutating_state() {
    let f = Fixture::attached(2, false);
    let edited = f.config().replace("OpenCodex", "User provider");
    assert_ne!(edited, f.config());
    fs::write(f.paths.codex_config_path(), edited).unwrap();
    for mode in [0, 1, 2] {
        f.mode(mode);
        f.refuses(
            "sync",
            "ocx-child-conflict:child_external_provider_conflict",
        );
    }
    f.refuses("detach", "config.toml");
}

#[test]
fn unrelated_edits_survive_sync_retry_and_surgical_detach() {
    for (from, to) in [(1, 2), (2, 1)] {
        let f = Fixture::attached(from, false);
        f.mode(to);
        f.fault("AfterCatalogWrite");
        let user = "user_edit = 'preserve me'";
        fs::write(
            f.paths.codex_config_path(),
            format!("{user}\n{}", f.config()),
        )
        .unwrap();
        f.run(&["sync"]);
        assert!(f.config().contains(user));
        f.run(&["detach"]);
        assert!(f.config().contains(user));
        assert!(!f.config().contains("model_provider"));
        assert!(!f.config().contains("base_url"));
        assert!(!f.sidecar().exists());
    }
}

#[test]
fn changed_settings_roll_relay_and_restart_reports_routing() {
    let f = Fixture::attached(1, true);
    let old = f.status();
    f.mode(2);
    *f.home.state.fast_mode.lock().unwrap() = Some(true);
    f.run(&["sync"]);
    let new = f.status();
    assert_ne!(old["proxy"]["pid"], new["proxy"]["pid"]);
    assert_ne!(old["lastApplyAt"], new["lastApplyAt"]);
    assert_eq!(new["appliedCodexRoutingDigest"], AUTH);
    f.home.state.parity_reports.lock().unwrap().clear();
    f.run(&["restart"]);
    assert_eq!(
        f.home
            .state
            .parity_reports
            .lock()
            .unwrap()
            .last()
            .unwrap()
            .applied_codex_routing_digest
            .as_deref(),
        Some(AUTH)
    );
    f.run(&["detach"]);
}

#[test]
fn replacement_link_uses_prior_port_and_rebinds_routing() {
    const NEXT: &str = "lnk_fedcba9876543210";
    for (from, to) in [(1, 2), (2, 1), (2, 2), (2, 0)] {
        let mut f = Fixture::attached(from, false);
        let old_port = f.port;
        f.port = unique_link_port();
        f.token = format!("ocx_data_{}", ocx_child::platform::random_hex(20).unwrap());
        f.home = MockHomeServer::start(&f.token, KEY_ID, NEXT);
        f.mode(to);
        let out = f
            .spawn_attach(false, NEXT, None)
            .wait_with_output()
            .unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        for path in [
            &f.paths.state_file,
            &f.paths.journal_file,
            &f.paths.codex_owner_path(),
        ] {
            assert_eq!(read_json(path)["linkId"], NEXT);
        }
        if to == 0 {
            assert!(!f.sidecar().exists());
        } else {
            let record = read_json(f.sidecar());
            assert_eq!(record["linkId"], NEXT);
            assert_eq!(
                record["applied"]["digest"],
                if to == 2 { AUTH } else { DEFAULT }
            );
            assert!(record["pending"].is_null());
        }
        assert!(f.config().contains(&format!("127.0.0.1:{}/v1", f.port)));
        assert!(!f.config().contains(&format!("127.0.0.1:{old_port}/v1")));
        assert_eq!(f.config().contains("[model_providers.opencodex]"), to == 2);
        assert!(!f.paths.rollback_routing_file.exists());
        f.run(&["detach"]);
        assert_eq!(f.config(), ORIGINAL);
    }
}

#[test]
fn edited_pending_unit_blocks_default_retry_and_detach() {
    let f = Fixture::attached(1, true);
    f.mode(2);
    f.fault("AfterConfigWrite");
    let unit = f.config();
    for edited in [
        unit.replace("OpenCodex", "Edited"),
        unit.replace("127.0.0.1", "localhost"),
        unit.replace(
            "requires_openai_auth = false",
            "requires_openai_auth = true",
        ),
        format!("{unit}extra = true\n"),
        unit.replace(
            "# Auto-injected by opencodex (undo: ocx restore)\nmodel_provider = \"opencodex\"",
            "model_provider = 'openai'",
        ),
        unit.replace("[model_providers.opencodex]", "[model_providers.renamed]"),
    ] {
        assert_ne!(edited, unit);
        fs::write(f.paths.codex_config_path(), edited).unwrap();
        f.refuses("detach", "config.toml");
        for mode in [1, 0, 2] {
            f.mode(mode);
            f.refuses("sync", "config.toml");
        }
    }
    assert!(ocx_child::daemon::probe_local_healthz(f.port, Duration::from_secs(1)).is_some());
}

#[test]
fn inactive_profile_refuses_initial_authless_apply() {
    let f = Fixture::new(2);
    let config = "[profiles.inactive]\nmodel_provider = 'opencodex'\n";
    fs::write(f.paths.codex_config_path(), config).unwrap();
    let out = f.attach(false);
    assert!(!out.status.success());
    assert!(String::from_utf8_lossy(&out.stderr).contains("child_external_provider_conflict"));
    assert_eq!(f.config(), config);
    assert!(!f.sidecar().exists());
    assert!(!f.paths.journal_file.exists());
}

#[test]
fn reattach_rejects_edits_during_capture_and_before_publish() {
    for point in ["attach-before-capture", "attach-before-publish"] {
        let f = Fixture::attached(1, false);
        f.mode(2);
        for (path, edit) in [
            (f.paths.codex_config_path(), "model_provider = 'openai'\n"),
            (f.paths.codex_models_cache_path(), " "),
            (f.paths.codex_catalog_path(), " "),
            (f.sidecar(), " "),
        ] {
            let mut expected = f.snapshot();
            let original = expected[&path].clone();
            let barrier = Barrier::new(&f._scratch.0, path.file_stem().unwrap().to_str().unwrap());
            let child = f.spawn_attach(false, LINK, Some((&barrier, point)));
            assert!(barrier.wait_reached(point, Duration::from_secs(20)));
            let edited = expected.get_mut(&path).unwrap();
            edited.splice(..0, edit.bytes());
            fs::write(&path, edited).unwrap();
            barrier.release(point);
            let out = child.wait_with_output().unwrap();
            assert!(!out.status.success(), "{point} input {path:?}");
            assert!(String::from_utf8_lossy(&out.stderr).contains("changed"));
            assert!(
                f.snapshot() == expected,
                "reattach lost edit or published stale inputs"
            );
            assert!(!f.paths.rollback_file.exists());
            assert!(!f.paths.rollback_routing_file.exists());
            fs::write(&path, original).unwrap();
        }
    }
}

#[test]
fn reattach_rollback_preserves_v1_schema_and_recovers_routing() {
    let f = Fixture::attached(2, false);
    let original = fs::read(f.sidecar()).unwrap();
    fs::write(
        f.paths.codex_config_path(),
        format!("{}# keep me\n", f.config()),
    )
    .unwrap();
    f.mode(1);
    let point = "attach-before-state-write";
    let barrier = Barrier::new(&f._scratch.0, "rollback");
    let mut child = f.spawn_attach(false, LINK, Some((&barrier, point)));
    assert!(barrier.wait_reached(point, Duration::from_secs(20)));
    child.kill().unwrap();
    child.wait().unwrap();
    let rollback = read_json(&f.paths.rollback_file);
    assert_eq!(rollback["schema"], "ocx.child.attach-rollback/1");
    assert!(rollback.get("routing").is_none());
    let companion = f.paths.child_dir.join("attach-rollback-routing.json");
    assert_eq!(fs::read(&companion).unwrap(), original);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            fs::metadata(&companion).unwrap().permissions().mode() & 0o077,
            0
        );
    }
    f.run(&["detach"]);
    assert!(f.config().contains("# keep me"));
    assert!(!f.config().contains("model_provider"));
    assert!(!f.sidecar().exists());
    assert!(!f.paths.rollback_file.exists());
    assert!(!companion.exists());
}

#[test]
fn interrupted_reversal_preserves_proven_claims_and_converges() {
    for (from, to) in [(1, 2), (2, 1)] {
        let f = Fixture::attached(from, false);
        f.mode(to);
        f.fault("AfterConfigWrite");
        let config = f.config();
        f.mode(from);
        f.fault("AfterJournalWrite");
        assert_eq!(f.config(), config);
        let record = read_json(f.sidecar());
        assert_eq!(record["owned"]["authlessUnit"], to == 2);
        assert_eq!(record["pending"]["authlessUnit"], from == 2);
        f.run(&["sync"]);
        assert_eq!(f.config().contains("model_provider"), from == 2);
        assert_eq!(f.config().contains("openai_base_url"), from == 1);
        assert_eq!(
            f.status()["appliedCodexRoutingDigest"],
            if from == 2 { AUTH } else { DEFAULT }
        );
        f.run(&["detach"]);
        assert_eq!(f.config(), ORIGINAL);
    }
}

#[test]
fn interrupted_reversal_refuses_edited_provider_on_detach_and_sync() {
    let f = Fixture::attached(1, true);
    f.mode(2);
    f.fault("AfterConfigWrite");
    f.mode(1);
    f.fault("AfterJournalWrite");
    let edited = f.config().replace("OpenCodex", "Edited");
    assert_ne!(f.config(), edited);
    fs::write(f.paths.codex_config_path(), edited).unwrap();
    f.refuses("detach", "config.toml");
    for mode in [1, 0, 2] {
        f.mode(mode);
        f.refuses("sync", "config.toml");
    }
    assert!(ocx_child::daemon::probe_local_healthz(f.port, Duration::from_secs(1)).is_some());
}

#[test]
fn default_never_reports_or_publishes_over_selected_authless_provider() {
    let f = Fixture::attached(1, false);
    let edited = format!(
        "'model_provider' = 'opencodex'\n{}\n[model_providers.opencodex]\nname = 'Edited'\n",
        f.config()
    );
    fs::write(f.paths.codex_config_path(), edited).unwrap();
    assert_eq!(f.status()["appliedCodexRoutingDigest"], Value::Null);
    f.refuses("sync", "config.toml");
    f.refuses("detach", "config.toml");
}

impl Fixture {
    fn kill_reattach(&self, point: &str, edit: impl FnOnce()) {
        self.mode(2);
        let barrier = Barrier::new(&self._scratch.0, "kill");
        let mut child = self.spawn_attach(
            point == "attach-before-daemon-start",
            LINK,
            Some((&barrier, point)),
        );
        assert!(barrier.wait_reached(point, Duration::from_secs(20)));
        edit();
        child.kill().unwrap();
        child.wait().unwrap();
    }
}

#[test]
fn killed_reattach_preserves_edits_and_recovery_before_any_restore() {
    for point in [
        "attach-before-publish",
        "attach-before-state-write",
        "attach-before-daemon-start",
    ] {
        let f = Fixture::attached(1, false);
        f.kill_reattach(point, || {
            fs::write(
                f.paths.codex_config_path(),
                format!("{}# edit\n", f.config()),
            )
            .unwrap();
        });
        let snapshot = fs::read(&f.paths.rollback_file).unwrap();
        let companion = fs::read(&f.paths.rollback_routing_file).unwrap();
        f.refuses("detach", "config.toml");
        assert!(fs::read(&f.paths.rollback_file).unwrap() == snapshot);
        assert!(fs::read(&f.paths.rollback_routing_file).unwrap() == companion);
    }
}

#[test]
fn killed_reattach_without_edits_recovers_cleanly() {
    for point in [
        "attach-before-publish",
        "attach-before-state-write",
        "attach-before-daemon-start",
    ] {
        let f = Fixture::attached(1, false);
        f.kill_reattach(point, || {});
        f.run(&["detach"]);
        assert_eq!(f.config(), ORIGINAL);
        assert!(!f.paths.rollback_file.exists());
        assert!(!f.paths.rollback_routing_file.exists());
    }
}

#[test]
fn bound_detach_checks_reattach_routing_companion_before_phase_change() {
    let f = Fixture::attached(1, false);
    f.kill_reattach("attach-before-publish", || {});
    let path = &f.paths.rollback_routing_file;
    let original = fs::read_to_string(path).unwrap();
    for bad in [
        "{".to_owned(),
        original.replace(LINK, "lnk_fedcba9876543210"),
    ] {
        fs::write(path, &bad).unwrap();
        let before = f.snapshot();
        let rollback = fs::read(&f.paths.rollback_file).unwrap();
        let out = f
            .command(&["detach", "--expect-link", LINK, "--json"])
            .output()
            .unwrap();
        assert_eq!(
            out.status.code(),
            Some(5),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        let report: Value = serde_json::from_slice(&out.stdout).unwrap();
        assert_eq!(report["outcome"], "conflict");
        assert_eq!(report["record"], "attach-rollback");
        assert!(before == f.snapshot());
        assert!(fs::read(&f.paths.rollback_file).unwrap() == rollback);
        assert_eq!(fs::read_to_string(path).unwrap(), bad);
    }
    fs::write(path, original).unwrap();
    f.run(&["detach", "--expect-link", LINK]);
}

#[test]
fn killed_reattach_checks_each_target_before_restoring_config() {
    let f = Fixture::attached(1, false);
    f.kill_reattach("attach-before-daemon-start", || {});
    let plan = f.paths.child_dir.join("attach-rollback-plan.json");
    let plan_bytes = fs::read(&plan).unwrap();
    for path in [
        &f.paths.codex_catalog_path(),
        &f.paths.codex_models_cache_path(),
        &f.paths.catalog_backup_file,
        &f.paths.key_file,
        &f.paths.state_file,
        &f.paths.routing_file,
        &f.paths.journal_file,
    ] {
        let original = fs::read(path).unwrap();
        let mut edited = original.clone();
        edited.push(b' ');
        fs::write(path, edited).unwrap();
        f.refuses("detach", path.file_name().unwrap().to_str().unwrap());
        assert!(fs::read(&plan).unwrap() == plan_bytes);
        fs::write(path, original).unwrap();
    }
    f.run(&["detach"]);
    assert_eq!(f.config(), ORIGINAL);
    assert!(!plan.exists());
}

#[test]
fn killed_first_attach_refuses_a_new_config_when_capture_was_absent() {
    let f = Fixture::new(2);
    fs::remove_file(f.paths.codex_config_path()).unwrap();
    f.kill_reattach("attach-before-publish", || {
        fs::write(f.paths.codex_config_path(), "").unwrap();
    });
    let owner = fs::read(f.paths.codex_owner_path()).unwrap();
    let out = f.command(&["detach"]).output().unwrap();
    assert_eq!(out.status.code(), Some(4));
    assert_eq!(f.config(), "");
    assert_eq!(fs::read(f.paths.codex_owner_path()).unwrap(), owner);
    assert!(f.paths.rollback_file.exists());
    fs::remove_file(f.paths.codex_config_path()).unwrap();
    f.run(&["detach"]);
    assert!(!f.paths.codex_config_path().exists());
}
