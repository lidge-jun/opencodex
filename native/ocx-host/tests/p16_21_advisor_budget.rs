#![forbid(unsafe_code)]

use std::fs;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use ocx_host::advisor::budget::{
    ADVISOR_BUDGET_MAX_LIVE_TASKS, ADVISOR_BUDGET_WINDOW_MS, AdvisorTaskBudget, BudgetDenyReason,
    BudgetReservation, FileAdvisorTaskBudget, budget_task_key, default_budget_path,
};
use ocx_host::advisor::{
    ADVISOR_CONTEXT_SHARING_CONSENT_VERSION, AdvisorContextMode, AdvisorEffort, AdvisorPolicy,
    AdvisorPreflightLedger, AdvisorRuntimePlan, AdvisorSettings, resolve_advisor_settings,
};
use serde_json::json;

fn unique_temp_dir(tag: &str) -> PathBuf {
    static SEQ: AtomicUsize = AtomicUsize::new(0);
    let n = SEQ.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!(
        "ocx-p16-21-budget-{tag}-{}-{n}",
        std::process::id()
    ));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

fn enabled_adaptive_settings() -> AdvisorSettings {
    AdvisorSettings {
        enabled: true,
        model: "claude-opus-4-6".to_owned(),
        fallback_model: "gpt-5.4".to_owned(),
        effort: AdvisorEffort::High,
        policy: AdvisorPolicy::Adaptive,
        context_mode: AdvisorContextMode::Context,
        timeout_ms: 60_000,
        max_consultations_per_task: 2,
        context_sharing_consent: Some(ADVISOR_CONTEXT_SHARING_CONSENT_VERSION.to_owned()),
        auto_mount_mcp: false,
    }
}

#[test]
fn disabled_advisor_does_zero_work_and_never_creates_budget_sqlite() {
    let root = unique_temp_dir("disabled");
    let budget_path = default_budget_path(&root.join("missing-subdir"));
    let budget = Arc::new(FileAdvisorTaskBudget::new(&budget_path));
    let ledger = Arc::new(AdvisorPreflightLedger::new());

    assert!(!resolve_advisor_settings(None).enabled);
    assert!(!resolve_advisor_settings(Some(&json!("bad"))).enabled);

    let plan = AdvisorRuntimePlan::try_new(
        AdvisorSettings::default(),
        "deepseek-chat",
        Some("deepseek".to_owned()),
        "deepseek-chat",
        Arc::clone(&ledger),
        budget.clone(),
    );
    assert!(plan.is_none());

    let mut same_model = enabled_adaptive_settings();
    same_model.model = "deepseek/deepseek-chat".to_owned();
    same_model.fallback_model.clear();
    assert!(
        AdvisorRuntimePlan::try_new(
            same_model,
            "deepseek-chat",
            Some("deepseek".to_owned()),
            "deepseek-chat",
            Arc::clone(&ledger),
            budget.clone(),
        )
        .is_none()
    );

    assert!(!budget.exhausted("task-a", 2, 100));
    assert!(!budget_path.exists());
    assert!(!budget_path.parent().unwrap().exists());
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn budget_enforces_non_sliding_24h_window_and_restart_high_water_marks() {
    let root = unique_temp_dir("non-sliding");
    let file = default_budget_path(&root);

    let b1 = FileAdvisorTaskBudget::new(&file);
    let b2 = FileAdvisorTaskBudget::new(&file);

    assert_eq!(
        b1.reserve("secret-task-alpha", 2, 1_000),
        BudgetReservation::Ok { used: 1 }
    );
    assert!(!b2.exhausted("secret-task-alpha", 2, 40_000_000));

    assert_eq!(
        b2.reserve("secret-task-alpha", 2, 40_000_000),
        BudgetReservation::Ok { used: 2 }
    );

    let after_restart = FileAdvisorTaskBudget::new(&file);
    assert!(after_restart.exhausted("secret-task-alpha", 2, 86_400_999));
    assert_eq!(
        after_restart.reserve("secret-task-alpha", 2, 86_400_999),
        BudgetReservation::Denied {
            reason: BudgetDenyReason::Exhausted
        }
    );

    let raw_disk = fs::read_to_string(&file).expect("read budget file");
    assert!(!raw_disk.contains("secret-task-alpha"));
    assert!(raw_disk.contains(&budget_task_key("secret-task-alpha")));

    assert_eq!(
        after_restart.reserve("task-beta", 2, 86_400_999),
        BudgetReservation::Ok { used: 1 }
    );

    assert!(!after_restart.exhausted("secret-task-alpha", 2, 1_000 + ADVISOR_BUDGET_WINDOW_MS));
    assert_eq!(
        after_restart.reserve("secret-task-alpha", 2, 1_000 + ADVISOR_BUDGET_WINDOW_MS),
        BudgetReservation::Ok { used: 1 }
    );
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn budget_rejects_symlinks_busy_locks_saturation_and_foreign_sqlite_without_mutation() {
    let root = unique_temp_dir("security");

    let sat_file = root.join("sat.sqlite");
    let sat = FileAdvisorTaskBudget::new(&sat_file);
    assert_eq!(
        sat.reserve("oldest", 1, 1),
        BudgetReservation::Ok { used: 1 }
    );
    for i in 1..ADVISOR_BUDGET_MAX_LIVE_TASKS {
        assert_eq!(
            sat.reserve(&format!("live-{i}"), 1, 2),
            BudgetReservation::Ok { used: 1 }
        );
    }
    assert_eq!(
        sat.reserve("overflow-513", 1, 3),
        BudgetReservation::Denied {
            reason: BudgetDenyReason::Unavailable
        }
    );
    assert_eq!(
        sat.reserve("oldest", 1, 3),
        BudgetReservation::Denied {
            reason: BudgetDenyReason::Exhausted
        }
    );

    let lock_path = {
        let mut os = sat_file.as_os_str().to_os_string();
        os.push(".lock");
        PathBuf::from(os)
    };
    let held_lock = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(&lock_path)
        .unwrap();
    held_lock.try_lock().expect("acquire OS advisory lock");
    assert_eq!(
        sat.reserve("oldest", 1, 4),
        BudgetReservation::Denied {
            reason: BudgetDenyReason::Unavailable
        }
    );
    drop(held_lock);
    // Leaving the `.lock` file behind (as after SIGKILL) must NOT permanently DoS reserve().
    assert!(lock_path.exists());
    assert_eq!(
        sat.reserve("oldest", 1, 5),
        BudgetReservation::Denied {
            reason: BudgetDenyReason::Exhausted
        }
    );

    let sqlite_file = root.join("legacy-ts.sqlite");
    let sqlite_bytes = b"SQLite format 3\0fake-header-bytes";
    fs::write(&sqlite_file, sqlite_bytes).unwrap();
    let legacy_budget = FileAdvisorTaskBudget::new(&sqlite_file);
    assert!(!legacy_budget.exhausted("task-x", 1, 10));
    assert_eq!(
        legacy_budget.reserve("task-x", 1, 10),
        BudgetReservation::Denied {
            reason: BudgetDenyReason::Unavailable
        }
    );
    assert_eq!(fs::read(&sqlite_file).unwrap(), sqlite_bytes);

    #[cfg(unix)]
    {
        let target = root.join("target.sqlite");
        let link = root.join("link.sqlite");
        let real = FileAdvisorTaskBudget::new(&target);
        assert_eq!(real.reserve("t", 1, 1), BudgetReservation::Ok { used: 1 });
        let before = fs::read(&target).unwrap();
        std::os::unix::fs::symlink(&target, &link).unwrap();
        let linked = FileAdvisorTaskBudget::new(&link);
        assert!(!linked.exhausted("t", 1, 2));
        assert_eq!(
            linked.reserve("other", 1, 2),
            BudgetReservation::Denied {
                reason: BudgetDenyReason::Unavailable
            }
        );
        assert_eq!(fs::read(&target).unwrap(), before);
    }

    let _ = fs::remove_dir_all(&root);
}
