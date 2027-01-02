//! Layer-1 wire helpers with ECMAScript-exact, order-preserving JSON document editing.
//!
//! No network, filesystem, or `serde_json/preserve_order` feature pollution.
#![forbid(unsafe_code)]

pub mod json_doc;

pub use json_doc::{
    DEFAULT_MAX_DEPTH, DEFAULT_MAX_NODES, JsString, JsonDoc, JsonError, JsonObject, JsonValue,
    ParseLimits,
};
