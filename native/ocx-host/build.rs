#![forbid(unsafe_code)]

use std::fs;
use std::path::{Path, PathBuf};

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
    #[expect(clippy::disallowed_methods, reason = "Query Git for build provenance")]
    pub fn git() -> std::process::Command {
        std::process::Command::new("git")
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

    emit_git_rerun_hints(&manifest_dir);

    let (build_sha, build_sha_source) = resolve_build_sha(&manifest_dir);
    let build_dirty = resolve_build_dirty(&manifest_dir);

    println!("cargo:rustc-env=OCX_BUILD_SHA={build_sha}");
    println!("cargo:rustc-env=OCX_BUILD_SHA_SOURCE={build_sha_source}");
    println!("cargo:rustc-env=OCX_BUILD_DIRTY={build_dirty}");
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

fn resolve_build_dirty(cwd: &Path) -> &'static str {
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
    for rel in BUILD_INPUT_PATHS {
        if cwd.join(rel).exists() {
            cmd.arg(rel);
        }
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

fn emit_git_rerun_hints(start: &Path) {
    // P1-H1 & CR-R2#1: Watch the exact same host + protocol paths queried by `git status`.
    for rel in BUILD_INPUT_PATHS {
        let path = start.join(rel);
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
