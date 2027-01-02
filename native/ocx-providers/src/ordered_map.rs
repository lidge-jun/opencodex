//! Insertion-ordered string map and `ocx_wire::JsonValue` extraction helpers.

use ocx_wire::{JsString, JsonObject, JsonValue};

/// Insertion-ordered string-keyed map preserving JavaScript property enumeration order.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrderedMap<V> {
    entries: Vec<(String, V)>,
}

impl<V> Default for OrderedMap<V> {
    fn default() -> Self {
        Self {
            entries: Vec::new(),
        }
    }
}

impl<V> OrderedMap<V> {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn contains_key(&self, key: &str) -> bool {
        self.entries.iter().any(|(k, _)| k == key)
    }

    pub fn get(&self, key: &str) -> Option<&V> {
        self.entries.iter().find(|(k, _)| k == key).map(|(_, v)| v)
    }

    pub fn get_mut(&mut self, key: &str) -> Option<&mut V> {
        self.entries
            .iter_mut()
            .find(|(k, _)| k == key)
            .map(|(_, v)| v)
    }

    pub fn get_case_insensitive(&self, key: &str) -> Option<(&str, &V)> {
        self.entries
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(key) || k.to_lowercase() == key.to_lowercase())
            .map(|(k, v)| (k.as_str(), v))
    }

    pub fn insert(&mut self, key: impl Into<String>, value: V) -> Option<V> {
        let key = key.into();
        if let Some((_, existing)) = self.entries.iter_mut().find(|(k, _)| *k == key) {
            return Some(std::mem::replace(existing, value));
        }
        self.entries.push((key, value));
        None
    }

    pub fn remove(&mut self, key: &str) -> Option<V> {
        let pos = self.entries.iter().position(|(k, _)| k == key)?;
        Some(self.entries.remove(pos).1)
    }

    pub fn retain<F>(&mut self, mut predicate: F)
    where
        F: FnMut(&str, &V) -> bool,
    {
        self.entries.retain(|(k, v)| predicate(k, v));
    }

    pub fn iter(&self) -> impl Iterator<Item = (&str, &V)> {
        self.entries.iter().map(|(k, v)| (k.as_str(), v))
    }

    pub fn keys(&self) -> impl Iterator<Item = &str> {
        self.entries.iter().map(|(k, _)| k.as_str())
    }

    pub fn into_entries(self) -> Vec<(String, V)> {
        self.entries
    }
}

impl<V> From<Vec<(String, V)>> for OrderedMap<V> {
    fn from(items: Vec<(String, V)>) -> Self {
        let mut map = Self::new();
        for (k, v) in items {
            map.insert(k, v);
        }
        map
    }
}

pub fn obj_str<'a>(obj: &'a JsonObject, key: &str) -> Option<&'a str> {
    obj.get(key)?.as_str()
}

pub fn obj_bool(obj: &JsonObject, key: &str) -> Option<bool> {
    obj.get(key)?.as_bool()
}

pub fn obj_f64(obj: &JsonObject, key: &str) -> Option<f64> {
    obj.get(key)?.as_f64()
}

pub fn obj_u64(obj: &JsonObject, key: &str) -> Option<u64> {
    let n = obj.get(key)?.as_f64()?;
    if n.is_finite() && n >= 0.0 && n.fract() == 0.0 && n <= 9_007_199_254_740_991.0 {
        Some(n as u64)
    } else {
        None
    }
}

pub fn obj_string_vec(obj: &JsonObject, key: &str) -> Option<Vec<String>> {
    let arr = obj.get(key)?.as_array()?;
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        out.push(item.as_str()?.to_owned());
    }
    Some(out)
}

pub fn obj_string_map(obj: &JsonObject, key: &str) -> Option<OrderedMap<String>> {
    let map_obj = obj.get(key)?.as_object()?;
    let mut out = OrderedMap::new();
    for (k, v) in map_obj.iter() {
        out.insert(k.to_string_lossy().into_owned(), v.as_str()?.to_owned());
    }
    Some(out)
}

pub fn obj_bool_map(obj: &JsonObject, key: &str) -> Option<OrderedMap<bool>> {
    let map_obj = obj.get(key)?.as_object()?;
    let mut out = OrderedMap::new();
    for (k, v) in map_obj.iter() {
        out.insert(k.to_string_lossy().into_owned(), v.as_bool()?);
    }
    Some(out)
}

pub fn obj_f64_map(obj: &JsonObject, key: &str) -> Option<OrderedMap<f64>> {
    let map_obj = obj.get(key)?.as_object()?;
    let mut out = OrderedMap::new();
    for (k, v) in map_obj.iter() {
        out.insert(k.to_string_lossy().into_owned(), v.as_f64()?);
    }
    Some(out)
}

pub fn obj_string_vec_map(obj: &JsonObject, key: &str) -> Option<OrderedMap<Vec<String>>> {
    let map_obj = obj.get(key)?.as_object()?;
    let mut out = OrderedMap::new();
    for (k, v) in map_obj.iter() {
        let arr = v.as_array()?;
        let mut items = Vec::with_capacity(arr.len());
        for item in arr {
            items.push(item.as_str()?.to_owned());
        }
        out.insert(k.to_string_lossy().into_owned(), items);
    }
    Some(out)
}

pub fn obj_nested_string_map(
    obj: &JsonObject,
    key: &str,
) -> Option<OrderedMap<OrderedMap<String>>> {
    let map_obj = obj.get(key)?.as_object()?;
    let mut out = OrderedMap::new();
    for (k, v) in map_obj.iter() {
        let inner_obj = v.as_object()?;
        let mut inner = OrderedMap::new();
        for (ik, iv) in inner_obj.iter() {
            inner.insert(ik.to_string_lossy().into_owned(), iv.as_str()?.to_owned());
        }
        out.insert(k.to_string_lossy().into_owned(), inner);
    }
    Some(out)
}

pub fn string_vec_to_json(values: &[String]) -> JsonValue {
    JsonValue::Array(
        values
            .iter()
            .map(|s| JsonValue::String(JsString::from(s.as_str())))
            .collect(),
    )
}

pub fn string_map_to_json(map: &OrderedMap<String>) -> JsonValue {
    let mut obj = JsonObject::new();
    for (k, v) in map.iter() {
        obj.set(k, JsonValue::from(v.as_str()));
    }
    JsonValue::Object(obj)
}

pub fn bool_map_to_json(map: &OrderedMap<bool>) -> JsonValue {
    let mut obj = JsonObject::new();
    for (k, &v) in map.iter() {
        obj.set(k, JsonValue::Bool(v));
    }
    JsonValue::Object(obj)
}

pub fn f64_map_to_json(map: &OrderedMap<f64>) -> JsonValue {
    let mut obj = JsonObject::new();
    for (k, &v) in map.iter() {
        obj.set(k, JsonValue::Number(v));
    }
    JsonValue::Object(obj)
}

pub fn string_vec_map_to_json(map: &OrderedMap<Vec<String>>) -> JsonValue {
    let mut obj = JsonObject::new();
    for (k, v) in map.iter() {
        obj.set(k, string_vec_to_json(v));
    }
    JsonValue::Object(obj)
}

pub fn nested_string_map_to_json(map: &OrderedMap<OrderedMap<String>>) -> JsonValue {
    let mut obj = JsonObject::new();
    for (k, v) in map.iter() {
        obj.set(k, string_map_to_json(v));
    }
    JsonValue::Object(obj)
}
