use std::fs;
use std::time::{Duration, Instant};

use ocx_config::{
    CONFIG_FILENAME, ConfigMutationLock, ConfigReadError, GenerationObservation, WriteError,
    WriteOptions, WriteOutcome, default_config_doc, mutate_config_file_str, observe_generation,
    serialize_config_doc,
};
use tempfile::tempdir;

#[test]
fn surgical_merge_patch_updates_only_target_field_preserving_order_unknowns_and_env_vars() {
    let dir = tempdir().expect("tempdir");
    let config_path = dir.path().join(CONFIG_FILENAME);
    let field_name = ["api", "Key"].concat();
    let initial = format!(
        r#"{{
  "zUnknownTop": {{
    "keepEnv": "${{OCX_KEEP_ENV}}",
    "second": 2
  }},
  "port": 10100,
  "defaultProvider": "openai",
  "providers": {{
    "openai": {{
      "adapter": "openai-responses",
      "baseUrl": "https://chatgpt.com/backend-api/codex",
      "{field_name}": "${{OCX_PROVIDER_REF}}",
      "xCustom": "keep-verbatim"
    }}
  }},
  "removableField": "drop-me"
}}
"#
    );
    fs::write(&config_path, &initial).expect("write initial");

    let outcome = mutate_config_file_str(
        dir.path(),
        r#"{"port": 10200, "removableField": null}"#,
        WriteOptions::default(),
    )
    .expect("surgical mutation");

    assert!(outcome.changed());
    assert_eq!(outcome.generation(), 1);

    let expected = format!(
        r#"{{
  "zUnknownTop": {{
    "keepEnv": "${{OCX_KEEP_ENV}}",
    "second": 2
  }},
  "port": 10200,
  "defaultProvider": "openai",
  "providers": {{
    "openai": {{
      "adapter": "openai-responses",
      "baseUrl": "https://chatgpt.com/backend-api/codex",
      "{field_name}": "${{OCX_PROVIDER_REF}}",
      "xCustom": "keep-verbatim"
    }}
  }}
}}
"#
    );
    assert_eq!(
        fs::read_to_string(&config_path).expect("read after"),
        expected
    );
    assert_eq!(
        observe_generation(dir.path()),
        GenerationObservation::Ready(1)
    );
}

#[test]
fn noop_write_skips_rewrite_mtime_and_generation_bump() {
    let dir = tempdir().expect("tempdir");
    let config_path = dir.path().join(CONFIG_FILENAME);
    let canonical = serialize_config_doc(&default_config_doc());
    fs::write(&config_path, &canonical).expect("write canonical");

    // Sleep briefly so a rewrite would produce a strictly newer filesystem mtime.
    let mtime_before = fs::metadata(&config_path)
        .expect("meta")
        .modified()
        .expect("mtime");
    std::thread::sleep(Duration::from_millis(25));

    let outcome = mutate_config_file_str(dir.path(), r#"{"port": 10100}"#, WriteOptions::default())
        .expect("noop mutation");

    assert!(!outcome.changed());
    assert!(matches!(
        outcome,
        WriteOutcome::Unchanged { generation: 0, .. }
    ));
    let mtime_after = fs::metadata(&config_path)
        .expect("meta after")
        .modified()
        .expect("mtime after");
    assert_eq!(mtime_after, mtime_before);
    assert_eq!(fs::read_to_string(&config_path).expect("read"), canonical);
}

#[test]
fn lock_contention_fails_immediately_with_503_and_retry_after_1() {
    let dir = tempdir().expect("tempdir");
    let config_path = dir.path().join(CONFIG_FILENAME);
    fs::write(&config_path, serialize_config_doc(&default_config_doc())).expect("write config");

    let held_lock = ConfigMutationLock::acquire(dir.path()).expect("acquire first lock");

    let start = Instant::now();
    let err = mutate_config_file_str(dir.path(), r#"{"port": 10300}"#, WriteOptions::default())
        .expect_err("second writer must fail immediately");
    let elapsed = start.elapsed();

    assert!(err.is_lock_busy(), "expected busy error, got: {err}");
    assert_eq!(err.http_status(), 503);
    assert_eq!(err.retry_after_secs(), Some(1));
    assert_eq!(err.retry_after_header(), Some(("Retry-After", "1")));
    assert!(
        elapsed < Duration::from_millis(500),
        "lock contention must fail immediately, took {elapsed:?}"
    );

    held_lock.commit().expect("commit first lock");

    let after_release =
        mutate_config_file_str(dir.path(), r#"{"port": 10300}"#, WriteOptions::default())
            .expect("write succeeds after lock release");
    assert!(after_release.changed());
    assert_eq!(after_release.generation(), 1);
}

#[test]
fn observe_generation_distinguishes_absent_ready_and_exclusive_busy() {
    let dir = tempdir().expect("tempdir");
    assert_eq!(
        observe_generation(dir.path()),
        GenerationObservation::Absent
    );

    let lock = ConfigMutationLock::acquire(dir.path()).expect("acquire lock");
    let db_path = lock.db_path().to_path_buf();
    lock.bump_generation().expect("bump");
    lock.commit().expect("commit");
    assert_eq!(
        observe_generation(dir.path()),
        GenerationObservation::Ready(1)
    );

    let exclusive = rusqlite::Connection::open(&db_path).expect("open db");
    exclusive
        .execute_batch("BEGIN EXCLUSIVE;")
        .expect("begin exclusive");
    assert_eq!(
        observe_generation(dir.path()),
        GenerationObservation::Unavailable { busy: true }
    );
    exclusive.execute_batch("ROLLBACK;").expect("rollback");
    assert_eq!(
        observe_generation(dir.path()),
        GenerationObservation::Ready(1)
    );
}

#[test]
fn records_top_level_deletion_provenance_and_preserves_unknown_future_provenance() {
    let dir = tempdir().expect("tempdir");
    let config_path = dir.path().join(CONFIG_FILENAME);
    fs::write(
        &config_path,
        r#"{
  "port": 10100,
  "hostname": "127.0.0.1",
  "providers": {
    "openai": {
      "adapter": "openai-responses",
      "baseUrl": "https://chatgpt.com/backend-api/codex"
    }
  },
  "defaultProvider": "openai"
}
"#,
    )
    .expect("write");

    let opts = WriteOptions {
        record_provenance: true,
        ..WriteOptions::default()
    };
    mutate_config_file_str(dir.path(), r#"{"hostname": null}"#, opts).expect("delete hostname");

    let after_delete = fs::read_to_string(&config_path).expect("read after delete");
    let doc = ocx_wire::JsonDoc::parse_str(&after_delete).expect("parse");
    assert_eq!(
        doc.get_path(&["configRebaseProvenance", "version"])
            .and_then(|v| v.as_f64()),
        Some(1.0)
    );
    let deleted = doc
        .get_path(&["configRebaseProvenance", "deletedTopLevelKeys"])
        .and_then(|v| v.as_array())
        .expect("deletedTopLevelKeys array");
    assert_eq!(deleted.len(), 1);
    assert_eq!(deleted[0].as_str(), Some("hostname"));

    mutate_config_file_str(dir.path(), r#"{"hostname": "127.0.0.1"}"#, opts)
        .expect("re-add hostname");
    let after_readd =
        ocx_wire::JsonDoc::parse_str(&fs::read_to_string(&config_path).expect("read"))
            .expect("parse");
    assert!(after_readd.get("configRebaseProvenance").is_none());

    // Future provenance version must remain verbatim.
    fs::write(
        &config_path,
        r#"{
  "port": 10100,
  "configRebaseProvenance": { "version": 2, "futureField": "keep" },
  "providers": {}
}
"#,
    )
    .expect("write future prov");
    mutate_config_file_str(dir.path(), r#"{"port": 10101}"#, opts)
        .expect("mutate with future prov");
    let after_future =
        ocx_wire::JsonDoc::parse_str(&fs::read_to_string(&config_path).expect("read"))
            .expect("parse");
    assert_eq!(
        after_future
            .get_path(&["configRebaseProvenance", "futureField"])
            .and_then(|v| v.as_str()),
        Some("keep")
    );
}

#[test]
fn refuses_newer_version_and_corrupt_files_without_clobbering_or_leaving_temps() {
    let dir = tempdir().expect("tempdir");
    let config_path = dir.path().join(CONFIG_FILENAME);

    let newer_bytes = br#"{"openaiProviderTierVersion": 9, "port": 10100, "providers": {}}"#;
    fs::write(&config_path, newer_bytes).expect("write newer");
    let err = mutate_config_file_str(dir.path(), r#"{"port": 10200}"#, WriteOptions::default())
        .expect_err("must refuse newer version write");
    assert_eq!(err.http_status(), 409);
    assert!(matches!(
        err,
        WriteError::Read(ConfigReadError::NewerVersion(_))
    ));
    assert_eq!(fs::read(&config_path).expect("read back"), newer_bytes);

    let corrupt_bytes = b"{\"port\": 10100, broken";
    fs::write(&config_path, corrupt_bytes).expect("write corrupt");
    let err = mutate_config_file_str(dir.path(), r#"{"port": 10200}"#, WriteOptions::default())
        .expect_err("must refuse corrupt file write");
    assert!(matches!(
        err,
        WriteError::Read(ConfigReadError::InvalidJson(_))
    ));
    assert_eq!(fs::read(&config_path).expect("read back"), corrupt_bytes);

    let entries: Vec<String> = fs::read_dir(dir.path())
        .expect("read dir")
        .filter_map(|e| e.ok().and_then(|de| de.file_name().into_string().ok()))
        .collect();
    assert!(
        !entries.iter().any(|name| name.contains(".tmp.")),
        "unexpected temp files left behind: {entries:?}"
    );
}
