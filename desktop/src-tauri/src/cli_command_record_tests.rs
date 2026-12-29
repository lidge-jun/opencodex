use super::*;

pub(crate) struct Temp(pub PathBuf);

impl Temp {
    pub(crate) fn new() -> Self {
        let p = fs::canonicalize(std::env::temp_dir())
            .unwrap()
            .join(format!("ocx-cli-{}", Uuid::new_v4()));
        private_dir(&p).unwrap();
        Self(p)
    }

    pub(crate) fn store(&self) -> Store {
        Store::open(self.0.join("record"), vec![self.0.join(".zshrc")]).unwrap()
    }
}

impl Drop for Temp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

pub(crate) fn bundle() -> Bundle {
    let (app, cli, kind) = match platform() {
        "win32" => (
            "C:\\Desktop\\app.exe",
            "C:\\Desktop\\ocx.exe",
            "windows-install",
        ),
        "darwin" => (
            "/Applications/Desktop.app/Contents/MacOS/app",
            "/Applications/Desktop.app/Contents/MacOS/ocx",
            "macos-app",
        ),
        _ => ("/usr/bin/app", "/usr/bin/ocx", "linux-deb"),
    };
    Bundle {
        platform: platform().into(),
        kind: kind.into(),
        app_executable: app.into(),
        cli_executable: cli.into(),
        version: "1".into(),
    }
}

fn change(p: &Path) -> Change {
    Change {
        kind: "file".into(),
        path: p.to_string_lossy().into_owned(),
        before: Some(b"old".to_vec()),
        after: Some(b"new".to_vec()),
        mode: 0o600,
        backup_path: None,
    }
}

#[test]
fn shared_record_fixtures_match_host_contract_and_first_pending_shape() {
    let t = Temp::new();
    let s = t.store();
    for (json, host, valid) in [
        (
            include_str!("../../../tests/fixtures/desktop-cli-record/notify-pending.json"),
            "win32",
            true,
        ),
        (
            include_str!("../../../tests/fixtures/desktop-cli-record/valid-darwin.json"),
            "darwin",
            true,
        ),
        (
            include_str!("../../../tests/fixtures/desktop-cli-record/valid-win32.json"),
            "win32",
            true,
        ),
        (
            include_str!("../../../tests/fixtures/desktop-cli-record/valid-linux.json"),
            "linux",
            true,
        ),
        (
            include_str!("../../../tests/fixtures/desktop-cli-record/disabled-tombstone.json"),
            "darwin",
            true,
        ),
        (
            include_str!("../../../tests/fixtures/desktop-cli-record/pending-enabled.json"),
            "darwin",
            true,
        ),
        (
            include_str!("../../../tests/fixtures/desktop-cli-record/disabled-with-pending.json"),
            "darwin",
            true,
        ),
        (
            include_str!("../../../tests/fixtures/desktop-cli-record/appimage-kind.json"),
            "darwin",
            false,
        ),
        (
            include_str!("../../../tests/fixtures/desktop-cli-record/relative-target.json"),
            "darwin",
            false,
        ),
        (
            include_str!("../../../tests/fixtures/desktop-cli-record/dotdot-target.json"),
            "darwin",
            false,
        ),
        (
            include_str!("../../../tests/fixtures/desktop-cli-record/first-pending.json"),
            "darwin",
            true,
        ),
    ] {
        // Windows roots carry backslashes, which must stay escaped inside the JSON text.
        let root = s.root.to_str().unwrap().replace('\\', "\\\\");
        let json = json.replace("/fixture/desktop", &root);
        let r: Record = serde_json::from_str(&json).unwrap();
        // On Windows, any record carrying another platform's bundle is refused; only a
        // bundle-less disabled tombstone stays valid.
        if cfg!(windows) && host != "win32" {
            let tombstone = !r.enabled && r.bundle.is_none();
            assert_eq!(
                s.validate(&r, false).is_ok(),
                tombstone,
                "{host} fixture on win32"
            );
            continue;
        }
        assert_eq!(
            s.validate_for(&r, false, host).is_ok(),
            valid,
            "{host} fixture: {json}"
        );
        if r.enabled && r.bundle.as_ref().unwrap().platform != platform() {
            assert!(s.validate(&r, false).is_err());
        }
    }
}

#[test]
fn record_roundtrip_validation_and_limits() {
    let t = Temp::new();
    let s = t.store();
    let r = Record::fresh(bundle());
    s.save(&r).unwrap();
    assert_eq!(s.read().unwrap(), Some(r.clone()));
    let mut bad = r.clone();
    bad.version = 2;
    assert!(s.save(&bad).is_err());
    bad = r.clone();
    bad.bundle = None;
    assert!(s.save(&bad).is_err());
    bad = r.clone();
    bad.generation = 9_007_199_254_740_992;
    assert!(s.save(&bad).is_err());
    bad = r.clone();
    bad.owner_id = "bad".into();
    assert!(s.save(&bad).is_err());
    bad = r.clone();
    bad.bundle.as_mut().unwrap().version = "x".repeat(RECORD_LIMIT);
    assert_eq!(s.save(&bad).unwrap_err(), "record-too-large");
    let p = s.root.join("cli.json");
    let old = read_bytes(&p).unwrap().unwrap();
    atomic(&p, Some(&old), &vec![b' '; RECORD_LIMIT + 1], 0o600).unwrap();
    assert_eq!(s.read().unwrap_err(), "record-too-large");
}

#[test]
fn unsaved_first_transaction_journals_are_cleaned_on_reopen() {
    let t = Temp::new();
    let s = t.store();
    let p = t.0.join(".zshrc");
    atomic(&p, None, b"old", 0o600).unwrap();
    let mut r = Record::fresh(bundle());
    let pending = s.prepare(&r, r.clone(), &[change(&p)], "install").unwrap();
    let leftover = pending.pending.unwrap().changes[0].journal_file.clone();
    assert!(Path::new(&leftover).is_file());
    drop(s);
    let s = t.store();
    assert!(!Path::new(&leftover).exists());
    let mut c = change(&p);
    c.after = Some(b"different".to_vec());
    s.transact(&mut r.clone(), r.clone(), vec![c], "install")
        .unwrap();
    r = s.read().unwrap().unwrap();
    assert!(r.pending.is_none());
    assert_eq!(fs::read(p).unwrap(), b"different");
}

#[test]
fn final_save_before_journal_deletion_is_cleaned_on_reopen() {
    let t = Temp::new();
    let s = t.store();
    let p = t.0.join(".zshrc");
    let r = Record::fresh(bundle());
    atomic(&p, None, b"old", 0o600).unwrap();
    let pending = s.prepare(&r, r.clone(), &[change(&p)], "install").unwrap();
    let journal = pending.pending.as_ref().unwrap();
    atomic(&p, Some(b"old"), b"new", 0o600).unwrap();
    s.save(&journal.next).unwrap();
    let leftover = journal.changes[0].journal_file.clone();
    drop(s);
    let s = t.store();
    assert!(!Path::new(&leftover).exists());
    assert!(s.read().unwrap().unwrap().pending.is_none());
    assert_eq!(fs::read(p).unwrap(), b"new");
}

#[test]
fn corrupt_record_preserves_all_journals_on_reopen() {
    let t = Temp::new();
    let s = t.store();
    let r = Record::fresh(bundle());
    let pending = s
        .prepare(&r, r.clone(), &[change(&t.0.join(".zshrc"))], "install")
        .unwrap();
    let leftover = pending.pending.unwrap().changes[0].journal_file.clone();
    let bytes = fs::read(&leftover).unwrap();
    atomic(&s.root.join("cli.json"), None, b"{", 0o600).unwrap();
    drop(s);
    assert!(Store::open(t.0.join("record"), vec![]).is_err());
    assert!(fs::read(leftover).unwrap() == bytes);
}

#[test]
fn referenced_legacy_and_txid_journals_survive_cleanup() {
    for legacy in [false, true] {
        let t = Temp::new();
        let s = t.store();
        let r = Record::fresh(bundle());
        let p = t.0.join(".zshrc");
        atomic(&p, None, b"old", 0o600).unwrap();
        let mut pending = s.prepare(&r, r.clone(), &[change(&p)], "install").unwrap();
        let c = &mut pending.pending.as_mut().unwrap().changes[0];
        if legacy {
            let old = s.root.join("journal/2-0.json");
            fs::rename(&c.journal_file, &old).unwrap();
            c.journal_file = old.to_string_lossy().into_owned();
        }
        let referenced = c.journal_file.clone();
        s.save(&pending).unwrap();
        atomic(&s.root.join("journal/unrelated.txt"), None, b"keep", 0o600).unwrap();
        drop(s);
        let s = t.store();
        assert!(Path::new(&referenced).is_file());
        assert!(s.root.join("journal/unrelated.txt").is_file());
        s.recover(&mut pending).unwrap();
        assert_eq!(fs::read(p).unwrap(), b"new");
    }
}

#[test]
fn broadcast_debt_survives_failure_and_remove_then_retries_once() {
    let t = Temp::new();
    let s = t.store();
    let mut r = Record::fresh(bundle());
    r.notify_pending = true;
    s.save(&r).unwrap();
    assert_eq!(
        s.notify_with(&mut r, || Err("environment-broadcast-failed".into()))
            .unwrap_err(),
        "environment-broadcast-failed"
    );
    assert!(s.read().unwrap().unwrap().notify_pending);
    r.enabled = false;
    r.windows = None;
    s.save(&r).unwrap();
    drop(s);
    let s = t.store();
    let mut r = s.read().unwrap().unwrap();
    let count = std::cell::Cell::new(0);
    s.notify_with(&mut r, || {
        count.set(count.get() + 1);
        Ok(())
    })
    .unwrap();
    s.notify_with(&mut r, || panic!("settled debt must not broadcast again"))
        .unwrap();
    assert_eq!(count.get(), 1);
    assert!(!s.read().unwrap().unwrap().notify_pending);
}

#[cfg(windows)]
#[test]
fn registry_install_remove_recovery_and_rollback_keep_durable_broadcast_debt() {
    use std::cell::RefCell;
    for scenario in ["install", "remove", "rollback", "crash-after-write"] {
        let t = Temp::new();
        let s = t.store();
        let mut current = Record::fresh(bundle());
        let mut next = current.clone();
        let (_, owned) =
            crate::cli_command_windows::prepend("old", r"C:\Desktop", "REG_SZ").unwrap();
        if scenario == "remove" {
            current.enabled = false;
            current.windows = Some(owned);
            next = current.clone();
            next.windows = None;
        } else {
            next.windows = Some(owned);
        }
        let c = Change {
            kind: "registry-sz".into(),
            path: "HKCU\\Environment\\Path".into(),
            before: Some(b"old".to_vec()),
            after: Some(b"new".to_vec()),
            mode: 0,
            backup_path: None,
        };
        current = s
            .prepare(
                &current,
                next,
                &[c],
                if scenario == "remove" {
                    "remove"
                } else {
                    "install"
                },
            )
            .unwrap();
        assert!(current.notify_pending);
        s.save(&current).unwrap();
        let registry = RefCell::new(Some(
            if matches!(scenario, "rollback" | "crash-after-write") {
                b"new".to_vec()
            } else {
                b"old".to_vec()
            },
        ));
        if scenario == "rollback" {
            current.enabled = false;
            current.pending.as_mut().unwrap().next.enabled = false;
            current.notify_pending = false;
            s.save(&current).unwrap();
        }
        s.recover_with(
            &mut current,
            |_| Ok(registry.borrow().clone()),
            |c| {
                assert!(s.read().unwrap().unwrap().notify_pending);
                *registry.borrow_mut() = c.after.clone();
                Ok(())
            },
        )
        .unwrap();
        assert!(current.pending.is_none() && current.notify_pending);
        assert_eq!(
            registry.into_inner().unwrap(),
            if scenario == "rollback" {
                b"old"
            } else {
                b"new"
            }
        );
        if scenario == "remove" {
            assert!(current.windows.is_none());
        }
        assert!(s
            .notify_with(&mut current, || Err("environment-broadcast-failed".into()))
            .is_err());
        assert!(s.read().unwrap().unwrap().notify_pending);
        drop(s);
        let s = t.store();
        let mut current = s.read().unwrap().unwrap();
        let count = std::cell::Cell::new(0);
        s.notify_with(&mut current, || {
            count.set(count.get() + 1);
            Ok(())
        })
        .unwrap();
        s.notify_with(&mut current, || panic!("broadcast-must-not-repeat"))
            .unwrap();
        assert_eq!(count.get(), 1);
        assert!(!s.read().unwrap().unwrap().notify_pending);
    }
}

#[cfg(target_os = "macos")]
#[test]
fn rc_acl_refuses_replay_and_rollback_without_losing_pending_ownership() {
    use crate::cli_command_fs::tests::chmod_acl;
    for rollback in [false, true] {
        let t = Temp::new();
        let s = t.store();
        let p = t.0.join(".zshrc");
        let mut r = Record::fresh(bundle());
        atomic(&p, None, if rollback { b"new" } else { b"old" }, 0o600).unwrap();
        r = s.prepare(&r, r.clone(), &[change(&p)], "install").unwrap();
        if rollback {
            r.enabled = false;
            r.pending.as_mut().unwrap().next.enabled = false;
        }
        s.save(&r).unwrap();
        chmod_acl(&p, true);
        assert_eq!(s.recover(&mut r).unwrap_err(), "rc-acl-present");
        assert!(s.read().unwrap().unwrap().pending.is_some());
        assert_eq!(
            fs::read(&p).unwrap(),
            if rollback { b"new" } else { b"old" }
        );
        assert!(rc_acl_check(&p).is_err());
        chmod_acl(&p, false);
        s.recover(&mut r).unwrap();
        assert_eq!(fs::read(p).unwrap(), if rollback { b"old" } else { b"new" });
    }
}

#[test]
fn corrupt_record_does_not_become_first_run() {
    let t = Temp::new();
    let s = t.store();
    atomic(&s.root.join("cli.json"), None, b"{", 0o600).unwrap();
    assert_eq!(s.read().unwrap_err(), "record-invalid");
}

#[test]
fn external_journal_recovery_state_table_and_idempotence() {
    for op in ["install", "remove"] {
        for wanted in [false, true] {
            for state in ["before", "after", "other"] {
                let t = Temp::new();
                let s = t.store();
                let p = t.0.join(".zshrc");
                let mut r = Record::fresh(bundle());
                r.enabled = (op == "install") == wanted;
                let c = change(&p);
                let bytes = match state {
                    "before" => b"old",
                    "after" => b"new",
                    _ => b"usr",
                };
                atomic(&p, None, bytes, 0o600).unwrap();
                r = s.prepare(&r, r.clone(), &[c], op).unwrap();
                s.save(&r).unwrap();
                let result = s.recover(&mut r);
                if state == "other" {
                    assert_eq!(result.unwrap_err(), "journal-conflict");
                    assert_eq!(fs::read(&p).unwrap(), b"usr");
                    assert!(s.read().unwrap().unwrap().pending.is_some());
                } else {
                    result.unwrap();
                    assert_eq!(fs::read(&p).unwrap(), if wanted { b"new" } else { b"old" });
                    assert!(r.pending.is_none());
                    s.recover(&mut r).unwrap();
                    assert_eq!(fs::read_dir(s.root.join("journal")).unwrap().count(), 0);
                }
            }
        }
    }
}

#[test]
fn journal_digest_mismatch_and_unauthorized_paths_are_refused() {
    let t = Temp::new();
    let s = t.store();
    let mut r = Record::fresh(bundle());
    assert!(s
        .prepare(&r, r.clone(), &[change(&t.0.join("unowned"))], "install")
        .is_err());
    r = s
        .prepare(&r, r.clone(), &[change(&t.0.join(".zshrc"))], "install")
        .unwrap();
    let c = &r.pending.as_ref().unwrap().changes[0];
    let p = Path::new(&c.journal_file);
    let old = read_bytes(p).unwrap().unwrap();
    let mut j: JournalFile = serde_json::from_slice(&old).unwrap();
    j.after = Some(STANDARD.encode(b"tampered"));
    atomic(p, Some(&old), &serde_json::to_vec(&j).unwrap(), 0o600).unwrap();
    s.save(&r).unwrap();
    assert_eq!(s.recover(&mut r).unwrap_err(), "journal-digest-mismatch");
    assert!(s.read().unwrap().unwrap().pending.is_some());
}

#[test]
fn oversize_journal_and_change_roster_are_refused_before_save() {
    let t = Temp::new();
    let s = t.store();
    let r = Record::fresh(bundle());
    let mut c = change(&t.0.join(".zshrc"));
    c.after = Some(vec![b'x'; JOURNAL_LIMIT]);
    assert_eq!(
        s.prepare(&r, r.clone(), &[c], "install").unwrap_err(),
        "rc-too-large"
    );
    assert!(s
        .prepare(
            &r,
            r.clone(),
            &vec![change(&t.0.join(".zshrc")); 33],
            "install"
        )
        .is_err());
    assert!(s.read().unwrap().is_none());
    assert_eq!(fs::read_dir(s.root.join("journal")).unwrap().count(), 0);
}

#[test]
fn disabled_pending_install_rolls_back_every_completed_prefix() {
    for prefix in 0..=2 {
        let t = Temp::new();
        let s = t.store();
        let mut r = Record::fresh(bundle());
        let changes: Vec<_> = [s.root.join("bin/ocx"), s.root.join("path.sh")]
            .iter()
            .map(|p| {
                let mut c = change(p);
                c.before = None;
                c
            })
            .collect();
        r = s.prepare(&r, r.clone(), &changes, "install").unwrap();
        s.save(&r).unwrap();
        for c in changes.iter().take(prefix) {
            atomic(Path::new(&c.path), None, c.after.as_ref().unwrap(), c.mode).unwrap();
        }
        r.enabled = false;
        r.generation += 1;
        let j = r.pending.as_mut().unwrap();
        j.next.enabled = false;
        j.next.generation = r.generation + 1;
        s.save(&r).unwrap();
        let mut reloaded = s.read().unwrap().unwrap();
        s.recover(&mut reloaded).unwrap();
        assert!(!reloaded.enabled && reloaded.pending.is_none());
        for c in changes {
            assert!(!Path::new(&c.path).exists());
        }
    }
}

#[test]
fn large_rc_bytes_stay_in_external_private_journal_and_backup() {
    let t = Temp::new();
    let s = t.store();
    let p = t.0.join(".zshrc");
    let r = Record::fresh(bundle());
    let mut c = change(&p);
    c.before = Some(vec![b'x'; 256 * 1024]);
    c.backup_path = Some(
        s.root
            .join("backups/original")
            .to_string_lossy()
            .into_owned(),
    );
    atomic(&p, None, c.before.as_ref().unwrap(), 0o600).unwrap();
    let mut pending = s.prepare(&r, r.clone(), &[c.clone()], "install").unwrap();
    s.save(&pending).unwrap();
    assert!(fs::metadata(s.root.join("cli.json")).unwrap().len() < RECORD_LIMIT as u64);
    let json: serde_json::Value =
        serde_json::from_slice(&fs::read(s.root.join("cli.json")).unwrap()).unwrap();
    assert!(json["pending"]["changes"][0].get("before").is_none());
    assert!(private_bytes(
        Path::new(&pending.pending.as_ref().unwrap().changes[0].journal_file),
        JOURNAL_LIMIT,
        "limit"
    )
    .unwrap()
    .is_some());
    s.recover(&mut pending).unwrap();
    assert_eq!(fs::read(c.backup_path.unwrap()).unwrap(), c.before.unwrap());
}

#[cfg(unix)]
#[test]
fn rc_ownership_limit_and_lexical_path_validation_are_independent_of_desired_targets() {
    let t = Temp::new();
    let s = t.store();
    let mut r = Record::fresh(bundle());
    r.posix = Some(Posix {
        bin_directory: s.root.join("bin").to_string_lossy().into_owned(),
        files: vec![],
        rc_files: (0..16)
            .map(|i| RcFile {
                shell: "zsh".into(),
                path: t.0.join(format!("old-{i}")).to_string_lossy().into_owned(),
                block_sha256: hash(b"block"),
                created: true,
                backup_path: None,
                result: "installed".into(),
            })
            .collect(),
    });
    s.validate(&r, false).unwrap();
    let mut extra = r.posix.as_ref().unwrap().rc_files[0].clone();
    extra.path = t.0.join("extra").to_string_lossy().into_owned();
    r.posix.as_mut().unwrap().rc_files.push(extra);
    assert!(s.validate(&r, false).is_err());
    r.posix.as_mut().unwrap().rc_files.pop();
    for bad in [
        "relative",
        "/example/./ocx",
        "/example/../ocx",
        "/example/ocx\n",
        "/example/ocx\0",
    ] {
        r.bundle.as_mut().unwrap().cli_executable = bad.into();
        assert!(s.validate(&r, false).is_err());
    }
    r.bundle.as_mut().unwrap().cli_executable = format!("/{}", "x".repeat(4096));
    assert!(s.validate(&r, false).is_err());
}
