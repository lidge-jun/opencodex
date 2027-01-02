//! Kimi / Moonshot destination matching (`api.kimi.com`, `api.moonshot.ai`, `api.moonshot.cn`).
//! Mirrors `isMoonshotSchemaTarget` in `src/adapters/openai-chat/tool-schema.ts`.

use url::Url;

use crate::definition::ProviderConfig;
use crate::destination::url_origin;

/// Strict canonical Kimi / Moonshot endpoint matcher (exact host, HTTPS default port,
/// no credentials/query/fragment, canonical path).
pub fn is_canonical_moonshot_destination(base_url: &str) -> bool {
    let Ok(parsed) = Url::parse(base_url.trim()) else {
        return false;
    };
    if !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return false;
    }
    let path = parsed.path().trim_end_matches('/');
    match url_origin(&parsed).as_deref() {
        Some("https://api.kimi.com") => path == "/coding/v1",
        Some("https://api.moonshot.ai" | "https://api.moonshot.cn") => path == "/v1",
        _ => false,
    }
}

pub fn is_moonshot_schema_target(provider: &ProviderConfig) -> bool {
    is_canonical_moonshot_destination(&provider.base_url)
}
