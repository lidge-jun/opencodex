//! OpenCode Zen and OpenCode Go destination matching.
//! Mirrors `shouldSanitizeZenToolParameters` (`src/adapters/openai-chat/tool-schema.ts`),
//! `src/types/opencode-go.ts`, and `src/types/opencode-zen.ts`.

use url::Url;

use crate::definition::ProviderConfig;
use crate::destination::url_origin;

pub fn is_canonical_opencode_zen_destination(base_url: &str) -> bool {
    let Ok(parsed) = Url::parse(base_url.trim()) else {
        return false;
    };
    if url_origin(&parsed).as_deref() != Some("https://opencode.ai")
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return false;
    }
    let path = parsed.path().trim_end_matches('/');
    path == "/zen/v1" || path == "/inference/v1"
}

pub fn is_canonical_opencode_go_destination(base_url: &str) -> bool {
    let Ok(parsed) = Url::parse(base_url.trim()) else {
        return false;
    };
    if url_origin(&parsed).as_deref() != Some("https://opencode.ai")
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return false;
    }
    let path = parsed.path().trim_end_matches('/');
    path == "/zen/go/v1" || path == "/inference/go/v1"
}

pub fn should_sanitize_zen_tool_parameters(provider: &ProviderConfig) -> bool {
    let trimmed = provider.base_url.trim_end_matches('/');
    trimmed == "https://opencode.ai/zen/v1" || trimmed == "https://opencode.ai/zen/go/v1"
}
