use super::*;
fn environment_block(variables: &[&str]) -> Vec<u16> {
    let mut block = Vec::new();
    for variable in variables {
        block.extend(variable.encode_utf16());
        block.push(0);
    }
    block.push(0);
    if variables.is_empty() {
        block.push(0);
    }
    block
}
#[test]
fn fresh_logon_environment_block_path_parsing() {
    let block = environment_block(&["=C:=C:\\x", "TEMP=C:\\tmp", "Path=C:\\one;;C:\\two;"]);
    assert_eq!(
        path_from_environment_block(&block).unwrap(),
        Some(vec![
            "C:\\one".into(),
            "".into(),
            "C:\\two".into(),
            "".into()
        ])
    );
    assert_eq!(
        path_from_environment_block(&environment_block(&["PATH=C:\\upper"])).unwrap(),
        Some(vec!["C:\\upper".into()])
    );
    assert_eq!(
        path_from_environment_block(&environment_block(&["=C:=C:\\x", "TEMP=x"])).unwrap(),
        None
    );
    assert_eq!(
        path_from_environment_block(&environment_block(&["Path="])).unwrap(),
        Some(vec![])
    );
    assert_eq!(path_from_environment_block(&[0, 0]).unwrap(), None);
    assert_eq!(
        path_from_environment_block(&[]).unwrap_err(),
        "machine-path-unobserved"
    );
    assert_eq!(
        path_from_environment_block(&"PATH=x\0".encode_utf16().collect::<Vec<_>>()).unwrap_err(),
        "machine-path-unobserved"
    );
    let mut invalid = environment_block(&["PATH="]);
    invalid.insert(5, 0xd800);
    assert_eq!(
        path_from_environment_block(&invalid).unwrap_err(),
        "machine-path-unobserved"
    );
}
#[test]
fn fresh_logon_conflict_respects_desktop_order() {
    let desktop = r"C:\Program Files\OpenCodex";
    let entries = [
        r"C:\Windows\system32",
        "%NVM_HOME%",
        "%NVM_SYMLINK%",
        desktop,
        r"C:\nvm4w\nodejs",
    ];
    let entries: Vec<String> = entries.iter().map(|entry| (*entry).into()).collect();
    assert_eq!(
        conflict_before_desktop(&entries, desktop, |dir| dir == r"C:\nvm4w\nodejs"),
        Ok(false)
    );
    let before = vec![r"C:\nvm4w\nodejs".into(), desktop.into()];
    assert_eq!(
        conflict_before_desktop(&before, desktop, |dir| dir == r"C:\nvm4w\nodejs"),
        Ok(true)
    );
    let after = vec![desktop.into(), r"C:\nvm4w\nodejs".into()];
    assert_eq!(
        conflict_before_desktop(&after, desktop, |dir| dir == r"C:\nvm4w\nodejs"),
        Ok(false)
    );
    assert_eq!(
        conflict_before_desktop(&[r"C:\other".into()], desktop, |_| false).unwrap_err(),
        "machine-path-unobserved"
    );
}
#[test]
fn fresh_logon_conflict_ignores_cwd_dependent_entries() {
    let desktop = r"C:\Program Files\OpenCodex";
    let entries = vec![
        "bin".into(),
        "".into(),
        "%NVM_HOME%".into(),
        r"C:\%NVM_HOME%\bin".into(),
        r#""c:/PROGRAM FILES/OpenCodex/""#.into(),
    ];
    let mut probed = Vec::new();
    assert_eq!(
        conflict_before_desktop(&entries, desktop, |dir| {
            probed.push(dir.to_owned());
            true
        }),
        Ok(false)
    );
    assert!(probed.is_empty());
}
#[test]
fn prepend_preserves_raw_expansions_type_and_empty_entries() {
    let raw = r"%APPDATA%\npm;;C:\Tools;";
    for ty in ["REG_SZ", "REG_EXPAND_SZ"] {
        let (out, owned) = prepend(raw, r"C:\Program Files\OpenCodex", ty).unwrap();
        assert_eq!(out, format!(r"C:\Program Files\OpenCodex;{raw}"));
        assert_eq!(owned.value_type, ty);
        assert_eq!(owned.action, "inserted");
        assert_eq!(remove(&out, &owned).unwrap(), raw);
    }
}
#[test]
fn moved_existing_entry_is_restored_and_same_entry_repair_keeps_ownership() {
    let raw = r"A;C:\Desktop;B";
    let (out, owned) = prepend(raw, r"c:/desktop/", "REG_SZ").unwrap();
    assert_eq!(owned.action, "moved-existing");
    let (twice, retained) =
        replace_owned_entry(&out, Some(&owned), r"C:\Desktop", "REG_SZ").unwrap();
    assert_eq!(twice, out);
    assert_eq!(retained, owned);
    assert_eq!(remove(&out, &owned).unwrap(), raw);
}
#[test]
fn removal_preserves_concurrent_unrelated_entries_and_ambiguity() {
    let (out, owned) = prepend(r"A;B", r"C:\Desktop", "REG_EXPAND_SZ").unwrap();
    assert_eq!(remove(&format!("{out};NEW"), &owned).unwrap(), "A;B;NEW");
    let (out, moved) = prepend(r"A;C:\Desktop;B", r"C:\Desktop", "REG_SZ").unwrap();
    assert_eq!(
        remove(&out.replace("A;B", "A;NEW;B"), &moved).unwrap_err(),
        "path-restore-ambiguous"
    );
}
#[test]
fn replacing_owned_entry_removes_only_the_previous_insertion() {
    let (out, old) = prepend("A;B", r"C:\Old", "REG_SZ").unwrap();
    let (new, owned) = replace_owned_entry(&out, Some(&old), r"C:\New", "REG_SZ").unwrap();
    assert_eq!(new, r"C:\New;A;B");
    assert_eq!(remove(&new, &owned).unwrap(), "A;B");
    assert_eq!(remove("A;B", &old).unwrap(), "A;B");
    let (_, moved) = prepend(r"A;C:\Old;B", r"C:\Old", "REG_SZ").unwrap();
    let (repaired, inserted) =
        replace_owned_entry("A;B", Some(&moved), r"C:\Old", "REG_SZ").unwrap();
    assert_eq!(inserted.action, "inserted");
    assert_eq!(remove(&repaired, &inserted).unwrap(), "A;B");
}
#[test]
fn duplicate_invalid_and_oversize_entries_are_refused() {
    assert!(prepend(r"C:\Desktop;c:/desktop/", r"C:\Desktop", "REG_SZ").is_err());
    assert!(prepend("A", "bad;entry", "REG_SZ").is_err());
    assert!(prepend("A", r"C:\Desktop", "REG_BINARY").is_err());
    assert!(prepend(&"X".repeat(32_767), r"C:\Desktop", "REG_SZ").is_err());
}
