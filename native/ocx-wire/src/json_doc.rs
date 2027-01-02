mod js_number;
mod js_string;
mod parser;
mod serializer;
mod value;

use std::fmt;

pub use js_string::JsString;
pub(crate) use value::JsonObjectEditError;
pub use value::{JsonObject, JsonValue};

pub const DEFAULT_MAX_DEPTH: usize = 1024;
pub const DEFAULT_MAX_NODES: usize = 1_000_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ParseLimits {
    pub max_depth: usize,
    pub max_nodes: usize,
}

impl Default for ParseLimits {
    fn default() -> Self {
        Self {
            max_depth: DEFAULT_MAX_DEPTH,
            max_nodes: DEFAULT_MAX_NODES,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum JsonError {
    InvalidUtf8 { offset: usize },
    UnexpectedEof { offset: usize },
    UnexpectedToken { offset: usize },
    TrailingCharacters { offset: usize },
    UnterminatedString { offset: usize },
    ControlCharInString { offset: usize },
    InvalidEscape { offset: usize },
    InvalidNumber { offset: usize },
    ExpectedKey { offset: usize },
    ExpectedColon { offset: usize },
    DepthLimitExceeded { max_depth: usize, offset: usize },
    NodeLimitExceeded { max_nodes: usize, offset: usize },
    NotAnObject,
    EmptyPath,
}

impl fmt::Display for JsonError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidUtf8 { offset } => write!(f, "invalid UTF-8 at byte {offset}"),
            Self::UnexpectedEof { offset } => write!(f, "unexpected end of JSON at byte {offset}"),
            Self::UnexpectedToken { offset } => write!(f, "unexpected JSON token at byte {offset}"),
            Self::TrailingCharacters { offset } => {
                write!(f, "trailing characters after JSON value at byte {offset}")
            }
            Self::UnterminatedString { offset } => {
                write!(f, "unterminated JSON string at byte {offset}")
            }
            Self::ControlCharInString { offset } => {
                write!(f, "unescaped control character in string at byte {offset}")
            }
            Self::InvalidEscape { offset } => {
                write!(f, "invalid string escape sequence at byte {offset}")
            }
            Self::InvalidNumber { offset } => write!(f, "invalid JSON number at byte {offset}"),
            Self::ExpectedKey { offset } => {
                write!(f, "expected object key string at byte {offset}")
            }
            Self::ExpectedColon { offset } => write!(f, "expected ':' after key at byte {offset}"),
            Self::DepthLimitExceeded { max_depth, offset } => {
                write!(
                    f,
                    "JSON nesting depth exceeded limit {max_depth} at byte {offset}"
                )
            }
            Self::NodeLimitExceeded { max_nodes, offset } => {
                write!(
                    f,
                    "JSON node count exceeded limit {max_nodes} at byte {offset}"
                )
            }
            Self::NotAnObject => write!(f, "JSON value is not an object"),
            Self::EmptyPath => write!(f, "JSON object path must not be empty"),
        }
    }
}

impl std::error::Error for JsonError {}

/// Order-preserving, ECMAScript-exact JSON document supporting surgical mutations.
#[derive(Debug, Clone, PartialEq)]
pub struct JsonDoc {
    root: JsonValue,
}

impl JsonDoc {
    pub fn parse_str(input: &str) -> Result<Self, JsonError> {
        Self::parse_str_with_limits(input, ParseLimits::default())
    }

    pub fn parse_str_with_limits(input: &str, limits: ParseLimits) -> Result<Self, JsonError> {
        let root = parser::parse_value(input, limits)?;
        Ok(Self { root })
    }

    pub fn parse_bytes(input: &[u8]) -> Result<Self, JsonError> {
        Self::parse_bytes_with_limits(input, ParseLimits::default())
    }

    pub fn parse_bytes_with_limits(input: &[u8], limits: ParseLimits) -> Result<Self, JsonError> {
        let text = std::str::from_utf8(input).map_err(|err| JsonError::InvalidUtf8 {
            offset: err.valid_up_to(),
        })?;
        Self::parse_str_with_limits(text, limits)
    }

    pub fn empty_object() -> Self {
        Self {
            root: JsonValue::Object(JsonObject::new()),
        }
    }

    pub fn from_value(root: JsonValue) -> Self {
        Self { root }
    }

    pub fn root(&self) -> &JsonValue {
        &self.root
    }

    pub fn root_mut(&mut self) -> &mut JsonValue {
        &mut self.root
    }

    pub fn into_value(self) -> JsonValue {
        self.root
    }

    pub fn get(&self, key: &str) -> Option<&JsonValue> {
        self.root.as_object()?.get(key)
    }

    pub fn get_key(&self, key: &JsString) -> Option<&JsonValue> {
        self.root.as_object()?.get_key(key)
    }

    pub fn get_mut(&mut self, key: &str) -> Option<&mut JsonValue> {
        self.root.as_object_mut()?.get_mut(key)
    }

    pub fn get_key_mut(&mut self, key: &JsString) -> Option<&mut JsonValue> {
        self.root.as_object_mut()?.get_key_mut(key)
    }

    pub fn set(
        &mut self,
        key: impl Into<JsString>,
        value: JsonValue,
    ) -> Result<Option<JsonValue>, JsonError> {
        let obj = self.root.as_object_mut().ok_or(JsonError::NotAnObject)?;
        Ok(obj.set(key, value))
    }

    pub fn remove(&mut self, key: &str) -> Result<Option<JsonValue>, JsonError> {
        let obj = self.root.as_object_mut().ok_or(JsonError::NotAnObject)?;
        Ok(obj.remove(key))
    }

    pub fn remove_key(&mut self, key: &JsString) -> Result<Option<JsonValue>, JsonError> {
        let obj = self.root.as_object_mut().ok_or(JsonError::NotAnObject)?;
        Ok(obj.remove_key(key))
    }

    pub fn get_path(&self, path: &[&str]) -> Option<&JsonValue> {
        let mut cursor = &self.root;
        for &segment in path {
            cursor = cursor.as_object()?.get(segment)?;
        }
        Some(cursor)
    }

    pub fn set_path(
        &mut self,
        path: &[&str],
        value: JsonValue,
    ) -> Result<Option<JsonValue>, JsonError> {
        let (&last, parents) = path.split_last().ok_or(JsonError::EmptyPath)?;
        let mut cursor = &mut self.root;
        for &segment in parents {
            let obj = cursor.as_object_mut().ok_or(JsonError::NotAnObject)?;
            if !obj.contains_key(segment) {
                obj.set(segment, JsonValue::Object(JsonObject::new()));
            }
            cursor = obj.get_mut(segment).ok_or(JsonError::NotAnObject)?;
        }
        let obj = cursor.as_object_mut().ok_or(JsonError::NotAnObject)?;
        Ok(obj.set(last, value))
    }

    pub fn remove_path(&mut self, path: &[&str]) -> Result<Option<JsonValue>, JsonError> {
        let (&last, parents) = path.split_last().ok_or(JsonError::EmptyPath)?;
        if !self.root.is_object() {
            return Err(JsonError::NotAnObject);
        }
        let mut cursor = &mut self.root;
        for &segment in parents {
            let Some(next) = cursor.as_object_mut().and_then(|obj| obj.get_mut(segment)) else {
                return Ok(None);
            };
            cursor = next;
        }
        let Some(obj) = cursor.as_object_mut() else {
            return Ok(None);
        };
        Ok(obj.remove(last))
    }

    /// RFC 7396 JSON Merge Patch: absent keys stay untouched, explicit `null` deletes the key,
    /// object values merge recursively preserving existing key order, other values replace in place.
    pub fn patch_merge(&mut self, patch: &JsonValue) {
        match patch {
            JsonValue::Object(patch_obj) => {
                if !self.root.is_object() {
                    self.root = JsonValue::Object(JsonObject::new());
                }
                if let JsonValue::Object(target_obj) = &mut self.root {
                    value::patch_merge_object(target_obj, patch_obj);
                }
            }
            other => {
                self.root = other.clone();
            }
        }
    }

    pub fn patch_merge_doc(&mut self, patch: &JsonDoc) {
        self.patch_merge(&patch.root);
    }

    pub fn to_json_string(&self) -> String {
        self.root.to_json_string()
    }

    pub fn to_json_string_pretty(&self, indent: &str) -> String {
        self.root.to_json_string_pretty(indent)
    }
}
