use std::collections::btree_map;

use crate::json_doc::js_number::write_js_number;
use crate::json_doc::js_string::{JsString, write_json_string};
use crate::json_doc::{JsonObject, JsonValue};

enum Frame<'a> {
    Array {
        items: std::slice::Iter<'a, JsonValue>,
        first: bool,
    },
    Object {
        indices: btree_map::Iter<'a, u32, JsonValue>,
        entries: std::slice::Iter<'a, (JsString, JsonValue)>,
        first: bool,
    },
}

pub(crate) fn serialize_compact(root: &JsonValue) -> String {
    serialize_with_indent(root, None)
}

pub(crate) fn serialize_pretty(root: &JsonValue, indent: &str) -> String {
    let indent = if indent.is_empty() {
        None
    } else {
        Some(indent)
    };
    serialize_with_indent(root, indent)
}

fn serialize_with_indent(root: &JsonValue, indent: Option<&str>) -> String {
    let mut out = String::new();
    let mut stack: Vec<Frame<'_>> = Vec::new();
    let mut current: Option<&JsonValue> = Some(root);

    loop {
        if let Some(value) = current.take() {
            match value {
                JsonValue::Null => out.push_str("null"),
                JsonValue::Bool(true) => out.push_str("true"),
                JsonValue::Bool(false) => out.push_str("false"),
                JsonValue::Number(n) => write_js_number(*n, &mut out),
                JsonValue::String(s) => write_json_string(s, &mut out),
                JsonValue::Array(items) => {
                    if items.is_empty() {
                        out.push_str("[]");
                    } else {
                        out.push('[');
                        stack.push(Frame::Array {
                            items: items.iter(),
                            first: true,
                        });
                    }
                }
                JsonValue::Object(obj) => {
                    if obj.is_empty() {
                        out.push_str("{}");
                    } else {
                        out.push('{');
                        stack.push(object_frame(obj));
                    }
                }
            }
        }

        let depth = stack.len();
        let Some(top) = stack.last_mut() else {
            break;
        };

        match top {
            Frame::Array { items, first } => {
                if let Some(next_val) = items.next() {
                    if !*first {
                        out.push(',');
                    }
                    *first = false;
                    push_indent_newline(indent, depth, &mut out);
                    current = Some(next_val);
                } else {
                    stack.pop();
                    push_indent_newline(indent, depth - 1, &mut out);
                    out.push(']');
                }
            }
            Frame::Object {
                indices,
                entries,
                first,
            } => {
                if let Some((&idx, next_val)) = indices.next() {
                    if !*first {
                        out.push(',');
                    }
                    *first = false;
                    push_indent_newline(indent, depth, &mut out);
                    out.push('"');
                    let mut buf = itoa::Buffer::new();
                    out.push_str(buf.format(idx));
                    out.push('"');
                    out.push(':');
                    if indent.is_some() {
                        out.push(' ');
                    }
                    current = Some(next_val);
                } else if let Some((key, next_val)) = entries.next() {
                    if !*first {
                        out.push(',');
                    }
                    *first = false;
                    push_indent_newline(indent, depth, &mut out);
                    write_json_string(key, &mut out);
                    out.push(':');
                    if indent.is_some() {
                        out.push(' ');
                    }
                    current = Some(next_val);
                } else {
                    stack.pop();
                    push_indent_newline(indent, depth - 1, &mut out);
                    out.push('}');
                }
            }
        }
    }

    out
}

fn object_frame(obj: &JsonObject) -> Frame<'_> {
    Frame::Object {
        indices: obj.indices.iter(),
        entries: obj.entries.iter(),
        first: true,
    }
}

fn push_indent_newline(indent: Option<&str>, depth: usize, out: &mut String) {
    if let Some(unit) = indent {
        out.push('\n');
        for _ in 0..depth {
            out.push_str(unit);
        }
    }
}
