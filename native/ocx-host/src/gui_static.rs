//! P13-30: GUI static asset serving, path/symlink containment, cache & security
//! headers, session meta-tag bootstrap, and bundle/build-version freshness
//! (`src/server/gui-static.ts`, `src/server/gui-freshness.ts`).

use std::collections::HashSet;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::time::UNIX_EPOCH;

use bytes::Bytes;
use hyper::header::{CACHE_CONTROL, CONTENT_TYPE, HeaderValue, LOCATION, PRAGMA};
use hyper::{Response, StatusCode};
use serde::Serialize;
use serde_json::{Value, json};

use crate::auth::origin::apply_browser_security_headers;
use crate::auth::session::GuiSessionBootstrap;
use crate::management::{RespBody, VERSION, full_bytes_body, json_response};

pub const DESKTOP_PRODUCT_NAME: &str = "OpenCodex";
const MAX_STATIC_FILE_BYTES: u64 = 32 * 1024 * 1024;
const MAX_VERSION_MARKER_BYTES: u64 = 16 * 1024;
const DEFAULT_MAX_FRESHNESS_ENTRIES: usize = 20_000;

/// Symlink-safe, TOCTOU-checked (`dev`/`ino` on Unix), bounded file read.
fn read_bounded_regular_file(path: &Path, max_bytes: u64) -> Option<Vec<u8>> {
    let meta = fs::symlink_metadata(path).ok()?;
    if meta.file_type().is_symlink() || !meta.file_type().is_file() || meta.len() > max_bytes {
        return None;
    }
    let file = File::open(path).ok()?;
    let fd_meta = file.metadata().ok()?;
    if !fd_meta.file_type().is_file() || fd_meta.len() > max_bytes {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if fd_meta.dev() != meta.dev() || fd_meta.ino() != meta.ino() {
            return None;
        }
    }
    let mut raw = Vec::new();
    file.take(max_bytes.saturating_add(1))
        .read_to_end(&mut raw)
        .ok()?;
    if raw.len() as u64 > max_bytes {
        return None;
    }
    Some(raw)
}

#[derive(Debug, Clone, Default)]
pub struct GuiServeOptions<'a> {
    pub session: Option<&'a GuiSessionBootstrap>,
    pub runtime_role: Option<&'a str>,
    pub management_auth_required: Option<bool>,
    pub server_build_version: Option<&'a str>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GuiBundleFreshness {
    pub bundle_path: Option<String>,
    pub bundle_modified_ms: Option<u64>,
    pub source_modified_ms: Option<u64>,
    pub stale: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GuiBuildMismatch {
    pub server_version: String,
    pub bundle_version: Option<String>,
    pub mismatch: bool,
    pub reload_required: bool,
    pub notice: Option<String>,
}

pub fn mime_type_for_extension(ext: &str) -> &'static str {
    match ext.to_ascii_lowercase().as_str() {
        "html" => "text/html",
        "js" => "application/javascript",
        "css" => "text/css",
        "json" => "application/json",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "ico" => "image/x-icon",
        _ => "application/octet-stream",
    }
}

/// Matches Vite's content-hashed bundle filenames (e.g. `index-B5r7LNHN.js` or
/// `style-D5SiRo8X.css`): `-[a-zA-Z0-9_-]{8,}\.[a-zA-Z0-9]+$`.
pub fn is_hashed_asset_filename(file_name: &str) -> bool {
    let Some((stem, ext)) = file_name.rsplit_once('.') else {
        return false;
    };
    if ext.is_empty() || !ext.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return false;
    }
    let Some((_, hash)) = stem.rsplit_once('-') else {
        return false;
    };
    hash.len() >= 8
        && hash
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub fn standalone_gui_dist_candidates(executable_dir: &Path, platform: &str) -> Vec<PathBuf> {
    let mut candidates = vec![executable_dir.join("gui").join("dist")];
    if platform == "darwin" {
        candidates.push(
            executable_dir
                .join("..")
                .join("Resources")
                .join("gui")
                .join("dist"),
        );
    }
    if platform == "linux" {
        candidates.push(
            executable_dir
                .join("..")
                .join("lib")
                .join(DESKTOP_PRODUCT_NAME)
                .join("gui")
                .join("dist"),
        );
    }
    candidates
}

pub fn find_gui_dist(
    env_override: Option<&Path>,
    standalone_dir: Option<&Path>,
    platform: &str,
    module_dir: Option<&Path>,
) -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(dir) = env_override
        && !dir.as_os_str().is_empty()
    {
        candidates.push(dir.to_path_buf());
    }
    if let Some(dir) = standalone_dir {
        candidates.extend(standalone_gui_dist_candidates(dir, platform));
    }
    if let Some(dir) = module_dir {
        candidates.push(dir.join("..").join("..").join("gui").join("dist"));
        candidates.push(
            dir.join("..")
                .join("..")
                .join("..")
                .join("gui")
                .join("dist"),
        );
    }
    candidates
        .into_iter()
        .find(|candidate| candidate.join("index.html").is_file())
}

fn percent_decode_path(raw: &str) -> Option<String> {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = hex_nibble(bytes[i + 1])?;
            let lo = hex_nibble(bytes[i + 2])?;
            out.push((hi << 4) | lo);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn is_assets_pathname(decoded_path: &str) -> bool {
    let normalized = decoded_path.replace('\\', "/");
    let trimmed = normalized.trim_start_matches('/');
    trimmed == "assets" || trimmed.starts_with("assets/")
}

/// Safely resolve a request pathname inside `gui_dist`.
///
/// Rejects malformed percent-encoding, NUL bytes, `..` traversal, Windows-style
/// backslash escapes, and symlinks whose canonical target escapes `gui_dist`.
pub fn resolve_gui_file_path(gui_dist: &Path, pathname: &str) -> Option<PathBuf> {
    let decoded = percent_decode_path(pathname)?;
    if decoded.contains('\0') {
        return None;
    }
    let normalized = decoded.replace('\\', "/");
    let rel_str = if normalized.is_empty() || normalized == "/" {
        "index.html"
    } else {
        normalized.trim_start_matches('/')
    };
    if rel_str.is_empty() {
        return None;
    }
    let rel_path = Path::new(rel_str);
    let mut clean_rel = PathBuf::new();
    for component in rel_path.components() {
        match component {
            Component::Normal(seg) => clean_rel.push(seg),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => return None,
        }
    }
    if clean_rel.as_os_str().is_empty() {
        return None;
    }
    let canonical_root = fs::canonicalize(gui_dist).ok()?;
    let candidate = canonical_root.join(&clean_rel);
    if !candidate.starts_with(&canonical_root) {
        return None;
    }
    match fs::canonicalize(&candidate) {
        Ok(resolved) => {
            if resolved.starts_with(&canonical_root) {
                Some(resolved)
            } else {
                None
            }
        }
        Err(_) => {
            // File does not exist yet; verify no existing ancestor symlink escapes root.
            let mut cursor = candidate.parent();
            while let Some(dir) = cursor {
                if let Ok(resolved_dir) = fs::canonicalize(dir) {
                    if !resolved_dir.starts_with(&canonical_root) {
                        return None;
                    }
                    break;
                }
                cursor = dir.parent();
            }
            Some(candidate)
        }
    }
}

pub fn escape_html_attribute(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for ch in value.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '"' => out.push_str("&quot;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            _ => out.push(ch),
        }
    }
    out
}

fn session_bootstrap_meta(session: &GuiSessionBootstrap) -> String {
    format!(
        r#"<meta name="opencodex-session-token" content="{}"><meta name="opencodex-session-csrf" content="{}"><meta name="opencodex-session-origin" content="{}"><meta name="opencodex-session-server-origin" content="{}">"#,
        escape_html_attribute(session.token.expose_secret()),
        escape_html_attribute(session.csrf_token.expose_secret()),
        escape_html_attribute(&session.browser_origin),
        escape_html_attribute(&session.server_origin),
    )
}

fn html_document_response(html: String, stale_notice: Option<&str>) -> Response<RespBody> {
    let mut builder = Response::builder()
        .status(StatusCode::OK)
        .header(CONTENT_TYPE, "text/html")
        .header(CACHE_CONTROL, "no-store")
        .header(PRAGMA, "no-cache");
    if let Some(notice) = stale_notice
        && let Ok(val) = HeaderValue::from_str(notice)
    {
        builder = builder.header("x-opencodex-gui-stale", val);
    }
    let mut resp = builder
        .body(full_bytes_body(Bytes::from(html)))
        .expect("valid html response");
    apply_browser_security_headers(&mut resp);
    resp
}

fn build_html_response(
    index_or_html_path: &Path,
    gui_dist: &Path,
    opts: &GuiServeOptions<'_>,
) -> Option<Response<RespBody>> {
    let raw = read_bounded_regular_file(index_or_html_path, MAX_STATIC_FILE_BYTES)?;
    let mut html = String::from_utf8(raw).ok()?;
    let mut bootstrap = String::new();
    if let Some(role) = opts.runtime_role {
        bootstrap.push_str(&format!(
            r#"<meta name="opencodex-runtime-role" content="{}">"#,
            escape_html_attribute(role)
        ));
    }
    if let Some(required) = opts.management_auth_required {
        bootstrap.push_str(&format!(
            r#"<meta name="opencodex-management-auth-required" content="{}">"#,
            if required { "1" } else { "0" }
        ));
    }
    if let Some(session) = opts.session {
        bootstrap.push_str(&session_bootstrap_meta(session));
    }
    let mut stale_header: Option<String> = None;
    if let Some(server_ver) = opts.server_build_version {
        let mismatch = detect_gui_build_version_mismatch(gui_dist, server_ver);
        if mismatch.mismatch {
            bootstrap.push_str(r#"<meta name="opencodex-gui-reload-required" content="1">"#);
            if let Some(notice) = mismatch.notice {
                stale_header = Some(notice);
            }
        }
    }
    if !bootstrap.is_empty() {
        if let Some(idx) = html.find("</head>") {
            html.insert_str(idx, &bootstrap);
        } else {
            html.insert_str(0, &bootstrap);
        }
    }
    Some(html_document_response(html, stale_header.as_deref()))
}

pub fn serve_session_bootstrap(session: &GuiSessionBootstrap) -> Response<RespBody> {
    let meta = session_bootstrap_meta(session);
    let html = format!(
        "<!doctype html><html><head><meta charset=\"utf-8\">{meta}</head><body></body></html>"
    );
    html_document_response(html, None)
}

fn asset_not_found_response(pathname: &str) -> Response<RespBody> {
    let mut resp = json_response(
        StatusCode::NOT_FOUND,
        &json!({
            "error": {
                "type": "not_found",
                "code": "not_found",
                "message": format!("Static asset not found: {pathname}"),
            }
        }),
    );
    apply_browser_security_headers(&mut resp);
    resp
}

/// Serve a GUI static asset from `gui_dist`.
///
/// - `/classic` and `/classic/*` redirect with `302 Location: /`.
/// - Missing `/assets/*` ALWAYS returns `404` (never `index.html`).
/// - Path traversal, NUL bytes, and symlinks escaping `gui_dist` return `404` for
///   `/assets/*` or `None` (caller returns `404`).
/// - Extensionless non-`/assets/*` routes fall back to `index.html` for SPA routing.
pub fn serve_gui_file(
    pathname: &str,
    gui_dist: Option<&Path>,
    opts: &GuiServeOptions<'_>,
) -> Option<Response<RespBody>> {
    if pathname == "/classic" || pathname.starts_with("/classic/") {
        return Some(
            Response::builder()
                .status(StatusCode::FOUND)
                .header(LOCATION, "/")
                .body(full_bytes_body(Bytes::new()))
                .expect("valid redirect"),
        );
    }
    let dist = gui_dist?;
    let decoded = percent_decode_path(pathname);
    let in_assets = decoded.as_deref().is_some_and(is_assets_pathname);

    let Some(file_path) = resolve_gui_file_path(dist, pathname) else {
        return if in_assets {
            Some(asset_not_found_response(pathname))
        } else {
            None
        };
    };

    let is_regular_file = fs::metadata(&file_path)
        .map(|m| m.is_file() && m.len() <= MAX_STATIC_FILE_BYTES)
        .unwrap_or(false);

    if !is_regular_file {
        if in_assets {
            return Some(asset_not_found_response(pathname));
        }
        let has_extension = Path::new(decoded.as_deref().unwrap_or(pathname))
            .extension()
            .is_some();
        if !has_extension {
            let index_path = resolve_gui_file_path(dist, "/index.html")?;
            if index_path.is_file() {
                return build_html_response(&index_path, dist, opts);
            }
        }
        return None;
    }

    let ext = file_path.extension().and_then(|s| s.to_str()).unwrap_or("");
    if ext.eq_ignore_ascii_case("html") {
        return build_html_response(&file_path, dist, opts);
    }

    let canonical_root = fs::canonicalize(dist).ok()?;
    let rel = file_path.strip_prefix(&canonical_root).ok()?;
    let rel_unix = rel.to_string_lossy().replace('\\', "/");
    let file_name = file_path.file_name().and_then(|s| s.to_str()).unwrap_or("");
    let is_hashed = rel_unix.starts_with("assets/") && is_hashed_asset_filename(file_name);
    let cache_control = if is_hashed {
        "public, max-age=31536000, immutable"
    } else {
        "no-cache"
    };
    let bytes = read_bounded_regular_file(&file_path, MAX_STATIC_FILE_BYTES)?;
    let mut resp = Response::builder()
        .status(StatusCode::OK)
        .header(CONTENT_TYPE, mime_type_for_extension(ext))
        .header(CACHE_CONTROL, cache_control)
        .body(full_bytes_body(Bytes::from(bytes)))
        .expect("valid static response");
    apply_browser_security_headers(&mut resp);
    Some(resp)
}

pub fn root_fallback_payload(version: Option<&str>) -> Value {
    json!({
        "status": "ok",
        "service": "opencodex",
        "version": version.unwrap_or(VERSION),
        "dashboard": {
            "available": false,
            "reason": "GUI build not found. Run `bun run build:gui` from the opencodex repo, or use `ocx gui` from a packaged install.",
        },
        "endpoints": {
            "health": "/healthz",
            "models": "/v1/models",
            "responses": "/v1/responses",
            "chatCompletions": "/v1/chat/completions",
            "management": "/api/*",
        },
    })
}

fn newest_modified_ms(root: &Path, max_entries: usize) -> Option<u64> {
    if !root.exists() {
        return None;
    }
    let ignored: HashSet<&str> = ["node_modules", ".git", ".vite", ".cache"]
        .into_iter()
        .collect();
    let mut newest: Option<u64> = None;
    let mut seen = 0usize;
    let mut stack = vec![root.to_path_buf()];
    while let Some(current) = stack.pop() {
        let Ok(entries) = fs::read_dir(&current) else {
            continue;
        };
        for entry in entries.flatten() {
            if seen >= max_entries {
                return newest;
            }
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if ft.is_symlink() {
                continue;
            }
            let path = entry.path();
            if ft.is_dir() {
                let name = entry.file_name();
                if name.to_str().is_some_and(|s| ignored.contains(s)) {
                    continue;
                }
                stack.push(path);
                continue;
            }
            if !ft.is_file() {
                continue;
            }
            seen += 1;
            if let Ok(meta) = fs::metadata(&path)
                && let Ok(mtime) = meta.modified()
                && let Ok(dur) = mtime.duration_since(UNIX_EPOCH)
            {
                let ms = u64::try_from(dur.as_millis()).unwrap_or(u64::MAX);
                newest = Some(newest.map_or(ms, |prev| prev.max(ms)));
            }
        }
    }
    newest
}

pub fn inspect_gui_bundle_freshness(
    bundle_path: Option<&Path>,
    source_path: &Path,
) -> GuiBundleFreshness {
    let bundle_modified_ms =
        bundle_path.and_then(|p| newest_modified_ms(p, DEFAULT_MAX_FRESHNESS_ENTRIES));
    let source_modified_ms = newest_modified_ms(source_path, DEFAULT_MAX_FRESHNESS_ENTRIES);
    let stale = matches!(
        (bundle_modified_ms, source_modified_ms),
        (Some(b), Some(s)) if s > b
    );
    GuiBundleFreshness {
        bundle_path: bundle_path.map(|p| p.to_string_lossy().into_owned()),
        bundle_modified_ms,
        source_modified_ms,
        stale,
    }
}

pub fn stale_gui_bundle_lines(freshness: &GuiBundleFreshness) -> Vec<&'static str> {
    if !freshness.stale {
        return Vec::new();
    }
    vec![
        "Dashboard bundle is older than the GUI sources, so the page is missing everything built since.",
        "Rebuild it with: bun run build:gui",
    ]
}

fn sanitize_build_version(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 128
        || !trimmed.bytes().all(|b| (0x21..=0x7e).contains(&b))
    {
        return None;
    }
    Some(trimmed.to_owned())
}

/// Read the GUI bundle's build version marker (`.build-version`, `build-version.json`,
/// or `<meta name="opencodex-gui-build-version" content="...">` inside `index.html`),
/// strictly contained inside `gui_dist` via symlink-safe bounded reads.
pub fn read_gui_bundle_build_version(gui_dist: &Path) -> Option<String> {
    if let Some(marker) = resolve_gui_file_path(gui_dist, "/.build-version")
        && let Some(bytes) = read_bounded_regular_file(&marker, MAX_VERSION_MARKER_BYTES)
        && let Ok(raw) = String::from_utf8(bytes)
        && let Some(ver) = sanitize_build_version(&raw)
    {
        return Some(ver);
    }
    if let Some(json_marker) = resolve_gui_file_path(gui_dist, "/build-version.json")
        && let Some(bytes) = read_bounded_regular_file(&json_marker, MAX_VERSION_MARKER_BYTES)
        && let Ok(val) = serde_json::from_slice::<Value>(&bytes)
        && let Some(ver) = val
            .get("version")
            .or_else(|| val.get("buildVersion"))
            .and_then(Value::as_str)
            .and_then(sanitize_build_version)
    {
        return Some(ver);
    }
    if let Some(index) = resolve_gui_file_path(gui_dist, "/index.html")
        && let Some(bytes) = read_bounded_regular_file(&index, MAX_STATIC_FILE_BYTES)
        && let Ok(html) = String::from_utf8(bytes)
    {
        let needle = r#"name="opencodex-gui-build-version" content=""#;
        if let Some(pos) = html.find(needle) {
            let rest = &html[pos + needle.len()..];
            if let Some(end) = rest.find('"')
                && let Some(ver) = sanitize_build_version(&rest[..end])
            {
                return Some(ver);
            }
        }
    }
    None
}

/// Detect build-version mismatch between the running server and the served GUI bundle,
/// returning an explicit stale-UI reload notice when versions diverge.
pub fn detect_gui_build_version_mismatch(
    gui_dist: &Path,
    server_version: &str,
) -> GuiBuildMismatch {
    let bundle_version = read_gui_bundle_build_version(gui_dist);
    let mismatch = bundle_version
        .as_deref()
        .is_some_and(|bundle| bundle != server_version);
    let notice = if mismatch {
        Some(format!(
            "GUI bundle version {} does not match server version {}; reload required.",
            bundle_version.as_deref().unwrap_or("unknown"),
            server_version
        ))
    } else {
        None
    };
    GuiBuildMismatch {
        server_version: server_version.to_owned(),
        bundle_version,
        mismatch,
        reload_required: mismatch,
        notice,
    }
}

#[cfg(test)]
mod tests {
    use super::{
        GuiServeOptions, detect_gui_build_version_mismatch, escape_html_attribute,
        is_hashed_asset_filename, resolve_gui_file_path, serve_gui_file,
    };
    use hyper::StatusCode;
    use hyper::header::{CACHE_CONTROL, CONTENT_TYPE, LOCATION};
    use std::fs;

    #[test]
    fn hashed_asset_pattern_matches_vite_only() {
        assert!(is_hashed_asset_filename("index-B5r7LNHN.js"));
        assert!(is_hashed_asset_filename("style-D5SiRo8X_1.css"));
        assert!(!is_hashed_asset_filename("runtime-config.js"));
        assert!(!is_hashed_asset_filename("app-short.js"));
    }

    #[test]
    fn rejects_traversal_nul_and_missing_assets_return_404() {
        let dir = std::env::temp_dir().join(format!("ocx-gui-unit-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("assets")).unwrap();
        fs::write(
            dir.join("index.html"),
            "<html><head></head><body>ok</body></html>",
        )
        .unwrap();
        fs::write(dir.join("assets/index-B5r7LNHN.js"), "console.log(1);").unwrap();
        fs::write(dir.join("runtime-config.js"), "window.x=1;").unwrap();

        assert!(resolve_gui_file_path(&dir, "/../etc/passwd").is_none());
        assert!(resolve_gui_file_path(&dir, "/%2e%2e/secret").is_none());
        assert!(resolve_gui_file_path(&dir, "/index.html%00.js").is_none());

        let missing_asset = serve_gui_file(
            "/assets/missing-12345678.js",
            Some(&dir),
            &GuiServeOptions::default(),
        )
        .expect("missing /assets/* must return 404 response");
        assert_eq!(missing_asset.status(), StatusCode::NOT_FOUND);

        let missing_asset_no_ext = serve_gui_file(
            "/assets/doesnotexist",
            Some(&dir),
            &GuiServeOptions::default(),
        )
        .expect("missing extensionless /assets/* must return 404");
        assert_eq!(missing_asset_no_ext.status(), StatusCode::NOT_FOUND);

        let hashed = serve_gui_file(
            "/assets/index-B5r7LNHN.js",
            Some(&dir),
            &GuiServeOptions::default(),
        )
        .expect("hashed asset");
        assert_eq!(hashed.status(), StatusCode::OK);
        assert_eq!(
            hashed.headers().get(CACHE_CONTROL).unwrap(),
            "public, max-age=31536000, immutable"
        );
        assert_eq!(
            hashed.headers().get(CONTENT_TYPE).unwrap(),
            "application/javascript"
        );

        let unhashed = serve_gui_file(
            "/runtime-config.js",
            Some(&dir),
            &GuiServeOptions::default(),
        )
        .expect("unhashed");
        assert_eq!(unhashed.headers().get(CACHE_CONTROL).unwrap(), "no-cache");

        let spa = serve_gui_file("/settings/models", Some(&dir), &GuiServeOptions::default())
            .expect("SPA fallback");
        assert_eq!(spa.status(), StatusCode::OK);
        assert_eq!(spa.headers().get(CONTENT_TYPE).unwrap(), "text/html");

        let classic = serve_gui_file("/classic/foo", Some(&dir), &GuiServeOptions::default())
            .expect("classic redirect");
        assert_eq!(classic.status(), StatusCode::FOUND);
        assert_eq!(classic.headers().get(LOCATION).unwrap(), "/");

        fs::write(dir.join(".build-version"), "2.100.1\n").unwrap();
        let mismatch = detect_gui_build_version_mismatch(&dir, "2.100.2");
        assert!(mismatch.mismatch);
        assert!(mismatch.reload_required);
        assert!(
            mismatch
                .notice
                .as_deref()
                .unwrap()
                .contains("reload required")
        );
        assert_eq!(
            escape_html_attribute(r#"a&"b<c>"#),
            "a&amp;&quot;b&lt;c&gt;"
        );

        let _ = fs::remove_dir_all(&dir);
    }
}
