use super::*;
use crate::process_spawn::output;
use record::tests::{bundle, Temp};
#[cfg(target_os = "macos")]
fn stable_bundle_fixture() -> Temp {
    // Stable bundles cannot live under the OS temp directory. Keep the fixture
    // in this checkout, with the production raw/canonical checks still enabled.
    let base = fs::canonicalize(env!("CARGO_MANIFEST_DIR"))
        .unwrap()
        .join(".tmp");
    assert!(
        !is_temporary_bundle_path(&base, &std::env::temp_dir())
            && !has_app_translocation_marker(&base),
        "stable bundle tests require a checkout outside temporary/translocated locations"
    );
    fs::create_dir_all(&base).unwrap();
    record::check(&base, true).unwrap();
    let root = base.join(format!("ocx-stable-bundle-{}", uuid::Uuid::new_v4()));
    record::private_dir(&root).unwrap();
    Temp(root)
}
#[cfg(target_os = "macos")]
fn rc_acl(path: &Path, add: bool) {
    let mut command = std::process::Command::new("/bin/chmod");
    if add {
        command.args(["+a", "nobody deny read"]);
    } else {
        command.arg("-N");
    }
    assert!(
        output(command.arg(path)).unwrap().status.success(),
        "acl-command-failed"
    );
}
#[cfg(target_os = "macos")]
#[test]
fn rc_acl_refuses_install_reposition_remove_and_keeps_owned_artifacts() {
    let t = Temp::new();
    let s = t.store();
    let p = t.0.join(".zshrc");
    record::atomic(&p, None, b"# user\n", 0o600).unwrap();
    rc_acl(&p, true);
    let mut r = Record::fresh(bundle());
    let selected = vec![("zsh".into(), p.clone())];
    let (next, changes, issues) = plan(&s, &r, bundle(), &t.0, selected.clone()).unwrap();
    assert_eq!(issues, ["rc-acl-present"]);
    assert!(changes.iter().all(|c| c.path != p.to_string_lossy()));
    assert_eq!(fs::read(&p).unwrap(), b"# user\n");
    assert!(record::rc_acl_check(&p).is_err());
    s.transact(&mut r, next, changes, "install").unwrap();
    rc_acl(&p, false);
    let (next, changes, _) = plan(&s, &r, bundle(), &t.0, selected.clone()).unwrap();
    s.transact(&mut r, next, changes, "install").unwrap();
    let mut bytes = fs::read(&p).unwrap();
    bytes.extend_from_slice(b"# later\n");
    fs::write(&p, &bytes).unwrap();
    rc_acl(&p, true);
    let (next, changes, issues) = plan(&s, &r, bundle(), &t.0, selected).unwrap();
    assert_eq!(issues, ["rc-acl-present"]);
    assert!(changes.is_empty());
    assert_eq!(next.posix.as_ref().unwrap().rc_files.len(), 1);
    r.enabled = false;
    s.save(&r).unwrap();
    let (next, changes, issues) = remove_plan(&s, &r).unwrap();
    assert_eq!(issues, ["rc-acl-present"]);
    assert!(changes.is_empty());
    s.transact(&mut r, next, changes, "remove").unwrap();
    assert!(r.posix.as_ref().unwrap().rc_files.len() == 1);
    assert!(s.root.join("bin/ocx").is_file());
    assert!(s.root.join("path.sh").is_file());
    assert!(fs::read(&p).unwrap() == bytes);
    assert!(record::rc_acl_check(&p).is_err());
    rc_acl(&p, false);
    let (next, changes, issues) = remove_plan(&s, &r).unwrap();
    assert!(issues.is_empty());
    s.transact(&mut r, next, changes, "remove").unwrap();
    assert_eq!(fs::read(p).unwrap(), b"# user\n# later\n");
    assert!(r.posix.is_none());
}
fn root() -> PathBuf {
    fs::canonicalize(std::env::temp_dir())
        .unwrap()
        .join(format!("ocx-posix-{}", uuid::Uuid::new_v4()))
}
#[test]
fn rc_edit_is_idempotent_and_repositions_after_later_npm_prepend() {
    let t = root();
    record::private_dir(&t).unwrap();
    let p = t.join(".zshrc");
    let b = block("zsh", &t).unwrap();
    let first = edit_rc(b"export PATH=/npm:$PATH\n", &b, false).unwrap();
    record::atomic(&p, None, &first, 0o600).unwrap();
    assert_eq!(edit_rc(&first, &b, false).unwrap(), first);
    let later = [first.as_slice(), b"export PATH=/later:$PATH\n"].concat();
    let repaired = edit_rc(&later, &b, false).unwrap();
    assert!(repaired.ends_with(b.as_bytes()));
    assert_eq!(
        edit_rc(&repaired, &b, true).unwrap(),
        b"export PATH=/npm:$PATH\nexport PATH=/later:$PATH\n"
    );
    fs::remove_dir_all(t).unwrap();
}
#[test]
fn broken_duplicate_nested_or_modified_blocks_are_refused() {
    let b = block("bash", Path::new("/example/record")).unwrap();
    for bytes in [
        START.to_owned(),
        END.to_owned(),
        format!("{b}{b}"),
        format!("{START}\n{START}\n{END}\n{END}\n"),
        b.replace("if [ -r", "if [ -w"),
    ] {
        assert!(edit_rc(bytes.as_bytes(), &b, false).is_err());
        assert!(edit_rc(bytes.as_bytes(), &b, true).is_err());
    }
}
#[test]
fn rc_newlines_and_outside_bytes_survive_removal() {
    let b = block("zsh", Path::new("/example/record")).unwrap();
    let original = b"# user's config\r\nexport PATH=\"/npm:$PATH\"\r\n";
    let installed = edit_rc(original, &b, false).unwrap();
    assert_eq!(edit_rc(&installed, &b, true).unwrap(), original);
    assert!(edit_rc(b"a\r\nb\n", &b, false).is_err());
    assert!(edit_rc(&[0xff], &b, false).is_err());
}
#[test]
fn quoting_and_invalid_path_contract_is_exact() {
    assert_eq!(
        quote(Path::new("/example/a'b")).unwrap(),
        "'/example/a'\"'\"'b'"
    );
    for s in ["relative", "/example/a:b", "/example/a\nb"] {
        assert!(quote(Path::new(s)).is_err());
    }
}
#[test]
fn development_and_temporary_launches_are_refused_before_installation() {
    assert_eq!(
        stable_bundle(Path::new("/example/app"), true, "1").unwrap_err(),
        "development-launch"
    );
    for p in [
        "/Volumes/DMG/App.app/Contents/MacOS/app",
        "/private/var/folders/a/AppTranslocation/b/App.app/Contents/MacOS/app",
        "/tmp/.mount_example/usr/bin/app",
    ] {
        assert_eq!(
            stable_bundle(Path::new(p), false, "1").unwrap_err(),
            "temporary-bundle"
        );
    }
}
#[test]
fn owned_and_desired_rc_paths_reconcile_without_losing_modified_ownership() {
    let t = Temp::new();
    let old = t.0.join("old");
    let new = t.0.join("new");
    record::private_dir(&old).unwrap();
    record::private_dir(&new).unwrap();
    let s = Store::open(t.0.join("record"), vec![new.join(".zshrc")]).unwrap();
    let mut r = Record::fresh(bundle());
    let (next, changes, issues) = plan(
        &s,
        &r,
        bundle(),
        &t.0,
        vec![("zsh".into(), old.join(".zshrc"))],
    )
    .unwrap();
    assert!(issues.is_empty());
    s.transact(&mut r, next, changes, "install").unwrap();
    let old_rc = old.join(".zshrc");
    fs::write(
        &old_rc,
        fs::read_to_string(&old_rc)
            .unwrap()
            .replace("if [ -r", "if [ -w"),
    )
    .unwrap();
    let modified = fs::read(&old_rc).unwrap();
    let (next, changes, issues) = plan(
        &s,
        &r,
        bundle(),
        &t.0,
        vec![("zsh".into(), new.join(".zshrc"))],
    )
    .unwrap();
    assert_eq!(issues, ["owned-block-modified"]);
    assert_eq!(next.posix.as_ref().unwrap().rc_files.len(), 2);
    s.transact(&mut r, next, changes, "install").unwrap();
    assert_eq!(fs::read(&old_rc).unwrap(), modified);
    // Repair the old block, then retire it although today's target selector no longer lists it.
    fs::write(&old_rc, block("zsh", &s.root).unwrap()).unwrap();
    let (next, changes, issues) = plan(
        &s,
        &r,
        bundle(),
        &t.0,
        vec![("zsh".into(), new.join(".zshrc"))],
    )
    .unwrap();
    assert!(issues.is_empty());
    s.transact(&mut r, next, changes, "install").unwrap();
    assert!(!old_rc.exists());
    assert_eq!(r.posix.as_ref().unwrap().rc_files.len(), 1);
}
#[test]
fn modified_rc_keeps_helper_until_cleanup_and_preserves_user_content() {
    let t = Temp::new();
    let s = t.store();
    let p = t.0.join(".zshrc");
    record::atomic(&p, None, b"# user\n", 0o600).unwrap();
    let mut r = Record::fresh(bundle());
    let (next, changes, _) = plan(&s, &r, bundle(), &t.0, vec![("zsh".into(), p.clone())]).unwrap();
    s.transact(&mut r, next, changes, "install").unwrap();
    fs::write(
        &p,
        fs::read_to_string(&p)
            .unwrap()
            .replace("if [ -r", "if [ -w"),
    )
    .unwrap();
    let (_, changes, issues) = remove_plan(&s, &r).unwrap();
    assert_eq!(issues, ["owned-block-modified"]);
    assert!(changes.is_empty());
    assert!(s.root.join("path.sh").exists());
    fs::write(
        &p,
        format!("# user\n{}# later\n", block("zsh", &s.root).unwrap()),
    )
    .unwrap();
    r.enabled = false;
    s.save(&r).unwrap();
    let (next, changes, issues) = remove_plan(&s, &r).unwrap();
    assert!(issues.is_empty());
    s.transact(&mut r, next, changes, "remove").unwrap();
    assert_eq!(fs::read(p).unwrap(), b"# user\n# later\n");
    assert!(!s.root.join("path.sh").exists());
    assert!(r.posix.is_none());
}
#[test]
fn unrecorded_block_and_generated_file_are_not_adopted() {
    let t = Temp::new();
    let s = t.store();
    let p = t.0.join(".zshrc");
    let r = Record::fresh(bundle());
    record::atomic(&p, None, block("zsh", &s.root).unwrap().as_bytes(), 0o600).unwrap();
    let (next, _, issues) = plan(&s, &r, bundle(), &t.0, vec![("zsh".into(), p)]).unwrap();
    assert_eq!(issues, ["rc-block-unowned"]);
    assert!(next.posix.unwrap().rc_files.is_empty());
    record::atomic(&s.root.join("bin/ocx"), None, b"user", 0o700).unwrap();
    assert_eq!(
        plan(&s, &r, bundle(), &t.0, vec![]).unwrap_err(),
        "owned-file-conflict"
    );
}
#[test]
fn zdotdir_xdg_and_bash_login_selection_are_injected() {
    let t = Temp::new();
    let chosen = targets_in(&t.0, Some(t.0.join("zdot")), Some(t.0.join("xdg"))).unwrap();
    assert_eq!(chosen[0].1, t.0.join("zdot/.zshrc"));
    assert_eq!(chosen[3].1, t.0.join("xdg/fish/config.fish"));
    assert_eq!(chosen.len(), 4);
    record::atomic(&t.0.join(".profile"), None, b"# fallback", 0o600).unwrap();
    record::atomic(&t.0.join(".bash_login"), None, b"# active", 0o600).unwrap();
    let chosen = targets_in(&t.0, Some("relative".into()), None).unwrap();
    assert_eq!(chosen[0].1, t.0.join(".zshrc"));
    assert_eq!(chosen[4].1, t.0.join(".bash_login"));
}
#[test]
fn path_helper_preserves_empty_entries_and_prepends_once() {
    let bin = Path::new("/example/desktop/bin");
    let helper = render_helper(bin).unwrap();
    for (path, expected) in [
        (None, "/example/desktop/bin"),
        (Some(""), "/example/desktop/bin:"),
        (
            Some(":/npm::/example/desktop/bin:/other:"),
            "/example/desktop/bin::/npm::/other:",
        ),
    ] {
        let mut command = std::process::Command::new("/bin/sh");
        let unset = if path.is_none() { "unset PATH\n" } else { "" };
        command
            .env_clear()
            .arg("-c")
            .arg(format!("{unset}{helper}\nprintf '%s' \"$PATH\""));
        if let Some(path) = path {
            command.env("PATH", path);
        }
        let output = output(&mut command).unwrap();
        assert!(output.status.success());
        assert_eq!(String::from_utf8(output.stdout).unwrap(), expected);
    }
}
#[test]
fn shim_generates_argv_bound_proof_and_fails_closed_when_bundle_is_missing() {
    let t = Temp::new();
    let cli = t.0.join("cli");
    let shim = t.0.join("shim");
    let inspect = b"#!/bin/sh\nprintf '%s\\n' \"$OCX_NODE_LAUNCH_CONTEXT\" \"$@\"\n";
    record::atomic(&cli, None, inspect, 0o700).unwrap();
    record::atomic(
        &shim,
        None,
        render_shim(&cli, "owner").unwrap().as_bytes(),
        0o700,
    )
    .unwrap();
    let out = output(
        std::process::Command::new(&shim)
            .env_clear()
            .env("ANTHROPIC_AUTH_TOKEN", "dummy")
            .env("ANTHROPIC_API_KEY", "")
            .env("OCX_NODE_LAUNCH_CONTEXT", "untrusted")
            .arg("status"),
    )
    .unwrap();
    assert!(out.status.success());
    let text = String::from_utf8(out.stdout).unwrap();
    let lines: Vec<_> = text.lines().collect();
    let context: serde_json::Value = serde_json::from_str(lines[0]).unwrap();
    let proof = context["proof"].as_str().unwrap();
    assert_eq!(proof.len(), 43);
    assert_eq!(lines[1], format!("--ocx-internal-launch-proof={proof}"));
    assert_eq!(
        context["anthropicEnvSlots"],
        serde_json::json!(["ANTHROPIC_AUTH_TOKEN"])
    );
    assert!(context["codexCliInspectionEnv"].is_null());
    assert!(!text.contains("dummy"));
    fs::remove_file(cli).unwrap();
    assert_eq!(
        output(std::process::Command::new(&shim).env_clear())
            .unwrap()
            .status
            .code(),
        Some(127)
    );
    // Exercise unavailable/malformed utility fallback without changing the machine's utilities.
    for rendered in [
        render_shim(&t.0.join("cli"), "owner")
            .unwrap()
            .replace("/usr/bin/od", "/no-such-od"),
        render_shim(&t.0.join("cli"), "owner")
            .unwrap()
            .replace("/usr/bin/awk", "/no-such-awk"),
        render_shim(&t.0.join("cli"), "owner")
            .unwrap()
            .replace("/dev/urandom", "/no-such-urandom"),
        render_shim(&t.0.join("cli"), "owner")
            .unwrap()
            .replace("-N32", "-N1"),
    ] {
        record::atomic(&t.0.join("cli"), None, inspect, 0o700).unwrap();
        {
            let _writer = crate::process_spawn::executable_write();
            fs::write(&shim, rendered).unwrap();
        }
        let out = output(
            std::process::Command::new(&shim)
                .env_clear()
                .env("OCX_NODE_LAUNCH_CONTEXT", "inherited")
                .arg("status"),
        )
        .unwrap();
        assert!(out.status.success());
        assert_eq!(out.stdout, b"\nstatus\n");
        fs::remove_file(t.0.join("cli")).unwrap();
    }
}
#[cfg(target_os = "macos")]
#[test]
fn stable_macos_bundle_requires_an_executable_sibling_and_checks_canonical_location() {
    use std::os::unix::fs::{symlink, PermissionsExt};
    let t = stable_bundle_fixture();
    let app = t.0.join("App.app/Contents/MacOS");
    fs::create_dir_all(&app).unwrap();
    let exe = app.join("app");
    let cli = app.join("ocx");
    record::atomic(&exe, None, b"app", 0o700).unwrap();
    assert_eq!(
        stable_bundle(&exe, false, "1").unwrap_err(),
        "bundle-cli-missing"
    );
    record::atomic(&cli, None, b"cli", 0o600).unwrap();
    assert_eq!(
        stable_bundle(&exe, false, "1").unwrap_err(),
        "bundle-cli-not-executable"
    );
    fs::set_permissions(&cli, fs::Permissions::from_mode(0o700)).unwrap();
    assert_eq!(
        stable_bundle(&exe, false, "1").unwrap().cli_executable,
        cli.to_str().unwrap()
    );
    let translocated = t.0.join("AppTranslocation");
    record::private_dir(&translocated).unwrap();
    fs::rename(t.0.join("App.app"), translocated.join("App.app")).unwrap();
    symlink(translocated.join("App.app"), t.0.join("App.app")).unwrap();
    assert_eq!(
        stable_bundle(&exe, false, "1").unwrap_err(),
        "temporary-bundle"
    );
}
#[test]
fn missing_external_rc_parent_is_partial_and_default_fish_parents_are_created() {
    let t = Temp::new();
    let s = t.store();
    let r = Record::fresh(bundle());
    let external = t.0.join("missing/config.fish");
    let (_, _, issues) = plan(&s, &r, bundle(), &t.0, vec![("fish".into(), external)]).unwrap();
    assert!(!issues.is_empty() && !t.0.join("missing").exists());
    let (next, changes, issues) = plan(
        &s,
        &r,
        bundle(),
        &t.0,
        vec![("fish".into(), t.0.join(".config/fish/config.fish"))],
    )
    .unwrap();
    assert!(issues.is_empty());
    let mut r = r;
    s.transact(&mut r, next, changes, "install").unwrap();
    assert!(t.0.join(".config/fish/config.fish").exists());
}
#[test]
#[ignore = "explicit wp3 compiled CLI target/output paths only"]
fn render_shim_for_compiled_cli() {
    let cli = PathBuf::from(std::env::var_os("OCX_TEST_SHIM_TARGET").expect("target required"));
    let output = PathBuf::from(std::env::var_os("OCX_TEST_SHIM_OUTPUT").expect("output required"));
    record::atomic(
        &output,
        None,
        render_shim(&cli, "test-owner").unwrap().as_bytes(),
        0o700,
    )
    .unwrap();
}
#[test]
#[ignore = "explicit real-shell evidence using an isolated temporary HOME"]
fn real_shell_selects_desktop_shim_on_temp_home() {
    use std::{io::Write, process::Command};

    let t = Temp::new();
    let npm = t.0.join("npm-bin");
    record::private_dir(&npm).unwrap();
    record::atomic(&npm.join("ocx"), None, b"#!/bin/sh\necho npm-ocx\n", 0o700).unwrap();
    #[cfg(target_os = "macos")]
    let stable = stable_bundle_fixture();
    #[cfg(target_os = "macos")]
    let app = stable.0.join("Applications/OpenCodex.app/Contents/MacOS");
    #[cfg(not(target_os = "macos"))]
    let app = t.0.join("usr/bin");
    fs::create_dir_all(&app).unwrap();
    let exe = app.join("OpenCodex");
    let cli = app.join("ocx");
    record::atomic(&exe, None, b"#!/bin/sh\nexit 0\n", 0o700).unwrap();
    // The real CLI consumes the shim's private proof argument before dispatch.
    record::atomic(
            &cli,
            None,
            b"#!/bin/sh\ncase ${1-} in --ocx-internal-launch-proof=*) shift ;; esac\necho desktop-ocx \"$@\"\n",
            0o700,
        )
        .unwrap();
    #[cfg(target_os = "macos")]
    let installed_bundle = stable_bundle(&exe, false, "1").unwrap();
    #[cfg(not(target_os = "macos"))]
    let installed_bundle = Bundle {
        app_executable: text(&exe).unwrap(),
        cli_executable: text(&cli).unwrap(),
        ..bundle()
    };

    let prepend = format!("export PATH=\"{}:$PATH\"\n", npm.display());
    let bash_profile = format!("{prepend}. \"$HOME/.bashrc\"\n");
    for (name, contents) in [
        (".zshrc", prepend.as_str()),
        (".bashrc", prepend.as_str()),
        (".bash_profile", bash_profile.as_str()),
    ] {
        record::atomic(&t.0.join(name), None, contents.as_bytes(), 0o600).unwrap();
    }
    // Inject selectors instead of consulting the developer's ZDOTDIR/XDG settings.
    let selected = targets_in(&t.0, None, None).unwrap();
    let s = Store::open(
        t.0.join("record"),
        selected.iter().map(|(_, path)| path.clone()).collect(),
    )
    .unwrap();
    let mut r = Record::fresh(installed_bundle.clone());
    let shim = s.root.join("bin/ocx");
    let shells: Vec<_> = ["zsh", "bash"]
        .into_iter()
        .filter_map(|shell| {
            let executable = ["/bin", "/usr/bin", "/usr/local/bin", "/opt/homebrew/bin"]
                .into_iter()
                .map(|directory| Path::new(directory).join(shell))
                .find(|path| path.is_file());
            if executable.is_none() {
                eprintln!("{shell}: skipped (shell unavailable)");
            }
            executable.map(|executable| (shell, executable))
        })
        .collect();
    let check_shells = |expected_path: &Path, expected_output: &str| {
        for (shell, executable) in &shells {
            let mut command = Command::new(executable);
            command
                .env_clear()
                .env("HOME", &t.0)
                .env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin")
                .env("TERM", "dumb")
                .current_dir(&t.0);
            if *shell == "bash" {
                command.arg("-l");
            }
            // System rc files may print to stdout (Ubuntu's /etc/bash.bashrc sudo hint), so only
            // the marked result lines count; a failed lookup or CLI run still fails the shell, and
            // the end marker makes any extra CLI output line fail the comparison.
            let output = output(command.args([
                "-i",
                "-c",
                "p=$(command -v ocx) || exit 11; o=$(ocx hello) || exit 12; \
                         printf 'OCX-PATH:%s\\nOCX-OUT:%s:OCX-END\\n' \"$p\" \"$o\"",
            ]))
            .expect("cannot start real shell");
            assert!(output.status.success(), "{shell}: command failed");
            let stdout = String::from_utf8(output.stdout).expect("shell stdout is not UTF-8");
            let marked = |tag: &str| {
                stdout
                    .lines()
                    .filter_map(|line| line.strip_prefix(tag))
                    .collect::<Vec<_>>()
            };
            let (paths, outputs) = (marked("OCX-PATH:"), marked("OCX-OUT:"));
            // Keep captured system-rc output and temporary HOME paths out of failure logs.
            assert!(
                paths.len() == 1 && outputs.len() == 1,
                "{shell}: expected exactly one marked path and one marked output line"
            );
            assert!(
                paths[0] == expected_path.to_str().unwrap(),
                "{shell}: command resolution selected the wrong executable"
            );
            assert!(
                outputs[0] == format!("{expected_output}:OCX-END"),
                "{shell}: wrong CLI output"
            );
        }
    };
    check_shells(&npm.join("ocx"), "npm-ocx");
    for reconcile in [false, true] {
        if reconcile {
            for name in [".zshrc", ".bashrc"] {
                let p = t.0.join(name);
                assert!(fs::read_to_string(&p)
                    .unwrap()
                    .ends_with(&format!("{END}\n")));
                fs::OpenOptions::new()
                    .append(true)
                    .open(&p)
                    .unwrap()
                    .write_all(prepend.as_bytes())
                    .unwrap();
                assert!(fs::read_to_string(&p).unwrap().ends_with(&prepend));
            }
        }
        let (next, changes, issues) =
            plan(&s, &r, installed_bundle.clone(), &t.0, selected.clone()).unwrap();
        assert!(issues.is_empty(), "installation reported issues");
        s.transact(&mut r, next, changes, "install").unwrap();
        assert!(shim.is_file() && s.root.join("path.sh").is_file());
        for name in [".zshrc", ".bashrc", ".bash_profile"] {
            let contents = fs::read_to_string(t.0.join(name)).unwrap();
            assert!(contents.ends_with(&format!("{END}\n")));
            assert_eq!(contents.matches(START).count(), 1);
        }
        check_shells(&shim, "desktop-ocx hello");
    }
    r.enabled = false;
    s.save(&r).unwrap();
    let (next, changes, issues) = remove_plan(&s, &r).unwrap();
    assert!(issues.is_empty(), "removal reported issues");
    s.transact(&mut r, next, changes, "remove").unwrap();
    assert!(r.posix.is_none());
    assert!(!shim.exists() && !s.root.join("path.sh").exists());
    for (name, expected) in [
        (".zshrc", prepend.repeat(2)),
        (".bashrc", prepend.repeat(2)),
        (".bash_profile", bash_profile),
    ] {
        assert!(
            fs::read_to_string(t.0.join(name)).unwrap() == expected,
            "user rc contents were changed during removal"
        );
    }
    check_shells(&npm.join("ocx"), "npm-ocx");
}
