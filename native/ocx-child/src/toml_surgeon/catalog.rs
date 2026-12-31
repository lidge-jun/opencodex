use super::{insert_root_lines, parse_config, toml_escape_basic_string};
use crate::state::CATALOG_FILENAME;
use std::fs;
use std::ops::Range;
use std::path::{Component, Path, PathBuf};

#[cfg(windows)]
fn catalog_lookup_path(path: &str) -> PathBuf {
    let path = path.replace('/', "\\");
    const VERBATIM_UNC: &str = r"\\?\UNC\";
    // Resolve ordinary and extended-length drive and UNC forms alike.
    if let Some((prefix, unc)) = path.split_at_checked(VERBATIM_UNC.len())
        && prefix.eq_ignore_ascii_case(VERBATIM_UNC)
    {
        return PathBuf::from(format!(r"\\{unc}"));
    }
    if let Some(disk) = path.strip_prefix(r"\\?\")
        && disk.as_bytes().get(1..3) == Some(b":\\")
    {
        return PathBuf::from(disk);
    }
    PathBuf::from(path)
}

#[cfg(not(windows))]
fn catalog_lookup_path(path: &str) -> PathBuf {
    // Match Codex's AbsolutePathBuf POSIX expansion, including "~//".
    if let Some(rest) = path
        .strip_prefix("~/")
        .or_else(|| (path == "~").then_some(""))
        && let Some(home) = std::env::home_dir()
    {
        return home.join(rest.trim_start_matches('/'));
    }
    PathBuf::from(path)
}

#[cfg(windows)]
fn same_catalog_path_spelling(left: &Path, right: &Path) -> bool {
    let comparable = |path: &Path| {
        path.to_str()
            .map(|path| catalog_lookup_path(&path.to_lowercase()))
    };
    comparable(left).is_some_and(|left| Some(left) == comparable(right))
}

#[cfg(not(windows))]
fn same_catalog_path_spelling(left: &Path, right: &Path) -> bool {
    left == right
}

fn normalize_absolute_path(path: &Path) -> PathBuf {
    let mut normalized = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                normalized.pop();
            }
            part => normalized.push(part.as_os_str()),
        }
    }
    normalized
}

fn resolve_catalog_binding(binding: &str, target: &Path) -> Option<PathBuf> {
    let target = catalog_lookup_path(target.to_str()?);
    let binding = target.parent()?.join(catalog_lookup_path(binding));
    binding
        .is_absolute()
        .then(|| normalize_absolute_path(&binding))
}

#[derive(PartialEq, Eq)]
pub(crate) enum CatalogPathMatch {
    Same,
    Different,
    Unresolved,
}

fn compare_canonical_paths(left: &Path, right: &Path) -> CatalogPathMatch {
    match fs::canonicalize(left).and_then(|left| fs::canonicalize(right).map(|right| (left, right)))
    {
        Ok((left, right)) if same_catalog_path_spelling(&left, &right) => CatalogPathMatch::Same,
        Ok(_) => CatalogPathMatch::Different,
        Err(_) => CatalogPathMatch::Unresolved,
    }
}

fn owns_catalog_binding(binding: &str, target: &Path) -> bool {
    let Some(binding) = resolve_catalog_binding(binding, target) else {
        return false;
    };
    let (Some(binding_name), Some(target_name)) = (binding.file_name(), target.file_name()) else {
        return false;
    };
    // Only follow directory aliases for ownership. A user-controlled file symlink
    // to the managed catalog still belongs to the user.
    same_catalog_path_spelling(Path::new(binding_name), Path::new(target_name))
        && binding
            .parent()
            .zip(target.parent())
            .is_some_and(|(left, right)| {
                compare_canonical_paths(left, right) == CatalogPathMatch::Same
            })
}

pub(crate) fn config_catalog_reference(
    content: &str,
    target: &Path,
) -> Result<Option<CatalogPathMatch>, String> {
    let document = parse_config(content.strip_prefix('\u{feff}').unwrap_or(content))?;
    let Some(item) = document.get("model_catalog_json") else {
        return Ok(None);
    };
    let binding = item
        .as_str()
        .and_then(|value| resolve_catalog_binding(value, target));
    // Follow the file as well as its directory here. A preserved user symlink
    // must keep its target. Failed resolution supplies no proof that unlink is safe.
    Ok(Some(match binding {
        Some(binding) => compare_canonical_paths(&binding, target),
        None => CatalogPathMatch::Unresolved,
    }))
}

fn catalog_assignment(
    content: &str,
    target: &Path,
) -> Result<Option<(bool, Range<usize>)>, String> {
    let document = parse_config(content)?;
    let Some(item) = document.get("model_catalog_json") else {
        return Ok(None);
    };
    let value = item
        .as_str()
        .ok_or("model_catalog_json must be a string in config.toml")?;
    let span = item
        .span()
        .ok_or("missing model_catalog_json source span")?;
    Ok(Some((owns_catalog_binding(value, target), span)))
}

pub(super) fn set_root_catalog_path(mut content: String, target: &Path) -> Result<String, String> {
    let value = toml_escape_basic_string(CATALOG_FILENAME);
    match catalog_assignment(&content, target)? {
        Some((true, span)) => content.replace_range(span, &value),
        Some((false, _)) => return Err(
            "ocx-child-conflict:child_external_provider_conflict: user-owned model_catalog_json already exists in config.toml"
                .to_owned(),
        ),
        None => content = insert_root_lines(&content, &[format!("model_catalog_json = {value}")]),
    }
    Ok(content)
}

pub(super) fn strip_owned_catalog_path(
    mut content: String,
    target: &Path,
) -> Result<String, String> {
    if let Some((true, span)) = catalog_assignment(&content, target)? {
        let start = content[..span.start].rfind('\n').map_or(0, |i| i + 1);
        let end = content[span.end..]
            .find('\n')
            .map_or(content.len(), |i| span.end + i + 1);
        content.replace_range(start..end, "");
    }
    Ok(content)
}
