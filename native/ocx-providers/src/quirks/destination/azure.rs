//! Azure OpenAI / Foundry destination matching.
//! Mirrors `isAzureOpenAiChatTarget` in `src/adapters/openai-chat/tool-schema.ts`.

use url::Url;

use crate::definition::ProviderConfig;

/// Strict canonical Azure OpenAI / Foundry destination matcher:
/// HTTPS default port, no embedded credentials/query/fragment, valid Azure host suffix
/// (`.openai.azure.com`, `.cognitiveservices.azure.com`, `.services.ai.azure.com`, `.ai.azure.com`),
/// and valid Azure API path (`/openai`, `/openai/...`, `/models`, `/v1`, `/api/projects/...`).
pub fn is_canonical_azure_destination(base_url: &str) -> bool {
    let Ok(parsed) = Url::parse(base_url.trim()) else {
        return false;
    };
    if parsed.scheme() != "https"
        || parsed.port().is_some()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return false;
    }
    let Some(host) = parsed.host_str() else {
        return false;
    };
    let lower = host.to_ascii_lowercase();
    let has_subdomain = |suffix: &str| {
        lower.len() > suffix.len() && lower.ends_with(suffix) && !lower.starts_with('.')
    };
    let host_ok = has_subdomain(".openai.azure.com")
        || has_subdomain(".cognitiveservices.azure.com")
        || has_subdomain(".services.ai.azure.com")
        || has_subdomain(".ai.azure.com");
    if !host_ok {
        return false;
    }
    let path = parsed.path().trim_end_matches('/');
    path == "/openai"
        || path.starts_with("/openai/")
        || path == "/models"
        || path.starts_with("/models/")
        || path == "/v1"
        || path.starts_with("/api/projects/")
}

pub fn is_azure_openai_chat_target(provider: &ProviderConfig) -> bool {
    is_canonical_azure_destination(&provider.base_url)
}
