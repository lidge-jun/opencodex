//! Surface-detection predicates deciding when Layer-2 compatibility stages must return `Blocked`.
#![forbid(unsafe_code)]

use crate::json_doc::{JsonDoc, JsonObject, JsonValue};
use crate::responses::parse_http_url_parts;

pub(crate) fn is_xai_responses_url(url: &str) -> bool {
    let Some((scheme, host, port, _, _)) = parse_http_url_parts(url) else {
        return false;
    };
    scheme == "https" && port.is_none() && (host == "api.x.ai" || host == "cli-chat-proxy.grok.com")
}

pub(crate) fn has_web_search_call_with_id(doc: &JsonDoc) -> bool {
    doc.get("input")
        .and_then(JsonValue::as_array)
        .is_some_and(|input| {
            input.iter().any(|item| {
                item.as_object().is_some_and(|o| {
                    o.get("type").and_then(JsonValue::as_str) == Some("web_search_call")
                        && o.get("id").and_then(JsonValue::as_js_str).is_some()
                })
            })
        })
}

fn any_tool_matching(doc: &JsonDoc, pred: impl Fn(&JsonObject) -> bool) -> bool {
    if let Some(tools) = doc.get("tools").and_then(JsonValue::as_array)
        && tools.iter().any(|t| t.as_object().is_some_and(&pred))
    {
        return true;
    }
    doc.get("input")
        .and_then(JsonValue::as_array)
        .is_some_and(|input| {
            input.iter().any(|item| {
                item.as_object().is_some_and(|o| {
                    o.get("type").and_then(JsonValue::as_str) == Some("additional_tools")
                        && o.get("tools")
                            .and_then(JsonValue::as_array)
                            .is_some_and(|tools| {
                                tools.iter().any(|t| t.as_object().is_some_and(&pred))
                            })
                })
            })
        })
}

fn is_image_gen_client_name(name: &str) -> bool {
    name == "image_gen" || name.starts_with("image_gen.") || name.starts_with("image_gen__")
}

pub(crate) fn has_image_gen_client_tools(doc: &JsonDoc) -> bool {
    let tool_matches = any_tool_matching(doc, |t| {
        if matches!(
            t.get("type").and_then(JsonValue::as_str),
            Some("image_generation" | "image_gen")
        ) {
            return true;
        }
        if let Some(name) = t.get("name").and_then(JsonValue::as_str) {
            if t.get("type").and_then(JsonValue::as_str) == Some("namespace") {
                return name == "image_gen";
            }
            return is_image_gen_client_name(name);
        }
        false
    });
    if tool_matches {
        return true;
    }
    doc.get("input")
        .and_then(JsonValue::as_array)
        .is_some_and(|input| {
            input.iter().any(|item| {
                item.as_object().is_some_and(|o| {
                    o.get("type").and_then(JsonValue::as_str) == Some("function_call")
                        && (o.get("namespace").and_then(JsonValue::as_str) == Some("image_gen")
                            || o.get("name")
                                .and_then(JsonValue::as_str)
                                .is_some_and(is_image_gen_client_name))
                })
            })
        })
}

pub(crate) fn has_custom_tool_surface(doc: &JsonDoc) -> bool {
    if any_tool_matching(doc, |t| {
        t.get("type").and_then(JsonValue::as_str) == Some("custom")
            || (t.get("type").and_then(JsonValue::as_str) == Some("namespace")
                && t.get("tools")
                    .and_then(JsonValue::as_array)
                    .is_some_and(|arr| {
                        arr.iter().any(|c| {
                            c.as_object()
                                .and_then(|o| o.get("type"))
                                .and_then(JsonValue::as_str)
                                == Some("custom")
                        })
                    }))
    }) {
        return true;
    }
    doc.get("input")
        .and_then(JsonValue::as_array)
        .is_some_and(|input| {
            input.iter().any(|item| {
                matches!(
                    item.as_object()
                        .and_then(|o| o.get("type"))
                        .and_then(JsonValue::as_str),
                    Some("custom_tool_call" | "custom_tool_call_output")
                )
            })
        })
}

pub(crate) fn needs_routed_custom_tool_rewrite(
    doc: &JsonDoc,
    supports_custom: Option<bool>,
) -> bool {
    if !has_custom_tool_surface(doc) {
        return false;
    }
    if supports_custom != Some(true) {
        return true;
    }
    let has_non_passthrough_tool = any_tool_matching(doc, |t| {
        if t.get("type").and_then(JsonValue::as_str) == Some("custom") {
            return t.get("name").and_then(JsonValue::as_str) != Some("apply_patch");
        }
        t.get("type").and_then(JsonValue::as_str) == Some("namespace")
            && t.get("tools")
                .and_then(JsonValue::as_array)
                .is_some_and(|arr| {
                    arr.iter().any(|c| {
                        c.as_object()
                            .and_then(|o| o.get("type"))
                            .and_then(JsonValue::as_str)
                            == Some("custom")
                    })
                })
    });
    if has_non_passthrough_tool {
        return true;
    }
    doc.get("input")
        .and_then(JsonValue::as_array)
        .is_some_and(|input| {
            input.iter().any(|item| {
                matches!(
                    item.as_object()
                        .and_then(|o| o.get("type"))
                        .and_then(JsonValue::as_str),
                    Some("custom_tool_call" | "custom_tool_call_output")
                )
            })
        })
}

pub(crate) fn has_tool_search_surface(doc: &JsonDoc) -> bool {
    if any_tool_matching(doc, |t| {
        t.get("type").and_then(JsonValue::as_str) == Some("tool_search")
    }) {
        return true;
    }
    doc.get("input")
        .and_then(JsonValue::as_array)
        .is_some_and(|input| {
            input.iter().any(|item| {
                matches!(
                    item.as_object()
                        .and_then(|o| o.get("type"))
                        .and_then(JsonValue::as_str),
                    Some("tool_search_call" | "tool_search_output")
                )
            })
        })
}

pub(crate) fn has_namespace_tool_surface(doc: &JsonDoc) -> bool {
    if any_tool_matching(doc, |t| {
        t.get("type").and_then(JsonValue::as_str) == Some("namespace")
    }) {
        return true;
    }
    doc.get("input")
        .and_then(JsonValue::as_array)
        .is_some_and(|input| {
            input.iter().any(|item| {
                item.as_object()
                    .is_some_and(|o| o.get("namespace").and_then(JsonValue::as_str).is_some())
            })
        })
}

pub(crate) fn has_xai_web_search_surface(doc: &JsonDoc) -> bool {
    any_tool_matching(doc, |t| {
        t.get("type")
            .and_then(JsonValue::as_str)
            .is_some_and(|ty| ty.starts_with("web_search") || ty == "x_search")
    })
}

pub(crate) fn has_additional_tools_item(doc: &JsonDoc) -> bool {
    doc.get("input")
        .and_then(JsonValue::as_array)
        .is_some_and(|input| {
            input.iter().any(|item| {
                item.as_object()
                    .and_then(|o| o.get("type"))
                    .and_then(JsonValue::as_str)
                    == Some("additional_tools")
            })
        })
}

pub(crate) fn has_code_mode_surface(doc: &JsonDoc) -> bool {
    any_tool_matching(doc, |t| {
        matches!(t.get("type").and_then(JsonValue::as_str), Some("code_mode"))
            || t.get("name").and_then(JsonValue::as_str) == Some("exec")
    })
}
