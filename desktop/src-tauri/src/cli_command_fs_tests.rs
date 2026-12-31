use super::*;
#[cfg(target_os = "macos")]
use crate::cli_command_record::{tests::bundle, Record};
use crate::cli_command_record::{tests::Temp, Store};
#[cfg(unix)]
use crate::process_spawn::with_spawn;

#[cfg(target_os = "macos")]
pub(crate) fn chmod_acl(path: &Path, add: bool) {
    let mut command = std::process::Command::new("/bin/chmod");
    if add {
        command.args([
            "+a",
            if path.is_dir() {
                "everyone allow read,readattr,readextattr,readsecurity,file_inherit,directory_inherit"
            } else {
                "everyone allow read,readattr,readextattr,readsecurity"
            },
        ]);
    } else {
        command.arg("-N");
    }
    assert!(
        crate::process_spawn::output(command.arg(path))
            .unwrap()
            .status
            .success(),
        "acl-command-failed"
    );
}

#[cfg(unix)]
#[test]
fn executable_writes_wait_for_process_spawns_but_record_writes_do_not() {
    use std::{sync::mpsc, thread, time::Duration};
    let t = Temp::new();
    let path = t.0.join("shim");
    let (started_tx, started_rx) = mpsc::channel();
    let (done_tx, done_rx) = mpsc::channel();
    let (writer, early_completion) = with_spawn(|| {
        // Non-executable record writes must still overlap the process-spawn stress test.
        atomic(&t.0.join("record"), None, b"record", 0o600).unwrap();
        let path = path.clone();
        let writer = thread::spawn(move || {
            started_tx.send(()).unwrap();
            let result = atomic(&path, None, b"#!/bin/sh\nexit 0\n", 0o700);
            done_tx.send(()).unwrap();
            result
        });
        started_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        let early_completion = done_rx.recv_timeout(Duration::from_millis(100));
        (writer, early_completion)
    });
    if early_completion.is_err() {
        done_rx.recv_timeout(Duration::from_secs(5)).unwrap();
    }
    writer.join().unwrap().unwrap();
    assert!(matches!(
        early_completion,
        Err(mpsc::RecvTimeoutError::Timeout)
    ));
    assert_eq!(fs::read(path).unwrap(), b"#!/bin/sh\nexit 0\n");
}

#[cfg(target_os = "macos")]
#[test]
fn acl_empty_missing_inherited_and_new_store_contract() {
    let t = Temp::new();
    assert!(!acl::present(&t.0).unwrap());
    assert!(acl::present(&t.0.join("missing")).is_err());
    chmod_acl(&t.0, true);
    let inherited = t.0.join("inherited");
    fs::create_dir(&inherited).unwrap();
    fs::set_permissions(&inherited, {
        use std::os::unix::fs::PermissionsExt;
        fs::Permissions::from_mode(0o700)
    })
    .unwrap();
    assert!(acl::present(&inherited).unwrap());
    assert!(private_dir(&inherited).is_err());
    chmod_acl(&inherited, false);
    private_dir(&inherited).unwrap();
    let s = t.store();
    assert!(!acl::present(&s.root).unwrap());
    atomic(&s.root.join("journal/2-0.json"), None, b"test", 0o600).unwrap();
    assert!(!acl::present(&s.root.join("journal/2-0.json")).unwrap());
    let root = s.root.clone();
    drop(s);
    Store::open(root, vec![]).unwrap();
}

#[cfg(target_os = "macos")]
#[test]
fn existing_private_acl_is_refused_before_any_store_write() {
    for name in [
        "",
        "bin",
        "journal",
        "backups",
        "cli.json",
        "cli.lock",
        "bin/ocx",
        "path.sh",
        "journal/2-0.json",
        "backups/test",
    ] {
        let t = Temp::new();
        let s = t.store();
        s.save(&Record::fresh(bundle())).unwrap();
        for (file, mode) in [
            ("bin/ocx", 0o700),
            ("path.sh", 0o600),
            ("journal/2-0.json", 0o600),
            ("backups/test", 0o600),
        ] {
            atomic(&s.root.join(file), None, b"keep", mode).unwrap();
        }
        let record = fs::read(s.root.join("cli.json")).unwrap();
        let root = s.root.clone();
        drop(s);
        chmod_acl(&root.join(name), true);
        assert!(Store::open(root.clone(), vec![]).is_err());
        assert!(fs::read(root.join("cli.json")).unwrap() == record);
        assert!(root.join("journal/2-0.json").is_file());
        chmod_acl(&root.join(name), false);
    }
}

#[cfg(target_os = "linux")]
#[test]
fn linux_acl_inheritance_clear_and_existing_child_refusal() {
    let t = Temp::new();
    let set = |path: &Path, spec: &str| {
        crate::process_spawn::output(
            std::process::Command::new("setfacl")
                .args(["-m", spec])
                .arg(path),
        )
        .map(|output| output.status)
    };
    let result = set(&t.0, "d:u:65534:rwx");
    if result
        .as_ref()
        .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
    {
        eprintln!("acl-test-skipped-setfacl-unavailable");
        return;
    }
    assert!(result.unwrap().success(), "acl-command-failed");
    let s = t.store();
    assert!(!acl::present(&s.root).unwrap());
    let p = s.root.join("backups/test");
    atomic(&p, None, b"keep", 0o600).unwrap();
    assert!(!acl::present(&p).unwrap());
    assert!(set(&p, "u:65534:r--").unwrap().success());
    // Keep the numeric mode private so this negative specifically proves ACL inspection.
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&p, fs::Permissions::from_mode(0o600)).unwrap();
    }
    let root = s.root.clone();
    drop(s);
    assert!(Store::open(root, vec![]).is_err());
}

#[test]
fn lock_drop_releases_and_held_store_excludes_second_open() {
    let t = Temp::new();
    let s = t.store();
    let root = s.root.clone();
    assert_eq!(
        Store::open(root.clone(), vec![]).err().as_deref(),
        Some("lock-busy")
    );
    drop(s);
    let reopened = Store::open(root.clone(), vec![]).unwrap();
    assert_eq!(
        Store::open(root, vec![]).err().as_deref(),
        Some("lock-busy")
    );
    drop(reopened);
}

#[cfg(unix)]
#[test]
fn lock_drop_releases_even_with_duplicate_file_description() {
    let t = Temp::new();
    let s = t.store();
    let root = s.root.clone();
    let duplicate = s.lock_file_for_test().try_clone().unwrap();
    drop(s);
    let reopened = Store::open(root.clone(), vec![]).unwrap();
    assert_eq!(
        Store::open(root, vec![]).err().as_deref(),
        Some("lock-busy")
    );
    assert_eq!(reopened.release_lock_for_test(), 0);
    drop(duplicate);
}

#[cfg(unix)]
#[test]
fn lock_drop_releases_during_concurrent_process_spawns() {
    use std::{
        process::Command,
        sync::{
            atomic::{AtomicBool, Ordering},
            Barrier,
        },
        thread,
    };
    const TRUE: &str = "/usr/bin/true";
    let t = Temp::new();
    let root = t.store().root.clone();
    let stop = AtomicBool::new(false);
    let ready = Barrier::new(5);
    let mut busy = 0;
    let mut errors = Vec::new();
    let spawns = thread::scope(|scope| {
        let workers: Vec<_> = (0..4)
            .map(|_| {
                scope.spawn(|| {
                    ready.wait();
                    let mut spawns = 0;
                    while !stop.load(Ordering::Relaxed) {
                        assert!(with_spawn(|| Command::new(TRUE).spawn())
                            .unwrap()
                            .wait()
                            .unwrap()
                            .success());
                        spawns += 1;
                    }
                    spawns
                })
            })
            .collect();
        ready.wait();
        for _ in 0..2000 {
            for _ in 0..2 {
                match Store::open(root.clone(), vec![]) {
                    Ok(store) => drop(store),
                    Err(e) if e == "lock-busy" => busy += 1,
                    Err(e) => errors.push(e),
                }
            }
        }
        stop.store(true, Ordering::Relaxed);
        workers
            .into_iter()
            .map(|worker| worker.join().unwrap())
            .sum::<usize>()
    });
    eprintln!("lock stress: cycles=2000, spawners=4, spawns={spawns}, lock-busy={busy}");
    assert!(spawns >= 4, "process spawners did not run");
    assert!(errors.is_empty(), "unexpected open errors: {errors:?}");
    assert_eq!(busy, 0);
}

#[test]
fn failed_open_after_lock_acquisition_releases_lock() {
    let t = Temp::new();
    let s = t.store();
    let root = s.root.clone();
    atomic(&root.join("cli.json"), None, b"{", 0o600).unwrap();
    drop(s);
    assert_eq!(
        Store::open(root.clone(), vec![]).err().as_deref(),
        Some("record-invalid")
    );
    let guard = lock(&root).unwrap();
    assert_eq!(lock(&root).err().as_deref(), Some("lock-busy"));
    drop(guard);
    let _guard = lock(&root).unwrap();
}

#[cfg(windows)]
#[test]
fn new_file_admits_no_other_handle_until_its_writer_closes() {
    let t = Temp::new();
    let path = t.0.join("record");
    let writer = new_file(&path, 0o600).unwrap();
    assert!(fs::File::open(&path).is_err());
    drop(writer);
    fs::File::open(&path).unwrap();
}

#[cfg(windows)]
#[test]
fn lock_guard_windows_explicit_release_allows_second_handle_to_relock() {
    let t = Temp::new();
    let s = t.store();
    assert_ne!(s.release_lock_for_test(), 0);
    let root = s.root.clone();
    let second = lock(&root).unwrap();
    drop(s);
    assert_eq!(lock(&root).err().as_deref(), Some("lock-busy"));
    assert_ne!(second.release_for_test(), 0);
    let _third = lock(&root).unwrap();
}

#[test]
fn lock_and_atomic_write_preserve_concurrent_user_edits() {
    let t = Temp::new();
    let s = t.store();
    assert!(Store::open(s.root.clone(), vec![]).is_err());
    drop(s);
    let _s = t.store();
    let p = t.0.join("file");
    atomic(&p, None, b"user", 0o600).unwrap();
    assert_eq!(
        atomic(&p, Some(b"old"), b"replacement", 0o600).unwrap_err(),
        "concurrent-edit"
    );
    assert_eq!(fs::read(p).unwrap(), b"user");
}

#[cfg(unix)]
#[test]
fn symlinks_special_files_readonly_and_unsafe_parents_are_refused() {
    use std::os::unix::fs::{symlink, PermissionsExt};
    let t = Temp::new();
    let p = t.0.join("file");
    atomic(&p, None, b"bytes", 0o600).unwrap();
    symlink(&p, t.0.join("link")).unwrap();
    assert!(read_bytes(&t.0.join("link")).is_err());
    assert!(check(&t.0, false).is_err());
    fs::set_permissions(&p, fs::Permissions::from_mode(0o400)).unwrap();
    assert!(read_bytes(&p).is_err());
    symlink(&t.0, t.0.join("parent")).unwrap();
    assert!(atomic(&t.0.join("parent/child"), None, b"x", 0o600).is_err());
}
