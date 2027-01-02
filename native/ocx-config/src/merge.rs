use std::fmt;

use ocx_wire::{JsonDoc, JsonError};

use crate::document::{NewerConfigVersion, check_newer_version};

#[derive(Debug)]
pub enum MergeError {
    InvalidPatchJson(JsonError),
    TargetNotAnObject,
    PatchNotAnObject,
    NewerVersion(NewerConfigVersion),
}

impl fmt::Display for MergeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidPatchJson(err) => write!(f, "invalid merge patch JSON: {err}"),
            Self::TargetNotAnObject => write!(f, "config target document must be a JSON object"),
            Self::PatchNotAnObject => write!(f, "config merge patch must be a JSON object"),
            Self::NewerVersion(newer) => write!(f, "{}", newer.message("config.json")),
        }
    }
}

impl std::error::Error for MergeError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::InvalidPatchJson(err) => Some(err),
            Self::TargetNotAnObject | Self::PatchNotAnObject | Self::NewerVersion(_) => None,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct MergeSummary {
    pub touched_top_level_keys: Vec<String>,
    pub deleted_top_level_keys: Vec<String>,
}

/// Applies a surgical RFC 7396 JSON Merge Patch onto `target` via `ocx_wire::JsonDoc`.
///
/// Absent keys remain untouched; explicit `null` deletes the targeted key; nested objects merge
/// recursively in-place while preserving sibling key order, unknown keys, and `${ENV_VAR}` literals.
pub fn apply_merge_patch(
    target: &mut JsonDoc,
    patch: &JsonDoc,
) -> Result<MergeSummary, MergeError> {
    if !target.root().is_object() {
        return Err(MergeError::TargetNotAnObject);
    }
    let Some(patch_obj) = patch.root().as_object() else {
        return Err(MergeError::PatchNotAnObject);
    };
    if let Some(newer) = check_newer_version(target) {
        return Err(MergeError::NewerVersion(newer));
    }

    let mut summary = MergeSummary::default();
    for (key, value) in patch_obj.iter() {
        if let Some(key_str) = key.as_str() {
            summary.touched_top_level_keys.push(key_str.to_owned());
            if value.is_null() {
                summary.deleted_top_level_keys.push(key_str.to_owned());
            }
        }
    }

    target.patch_merge_doc(patch);
    Ok(summary)
}

pub fn apply_merge_patch_str(
    target: &mut JsonDoc,
    patch_json: &str,
) -> Result<MergeSummary, MergeError> {
    let patch = JsonDoc::parse_str(patch_json).map_err(MergeError::InvalidPatchJson)?;
    apply_merge_patch(target, &patch)
}
