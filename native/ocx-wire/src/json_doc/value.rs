use std::borrow::Cow;
use std::collections::{BTreeMap, HashMap};

use crate::json_doc::js_string::{self, JsString};
use crate::json_doc::serializer;

const OBJECT_INDEX_THRESHOLD: usize = 16;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum JsonObjectEditError {
    MissingKey,
    KeyAlreadyExists,
    IndexOutOfBounds { index: usize, len: usize },
    ArrayIndexOrderFixed,
}

/// Order-preserving JSON object following ECMAScript `OrdinaryOwnPropertyKeys`:
/// canonical array-index keys (`0..=4294967294`) in ascending numeric order first,
/// followed by all other string keys in insertion order.
#[derive(Debug, Default)]
pub struct JsonObject {
    pub(crate) indices: BTreeMap<u32, JsonValue>,
    pub(crate) entries: Vec<(JsString, JsonValue)>,
    string_index: Option<HashMap<JsString, usize>>,
}

impl JsonObject {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn len(&self) -> usize {
        self.indices.len() + self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.indices.is_empty() && self.entries.is_empty()
    }

    pub fn contains_key(&self, key: &str) -> bool {
        self.get(key).is_some()
    }

    pub fn contains_js_key(&self, key: &JsString) -> bool {
        self.get_key(key).is_some()
    }

    pub fn string_entry_len(&self) -> usize {
        self.entries.len()
    }

    pub fn get(&self, key: &str) -> Option<&JsonValue> {
        if let Some(idx) = js_string::parse_array_index(key) {
            return self.indices.get(&idx);
        }
        let pos = self.find_str_entry(key)?;
        Some(&self.entries[pos].1)
    }

    pub fn get_key(&self, key: &JsString) -> Option<&JsonValue> {
        if let Some(idx) = key.array_index() {
            return self.indices.get(&idx);
        }
        let pos = self.find_js_entry(key)?;
        Some(&self.entries[pos].1)
    }

    pub fn get_mut(&mut self, key: &str) -> Option<&mut JsonValue> {
        if let Some(idx) = js_string::parse_array_index(key) {
            return self.indices.get_mut(&idx);
        }
        let pos = self.find_str_entry(key)?;
        Some(&mut self.entries[pos].1)
    }

    pub fn get_key_mut(&mut self, key: &JsString) -> Option<&mut JsonValue> {
        if let Some(idx) = key.array_index() {
            return self.indices.get_mut(&idx);
        }
        let pos = self.find_js_entry(key)?;
        Some(&mut self.entries[pos].1)
    }

    pub fn set(&mut self, key: impl Into<JsString>, value: JsonValue) -> Option<JsonValue> {
        let key = key.into();
        if let Some(idx) = key.array_index() {
            return self.indices.insert(idx, value);
        }
        if let Some(pos) = self.find_js_entry(&key) {
            return Some(std::mem::replace(&mut self.entries[pos].1, value));
        }
        let pos = self.entries.len();
        if let Some(map) = &mut self.string_index {
            map.insert(key.clone(), pos);
        }
        self.entries.push((key, value));
        if self.string_index.is_none() && self.entries.len() >= OBJECT_INDEX_THRESHOLD {
            self.rebuild_string_index();
        }
        None
    }

    pub fn remove(&mut self, key: &str) -> Option<JsonValue> {
        if let Some(idx) = js_string::parse_array_index(key) {
            return self.indices.remove(&idx);
        }
        let pos = self.find_str_entry(key)?;
        Some(self.remove_entry_at(pos))
    }

    pub fn remove_key(&mut self, key: &JsString) -> Option<JsonValue> {
        if let Some(idx) = key.array_index() {
            return self.indices.remove(&idx);
        }
        let pos = self.find_js_entry(key)?;
        Some(self.remove_entry_at(pos))
    }

    pub(crate) fn insert_string_entry_at(
        &mut self,
        index: usize,
        key: JsString,
        value: JsonValue,
    ) -> Result<(), JsonObjectEditError> {
        if key.array_index().is_some() {
            return Err(JsonObjectEditError::ArrayIndexOrderFixed);
        }
        if self.find_js_entry(&key).is_some() {
            return Err(JsonObjectEditError::KeyAlreadyExists);
        }
        let len = self.entries.len();
        if index > len {
            return Err(JsonObjectEditError::IndexOutOfBounds { index, len });
        }
        self.entries.insert(index, (key, value));
        if let Some(map) = &mut self.string_index {
            for (pos, (k, _)) in self.entries.iter().enumerate().skip(index) {
                map.insert(k.clone(), pos);
            }
        } else if self.entries.len() >= OBJECT_INDEX_THRESHOLD {
            self.rebuild_string_index();
        }
        Ok(())
    }

    pub(crate) fn rename_string_key_keeping_place(
        &mut self,
        from: &JsString,
        to: JsString,
    ) -> Result<bool, JsonObjectEditError> {
        if from == &to {
            return if self.contains_js_key(from) {
                Ok(false)
            } else {
                Err(JsonObjectEditError::MissingKey)
            };
        }
        if from.array_index().is_some() {
            return if self.contains_js_key(from) {
                Err(JsonObjectEditError::ArrayIndexOrderFixed)
            } else {
                Err(JsonObjectEditError::MissingKey)
            };
        }
        let Some(pos) = self.find_js_entry(from) else {
            return Err(JsonObjectEditError::MissingKey);
        };
        if to.array_index().is_some() {
            return Err(JsonObjectEditError::ArrayIndexOrderFixed);
        }
        if self.find_js_entry(&to).is_some() {
            return Err(JsonObjectEditError::KeyAlreadyExists);
        }
        let old_key = std::mem::replace(&mut self.entries[pos].0, to.clone());
        if let Some(map) = &mut self.string_index {
            map.remove(&old_key);
            map.insert(to, pos);
        }
        Ok(true)
    }

    pub(crate) fn move_string_key_to_end(
        &mut self,
        key: &JsString,
    ) -> Result<bool, JsonObjectEditError> {
        if key.array_index().is_some() {
            return if self.contains_js_key(key) {
                Err(JsonObjectEditError::ArrayIndexOrderFixed)
            } else {
                Err(JsonObjectEditError::MissingKey)
            };
        }
        let Some(pos) = self.find_js_entry(key) else {
            return Err(JsonObjectEditError::MissingKey);
        };
        if pos + 1 == self.entries.len() {
            return Ok(false);
        }
        self.entries[pos..].rotate_left(1);
        if let Some(map) = &mut self.string_index {
            for (i, (k, _)) in self.entries.iter().enumerate().skip(pos) {
                map.insert(k.clone(), i);
            }
        }
        Ok(true)
    }

    pub fn keys(&self) -> Vec<JsString> {
        let mut out = Vec::with_capacity(self.len());
        let mut buf = itoa::Buffer::new();
        for &idx in self.indices.keys() {
            out.push(JsString::from_utf8(buf.format(idx).to_owned()));
        }
        for (key, _) in &self.entries {
            out.push(key.clone());
        }
        out
    }

    pub fn iter(&self) -> impl Iterator<Item = (Cow<'_, JsString>, &JsonValue)> {
        let index_iter = self.indices.iter().map(|(&idx, value)| {
            let mut buf = itoa::Buffer::new();
            (
                Cow::Owned(JsString::from_utf8(buf.format(idx).to_owned())),
                value,
            )
        });
        let entry_iter = self
            .entries
            .iter()
            .map(|(key, value)| (Cow::Borrowed(key), value));
        index_iter.chain(entry_iter)
    }

    pub fn patch_merge(&mut self, patch: &JsonObject) {
        patch_merge_object(self, patch);
    }

    fn find_str_entry(&self, key: &str) -> Option<usize> {
        if let Some(map) = &self.string_index {
            return map.get(&JsString::from_utf8(key.to_owned())).copied();
        }
        self.entries.iter().position(|(k, _)| k == key)
    }

    fn find_js_entry(&self, key: &JsString) -> Option<usize> {
        if let Some(map) = &self.string_index {
            return map.get(key).copied();
        }
        self.entries.iter().position(|(k, _)| k == key)
    }

    fn remove_entry_at(&mut self, pos: usize) -> JsonValue {
        let (removed_key, removed_val) = self.entries.remove(pos);
        if let Some(map) = &mut self.string_index {
            map.remove(&removed_key);
            if self.entries.len() < OBJECT_INDEX_THRESHOLD {
                self.string_index = None;
            } else {
                for (i, (k, _)) in self.entries.iter().enumerate().skip(pos) {
                    map.insert(k.clone(), i);
                }
            }
        }
        removed_val
    }

    fn rebuild_string_index(&mut self) {
        let mut map = HashMap::with_capacity(self.entries.len());
        for (pos, (k, _)) in self.entries.iter().enumerate() {
            map.insert(k.clone(), pos);
        }
        self.string_index = Some(map);
    }
}

#[derive(Debug)]
pub enum JsonValue {
    Null,
    Bool(bool),
    Number(f64),
    String(JsString),
    Array(Vec<JsonValue>),
    Object(JsonObject),
}

impl JsonValue {
    pub fn is_null(&self) -> bool {
        matches!(self, Self::Null)
    }

    pub fn is_object(&self) -> bool {
        matches!(self, Self::Object(_))
    }

    pub fn as_bool(&self) -> Option<bool> {
        match self {
            Self::Bool(b) => Some(*b),
            _ => None,
        }
    }

    pub fn as_f64(&self) -> Option<f64> {
        match self {
            Self::Number(n) => Some(*n),
            _ => None,
        }
    }

    pub fn as_js_str(&self) -> Option<&JsString> {
        match self {
            Self::String(s) => Some(s),
            _ => None,
        }
    }

    pub fn as_str(&self) -> Option<&str> {
        self.as_js_str().and_then(JsString::as_str)
    }

    pub fn as_array(&self) -> Option<&[JsonValue]> {
        match self {
            Self::Array(items) => Some(items.as_slice()),
            _ => None,
        }
    }

    pub fn as_array_mut(&mut self) -> Option<&mut Vec<JsonValue>> {
        match self {
            Self::Array(items) => Some(items),
            _ => None,
        }
    }

    pub fn as_object(&self) -> Option<&JsonObject> {
        match self {
            Self::Object(obj) => Some(obj),
            _ => None,
        }
    }

    pub fn as_object_mut(&mut self) -> Option<&mut JsonObject> {
        match self {
            Self::Object(obj) => Some(obj),
            _ => None,
        }
    }

    pub fn to_json_string(&self) -> String {
        serializer::serialize_compact(self)
    }

    pub fn to_json_string_pretty(&self, indent: &str) -> String {
        serializer::serialize_pretty(self, indent)
    }

    /// Iterative ECMAScript `SameValue` (`Object.is`) structural comparison:
    /// treats `NaN` as equal to `NaN` and distinguishes `-0.0` from `+0.0`.
    pub(crate) fn same_value(&self, other: &Self) -> bool {
        let mut stack = vec![(self, other)];
        while let Some((left, right)) = stack.pop() {
            match (left, right) {
                (Self::Null, Self::Null) => {}
                (Self::Bool(a), Self::Bool(b)) if a == b => {}
                (Self::Number(a), Self::Number(b))
                    if (a.is_nan() && b.is_nan()) || a.to_bits() == b.to_bits() => {}
                (Self::String(a), Self::String(b)) if a == b => {}
                (Self::Array(a), Self::Array(b)) if a.len() == b.len() => {
                    for pair in a.iter().zip(b.iter()) {
                        stack.push(pair);
                    }
                }
                (Self::Object(a), Self::Object(b))
                    if a.indices.len() == b.indices.len() && a.entries.len() == b.entries.len() =>
                {
                    for ((ak, av), (bk, bv)) in a.indices.iter().zip(b.indices.iter()) {
                        if ak != bk {
                            return false;
                        }
                        stack.push((av, bv));
                    }
                    for ((ak, av), (bk, bv)) in a.entries.iter().zip(b.entries.iter()) {
                        if ak != bk {
                            return false;
                        }
                        stack.push((av, bv));
                    }
                }
                _ => return false,
            }
        }
        true
    }

    fn take_children_into(&mut self, stack: &mut Vec<JsonValue>) {
        match self {
            Self::Array(items) => {
                stack.append(items);
            }
            Self::Object(obj) => {
                let indices = std::mem::take(&mut obj.indices);
                stack.extend(indices.into_values());
                let entries = std::mem::take(&mut obj.entries);
                stack.extend(entries.into_iter().map(|(_, v)| v));
                obj.string_index = None;
            }
            Self::Null | Self::Bool(_) | Self::Number(_) | Self::String(_) => {}
        }
    }
}

impl From<bool> for JsonValue {
    fn from(value: bool) -> Self {
        Self::Bool(value)
    }
}

impl From<f64> for JsonValue {
    fn from(value: f64) -> Self {
        Self::Number(value)
    }
}

impl From<i64> for JsonValue {
    fn from(value: i64) -> Self {
        Self::Number(value as f64)
    }
}

impl From<u64> for JsonValue {
    fn from(value: u64) -> Self {
        Self::Number(value as f64)
    }
}

impl From<&str> for JsonValue {
    fn from(value: &str) -> Self {
        Self::String(JsString::from(value))
    }
}

impl From<String> for JsonValue {
    fn from(value: String) -> Self {
        Self::String(JsString::from(value))
    }
}

impl From<JsString> for JsonValue {
    fn from(value: JsString) -> Self {
        Self::String(value)
    }
}

impl From<Vec<JsonValue>> for JsonValue {
    fn from(value: Vec<JsonValue>) -> Self {
        Self::Array(value)
    }
}

impl From<JsonObject> for JsonValue {
    fn from(value: JsonObject) -> Self {
        Self::Object(value)
    }
}

// Iterative Drop prevents call-stack overflow when dropping deeply nested trees.
impl Drop for JsonValue {
    fn drop(&mut self) {
        let mut stack = Vec::new();
        self.take_children_into(&mut stack);
        while let Some(mut child) = stack.pop() {
            child.take_children_into(&mut stack);
        }
    }
}

// Iterative PartialEq prevents call-stack overflow when comparing deeply nested trees.
impl PartialEq for JsonValue {
    fn eq(&self, other: &Self) -> bool {
        let mut stack = vec![(self, other)];
        while let Some((left, right)) = stack.pop() {
            match (left, right) {
                (Self::Null, Self::Null) => {}
                (Self::Bool(a), Self::Bool(b)) if a == b => {}
                (Self::Number(a), Self::Number(b)) if a == b => {}
                (Self::String(a), Self::String(b)) if a == b => {}
                (Self::Array(a), Self::Array(b)) if a.len() == b.len() => {
                    for pair in a.iter().zip(b.iter()) {
                        stack.push(pair);
                    }
                }
                (Self::Object(a), Self::Object(b))
                    if a.indices.len() == b.indices.len() && a.entries.len() == b.entries.len() =>
                {
                    for ((ak, av), (bk, bv)) in a.indices.iter().zip(b.indices.iter()) {
                        if ak != bk {
                            return false;
                        }
                        stack.push((av, bv));
                    }
                    for ((ak, av), (bk, bv)) in a.entries.iter().zip(b.entries.iter()) {
                        if ak != bk {
                            return false;
                        }
                        stack.push((av, bv));
                    }
                }
                _ => return false,
            }
        }
        true
    }
}

impl PartialEq for JsonObject {
    fn eq(&self, other: &Self) -> bool {
        if self.indices.len() != other.indices.len() || self.entries.len() != other.entries.len() {
            return false;
        }
        self.indices
            .iter()
            .zip(other.indices.iter())
            .all(|((ak, av), (bk, bv))| ak == bk && av == bv)
            && self
                .entries
                .iter()
                .zip(other.entries.iter())
                .all(|((ak, av), (bk, bv))| ak == bk && av == bv)
    }
}

// Iterative Clone prevents call-stack overflow when cloning deeply nested trees.
impl Clone for JsonValue {
    fn clone(&self) -> Self {
        enum CloneContainer {
            Array(Vec<JsonValue>),
            Object(JsonObject),
        }
        enum CloneTask<'a> {
            Value(&'a JsonValue),
            PushArrayItem,
            FinishArray,
            FinishObject,
            FinishObjectIndex(u32),
            FinishObjectEntry(JsString),
        }

        let mut containers: Vec<CloneContainer> = Vec::new();
        let mut values: Vec<JsonValue> = Vec::new();
        let mut tasks = vec![CloneTask::Value(self)];

        while let Some(task) = tasks.pop() {
            match task {
                CloneTask::Value(node) => match node {
                    Self::Null => values.push(Self::Null),
                    Self::Bool(b) => values.push(Self::Bool(*b)),
                    Self::Number(n) => values.push(Self::Number(*n)),
                    Self::String(s) => values.push(Self::String(s.clone())),
                    Self::Array(items) => {
                        containers.push(CloneContainer::Array(Vec::with_capacity(items.len())));
                        tasks.push(CloneTask::FinishArray);
                        for item in items.iter().rev() {
                            tasks.push(CloneTask::PushArrayItem);
                            tasks.push(CloneTask::Value(item));
                        }
                    }
                    Self::Object(obj) => {
                        containers.push(CloneContainer::Object(JsonObject::new()));
                        tasks.push(CloneTask::FinishObject);
                        for (k, v) in obj.entries.iter().rev() {
                            tasks.push(CloneTask::FinishObjectEntry(k.clone()));
                            tasks.push(CloneTask::Value(v));
                        }
                        for (&idx, v) in obj.indices.iter().rev() {
                            tasks.push(CloneTask::FinishObjectIndex(idx));
                            tasks.push(CloneTask::Value(v));
                        }
                    }
                },
                CloneTask::PushArrayItem => {
                    if let Some(val) = values.pop()
                        && let Some(CloneContainer::Array(items)) = containers.last_mut()
                    {
                        items.push(val);
                    }
                }
                CloneTask::FinishArray => {
                    if let Some(CloneContainer::Array(items)) = containers.pop() {
                        values.push(Self::Array(items));
                    }
                }
                CloneTask::FinishObject => {
                    if let Some(CloneContainer::Object(obj)) = containers.pop() {
                        values.push(Self::Object(obj));
                    }
                }
                CloneTask::FinishObjectIndex(idx) => {
                    if let Some(val) = values.pop()
                        && let Some(CloneContainer::Object(obj)) = containers.last_mut()
                    {
                        obj.indices.insert(idx, val);
                    }
                }
                CloneTask::FinishObjectEntry(key) => {
                    if let Some(val) = values.pop()
                        && let Some(CloneContainer::Object(obj)) = containers.last_mut()
                    {
                        obj.set(key, val);
                    }
                }
            }
        }

        values.pop().unwrap_or(Self::Null)
    }
}

impl Clone for JsonObject {
    fn clone(&self) -> Self {
        let mut cloned = JsonObject::new();
        for (&idx, v) in &self.indices {
            cloned.indices.insert(idx, v.clone());
        }
        for (k, v) in &self.entries {
            cloned.set(k.clone(), v.clone());
        }
        cloned
    }
}

enum MergeOp<'a> {
    FinishChild { key: JsString },
    ApplyEntry { key: JsString, patch: &'a JsonValue },
}

pub(crate) fn patch_merge_object(target: &mut JsonObject, patch: &JsonObject) {
    let mut obj_stack = vec![std::mem::take(target)];
    let mut ops: Vec<MergeOp<'_>> = Vec::new();
    push_patch_entries(patch, &mut ops);

    while let Some(op) = ops.pop() {
        match op {
            MergeOp::FinishChild { key } => {
                if let Some(child) = obj_stack.pop()
                    && let Some(parent) = obj_stack.last_mut()
                {
                    parent.set(key, JsonValue::Object(child));
                }
            }
            MergeOp::ApplyEntry { key, patch } => match patch {
                JsonValue::Null => {
                    if let Some(parent) = obj_stack.last_mut() {
                        parent.remove_key(&key);
                    }
                }
                JsonValue::Object(patch_child) => {
                    let child_obj = obj_stack
                        .last_mut()
                        .and_then(|parent| parent.get_key_mut(&key))
                        .and_then(|existing| match existing {
                            JsonValue::Object(obj) => Some(std::mem::take(obj)),
                            _ => None,
                        })
                        .unwrap_or_default();
                    obj_stack.push(child_obj);
                    ops.push(MergeOp::FinishChild { key });
                    push_patch_entries(patch_child, &mut ops);
                }
                other => {
                    if let Some(parent) = obj_stack.last_mut() {
                        parent.set(key, other.clone());
                    }
                }
            },
        }
    }

    if let Some(merged) = obj_stack.pop() {
        *target = merged;
    }
}

fn push_patch_entries<'a>(patch: &'a JsonObject, ops: &mut Vec<MergeOp<'a>>) {
    for (k, v) in patch.entries.iter().rev() {
        ops.push(MergeOp::ApplyEntry {
            key: k.clone(),
            patch: v,
        });
    }
    let mut buf = itoa::Buffer::new();
    for (&idx, v) in patch.indices.iter().rev() {
        ops.push(MergeOp::ApplyEntry {
            key: JsString::from_utf8(buf.format(idx).to_owned()),
            patch: v,
        });
    }
}
