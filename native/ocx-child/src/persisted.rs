//! Unknown fields of the records ocx-child keeps on disk.
//!
//! A newer ocx-child may add a field to state.json or to the journal. The build that replaces it
//! after a downgrade must still read the record, and must write that field back so a later upgrade
//! finds it. Each persisted struct therefore flattens an [`UnknownFields`].
//!
//! This build never puts anything in one itself: it writes the v1 fields only, because v2.100.38
//! and older refuse a record with any other key. A build that needs more than v1 writes a separate
//! file and keeps the v1 record until that file is committed.
//!
//! An unknown field lives exactly as long as the record that holds it, also when this build
//! rewrites the fields around it. Command-line input and what the Home sends stay strict.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

#[derive(Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct UnknownFields(Map<String, Value>);

impl UnknownFields {
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    pub fn get(&self, name: &str) -> Option<&Value> {
        self.0.get(name)
    }
}

/// Counts the fields only: a later build may keep a secret in one.
impl std::fmt::Debug for UnknownFields {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "UnknownFields({})", self.0.len())
    }
}

/// The keys this build knows in a nested document, with the shape of each nested object.
pub(crate) struct Shape(pub(crate) &'static [(&'static str, Option<&'static Shape>)]);

/// Move every key `shape` does not name out of `value`, keeping its position in the document.
pub(crate) fn take_unknown(value: &mut Value, shape: &Shape) -> UnknownFields {
    let mut unknown = Map::new();
    let Some(object) = value.as_object_mut() else {
        return UnknownFields::default();
    };
    for (key, mut child) in std::mem::take(object) {
        match shape.0.iter().find(|(name, _)| *name == key) {
            None => {
                unknown.insert(key, child);
            }
            Some((_, nested)) => {
                if let Some(nested) = nested {
                    let inner = take_unknown(&mut child, nested);
                    if !inner.is_empty() {
                        unknown.insert(key.clone(), Value::Object(inner.0));
                    }
                }
                object.insert(key, child);
            }
        }
    }
    UnknownFields(unknown)
}

/// Put back what [`take_unknown`] moved out. A key the document now has always wins, and a nested
/// object that is gone takes its unknown fields with it.
pub(crate) fn put_unknown(value: &mut Value, unknown: &UnknownFields, shape: &Shape) {
    fn merge(object: &mut Map<String, Value>, unknown: &Map<String, Value>, shape: &Shape) {
        for (key, kept) in unknown {
            match shape.0.iter().find(|(name, _)| name == key) {
                None => {
                    object.entry(key.clone()).or_insert_with(|| kept.clone());
                }
                Some((_, Some(nested))) => {
                    if let (Some(Value::Object(child)), Value::Object(kept)) =
                        (object.get_mut(key), kept)
                    {
                        merge(child, kept, nested);
                    }
                }
                Some((_, None)) => {}
            }
        }
    }
    if let Some(object) = value.as_object_mut() {
        merge(object, &unknown.0, shape);
    }
}
