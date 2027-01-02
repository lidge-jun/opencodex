#![forbid(unsafe_code)]

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::fs;
use std::path::{Component, Path, PathBuf};

mod config {
    #[expect(
        clippy::disallowed_methods,
        reason = "Read Cargo and build provenance settings"
    )]
    pub fn var(key: &str) -> Result<String, std::env::VarError> {
        std::env::var(key)
    }
}

mod process {
    const GIT_REPOSITORY_ENV: &[&str] = &[
        "GIT_ALTERNATE_OBJECT_DIRECTORIES",
        "GIT_CONFIG",
        "GIT_CONFIG_PARAMETERS",
        "GIT_CONFIG_COUNT",
        "GIT_OBJECT_DIRECTORY",
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_IMPLICIT_WORK_TREE",
        "GIT_GRAFT_FILE",
        "GIT_INDEX_FILE",
        "GIT_NO_REPLACE_OBJECTS",
        "GIT_REPLACE_REF_BASE",
        "GIT_PREFIX",
        "GIT_SHALLOW_FILE",
        "GIT_COMMON_DIR",
        "GIT_INTERNAL_SUPER_PREFIX",
    ];

    fn is_git_repo_env(name: &str) -> bool {
        let upper = name.to_ascii_uppercase();
        if GIT_REPOSITORY_ENV.contains(&upper.as_str()) {
            return true;
        }
        if let Some(rest) = upper
            .strip_prefix("GIT_CONFIG_KEY_")
            .or_else(|| upper.strip_prefix("GIT_CONFIG_VALUE_"))
        {
            return !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit());
        }
        false
    }

    #[expect(clippy::disallowed_methods, reason = "Query Git for build provenance")]
    pub fn git() -> std::process::Command {
        let mut cmd = std::process::Command::new("git");
        for key in GIT_REPOSITORY_ENV {
            cmd.env_remove(key);
        }
        for (key, _) in std::env::vars_os() {
            if let Some(name) = key.to_str()
                && is_git_repo_env(name)
            {
                cmd.env_remove(&key);
            }
        }
        cmd
    }
}

/// CR-R2#1: Exact set of build inputs shared between Cargo rerun hints and
/// `git status` dirty-state evaluation so cached and fresh builds stay aligned.
const BUILD_INPUT_PATHS: &[&str] = &[
    "src",
    "build.rs",
    "Cargo.toml",
    "../Cargo.toml",
    "../Cargo.lock",
    "../ocx-contracts/src",
    "../ocx-contracts/Cargo.toml",
    "../ocx-protocol/src",
    "../ocx-protocol/Cargo.toml",
];

fn main() {
    println!("cargo:rerun-if-env-changed=OCX_BUILD_SHA");
    println!("cargo:rerun-if-env-changed=OCX_BUILD_DIRTY");

    let manifest_dir = config::var("CARGO_MANIFEST_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("."));

    let input_paths = collect_build_inputs(&manifest_dir);
    emit_git_rerun_hints(&manifest_dir, &input_paths);

    let (build_sha, build_sha_source) = resolve_build_sha(&manifest_dir);
    let build_dirty = resolve_build_dirty(&manifest_dir, &input_paths);

    println!("cargo:rustc-env=OCX_BUILD_SHA={build_sha}");
    println!("cargo:rustc-env=OCX_BUILD_SHA_SOURCE={build_sha_source}");
    println!("cargo:rustc-env=OCX_BUILD_DIRTY={build_dirty}");
}

fn collect_build_inputs(manifest_dir: &Path) -> Vec<PathBuf> {
    let mut inputs = BTreeSet::new();
    for rel in BUILD_INPUT_PATHS {
        inputs.insert(normalize_path(&manifest_dir.join(rel)));
    }

    let workspace_deps = find_workspace_root(manifest_dir)
        .map(|root| parse_workspace_dep_paths(&root))
        .unwrap_or_default();

    let root_norm = normalize_path(manifest_dir);
    let mut visited = BTreeSet::new();
    let mut queue = VecDeque::new();
    visited.insert(root_norm.clone());
    queue.push_back(root_norm);

    while let Some(crate_dir) = queue.pop_front() {
        let manifest_path = crate_dir.join("Cargo.toml");
        let Ok(contents) = fs::read_to_string(&manifest_path) else {
            continue;
        };
        for dep_dir in parse_crate_local_dep_dirs(&crate_dir, &contents, &workspace_deps) {
            if visited.insert(dep_dir.clone()) {
                inputs.insert(dep_dir.join("Cargo.toml"));
                inputs.insert(dep_dir.join("src"));
                inputs.insert(dep_dir.join("build.rs"));
                queue.push_back(dep_dir);
            }
        }
    }

    inputs.into_iter().collect()
}

fn find_workspace_root(manifest_dir: &Path) -> Option<PathBuf> {
    let mut current = manifest_dir.parent();
    for _ in 0..4 {
        let dir = current?;
        let candidate = dir.join("Cargo.toml");
        if let Ok(text) = fs::read_to_string(&candidate)
            && text
                .lines()
                .any(|line| strip_comment(line).trim() == "[workspace]")
        {
            return Some(normalize_path(dir));
        }
        current = dir.parent();
    }
    None
}

fn logical_toml_lines(contents: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut acc = String::new();
    let mut brace_depth = 0usize;
    let mut bracket_depth = 0usize;

    for raw_line in contents.lines() {
        let clean = strip_comment(raw_line).trim();
        if clean.is_empty() {
            continue;
        }
        if !acc.is_empty() {
            acc.push(' ');
        }
        acc.push_str(clean);

        let mut in_double = false;
        let mut in_single = false;
        let mut escaped = false;
        for ch in clean.chars() {
            if in_double {
                if escaped {
                    escaped = false;
                } else if ch == '\\' {
                    escaped = true;
                } else if ch == '"' {
                    in_double = false;
                }
                continue;
            }
            if in_single {
                if ch == '\'' {
                    in_single = false;
                }
                continue;
            }
            match ch {
                '"' => in_double = true,
                '\'' => in_single = true,
                '{' => brace_depth += 1,
                '}' => brace_depth = brace_depth.saturating_sub(1),
                '[' => bracket_depth += 1,
                ']' => bracket_depth = bracket_depth.saturating_sub(1),
                _ => {}
            }
        }

        if brace_depth == 0 && bracket_depth == 0 {
            out.push(std::mem::take(&mut acc));
        }
    }
    if !acc.is_empty() {
        out.push(acc);
    }
    out
}

fn parse_workspace_dep_paths(workspace_root: &Path) -> BTreeMap<String, PathBuf> {
    let mut deps = BTreeMap::new();
    let Ok(contents) = fs::read_to_string(workspace_root.join("Cargo.toml")) else {
        return deps;
    };
    let mut section: Vec<String> = Vec::new();
    for line in logical_toml_lines(&contents) {
        if let Some(header) = parse_section_header(&line) {
            section = split_section_segments(&header);
            continue;
        }
        if section.len() == 2 && section[0] == "workspace" && section[1] == "dependencies" {
            let Some((lhs, value)) = split_assignment(&line) else {
                continue;
            };
            if let Some(dep_key) = lhs.strip_suffix(".path") {
                if let Some(rel) = parse_toml_string(value) {
                    deps.insert(
                        unquote_key(dep_key).to_owned(),
                        normalize_path(&workspace_root.join(rel)),
                    );
                }
            } else if let Some(rel) = extract_inline_string(value, "path") {
                deps.insert(
                    unquote_key(lhs).to_owned(),
                    normalize_path(&workspace_root.join(rel)),
                );
            }
        } else if section.len() == 3
            && section[0] == "workspace"
            && section[1] == "dependencies"
            && let Some((key, value)) = split_assignment(&line)
            && unquote_key(key) == "path"
            && let Some(rel) = parse_toml_string(value)
        {
            deps.insert(
                section[2].clone(),
                normalize_path(&workspace_root.join(rel)),
            );
        }
    }
    deps
}

#[derive(Default)]
struct SubtableDep {
    key: String,
    package: Option<String>,
    path: Option<String>,
    workspace: bool,
}

fn parse_crate_local_dep_dirs(
    crate_dir: &Path,
    contents: &str,
    workspace_deps: &BTreeMap<String, PathBuf>,
) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let mut section: Vec<String> = Vec::new();
    let mut pending: Option<SubtableDep> = None;

    let flush_pending = |pending: &mut Option<SubtableDep>, out: &mut Vec<PathBuf>| {
        if let Some(dep) = pending.take() {
            if let Some(rel) = dep.path {
                out.push(normalize_path(&crate_dir.join(rel)));
            } else if dep.workspace {
                let lookup = dep.package.as_deref().unwrap_or(&dep.key);
                if let Some(ws_path) = workspace_deps.get(lookup) {
                    out.push(ws_path.clone());
                }
            }
        }
    };

    for line in logical_toml_lines(contents) {
        if let Some(header) = parse_section_header(&line) {
            flush_pending(&mut pending, &mut out);
            section = split_section_segments(&header);
            if let Some(dep_key) = dep_subtable_key(&section) {
                pending = Some(SubtableDep {
                    key: dep_key,
                    ..SubtableDep::default()
                });
            }
            continue;
        }

        if let Some(ref mut dep) = pending {
            if let Some((key, value)) = split_assignment(&line) {
                match unquote_key(key) {
                    "path" => dep.path = parse_toml_string(value),
                    "package" => dep.package = parse_toml_string(value),
                    "workspace" if value.trim() == "true" => dep.workspace = true,
                    _ => {}
                }
            }
            continue;
        }

        if !is_dep_table_section(&section) {
            continue;
        }
        let Some((lhs, value)) = split_assignment(&line) else {
            continue;
        };
        if let Some(dep_key) = lhs.strip_suffix(".workspace") {
            if value.trim() == "true"
                && let Some(ws_path) = workspace_deps.get(unquote_key(dep_key))
            {
                out.push(ws_path.clone());
            }
            continue;
        }
        if lhs.ends_with(".path") {
            if let Some(rel) = parse_toml_string(value) {
                out.push(normalize_path(&crate_dir.join(rel)));
            }
            continue;
        }
        if let Some(rel) = extract_inline_string(value, "path") {
            out.push(normalize_path(&crate_dir.join(rel)));
        } else if inline_has_true(value, "workspace") {
            let pkg = extract_inline_string(value, "package");
            let lookup = pkg.as_deref().unwrap_or_else(|| unquote_key(lhs));
            if let Some(ws_path) = workspace_deps.get(lookup) {
                out.push(ws_path.clone());
            }
        }
    }

    flush_pending(&mut pending, &mut out);
    out
}

fn is_dep_kind(name: &str) -> bool {
    matches!(
        name,
        "dependencies" | "dev-dependencies" | "build-dependencies"
    )
}

fn is_dep_table_section(segments: &[String]) -> bool {
    match segments {
        [kind] => is_dep_kind(kind),
        [head, _source] => head == "patch",
        [head, _cfg, kind] => head == "target" && is_dep_kind(kind),
        _ => false,
    }
}

fn dep_subtable_key(segments: &[String]) -> Option<String> {
    match segments {
        [kind, name] if is_dep_kind(kind) && !name.is_empty() => Some(name.clone()),
        [head, _source, name] if head == "patch" && !name.is_empty() => Some(name.clone()),
        [head, _cfg, kind, name] if head == "target" && is_dep_kind(kind) && !name.is_empty() => {
            Some(name.clone())
        }
        _ => None,
    }
}

fn split_section_segments(header: &str) -> Vec<String> {
    let mut segments = Vec::new();
    let mut start = 0;
    let mut in_double = false;
    let mut in_single = false;
    let mut escaped = false;
    for (idx, ch) in header.char_indices() {
        if in_double {
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_double = false;
            }
            continue;
        }
        if in_single {
            if ch == '\'' {
                in_single = false;
            }
            continue;
        }
        match ch {
            '"' => in_double = true,
            '\'' => in_single = true,
            '.' => {
                segments.push(unquote_key(&header[start..idx]).to_owned());
                start = idx + 1;
            }
            _ => {}
        }
    }
    segments.push(unquote_key(&header[start..]).to_owned());
    segments
}

fn strip_comment(line: &str) -> &str {
    let mut in_double = false;
    let mut in_single = false;
    let mut escaped = false;
    for (idx, ch) in line.char_indices() {
        if in_double {
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_double = false;
            }
        } else if in_single {
            if ch == '\'' {
                in_single = false;
            }
        } else {
            match ch {
                '"' => in_double = true,
                '\'' => in_single = true,
                '#' => return &line[..idx],
                _ => {}
            }
        }
    }
    line
}

fn parse_section_header(line: &str) -> Option<String> {
    if line.starts_with("[[") || !line.starts_with('[') || !line.ends_with(']') {
        return None;
    }
    let inner = line[1..line.len() - 1].trim();
    if inner.is_empty() {
        None
    } else {
        Some(inner.to_owned())
    }
}

fn split_assignment(line: &str) -> Option<(&str, &str)> {
    let mut in_double = false;
    let mut in_single = false;
    let mut escaped = false;
    for (idx, ch) in line.char_indices() {
        if in_double {
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_double = false;
            }
            continue;
        }
        if in_single {
            if ch == '\'' {
                in_single = false;
            }
            continue;
        }
        match ch {
            '"' => in_double = true,
            '\'' => in_single = true,
            '=' => return Some((line[..idx].trim(), line[idx + 1..].trim())),
            _ => {}
        }
    }
    None
}

fn unquote_key(key: &str) -> &str {
    let trimmed = key.trim();
    if (trimmed.starts_with('"') && trimmed.ends_with('"') && trimmed.len() >= 2)
        || (trimmed.starts_with('\'') && trimmed.ends_with('\'') && trimmed.len() >= 2)
    {
        &trimmed[1..trimmed.len() - 1]
    } else {
        trimmed
    }
}

fn parse_toml_string(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.starts_with('"') && trimmed.ends_with('"') && trimmed.len() >= 2 {
        Some(trimmed[1..trimmed.len() - 1].replace("\\\\", "\\"))
    } else if trimmed.starts_with('\'') && trimmed.ends_with('\'') && trimmed.len() >= 2 {
        Some(trimmed[1..trimmed.len() - 1].to_owned())
    } else {
        None
    }
}

fn inline_entries(inline: &str) -> Vec<(&str, &str)> {
    let trimmed = inline.trim();
    if !trimmed.starts_with('{') || !trimmed.ends_with('}') {
        return Vec::new();
    }
    let inner = &trimmed[1..trimmed.len() - 1];
    let mut entries = Vec::new();
    let mut start = 0;
    let mut depth = 0usize;
    let mut in_double = false;
    let mut in_single = false;
    let mut escaped = false;

    for (idx, ch) in inner.char_indices() {
        if in_double {
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_double = false;
            }
            continue;
        }
        if in_single {
            if ch == '\'' {
                in_single = false;
            }
            continue;
        }
        match ch {
            '"' => in_double = true,
            '\'' => in_single = true,
            '{' | '[' => depth += 1,
            '}' | ']' => depth = depth.saturating_sub(1),
            ',' if depth == 0 => {
                if let Some(pair) = split_assignment(inner[start..idx].trim()) {
                    entries.push(pair);
                }
                start = idx + 1;
            }
            _ => {}
        }
    }
    if let Some(pair) = split_assignment(inner[start..].trim()) {
        entries.push(pair);
    }
    entries
}

fn extract_inline_string(inline: &str, key: &str) -> Option<String> {
    inline_entries(inline)
        .into_iter()
        .find(|(k, _)| unquote_key(k) == key)
        .and_then(|(_, v)| parse_toml_string(v))
}

fn inline_has_true(inline: &str, key: &str) -> bool {
    inline_entries(inline)
        .into_iter()
        .any(|(k, v)| unquote_key(k) == key && v.trim() == "true")
}

fn normalize_path(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                if matches!(out.components().next_back(), Some(Component::Normal(_))) {
                    out.pop();
                } else {
                    out.push(comp);
                }
            }
            other => out.push(other),
        }
    }
    out
}

fn resolve_build_sha(cwd: &Path) -> (String, &'static str) {
    if let Ok(raw) = config::var("OCX_BUILD_SHA") {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return (trimmed.to_owned(), "env");
        }
    }
    let sha = match process::git()
        .args(["rev-parse", "HEAD"])
        .current_dir(cwd)
        .output()
    {
        Ok(out) if out.status.success() => {
            let text = String::from_utf8_lossy(&out.stdout).trim().to_owned();
            if text.is_empty() {
                "unknown".to_owned()
            } else {
                text
            }
        }
        _ => "unknown".to_owned(),
    };
    (sha, "git")
}

fn resolve_build_dirty(cwd: &Path, input_paths: &[PathBuf]) -> &'static str {
    if let Ok(raw) = config::var("OCX_BUILD_DIRTY") {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return if trimmed.eq_ignore_ascii_case("false") || trimmed == "0" {
                "false"
            } else {
                "true"
            };
        }
    }
    let mut cmd = process::git();
    cmd.args(["status", "--porcelain", "--untracked-files=no", "--"]);
    for path in input_paths {
        cmd.arg(path);
    }
    match cmd.current_dir(cwd).output() {
        Ok(out)
            if out.status.success() && String::from_utf8_lossy(&out.stdout).trim().is_empty() =>
        {
            "false"
        }
        // Dirty tree, or fail-closed when git status cannot be checked.
        _ => "true",
    }
}

fn emit_git_rerun_hints(start: &Path, input_paths: &[PathBuf]) {
    // P1-H1 & CR-R2#1: Watch the exact same host + dependency paths queried by `git status`.
    for path in input_paths {
        if path.exists() {
            println!("cargo:rerun-if-changed={}", path.display());
        }
    }

    let Some(git_dir) = find_git_dir(start) else {
        return;
    };
    let common_dir = read_commondir(&git_dir);

    let head_path = git_dir.join("HEAD");
    if head_path.exists() {
        println!("cargo:rerun-if-changed={}", head_path.display());
        if let Ok(head_contents) = fs::read_to_string(&head_path)
            && let Some(ref_rel) = head_contents.trim().strip_prefix("ref:")
        {
            let ref_rel = ref_rel.trim();
            let direct_ref = git_dir.join(ref_rel);
            if direct_ref.exists() {
                println!("cargo:rerun-if-changed={}", direct_ref.display());
            } else if let Some(ref common) = common_dir {
                let common_ref = common.join(ref_rel);
                if common_ref.exists() {
                    println!("cargo:rerun-if-changed={}", common_ref.display());
                }
            }
        }
    }

    // Watch git index and packed-refs so staged edits and packed branch updates
    // refresh OCX_BUILD_SHA and OCX_BUILD_DIRTY accurately.
    let index_path = git_dir.join("index");
    if index_path.exists() {
        println!("cargo:rerun-if-changed={}", index_path.display());
    }
    let direct_packed = git_dir.join("packed-refs");
    if direct_packed.exists() {
        println!("cargo:rerun-if-changed={}", direct_packed.display());
    } else if let Some(ref common) = common_dir {
        let common_packed = common.join("packed-refs");
        if common_packed.exists() {
            println!("cargo:rerun-if-changed={}", common_packed.display());
        }
    }
}

fn find_git_dir(start: &Path) -> Option<PathBuf> {
    let mut current = Some(start);
    while let Some(dir) = current {
        let dot_git = dir.join(".git");
        if dot_git.is_dir() {
            return Some(dot_git);
        }
        if dot_git.is_file() {
            let text = fs::read_to_string(&dot_git).ok()?;
            let raw = text.trim().strip_prefix("gitdir:")?.trim();
            let resolved = PathBuf::from(raw);
            return Some(if resolved.is_absolute() {
                resolved
            } else {
                dir.join(resolved)
            });
        }
        current = dir.parent();
    }
    None
}

fn read_commondir(git_dir: &Path) -> Option<PathBuf> {
    let text = fs::read_to_string(git_dir.join("commondir")).ok()?;
    let rel = text.trim();
    if rel.is_empty() {
        return None;
    }
    let path = PathBuf::from(rel);
    Some(if path.is_absolute() {
        path
    } else {
        git_dir.join(path)
    })
}
