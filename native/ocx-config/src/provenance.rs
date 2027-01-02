use std::collections::BTreeSet;

use ocx_wire::{JsonDoc, JsonObject, JsonValue};

pub const CONFIG_REBASE_PROVENANCE_KEY: &str = "configRebaseProvenance";

/// Mirrors `src/config/rebase-provenance.ts` top-level deletion intent tracking.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ConfigProvenance {
    deleted_top_level_keys: BTreeSet<String>,
    preserve_unknown_version: bool,
}

impl ConfigProvenance {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn from_doc(doc: &JsonDoc) -> Self {
        let Some(root) = doc.root().as_object() else {
            return Self::default();
        };
        let Some(raw) = root.get(CONFIG_REBASE_PROVENANCE_KEY) else {
            return Self::default();
        };
        let Some(obj) = raw.as_object() else {
            return Self {
                deleted_top_level_keys: BTreeSet::new(),
                preserve_unknown_version: true,
            };
        };
        let is_v1 = obj
            .get("version")
            .and_then(JsonValue::as_f64)
            .is_some_and(|v| v == 1.0);
        let Some(keys_arr) = obj.get("deletedTopLevelKeys").and_then(JsonValue::as_array) else {
            return Self {
                deleted_top_level_keys: BTreeSet::new(),
                preserve_unknown_version: true,
            };
        };
        if !is_v1 {
            return Self {
                deleted_top_level_keys: BTreeSet::new(),
                preserve_unknown_version: true,
            };
        }

        let mut deleted = BTreeSet::new();
        for item in keys_arr {
            let Some(key) = item.as_str() else {
                return Self {
                    deleted_top_level_keys: BTreeSet::new(),
                    preserve_unknown_version: true,
                };
            };
            if key == CONFIG_REBASE_PROVENANCE_KEY {
                return Self {
                    deleted_top_level_keys: BTreeSet::new(),
                    preserve_unknown_version: true,
                };
            }
            if !root.contains_key(key) {
                deleted.insert(key.to_owned());
            }
        }

        Self {
            deleted_top_level_keys: deleted,
            preserve_unknown_version: false,
        }
    }

    pub fn deleted_top_level_keys(&self) -> &BTreeSet<String> {
        &self.deleted_top_level_keys
    }

    pub fn preserves_unknown_version(&self) -> bool {
        self.preserve_unknown_version
    }

    pub fn mark_deleted(&mut self, key: impl Into<String>) {
        let key = key.into();
        if key != CONFIG_REBASE_PROVENANCE_KEY {
            self.deleted_top_level_keys.insert(key);
        }
    }

    pub fn clear_deleted(&mut self, key: &str) {
        self.deleted_top_level_keys.remove(key);
    }

    pub fn record_patch_intent(&mut self, patch: &JsonDoc) {
        if self.preserve_unknown_version {
            return;
        }
        let Some(patch_obj) = patch.root().as_object() else {
            return;
        };
        for (key, value) in patch_obj.iter() {
            let Some(key_str) = key.as_str() else {
                continue;
            };
            if key_str == CONFIG_REBASE_PROVENANCE_KEY {
                continue;
            }
            if value.is_null() {
                self.deleted_top_level_keys.insert(key_str.to_owned());
            } else {
                self.deleted_top_level_keys.remove(key_str);
            }
        }
    }

    /// Projects version-1 `configRebaseProvenance` onto `doc`, preserving unknown future versions verbatim.
    pub fn apply_to_doc(&self, doc: &mut JsonDoc) {
        if self.preserve_unknown_version {
            return;
        }
        let Some(root) = doc.root_mut().as_object_mut() else {
            return;
        };
        let active: Vec<String> = self
            .deleted_top_level_keys
            .iter()
            .filter(|key| !root.contains_key(key.as_str()))
            .cloned()
            .collect();
        if active.is_empty() {
            root.remove(CONFIG_REBASE_PROVENANCE_KEY);
            return;
        }
        let mut prov = JsonObject::new();
        prov.set("version", JsonValue::from(1u64));
        prov.set(
            "deletedTopLevelKeys",
            JsonValue::Array(active.into_iter().map(JsonValue::from).collect()),
        );
        root.set(CONFIG_REBASE_PROVENANCE_KEY, JsonValue::Object(prov));
    }
}
