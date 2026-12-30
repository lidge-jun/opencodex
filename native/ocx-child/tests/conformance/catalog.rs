use super::*;

#[test]
fn attach_writes_relative_catalog_binding_and_journals_the_absolute_file() {
    let (_guard, paths, _, settings) = homes_fixture();
    apply_attach_or_sync(
        &owned(&paths),
        "lnk_0123456789abcdef",
        "link:t",
        10100,
        br#"{"models":[{"slug":"home"}]}"#,
        &settings,
    )
    .unwrap();
    let config = fs::read_to_string(paths.codex_config_path()).unwrap();
    let expected = fs::canonicalize(&paths.codex_home)
        .unwrap()
        .join("opencodex-catalog.json");
    let journal = read_journal(&paths.journal_file).unwrap().unwrap();
    assert_eq!(PathBuf::from(journal.catalog_path), expected);
    assert!(expected.is_file());
    assert!(
        config.contains("model_catalog_json = \"opencodex-catalog.json\"\n"),
        "{config}"
    );
    assert_eq!(
        journal.ledger.model_catalog_json.as_deref(),
        Some("opencodex-catalog.json")
    );
}

#[test]
#[cfg(windows)]
fn sync_accepts_case_and_separator_variants_of_the_windows_catalog_target() {
    let (_guard, paths, _, settings) = homes_fixture();
    let sync = || {
        apply_attach_or_sync(
            &owned(&paths),
            "lnk_0123456789abcdef",
            "link:t",
            10100,
            br#"{"models":[{"slug":"home"}]}"#,
            &settings,
        )
    };
    sync().unwrap();
    let config_path = paths.codex_config_path();
    let journal = read_journal(&paths.journal_file).unwrap().unwrap();
    let target = journal.catalog_path.replace('\\', "/").to_ascii_uppercase();
    let ordinary = if let Some(unc) = target.strip_prefix("//?/UNC/") {
        format!("//{unc}")
    } else {
        target.strip_prefix("//?/").unwrap_or(&target).to_owned()
    };
    for alternate in [r".\OPENCODEX-CATALOG.JSON", &target, &ordinary] {
        fs::write(
            &config_path,
            format!(
                "model_catalog_json = {}\n",
                toml_escape_basic_string(alternate)
            ),
        )
        .unwrap();
        sync().unwrap();
        let config = fs::read_to_string(&config_path).unwrap();
        let bindings: Vec<_> = config
            .lines()
            .filter(|line| line.starts_with("model_catalog_json"))
            .collect();
        assert_eq!(
            bindings,
            [r#"model_catalog_json = "opencodex-catalog.json""#]
        );
    }
    fs::write(
        &config_path,
        format!(
            "model_catalog_json = {}\nmodel = 'user'\n",
            toml_escape_basic_string(&ordinary)
        ),
    )
    .unwrap();
    assert_eq!(
        offline_detach(&detach_guard(&paths), false).unwrap(),
        DetachOutcome::SurgicalRestore
    );
    assert_eq!(fs::read_to_string(config_path).unwrap(), "model = 'user'\n");
}

#[test]
fn sync_refuses_conflicting_or_malformed_catalog_bindings_before_publication() {
    let mut unexpected = Vec::new();
    for binding in [
        "model_catalog_json = 'user.json'\n",
        "model_catalog_json = '../opencodex-catalog.json'\n",
        "model_catalog_json = 'unterminated\n",
        "model_catalog_json = 42\n",
        "model_catalog_json\n",
        "model_catalog_json.path = 'user.json'\n",
        "[model_catalog_json]\npath = 'user.json'\n",
        "model_catalog_json = 'opencodex-catalog.json'\nmodel_catalog_json = 'opencodex-catalog.json'\n",
    ] {
        let (_guard, paths, _, settings) = homes_fixture();
        let sync = |catalog: &[u8]| {
            apply_attach_or_sync(
                &owned(&paths),
                "lnk_0123456789abcdef",
                "link:t",
                10100,
                catalog,
                &settings,
            )
        };
        sync(br#"{"models":[{"slug":"old"}]}"#).unwrap();
        fs::write(paths.codex_config_path(), binding).unwrap();
        let artifacts = [
            paths.codex_config_path(),
            paths.codex_catalog_path(),
            paths.codex_models_cache_path(),
            paths.catalog_backup_file.clone(),
            paths.journal_file.clone(),
        ];
        let read = || artifacts.each_ref().map(|path| fs::read(path).unwrap());
        let before = read();
        let result = sync(br#"{"models":[{"slug":"new"}]}"#);
        if result.is_ok() || read() != before {
            unexpected.push(binding);
        }
    }
    assert!(unexpected.is_empty(), "sync published for {unexpected:?}");
}

#[test]
fn first_attach_refuses_a_foreign_catalog_with_the_managed_basename() {
    let (_guard, paths, _, settings) = homes_fixture();
    let binding = "model_catalog_json = '../opencodex-catalog.json'\n";
    fs::write(paths.codex_config_path(), binding).unwrap();
    let result = apply_attach_or_sync(
        &owned(&paths),
        "lnk_0123456789abcdef",
        "link:t",
        10100,
        br#"{"models":[{"slug":"home"}]}"#,
        &settings,
    );
    assert!(
        result
            .unwrap_err()
            .contains("ocx-child-conflict:child_external_provider_conflict:")
    );
    assert_eq!(
        fs::read_to_string(paths.codex_config_path()).unwrap(),
        binding
    );
    assert!(!paths.journal_file.exists());
    assert!(!paths.codex_catalog_path().exists());
}

#[test]
fn surgical_detach_preserves_a_foreign_catalog_with_the_managed_basename() {
    let (_guard, paths, _, settings) = homes_fixture();
    apply_attach_or_sync(
        &owned(&paths),
        "lnk_0123456789abcdef",
        "link:t",
        10100,
        br#"{"models":[{"slug":"home"}]}"#,
        &settings,
    )
    .unwrap();
    let binding = "model_catalog_json = '../opencodex-catalog.json' # user catalog\n";
    let config_path = paths.codex_config_path();
    let edited = fs::read_to_string(&config_path)
        .unwrap()
        .replace("model_catalog_json = \"opencodex-catalog.json\"\n", binding);
    fs::write(&config_path, edited).unwrap();
    let foreign = paths.codex_home.join("../opencodex-catalog.json");
    fs::write(&foreign, b"user catalog").unwrap();
    assert_eq!(
        offline_detach(&detach_guard(&paths), false).unwrap(),
        DetachOutcome::SurgicalRestore
    );
    assert_eq!(fs::read_to_string(config_path).unwrap(), binding);
    assert_eq!(fs::read(foreign).unwrap(), b"user catalog");
    assert!(!paths.codex_catalog_path().exists());
}

#[test]
fn exact_detach_keeps_catalog_referenced_by_the_original_config() {
    let (_guard, paths, _, settings) = homes_fixture();
    let config_path = paths.codex_config_path();
    let original = "model_catalog_json = './opencodex-catalog.json'\n";
    let catalog = br#"{"models":[{"slug":"home"}]}"#;
    fs::write(&config_path, original).unwrap();
    assert!(!paths.codex_catalog_path().exists());
    apply_attach_or_sync(
        &owned(&paths),
        "lnk_0123456789abcdef",
        "link:t",
        10100,
        catalog,
        &settings,
    )
    .unwrap();

    assert_eq!(
        offline_detach(&detach_guard(&paths), false).unwrap(),
        DetachOutcome::ExactRestore
    );
    assert_eq!(fs::read_to_string(config_path).unwrap(), original);
    assert_eq!(fs::read(paths.codex_catalog_path()).unwrap(), catalog);
}

#[cfg(unix)]
fn sync_and_detach_catalog_alias(make_binding: impl FnOnce(&ChildPaths) -> String) {
    let (_guard, paths, _, settings) = homes_fixture();
    let apply = |catalog: &[u8]| {
        apply_attach_or_sync(
            &owned(&paths),
            "lnk_0123456789abcdef",
            "link:t",
            10100,
            catalog,
            &settings,
        )
    };
    apply(br#"{"models":[{"slug":"old"}]}"#).unwrap();

    let config_path = paths.codex_config_path();
    let original = fs::read_to_string(&config_path).unwrap();
    let binding = make_binding(&paths);
    let edited = original.replacen(
        r#"model_catalog_json = "opencodex-catalog.json""#,
        &format!(
            "model_catalog_json = {}",
            toml_escape_basic_string(&binding)
        ),
        1,
    );
    fs::write(&config_path, format!("model = 'user'\n{edited}")).unwrap();
    let new_catalog = br#"{"models":[{"slug":"new"}]}"#;
    let synced = apply(new_catalog);
    let synced_config = fs::read_to_string(&config_path).unwrap();
    let synced_catalog = fs::read(paths.codex_catalog_path()).unwrap();

    // Reapply the spelling after sync so detach must identify it independently.
    fs::write(&config_path, format!("model = 'user'\n{edited}")).unwrap();
    assert_eq!(
        offline_detach(&detach_guard(&paths), false).unwrap(),
        DetachOutcome::SurgicalRestore
    );
    let restored = fs::read_to_string(config_path).unwrap();
    let catalog_exists = paths.codex_catalog_path().exists();
    assert!(
        synced.is_ok() && restored == "model = 'user'\n" && !catalog_exists,
        "sync={synced:?}; detached config={restored:?}; catalog exists={catalog_exists}"
    );
    assert!(synced_config.contains(r#"model_catalog_json = "opencodex-catalog.json""#));
    assert_eq!(synced_catalog, new_catalog);
}

#[test]
#[cfg(unix)]
fn sync_and_detach_accept_a_symlinked_catalog_directory() {
    sync_and_detach_catalog_alias(|paths| {
        let alias = paths.codex_home.parent().unwrap().join("alias");
        std::os::unix::fs::symlink(&paths.codex_home, &alias).unwrap();
        alias
            .join("opencodex-catalog.json")
            .to_str()
            .unwrap()
            .to_owned()
    });
}

#[test]
#[cfg(unix)]
fn sync_and_detach_accept_a_posix_home_relative_catalog() {
    sync_and_detach_catalog_alias(|paths| {
        let home = std::env::home_dir().unwrap();
        assert!(home.is_absolute());
        let to_root = "../".repeat(home.components().skip(1).count());
        let target = paths.codex_catalog_path();
        let from_root = target.strip_prefix("/").unwrap().to_str().unwrap();
        format!("~//{to_root}{from_root}")
    });
}

#[test]
#[cfg(unix)]
fn surgical_detach_keeps_catalog_referenced_by_a_user_file_symlink() {
    let (_guard, paths, _, settings) = homes_fixture();
    let apply = |catalog: &[u8]| {
        apply_attach_or_sync(
            &owned(&paths),
            "lnk_0123456789abcdef",
            "link:t",
            10100,
            catalog,
            &settings,
        )
    };
    let catalog = br#"{"models":[{"slug":"home"}]}"#;
    apply(catalog).unwrap();
    let user_catalog = paths.codex_home.join("user-catalog.json");
    std::os::unix::fs::symlink(paths.codex_catalog_path(), &user_catalog).unwrap();
    let config_path = paths.codex_config_path();
    let binding = "model_catalog_json = 'user-catalog.json'\n";
    fs::write(&config_path, binding).unwrap();

    let error = apply(br#"{"models":[{"slug":"replacement"}]}"#).unwrap_err();
    assert!(error.contains("user-owned model_catalog_json"), "{error}");
    assert_eq!(
        offline_detach(&detach_guard(&paths), false).unwrap(),
        DetachOutcome::SurgicalRestore
    );
    assert_eq!(fs::read_to_string(config_path).unwrap(), binding);
    assert_eq!(fs::read(user_catalog).unwrap(), catalog);
}

fn assert_surgical_detach_keeps_unresolved_catalog(
    paths: &ChildPaths,
    settings: &HomeCodexSettings,
    binding: &str,
    expected_error: std::io::ErrorKind,
) {
    let catalog = br#"{"models":[{"slug":"home"}]}"#;
    apply_attach_or_sync(
        &owned(paths),
        "lnk_0123456789abcdef",
        "link:t",
        10100,
        catalog,
        settings,
    )
    .unwrap();
    let config_path = paths.codex_config_path();
    let edited = format!(
        "model_catalog_json = {}\n",
        toml_escape_basic_string(binding)
    );
    fs::write(&config_path, &edited).unwrap();
    assert_eq!(
        fs::canonicalize(paths.codex_home.join(binding))
            .unwrap_err()
            .kind(),
        expected_error
    );

    let detached = common::process::command(env!("CARGO_BIN_EXE_ocx-child"))
        .args(["detach", "--json"])
        .env("OPENCODEX_HOME", &paths.opencodex_home)
        .env("CODEX_HOME", &paths.codex_home)
        .output()
        .unwrap();
    let stderr = String::from_utf8_lossy(&detached.stderr);
    assert!(detached.status.success(), "detach failed: {stderr}");
    let outcome: serde_json::Value = serde_json::from_slice(&detached.stdout).unwrap();
    assert_eq!(outcome["outcome"], "SurgicalRestore");
    assert_eq!(fs::read_to_string(config_path).unwrap(), edited);
    assert_eq!(
        fs::read(paths.codex_catalog_path()).expect("detach removed the managed catalog"),
        catalog
    );
    assert!(stderr.contains("kept opencodex-catalog.json"), "{stderr}");
}

#[test]
fn surgical_detach_keeps_catalog_when_binding_is_not_found() {
    let (_guard, paths, _, settings) = homes_fixture();
    assert_surgical_detach_keeps_unresolved_catalog(
        &paths,
        &settings,
        "missing-catalog.json",
        std::io::ErrorKind::NotFound,
    );
}

#[cfg(unix)]
#[test]
fn surgical_detach_keeps_catalog_when_binding_permission_is_denied() {
    use std::os::unix::fs::{PermissionsExt, symlink};

    let (_guard, paths, _, settings) = homes_fixture();
    let restricted = paths.codex_home.join("restricted");
    fs::create_dir(&restricted).unwrap();
    let binding = "restricted/user-catalog.json";
    symlink(paths.codex_catalog_path(), paths.codex_home.join(binding)).unwrap();
    let _restore_mode = RestoreMode(restricted.clone());
    fs::set_permissions(&restricted, fs::Permissions::from_mode(0o600)).unwrap();

    assert_surgical_detach_keeps_unresolved_catalog(
        &paths,
        &settings,
        binding,
        std::io::ErrorKind::PermissionDenied,
    );
}

#[test]
fn legacy_absolute_catalog_binding_migrates_on_sync_and_detaches_surgically() {
    for sync in [true, false] {
        let (_guard, paths, _, settings) = homes_fixture();
        let apply = || {
            apply_attach_or_sync(
                &owned(&paths),
                "lnk_0123456789abcdef",
                "link:t",
                10100,
                br#"{"models":[{"slug":"home"}]}"#,
                &settings,
            )
            .unwrap();
        };
        apply();
        let config_path = paths.codex_config_path();
        let config = fs::read_to_string(&config_path).unwrap();
        let mut journal = read_journal(&paths.journal_file).unwrap().unwrap();
        let legacy_assignment = format!(
            "model_catalog_json = {}",
            toml_escape_basic_string(&journal.catalog_path)
        );
        let legacy_config = config
            .lines()
            .map(|line| {
                if line.starts_with("model_catalog_json = ") {
                    legacy_assignment.as_str()
                } else {
                    line
                }
            })
            .collect::<Vec<_>>()
            .join("\n");
        fs::write(
            &config_path,
            format!("{legacy_config}\nmodel = \"user-model\"\n"),
        )
        .unwrap();
        journal.ledger.model_catalog_json = Some(journal.catalog_path.clone());
        fs::write(&paths.journal_file, serde_json::to_vec(&journal).unwrap()).unwrap();

        if sync {
            apply();
            let synced = fs::read_to_string(&config_path).unwrap();
            assert_eq!(synced.matches("model_catalog_json = ").count(), 1);
            assert!(
                synced.contains("model_catalog_json = \"opencodex-catalog.json\"\n"),
                "{synced}"
            );
        }
        assert_eq!(
            offline_detach(&detach_guard(&paths), false).unwrap(),
            DetachOutcome::SurgicalRestore
        );
        let restored = fs::read_to_string(&config_path).unwrap();
        assert!(restored.contains("model = \"user-model\""), "{restored}");
        assert!(!restored.contains("model_catalog_json"), "{restored}");
        assert!(!paths.codex_catalog_path().exists());
    }
}
