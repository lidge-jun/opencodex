use super::{has_app_translocation_marker, is_temporary_bundle_path};
use std::path::Path;

#[test]
fn temporary_bundle_roots_are_component_aware() {
    let temp_dir = Path::new("/var/folders/test/app");
    for path in [
        "/tmp/App.app/Contents/MacOS/app",
        "/private/tmp/App.app/Contents/MacOS/app",
        "/var/tmp/App.app/Contents/MacOS/app",
        "/private/var/tmp/App.app/Contents/MacOS/app",
        "/var/folders/xx/App.app/Contents/MacOS/app",
        "/private/var/folders/xx/App.app/Contents/MacOS/app",
        "/Volumes/Installer/App.app/Contents/MacOS/app",
    ] {
        assert!(
            is_temporary_bundle_path(Path::new(path), temp_dir),
            "{path}"
        );
    }
    for path in [
        "/Applications/OpenCodex.app/Contents/MacOS/app",
        "/Users/alice/Applications/OpenCodex.app/Contents/MacOS/app",
        "/tmp-old/OpenCodex.app/Contents/MacOS/app",
        "/private/var/folder-old/OpenCodex.app/Contents/MacOS/app",
    ] {
        assert!(
            !is_temporary_bundle_path(Path::new(path), temp_dir),
            "{path}"
        );
    }
    assert!(is_temporary_bundle_path(
        Path::new("/var/folders/test/app/OpenCodex.app/Contents/MacOS/app"),
        temp_dir,
    ));
    assert!(has_app_translocation_marker(Path::new(
        "/Volumes/Installer/AppTranslocation/OpenCodex.app/Contents/MacOS/app"
    )));
    assert!(!has_app_translocation_marker(Path::new(
        "/Volumes/Installer/AppTranslocation-old/OpenCodex.app/Contents/MacOS/app"
    )));
}

#[test]
fn environment_temp_dir_must_prove_transience() {
    // An ordinary ancestor named by a custom TMPDIR must not misclassify a stable
    // install; "/" resolves but is not a shared sticky directory, and a missing
    // path cannot be verified as temporary at all.
    for temp_dir in ["/", "/definitely/absent/ocx-tmpdir"] {
        let temp_dir = Path::new(temp_dir);
        assert!(
            !is_temporary_bundle_path(
                Path::new("/Applications/OpenCodex.app/Contents/MacOS/app"),
                temp_dir,
            ),
            "{temp_dir:?}"
        );
        assert!(
            !is_temporary_bundle_path(
                Path::new("/Users/alice/Applications/OpenCodex.app/Contents/MacOS/app"),
                temp_dir,
            ),
            "{temp_dir:?}"
        );
    }
    // The recognized temporary roots still prove transience on their own.
    let temp_dir = Path::new("/var/folders/test/app");
    assert!(is_temporary_bundle_path(
        Path::new("/var/folders/test/app/OpenCodex.app/Contents/MacOS/app"),
        temp_dir,
    ));
}
