use super::*;

#[test]
fn a_command_past_its_deadline_holds_the_only_slot_until_it_ends() {
    // Measure command deadlines in a fresh process: the parent's executable-fixture
    // writers may hold the test spawn lock longer than this test's timing budget.
    const CHILD: &str = "OCX_LOGIN_COMMAND_DEADLINE_CHILD";
    if std::env::var_os(CHILD).is_none() {
        let output = crate::process_spawn::output(
                    Command::new(std::env::current_exe().unwrap())
                        .args([
                            "--exact",
                            "login_registration::command::tests::a_command_past_its_deadline_holds_the_only_slot_until_it_ends",
                            "--nocapture",
                        ])
                        .env(CHILD, "1"),
                )
                .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(String::from_utf8_lossy(&output.stdout).contains("1 passed"));
        return;
    }
    let started = Instant::now();
    assert_eq!(
        run("/bin/sleep", &["1"], Duration::from_millis(50)),
        Err(RunError::Failed)
    );
    assert!(started.elapsed() < Duration::from_millis(500));
    // Repeated timeouts cannot add work: nothing runs while the abandoned command lives.
    for _ in 0..20 {
        assert_eq!(
            run("/bin/echo", &["ready"], Duration::from_secs(5)),
            Err(RunError::Failed)
        );
    }
    let freed = Instant::now() + Duration::from_secs(10);
    while BUSY.load(Ordering::Acquire) {
        assert!(
            Instant::now() < freed,
            "the abandoned command was never reaped"
        );
        std::thread::sleep(Duration::from_millis(20));
    }
    assert_eq!(
        run("/bin/echo", &["ready"], Duration::from_secs(5)),
        Ok("ready".into())
    );
    assert_eq!(
        run(
            "/bin/sh",
            &["-c", "echo nope >&2; exit 113"],
            Duration::from_secs(5)
        ),
        Err(RunError::Exit {
            status: 113,
            stderr: "nope\n".into()
        })
    );
}
