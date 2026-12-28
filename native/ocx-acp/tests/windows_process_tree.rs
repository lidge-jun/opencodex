#![cfg(windows)]

mod common;
use std::collections::BTreeMap;
use std::fs::{self, File};
use std::os::windows::process::CommandExt;
use std::path::Path;
use std::process::Stdio;
use std::time::{Duration, Instant};

use ocx_acp::{LaunchSpec, ManagedChild, ReapOptions, TurnWorkspace};
use tokio::io::AsyncReadExt;

const ROLE: &str = "OCX_ACP_TEST_TREE_ROLE";
const CHILD_ARGS: &[&str] = &["--exact", "tree_fixture", "--nocapture"];

// The test executable plays both roles. No shell, external CLI or PID lookup is involved.
#[test]
fn tree_fixture() {
    let Ok(role) = common::config::var(ROLE) else {
        return;
    };
    if role == "leaf" {
        let file = File::create_new("held").unwrap();
        file.lock().unwrap();
        println!("leaf-ready");
        File::create_new("ready").unwrap();
        // Bound the fixture lifetime even if the parent test fails.
        let deadline = Instant::now() + Duration::from_secs(15);
        while Instant::now() < deadline && !Path::new("finish").exists() {
            std::thread::sleep(Duration::from_millis(10));
        }
        return;
    }
    let mut leaf = common::process::command(std::env::current_exe().unwrap())
        .args(CHILD_ARGS)
        .env(ROLE, "leaf")
        .creation_flags(0x0800_0000)
        .stdin(Stdio::null())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .spawn()
        .unwrap();
    if role == "exit" {
        // Deliberately exit without waiting. The job must still own the leaf and its pipes.
        drop(leaf);
    } else {
        leaf.wait().unwrap();
    }
}

async fn until(mut condition: impl FnMut() -> bool) {
    tokio::time::timeout(Duration::from_secs(5), async {
        while !condition() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("timed out waiting for the test process");
}

struct TestWorkspace {
    workspace: TurnWorkspace,
    removed: bool,
}

impl Drop for TestWorkspace {
    fn drop(&mut self) {
        if !self.removed {
            // Created before the child, so unwinding drops the handles and kills the job first.
            let _ = fs::write(self.workspace.dir.join("finish"), b"");
            for _ in 0..5 {
                if self.workspace.remove().is_ok() {
                    break;
                }
                std::thread::sleep(Duration::from_millis(50));
            }
        }
    }
}

async fn check_tree(role: &str, drop_only: bool) {
    let root = std::env::temp_dir();
    let mut cleanup = TestWorkspace {
        workspace: TurnWorkspace::create(&root.join("ocx-home"), Some(&root)).unwrap(),
        removed: false,
    };
    let workspace = &cleanup.workspace;
    let mut env = BTreeMap::from([(ROLE.to_owned(), role.to_owned())]);
    if let Ok(root) = common::config::var("SystemRoot") {
        env.insert("SystemRoot".to_owned(), root);
    }
    let mut child = ManagedChild::spawn(&LaunchSpec {
        program: std::env::current_exe().unwrap(),
        args: CHILD_ARGS.iter().map(|s| s.to_string()).collect(),
        cwd: workspace.dir.clone(),
        env,
    })
    .unwrap();
    let mut stdout = child.take_stdout().unwrap();
    until(|| workspace.dir.join("ready").exists()).await;
    let file = File::open(workspace.dir.join("held")).unwrap();
    assert!(matches!(
        file.try_lock(),
        Err(std::fs::TryLockError::WouldBlock)
    ));
    if role == "exit" {
        until(|| child.has_leader_exited()).await;
    }
    let released = if drop_only {
        drop(child);
        until(|| file.try_lock().is_ok()).await;
        true
    } else {
        let status = child
            .reap_process_tree(ReapOptions::default())
            .await
            .unwrap();
        assert!(status.is_some());
        file.try_lock().is_ok()
    };
    // If cleanup regresses, release the fixture without leaving a test process behind.
    if !released {
        fs::write(workspace.dir.join("finish"), b"").unwrap();
        until(|| file.try_lock().is_ok()).await;
    }
    let mut output = String::new();
    tokio::time::timeout(Duration::from_secs(2), stdout.read_to_string(&mut output))
        .await
        .expect("the descendant kept the stdout pipe open")
        .unwrap();
    assert!(output.contains("leaf-ready"));
    drop(file);
    workspace.remove().unwrap();
    cleanup.removed = true;
    assert!(
        released,
        "cleanup reported success while the descendant still owned its file"
    );
}

#[tokio::test]
async fn explicit_reap_waits_for_the_tree() {
    check_tree("stay", false).await;
}

#[tokio::test]
async fn early_leader_exit_does_not_mean_tree_exit() {
    check_tree("exit", false).await;
}

#[tokio::test]
async fn drop_terminates_the_owned_tree() {
    check_tree("stay", true).await;
}
