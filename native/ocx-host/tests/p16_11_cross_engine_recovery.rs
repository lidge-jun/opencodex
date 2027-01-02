use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use ocx_host::link_supervisor::compensation::{
    CompensationHooks, ReplayDecision, append_effect_mark, compensation_path,
    mark_compensation_failed, open_enroll_operation, read_compensation, replay_or_recover_enroll,
    replay_or_recover_revoke,
};
use ocx_host::link_supervisor::operations::{
    EffectPhase, EnrollReservation, OperationEffect, OperationState, enroll_operation_digest,
    operations_journal_path, read_operations_journal, revoke_operation_digest,
};
use ocx_host::link_supervisor::parse_iso8601_ms;
use ocx_host::link_supervisor::ssh_argv::ExplicitRoute;
use ocx_host::link_supervisor::supervisor::{LinkDirection, LinkRecord, LinkStore};

const AT: &str = "2026-11-13T00:00:00.000Z";

#[expect(
    clippy::disallowed_methods,
    reason = "Cross-engine TS/Rust crash-boundary recovery integration test invokes bun"
)]
fn run_bun_script(repo_root: &Path, script: &str, args: &[&str]) -> String {
    let output = Command::new("bun")
        .arg("-e")
        .arg(script)
        .args(args)
        .current_dir(repo_root)
        .output()
        .expect("bun must be available for cross-engine TS<->Rust recovery tests");
    assert!(
        output.status.success(),
        "bun script failed (code {:?}):\nstdout: {}\nstderr: {}",
        output.status.code(),
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).expect("valid utf8 stdout")
}

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .to_path_buf()
}

fn temp_home(label: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "ocx-xengine-{label}-{}",
        ocx_host::security::generate_csprng_hex_token().unwrap()
    ));
    fs::create_dir_all(&dir).unwrap();
    dir
}

struct RecoveryHooks {
    keys: BTreeSet<String>,
    store: LinkStore,
}

impl CompensationHooks for RecoveryHooks {
    fn revoke_key_idempotent(&mut self, api_key_id: &str) -> bool {
        self.keys.remove(api_key_id);
        true
    }
    fn stop_link(&mut self, _link_id: &str) -> Result<(), String> {
        Ok(())
    }
    fn read_links(&self) -> Result<LinkStore, String> {
        Ok(self.store.clone())
    }
    fn write_links(&mut self, store: &LinkStore) -> Result<(), String> {
        self.store = store.clone();
        Ok(())
    }
}

#[test]
fn cross_engine_ts_resumes_rust_written_journal_and_rust_verifies_settled_output() {
    let root = repo_root();
    let home = temp_home("rust-to-ts");
    let journal_path = operations_journal_path(&home);
    let base_ms = parse_iso8601_ms(AT).unwrap();

    // 1. Rust opens an enrollment operation with explicitRoute + exclusive and writes effects
    //    up to a crash boundary after `relay_verified:done` (outcome write lost).
    let route = ExplicitRoute {
        proxy_command: "/usr/local/bin/pen pipe --node 7f3a9c 22".to_owned(),
        user: "alice".to_owned(),
        port: 22,
        identity_file: Some("/home/alice/.ssh/id_ed25519".to_owned()),
    };
    let digest = enroll_operation_digest(
        "pen-rust-to-ts",
        Some("SHA256:abcdefghijklmnopqrstu"),
        Some(&route),
        Some(true),
        false,
    );
    open_enroll_operation(
        &journal_path,
        "op-rust-crash-1",
        "pen-rust-to-ts",
        &digest,
        EnrollReservation {
            link_id: "lnk_aaaaaaaaaaaaaaaa".to_owned(),
            api_key_id: "key-rust-1".to_owned(),
            tunnel_port: Some(20123),
            explicit_route: Some(route),
            exclusive: Some(true),
        },
        base_ms,
    )
    .unwrap();
    for (i, (effect, phase)) in [
        (OperationEffect::KeyIssued, EffectPhase::Intent),
        (OperationEffect::KeyIssued, EffectPhase::Done),
        (OperationEffect::LinkRecorded, EffectPhase::Intent),
        (OperationEffect::LinkRecorded, EffectPhase::Done),
        (OperationEffect::ChildEnrolled, EffectPhase::Intent),
        (OperationEffect::ChildEnrolled, EffectPhase::Done),
        (OperationEffect::RelayVerified, EffectPhase::Intent),
        (OperationEffect::RelayVerified, EffectPhase::Done),
    ]
    .into_iter()
    .enumerate()
    {
        append_effect_mark(
            &journal_path,
            "op-rust-crash-1",
            effect,
            phase,
            base_ms + (i as i64 + 1) * 100,
        )
        .unwrap();
    }

    // 2. TypeScript reads the Rust-written operations.json, verifies digest + exact effect order,
    //    and resumes/settles it as `committed` through TS writeOperationsJournal.
    let ts_script = r#"
      import { readOperationsJournal, writeOperationsJournal, hasEffect } from "./src/link/operations-journal.ts";
      import { enrollOperationDigest } from "./src/server/management/link-operation.ts";
      const path = process.argv[1];
      const expectedDigest = process.argv[2];
      const journal = readOperationsJournal(path);
      if (journal.operations.length !== 1) throw new Error("expected 1 op");
      const op = journal.operations[0];
      const tsDigest = enrollOperationDigest({
        alias: op.alias,
        fingerprint: "SHA256:abcdefghijklmnopqrstu",
        route: { explicitRoute: op.reserved.explicitRoute, exclusive: op.reserved.exclusive },
        requireEphemeral: false,
      });
      if (tsDigest !== expectedDigest || op.digest !== expectedDigest) {
        throw new Error(`digest mismatch ts=${tsDigest} rust=${expectedDigest}`);
      }
      const order = op.effects.map(e => `${e.effect}:${e.phase}`).join(",");
      if (order !== "key_issued:intent,key_issued:done,link_recorded:intent,link_recorded:done,child_enrolled:intent,child_enrolled:done,relay_verified:intent,relay_verified:done") {
        throw new Error(`unexpected order: ${order}`);
      }
      if (!hasEffect(op, "relay_verified", "done")) throw new Error("missing relay_verified:done");
      op.state = "committed";
      op.finishedAt = "2026-11-13T00:01:00.000Z";
      op.updatedAt = op.finishedAt;
      writeOperationsJournal(path, journal);
      console.log("ts-resumed-ok");
    "#;
    let out = run_bun_script(&root, ts_script, &[journal_path.to_str().unwrap(), &digest]);
    assert_eq!(out.trim(), "ts-resumed-ok");

    // 3. Rust reads back the TS-settled journal and replays idempotently.
    let reloaded = read_operations_journal(&journal_path).unwrap();
    assert_eq!(reloaded.operations.len(), 1);
    assert_eq!(reloaded.operations[0].state, OperationState::Committed);
    assert_eq!(reloaded.operations[0].effects.len(), 8);

    let _ = fs::remove_dir_all(&home);
}

#[test]
fn cross_engine_rust_resumes_ts_written_journal_and_ts_validates_recovery() {
    let root = repo_root();
    let home = temp_home("ts-to-rust");
    let journal_path = operations_journal_path(&home);
    let comp_file = compensation_path(&home);
    let base_ms = parse_iso8601_ms(AT).unwrap();

    // 1. TypeScript creates two open crashed operations (an enroll crashed after child_enrolled:intent
    //    and a revoke crashed after record_removed:intent) plus a compensation.json marker.
    let ts_seed = r#"
      import { writeOperationsJournal } from "./src/link/operations-journal.ts";
      import { markCompensationFailed } from "./src/link/compensation.ts";
      import { enrollOperationDigest, revokeOperationDigest } from "./src/server/management/link-operation.ts";
      const journalPath = process.argv[1];
      const compPath = process.argv[2];
      const enrollDigest = enrollOperationDigest({
        alias: "pen-ts-crash",
        fingerprint: "SHA256:abcdefghijklmnopqrstu",
        route: {},
        requireEphemeral: false,
      });
      const revokeDigest = revokeOperationDigest({
        linkId: "lnk_cccccccccccccccc",
        purge: false,
        force: false,
      });
      writeOperationsJournal(journalPath, {
        version: 1,
        operations: [
          {
            operationId: "ts-enroll-crash",
            kind: "enroll",
            alias: "pen-ts-crash",
            digest: enrollDigest,
            createdAt: "2026-11-13T00:00:00.000Z",
            updatedAt: "2026-11-13T00:00:05.000Z",
            state: "open",
            reserved: {
              linkId: "lnk_bbbbbbbbbbbbbbbb",
              apiKeyId: "key-ts-crash",
              tunnelPort: 20456,
            },
            effects: [
              { effect: "key_issued", phase: "intent", at: "2026-11-13T00:00:01.000Z" },
              { effect: "key_issued", phase: "done", at: "2026-11-13T00:00:02.000Z" },
              { effect: "link_recorded", phase: "intent", at: "2026-11-13T00:00:03.000Z" },
              { effect: "link_recorded", phase: "done", at: "2026-11-13T00:00:04.000Z" },
              { effect: "child_enrolled", phase: "intent", at: "2026-11-13T00:00:05.000Z" },
            ],
          },
          {
            operationId: "ts-revoke-crash",
            kind: "revoke",
            alias: "pen-ts-rev",
            linkId: "lnk_cccccccccccccccc",
            digest: revokeDigest,
            createdAt: "2026-11-13T00:00:00.000Z",
            updatedAt: "2026-11-13T00:00:06.000Z",
            state: "open",
            effects: [
              { effect: "remote_cleanup", phase: "intent", at: "2026-11-13T00:00:01.000Z" },
              { effect: "remote_cleanup", phase: "done", at: "2026-11-13T00:00:02.000Z" },
              { effect: "key_revoked", phase: "intent", at: "2026-11-13T00:00:03.000Z" },
              { effect: "key_revoked", phase: "done", at: "2026-11-13T00:00:04.000Z" },
              { effect: "record_removed", phase: "intent", at: "2026-11-13T00:00:05.000Z" },
            ],
          },
        ],
      });
      markCompensationFailed("lnk_bbbbbbbbbbbbbbbb", "2026-11-13T00:00:05.000Z", compPath);
      console.log(JSON.stringify({ enrollDigest, revokeDigest }));
    "#;
    let seeded = run_bun_script(
        &root,
        ts_seed,
        &[journal_path.to_str().unwrap(), comp_file.to_str().unwrap()],
    );
    let parsed: serde_json::Value = serde_json::from_str(seeded.trim()).unwrap();
    let ts_enroll_digest = parsed["enrollDigest"].as_str().unwrap();
    let ts_revoke_digest = parsed["revokeDigest"].as_str().unwrap();

    // Verify Rust digests match TS digests verbatim.
    assert_eq!(
        enroll_operation_digest(
            "pen-ts-crash",
            Some("SHA256:abcdefghijklmnopqrstu"),
            None,
            None,
            false
        ),
        ts_enroll_digest
    );
    assert_eq!(
        revoke_operation_digest("lnk_cccccccccccccccc", false, false),
        ts_revoke_digest
    );
    assert!(
        read_compensation(&comp_file)
            .entries
            .contains_key("lnk_bbbbbbbbbbbbbbbb")
    );

    // 2. Rust resumes and compensates both TS-written crashed operations.
    let mut hooks = RecoveryHooks {
        keys: BTreeSet::from(["key-ts-crash".to_owned()]),
        store: LinkStore {
            version: 1,
            listener_port: Some(19001),
            links: vec![LinkRecord {
                id: "lnk_bbbbbbbbbbbbbbbb".to_owned(),
                alias: "pen-ts-crash".to_owned(),
                direction: LinkDirection::HubInitiated,
                host_key_fingerprint: Some("SHA256:abcdefghijklmnopqrstu".to_owned()),
                tunnel_port: 20456,
                api_key_id: "key-ts-crash".to_owned(),
                created_at: AT.to_owned(),
                routes: None,
                explicit_route: None,
                exclusive: None,
            }],
        },
    };
    let ReplayDecision::Replayed(enroll_settled) = replay_or_recover_enroll(
        &journal_path,
        &comp_file,
        &mut hooks,
        "ts-enroll-crash",
        ts_enroll_digest,
        base_ms + 60_000,
    )
    .unwrap() else {
        panic!("expected enroll recovery");
    };
    assert_eq!(enroll_settled.state, OperationState::Residual);
    assert!(hooks.keys.is_empty());
    assert!(hooks.store.links.is_empty());
    assert!(read_compensation(&comp_file).entries.is_empty());

    let ReplayDecision::Replayed(revoke_settled) = replay_or_recover_revoke(
        &journal_path,
        &hooks,
        "ts-revoke-crash",
        ts_revoke_digest,
        base_ms + 61_000,
    )
    .unwrap() else {
        panic!("expected revoke recovery");
    };
    assert_eq!(revoke_settled.state, OperationState::Committed);

    // 3. TypeScript parses the Rust-recovered operations.json and compensation.json cleanly.
    let ts_verify = r#"
      import { readOperationsJournal } from "./src/link/operations-journal.ts";
      import { parseCompensation } from "./src/link/compensation.ts";
      import { readFileSync } from "node:fs";
      const journal = readOperationsJournal(process.argv[1]);
      const enroll = journal.operations.find(o => o.operationId === "ts-enroll-crash");
      const revoke = journal.operations.find(o => o.operationId === "ts-revoke-crash");
      if (!enroll || enroll.state !== "residual" || enroll.effects.length !== 5) {
        throw new Error(`unexpected enroll: ${JSON.stringify(enroll)}`);
      }
      if (!revoke || revoke.state !== "committed" || revoke.effects.length !== 5) {
        throw new Error(`unexpected revoke: ${JSON.stringify(revoke)}`);
      }
      const comp = parseCompensation(readFileSync(process.argv[2], "utf8"));
      if (Object.keys(comp.entries).length !== 0) {
        throw new Error(`expected empty compensation: ${JSON.stringify(comp)}`);
      }
      console.log("ts-verified-rust-recovery");
    "#;
    let verify_out = run_bun_script(
        &root,
        ts_verify,
        &[journal_path.to_str().unwrap(), comp_file.to_str().unwrap()],
    );
    assert_eq!(verify_out.trim(), "ts-verified-rust-recovery");

    let _ = fs::remove_dir_all(&home);
}

#[test]
fn concurrent_updates_across_distinct_aliases_never_lose_journal_or_compensation_entries() {
    let home = temp_home("concurrent-rmw");
    let journal_path = operations_journal_path(&home);
    let comp_file = compensation_path(&home);
    let base_ms = parse_iso8601_ms(AT).unwrap();
    let threads = 8usize;

    std::thread::scope(|scope| {
        for idx in 0..threads {
            let jp = journal_path.clone();
            let cf = comp_file.clone();
            scope.spawn(move || {
                let alias = format!("pen-worker-{idx}");
                let link_id = format!("lnk_{idx:016x}");
                let op_id = format!("op-worker-{idx}");
                let digest = enroll_operation_digest(&alias, None, None, None, false);
                open_enroll_operation(
                    &jp,
                    &op_id,
                    &alias,
                    &digest,
                    EnrollReservation {
                        link_id: link_id.clone(),
                        api_key_id: format!("key-{idx}"),
                        tunnel_port: Some(20000 + idx as u16),
                        explicit_route: None,
                        exclusive: None,
                    },
                    base_ms + idx as i64,
                )
                .unwrap();
                mark_compensation_failed(&link_id, AT, &cf).unwrap();
            });
        }
    });

    let journal = read_operations_journal(&journal_path).unwrap();
    assert_eq!(journal.operations.len(), threads);
    let comp = read_compensation(&comp_file);
    assert_eq!(comp.entries.len(), threads);
    let _ = fs::remove_dir_all(&home);
}
