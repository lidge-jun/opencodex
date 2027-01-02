//! OpenAI-Chat message role quirks: `developer` -> `system` folding and single leading system message.
//! Mirrors `src/adapters/openai-chat/developer-role.ts` and `src/adapters/openai-chat/single-system.ts`.

use ocx_wire::{JsonDoc, JsonObject, JsonValue};

use crate::definition::ProviderConfig;

pub fn explicit_chat_developer_wire_role(provider: &ProviderConfig) -> Option<&'static str> {
    match provider.fold_developer_role_to_system {
        None => None,
        Some(true) => Some("system"),
        Some(false) => Some("developer"),
    }
}

pub fn translated_chat_developer_wire_role(provider: &ProviderConfig) -> &'static str {
    explicit_chat_developer_wire_role(provider).unwrap_or("system")
}

/// Rewrites `role: "developer"` to `"system"` in `messages` when `foldDeveloperRoleToSystem: true`.
/// Leaves the document byte-identical (returns `false`) on unrelated providers.
pub fn apply_explicit_chat_developer_role(doc: &mut JsonDoc, provider: &ProviderConfig) -> bool {
    if explicit_chat_developer_wire_role(provider) != Some("system") {
        return false;
    }
    let Some(messages) = doc.get_mut("messages").and_then(JsonValue::as_array_mut) else {
        return false;
    };
    let mut changed = false;
    for msg in messages.iter_mut() {
        if let Some(obj) = msg.as_object_mut()
            && obj.get("role").and_then(JsonValue::as_str) == Some("developer")
        {
            obj.set("role", JsonValue::from("system"));
            changed = true;
        }
    }
    changed
}

/// Consolidates all `system`/`developer` text messages into one leading `system` message when
/// `singleLeadingSystemMessage: true`. Returns `Err` if any system/developer message carries non-text content.
pub fn apply_single_leading_system_messages(
    doc: &mut JsonDoc,
    provider: &ProviderConfig,
) -> Result<bool, String> {
    if provider.single_leading_system_message != Some(true) {
        return Ok(false);
    }
    let Some(messages) = doc.get("messages").and_then(JsonValue::as_array) else {
        return Ok(false);
    };

    let mut instructions: Vec<String> = Vec::new();
    let mut remaining: Vec<JsonValue> = Vec::with_capacity(messages.len());

    for msg in messages {
        let is_instruction = msg
            .as_object()
            .and_then(|o| o.get("role"))
            .and_then(JsonValue::as_str)
            .is_some_and(|role| role == "system" || role == "developer");
        if !is_instruction {
            remaining.push(msg.clone());
            continue;
        }
        let content = msg.as_object().and_then(|o| o.get("content"));
        match content {
            Some(JsonValue::String(s)) => {
                instructions.push(s.to_string_lossy().into_owned());
            }
            Some(JsonValue::Array(parts)) => {
                let mut combined = String::new();
                for part in parts {
                    let Some(obj) = part.as_object() else {
                        return Err(
                            "singleLeadingSystemMessage requires text-only system/developer content"
                                .to_owned(),
                        );
                    };
                    if obj.get("type").and_then(JsonValue::as_str) != Some("text") {
                        return Err(
                            "singleLeadingSystemMessage requires text-only system/developer content"
                                .to_owned(),
                        );
                    }
                    let Some(text) = obj.get("text").and_then(JsonValue::as_str) else {
                        return Err(
                            "singleLeadingSystemMessage requires text-only system/developer content"
                                .to_owned(),
                        );
                    };
                    combined.push_str(text);
                }
                instructions.push(combined);
            }
            _ => {
                return Err(
                    "singleLeadingSystemMessage requires text-only system/developer content"
                        .to_owned(),
                );
            }
        }
    }

    if instructions.is_empty() {
        return Ok(false);
    }

    let mut leading = JsonObject::new();
    leading.set("role", JsonValue::from("system"));
    leading.set("content", JsonValue::from(instructions.join("\n\n")));

    let mut next = Vec::with_capacity(remaining.len() + 1);
    next.push(JsonValue::Object(leading));
    next.extend(remaining);

    let _ = doc.set("messages", JsonValue::Array(next));
    Ok(true)
}
