use crate::cli_command_record::{
    self as record, Bundle, Change, OwnedFile, Posix, RcFile, Record, Result, Store,
};
use std::{
    fs,
    path::{Path, PathBuf},
};

pub const START: &str = "# >>> OpenCodex Desktop ocx PATH v1 >>>";
pub const END: &str = "# <<< OpenCodex Desktop ocx PATH v1 <<<";
const SHIM: &str = r#"#!/bin/sh
# OpenCodex Desktop ocx shim v1
# owner-id: @OWNER@
_ocx_cli=@CLI@
if [ ! -f "$_ocx_cli" ] || [ ! -x "$_ocx_cli" ]; then
  printf '%s\n' 'OpenCodex Desktop CLI is unavailable. Repair or remove the terminal command in Desktop.' >&2
  exit 127
fi
unset OCX_NODE_LAUNCH_CONTEXT OCX_PRE_BUN_ANTHROPIC_ENV
_ocx_proof=
if [ -r /dev/urandom ] && [ -x /usr/bin/od ] && [ -x /usr/bin/awk ]; then
  _ocx_proof=$(/usr/bin/od -An -tu1 -N32 /dev/urandom 2>/dev/null | /usr/bin/awk '
    BEGIN { a="ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-"; n=0; bits=0; count=0; out="" }
    { for (i=1; i<=NF; i++) {
        if ($i !~ /^[0-9]+$/ || $i < 0 || $i > 255) exit 1
        count++; n=n*256+$i; bits+=8
        while (bits>=6) { bits-=6; q=int(n/(2^bits)); out=out substr(a,q+1,1); n=n-q*(2^bits) }
    } }
    END { if (count!=32) exit 1; if (bits) out=out substr(a,n*(2^(6-bits))+1,1); print out }
  ') || _ocx_proof=
fi
case "$_ocx_proof" in
  *[!A-Za-z0-9_-]*) _ocx_proof= ;;
esac
if [ "${#_ocx_proof}" -eq 43 ]; then
  _ocx_slots=
  _ocx_sep=
  if [ -n "${ANTHROPIC_API_KEY-}" ]; then
    _ocx_slots='"ANTHROPIC_API_KEY"'; _ocx_sep=,
  fi
  if [ -n "${ANTHROPIC_AUTH_TOKEN-}" ]; then
    _ocx_slots=$_ocx_slots$_ocx_sep'"ANTHROPIC_AUTH_TOKEN"'; _ocx_sep=,
  fi
  if [ -n "${ANTHROPIC_BASE_URL-}" ]; then
    _ocx_slots=$_ocx_slots$_ocx_sep'"ANTHROPIC_BASE_URL"'
  fi
  OCX_NODE_LAUNCH_CONTEXT='{"version":1,"proof":"'$_ocx_proof'","anthropicEnvSlots":['$_ocx_slots'],"codexCliInspectionEnv":null}'
  export OCX_NODE_LAUNCH_CONTEXT
  exec "$_ocx_cli" "--ocx-internal-launch-proof=$_ocx_proof" "$@"
fi
exec "$_ocx_cli" "$@"
"#;
const HELPER: &str = r#"# OpenCodex Desktop ocx PATH helper v1
_ocx_desktop_path_v1() (
  _ocx_bin=@BIN@
  _ocx_new=$_ocx_bin
  _ocx_rest=${PATH-}
  if [ "${PATH+x}" = x ]; then
    while :; do
      case "$_ocx_rest" in
        *:*) _ocx_part=${_ocx_rest%%:*}; _ocx_rest=${_ocx_rest#*:}; _ocx_last=0 ;;
        *) _ocx_part=$_ocx_rest; _ocx_last=1 ;;
      esac
      if [ "$_ocx_part" != "$_ocx_bin" ]; then _ocx_new=$_ocx_new:$_ocx_part; fi
      [ "$_ocx_last" = 1 ] && break
    done
  fi
  printf '%s' "$_ocx_new"
)
PATH=$(_ocx_desktop_path_v1)
export PATH
unset -f _ocx_desktop_path_v1
"#;
fn text(p: &Path) -> Result<String> {
    let s = p.to_str().ok_or("path-not-utf8")?;
    if !p.is_absolute()
        || p.components()
            .any(|c| matches!(c, std::path::Component::ParentDir))
        || s.contains(['\0', '\n', '\r', ':'])
    {
        return Err("path-unrepresentable".into());
    }
    Ok(s.into())
}
fn quote(p: &Path) -> Result<String> {
    Ok(format!("'{}'", text(p)?.replace('\'', "'\"'\"'")))
}
pub fn render_shim(cli: &Path, owner: &str) -> Result<String> {
    // Replace the owner before substituting paths so a literal placeholder in a path stays literal.
    Ok(SHIM
        .replace("@OWNER@", owner)
        .replace("@CLI@", &quote(cli)?))
}
pub fn render_helper(bin: &Path) -> Result<String> {
    Ok(HELPER.replace("@BIN@", &quote(bin)?))
}
const TEMPORARY_ROOTS: [&str; 6] = [
    "/tmp",
    "/private/tmp",
    "/var/tmp",
    "/private/var/tmp",
    "/var/folders",
    "/private/var/folders",
];
/// A caller-selected TMPDIR only proves transience when it resolves inside a recognized
/// temporary root or is itself a shared sticky directory. An arbitrary override such as
/// TMPDIR=$HOME can name an ordinary ancestor of a permanent install.
fn environment_temp_root(temp_dir: &Path) -> Option<PathBuf> {
    let real = fs::canonicalize(temp_dir).ok()?;
    if TEMPORARY_ROOTS
        .iter()
        .map(Path::new)
        .any(|root| real.starts_with(root))
    {
        return Some(real);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if fs::metadata(&real)
            .map(|m| m.permissions().mode() & 0o1777 == 0o1777)
            .unwrap_or(false)
        {
            return Some(real);
        }
    }
    None
}
fn is_temporary_bundle_path(path: &Path, temp_dir: &Path) -> bool {
    let env_root = environment_temp_root(temp_dir);
    TEMPORARY_ROOTS
        .iter()
        .map(Path::new)
        .chain(env_root.as_deref())
        .any(|root| path.starts_with(root))
        || path.starts_with("/Volumes")
}
fn has_app_translocation_marker(path: &Path) -> bool {
    path.components()
        .any(|component| component.as_os_str().to_str() == Some("AppTranslocation"))
}
pub fn block(shell: &str, root: &Path) -> Result<String> {
    let body = if shell == "fish" {
        format!(
            "if status is-interactive\n    fish_add_path --path --prepend --move {}\nend\n",
            quote(&root.join("bin"))?
        )
    } else {
        let helper = quote(&root.join("path.sh"))?;
        format!("if [ -r {helper} ]; then\n  . {helper}\nfi\n")
    };
    Ok(format!("{START}\n{body}{END}\n"))
}
pub fn targets(home: &Path) -> Result<Vec<(String, PathBuf)>> {
    targets_in(
        home,
        std::env::var_os("ZDOTDIR").map(PathBuf::from),
        std::env::var_os("XDG_CONFIG_HOME").map(PathBuf::from),
    )
}
fn targets_in(
    home: &Path,
    zdotdir: Option<PathBuf>,
    xdg: Option<PathBuf>,
) -> Result<Vec<(String, PathBuf)>> {
    let z = zdotdir
        .filter(|p| p.is_absolute())
        .unwrap_or_else(|| home.into());
    let fish = xdg
        .filter(|p| p.is_absolute())
        .unwrap_or_else(|| home.join(".config"))
        .join("fish/config.fish");
    let mut out = vec![
        ("zsh".into(), z.join(".zshrc")),
        ("zsh".into(), z.join(".zlogin")),
        ("bash".into(), home.join(".bashrc")),
        ("fish".into(), fish),
    ];
    // Exists, including an unsafe symlink: it is the active candidate and must be refused, not skipped.
    if let Some(p) = [".bash_profile", ".bash_login", ".profile"]
        .into_iter()
        .map(|n| home.join(n))
        .find(|p| fs::symlink_metadata(p).is_ok())
    {
        out.push(("bash".into(), p));
    }
    for (_, p) in &out {
        text(p)?;
    }
    Ok(out)
}
pub fn stable_bundle(exe: &Path, debug: bool, version: &str) -> Result<Bundle> {
    if debug {
        return Err("development-launch".into());
    }
    text(exe)?;
    if has_app_translocation_marker(exe)
        || is_temporary_bundle_path(exe, &std::env::temp_dir())
        || std::env::var_os("APPIMAGE").is_some()
        || std::env::var_os("APPDIR").is_some()
    {
        return Err("temporary-bundle".into());
    }
    let real = fs::canonicalize(exe).map_err(|_| "bundle-unavailable")?;
    let s = text(&real)?;
    if has_app_translocation_marker(&real) || is_temporary_bundle_path(&real, &std::env::temp_dir())
    {
        return Err("temporary-bundle".into());
    }
    let parent = real.parent().ok_or("unpackaged-launch")?;
    let (platform, kind, cli) = if cfg!(target_os = "macos") {
        if parent.file_name().and_then(|s| s.to_str()) != Some("MacOS")
            || parent
                .parent()
                .and_then(|p| p.file_name())
                .and_then(|s| s.to_str())
                != Some("Contents")
            || parent
                .parent()
                .and_then(|p| p.parent())
                .and_then(|p| p.extension())
                .and_then(|s| s.to_str())
                != Some("app")
        {
            return Err("unpackaged-launch".into());
        }
        ("darwin", "macos-app", parent.join("ocx"))
    } else {
        if parent != Path::new("/usr/bin") {
            return Err("unpackaged-launch".into());
        }
        ("linux", "linux-deb", PathBuf::from("/usr/bin/ocx"))
    };
    let m = fs::symlink_metadata(&cli).map_err(|_| "bundle-cli-missing")?;
    if !m.is_file() || m.file_type().is_symlink() {
        return Err("bundle-cli-missing".into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if m.permissions().mode() & 0o111 == 0 {
            return Err("bundle-cli-not-executable".into());
        }
    }
    Ok(Bundle {
        platform: platform.into(),
        kind: kind.into(),
        app_executable: s,
        cli_executable: text(&cli)?,
        version: version.into(),
    })
}

#[cfg(test)]
#[path = "cli_command_posix_bundle_tests.rs"]
mod temporary_bundle_path_tests;

// Return exact block range, including its line terminator. Reject malformed or changed markers.
fn range(bytes: &[u8], expected: &str) -> Result<Option<std::ops::Range<usize>>> {
    let s = std::str::from_utf8(bytes).map_err(|_| "rc-not-utf8")?;
    let begins: Vec<_> = s.match_indices(START).map(|(n, _)| n).collect();
    let ends: Vec<_> = s.match_indices(END).map(|(n, _)| n).collect();
    if s.lines().any(|line| {
        (line.contains("OpenCodex Desktop ocx PATH")
            && (line.contains(">>>") || line.contains("<<<")))
            && line != START
            && line != END
    }) {
        return Err("rc-markers-invalid".into());
    }
    if begins.is_empty() && ends.is_empty() {
        return Ok(None);
    }
    if begins.len() != 1
        || ends.len() != 1
        || ends[0] < begins[0]
        || begins[0] > 0 && bytes[begins[0] - 1] != b'\n'
    {
        return Err("rc-markers-invalid".into());
    }
    let finish = ends[0] + END.len();
    let finish = if s[finish..].starts_with("\r\n") {
        finish + 2
    } else if s[finish..].starts_with('\n') {
        finish + 1
    } else if finish == s.len() {
        finish
    } else {
        return Err("rc-markers-invalid".into());
    };
    let candidate = &s[begins[0]..finish];
    if candidate != expected
        && candidate.trim_end_matches(['\r', '\n']) != expected.trim_end_matches(['\r', '\n'])
    {
        return Err("rc-block-modified".into());
    }
    Ok(Some(begins[0]..finish))
}
fn newline(bytes: &[u8]) -> Result<&'static str> {
    let s = std::str::from_utf8(bytes).map_err(|_| "rc-not-utf8")?;
    if s.contains('\r') && (!s.contains("\r\n") || s.replace("\r\n", "").contains(['\r', '\n'])) {
        return Err("rc-mixed-newlines".into());
    }
    Ok(if s.contains("\r\n") { "\r\n" } else { "\n" })
}
pub fn edit_rc(bytes: &[u8], managed: &str, remove: bool) -> Result<Vec<u8>> {
    let nl = newline(bytes)?;
    let expected = managed.replace('\n', nl);
    let found = range(bytes, &expected)?;
    if let Some(r) = &found {
        if !remove && bytes[r.end..].iter().all(u8::is_ascii_whitespace) {
            return Ok(bytes.to_vec());
        }
    }
    let mut out = bytes.to_vec();
    if let Some(r) = found {
        out.drain(r);
    }
    if remove {
        return Ok(out);
    }
    // Outside bytes and trailing whitespace stay in the same order; block is last nonblank content.
    if !out.is_empty() && !out.ends_with(b"\n") {
        out.extend_from_slice(nl.as_bytes());
    }
    out.extend_from_slice(expected.as_bytes());
    Ok(out)
}
fn mode(path: &Path) -> u32 {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::metadata(path)
            .map(|m| m.permissions().mode() & 0o777)
            .unwrap_or(0o600)
    }
    #[cfg(not(unix))]
    {
        let _ = path;
        0o600
    }
}
fn change(
    store: &Store,
    p: &Path,
    before: Option<Vec<u8>>,
    after: Option<Vec<u8>>,
    mode: u32,
) -> Change {
    let backup = before.as_ref().map(|_| {
        store
            .root
            .join("backups")
            .join(uuid::Uuid::new_v4().to_string())
            .to_string_lossy()
            .into_owned()
    });
    Change {
        kind: "file".into(),
        path: p.to_string_lossy().into_owned(),
        before,
        after,
        mode,
        backup_path: backup,
    }
}
fn ensure_rc_parent(p: &Path, home: &Path) -> Result<()> {
    let parent = p.parent().ok_or("unsafe-file")?;
    if parent == home.join(".config/fish") {
        for directory in [home.join(".config"), home.join(".config/fish")] {
            match fs::symlink_metadata(&directory) {
                Ok(_) => record::check(&directory, true)?,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    record::private_dir(&directory)?
                }
                Err(_) => return Err("io-failed".into()),
            }
        }
    }
    record::check(parent, true)
}
pub(crate) fn plan(
    store: &Store,
    current: &Record,
    bundle: Bundle,
    home: &Path,
    selected: Vec<(String, PathBuf)>,
) -> Result<(Record, Vec<Change>, Vec<String>)> {
    let mut next = current.clone();
    next.bundle = Some(bundle.clone());
    let mut changes = Vec::new();
    let mut issues = Vec::new();
    let mut owned = Posix {
        bin_directory: text(&store.root.join("bin"))?,
        files: Vec::new(),
        rc_files: Vec::new(),
    };
    for (kind, p, rendered, permissions) in [
        (
            "shim",
            store.root.join("bin/ocx"),
            render_shim(Path::new(&bundle.cli_executable), &current.owner_id)?,
            0o700,
        ),
        (
            "path-helper",
            store.root.join("path.sh"),
            render_helper(&store.root.join("bin"))?,
            0o600,
        ),
    ] {
        let old = record::read_bytes(&p)?;
        let previous = current
            .posix
            .as_ref()
            .and_then(|v| v.files.iter().find(|f| f.path == p.to_string_lossy()));
        if let Some(b) = &old {
            if previous.is_none_or(|f| record::hash(b) != f.sha256) {
                return Err("owned-file-conflict".into());
            }
            if mode(&p) != permissions {
                return Err("owned-file-permissions".into());
            }
        }
        if old.as_deref() != Some(rendered.as_bytes()) {
            changes.push(change(
                store,
                &p,
                old.clone(),
                Some(rendered.as_bytes().to_vec()),
                permissions,
            ));
        }
        owned.files.push(OwnedFile {
            kind: kind.into(),
            path: text(&p)?,
            sha256: record::hash(rendered.as_bytes()),
            created: previous.map_or(old.is_none(), |f| f.created),
        });
    }
    if selected.iter().filter(|(s, _)| s == "bash").count() == 1 {
        issues.push("login-file-absent".into());
    }
    for (shell, p) in &selected {
        // Never create an arbitrary external ZDOTDIR/XDG directory tree; absent parents are reported.
        let attempt: Result<RcFile> = (|| {
            ensure_rc_parent(p, home)?;
            record::rc_acl_check(p)?;
            let old = record::read_bytes(p)?;
            let previous = current
                .posix
                .as_ref()
                .and_then(|v| v.rc_files.iter().find(|f| f.path == p.to_string_lossy()));
            let managed = block(shell, &store.root)?;
            let nl = newline(old.as_deref().unwrap_or_default())?;
            let rendered = managed.replace('\n', nl);
            let found = range(old.as_deref().unwrap_or_default(), &rendered).map_err(|e| {
                if previous.is_some() && e == "rc-block-modified" {
                    "owned-block-modified".into()
                } else {
                    e
                }
            })?;
            if found.is_some()
                && previous.is_none_or(|f| f.block_sha256 != record::hash(rendered.as_bytes()))
            {
                return Err(if previous.is_some() {
                    "owned-block-modified"
                } else {
                    "rc-block-unowned"
                }
                .into());
            }
            let after = edit_rc(old.as_deref().unwrap_or_default(), &managed, false)?;
            let mut backup = previous.and_then(|f| f.backup_path.clone());
            if old.as_deref() != Some(after.as_slice()) {
                record::rc_acl_check(p)?;
                let c = change(store, p, old.clone(), Some(after), mode(p));
                if backup.is_none() {
                    backup = c.backup_path.clone();
                }
                changes.push(c);
            }
            Ok(RcFile {
                shell: shell.clone(),
                path: text(p)?,
                block_sha256: record::hash(rendered.as_bytes()),
                created: previous.map_or(old.is_none(), |f| f.created),
                backup_path: backup,
                result: "installed".into(),
            })
        })();
        match attempt {
            Ok(f) => owned.rc_files.push(f),
            Err(e) => {
                issues.push(e);
                // Retain old ownership so a refused file stays recoverable/removable after user repair.
                if let Some(f) = current
                    .posix
                    .as_ref()
                    .and_then(|v| v.rc_files.iter().find(|f| f.path == p.to_string_lossy()))
                {
                    owned.rc_files.push(f.clone());
                }
            }
        }
    }
    // Ownership is independent of today's ZDOTDIR, XDG_CONFIG_HOME and bash login choice.
    if let Some(previous) = &current.posix {
        for f in &previous.rc_files {
            if selected.iter().any(|(_, p)| p == Path::new(&f.path)) {
                continue;
            }
            if let Err(e) = remove_rc(store, f, &mut changes) {
                issues.push(e);
                owned.rc_files.push(f.clone());
            }
        }
    }
    next.posix = Some(owned);
    next.windows = None;
    Ok((next, changes, issues))
}
fn remove_rc(store: &Store, f: &RcFile, changes: &mut Vec<Change>) -> Result<()> {
    let p = Path::new(&f.path);
    record::rc_acl_check(p)?;
    let Some(old) = record::read_bytes(p)? else {
        return Ok(());
    };
    let managed = block(&f.shell, &store.root)?;
    let expected = managed.replace('\n', newline(&old)?);
    let found = range(&old, &expected).map_err(|e| {
        if e == "rc-block-modified" {
            "owned-block-modified".into()
        } else {
            e
        }
    })?;
    if let Some(r) = found {
        if record::hash(&old[r]) != f.block_sha256 {
            return Err("owned-block-modified".into());
        }
    } else {
        return Ok(());
    }
    let after = edit_rc(&old, &managed, true)?;
    let result = if f.created && after.iter().all(u8::is_ascii_whitespace) {
        None
    } else {
        Some(after)
    };
    if result.as_deref() != Some(old.as_slice()) {
        record::rc_acl_check(p)?;
        changes.push(change(store, p, Some(old), result, mode(p)));
    }
    Ok(())
}
pub fn remove_plan(store: &Store, current: &Record) -> Result<(Record, Vec<Change>, Vec<String>)> {
    let mut next = current.clone();
    let mut changes = Vec::new();
    let mut issues = Vec::new();
    let Some(mut owned) = current.posix.clone() else {
        return Ok((next, changes, issues));
    };
    owned.rc_files.retain(|f| {
        let attempt = remove_rc(store, f, &mut changes);
        if let Err(e) = attempt {
            issues.push(e);
            true
        } else {
            false
        }
    });
    // If a refused rc still references helper/bin, keep both until repair/removal can finish.
    if owned.rc_files.is_empty() {
        owned.files.retain(|f| {
            let attempt: Result<()> = (|| {
                let p = Path::new(&f.path);
                let Some(old) = record::read_bytes(p)? else {
                    return Ok(());
                };
                if record::hash(&old) != f.sha256 {
                    return Err("owned-file-conflict".into());
                }
                if mode(p) != if f.kind == "shim" { 0o700 } else { 0o600 } {
                    return Err("owned-file-permissions".into());
                }
                changes.push(change(store, p, Some(old), None, mode(p)));
                Ok(())
            })();
            if let Err(e) = attempt {
                issues.push(e);
                true
            } else {
                false
            }
        });
    }
    next.posix = (!owned.files.is_empty() || !owned.rc_files.is_empty()).then_some(owned);
    Ok((next, changes, issues))
}
#[cfg(all(test, unix))]
#[path = "cli_command_posix_tests.rs"]
mod tests;
