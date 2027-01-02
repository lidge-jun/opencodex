//! Volcengine Ark PAYG destination matching (`ark.cn-beijing.volces.com`, `ark.ap-southeast.volces.com`).
//! Mirrors `isVolcengineArkPaygChatTarget` in `src/adapters/openai-chat/tool-schema.ts`.

use url::Url;

use crate::definition::ProviderConfig;
use crate::destination::url_origin;

/// True only for canonical Volcengine Ark PAYG endpoints (`https://ark.{cn-beijing,ap-southeast}.volces.com/api/v3`).
pub fn is_volcengine_ark_payg_destination(base_url: &str) -> bool {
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
    let origin_ok = matches!(
        url_origin(&parsed).as_deref(),
        Some("https://ark.cn-beijing.volces.com" | "https://ark.ap-southeast.volces.com")
    );
    let path = parsed.path().trim_end_matches('/');
    origin_ok && path == "/api/v3"
}

pub fn is_volcengine_ark_payg_chat_target(provider: &ProviderConfig) -> bool {
    is_volcengine_ark_payg_destination(&provider.base_url)
}
