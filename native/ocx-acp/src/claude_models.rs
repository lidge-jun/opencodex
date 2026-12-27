// Trimmed copy of goat-si/goat@9f94716d7c13f57d13e60858cac709c9449e944a crates/goat2-engine-claude/src/models.rs (MIT).
// Left out: everything except these two functions.

/// Strip cloud backend decoration from a wire model id so Bedrock and Vertex ids match
/// canonical first-party catalog slugs (v1 `stripClaudeBackendDecoration`,
/// `ClaudeModelCatalog.ts:181-186`):
/// - Bedrock region/vendor prefix: `^(?:[a-z-]+\.)?anthropic\.`
/// - Bedrock version suffix: `-v\d+(?::\d+)?$`
/// - Vertex date/version suffix: `@[^@]*$`
pub fn strip_claude_backend_decoration(wire_model: &str) -> String {
    let mut s = wire_model;

    // 1. Optional `[a-z-]+\.` prefix followed by `anthropic.`
    if let Some(rest) = s.strip_prefix("anthropic.") {
        s = rest;
    } else if let Some((prefix, rest)) = s.split_once(".anthropic.")
        && !prefix.is_empty()
        && prefix.bytes().all(|b| b.is_ascii_lowercase() || b == b'-')
    {
        s = rest;
    }

    // 2. Trailing `-v\d+(?::\d+)?$`
    if let Some((head, version)) = s.rsplit_once("-v") {
        let valid_version = match version.split_once(':') {
            Some((major, minor)) => {
                !major.is_empty()
                    && !minor.is_empty()
                    && major.bytes().all(|b| b.is_ascii_digit())
                    && minor.bytes().all(|b| b.is_ascii_digit())
            }
            None => !version.is_empty() && version.bytes().all(|b| b.is_ascii_digit()),
        };
        if valid_version {
            s = head;
        }
    }

    // 3. Trailing `@[^@]*$`
    if let Some((head, _)) = s.rsplit_once('@') {
        s = head;
    }

    s.to_owned()
}

/// Strip a trailing `-YYYYMMDD` date suffix (8 ASCII digits).
pub(crate) fn strip_date_suffix(value: &str) -> &str {
    if let Some((head, tail)) = value.rsplit_once('-')
        && tail.len() == 8
        && tail.bytes().all(|b| b.is_ascii_digit())
    {
        return head;
    }
    value
}
