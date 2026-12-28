//! The proxy of the few requests this crate sends itself.

use std::collections::BTreeMap;
use std::path::Path;

use reqwest::{Client, ClientBuilder, NoProxy, Proxy};

use crate::env::{ProxyConfig, agy_acp_network_env};

/// A client builder whose proxy follows the same rules as that of the child processes. `None`
/// when the proxy settings are invalid.
pub(crate) fn client_builder(
    proxy: &ProxyConfig,
    host_env: &BTreeMap<String, String>,
) -> Option<ClientBuilder> {
    let env = agy_acp_network_env(Path::new(""), proxy, host_env).ok()?;
    let value = |keys: &[&str]| keys.iter().find_map(|key| env.get(*key));
    // Only the proxy chosen below is used, never one the library finds by itself.
    let builder = Client::builder().no_proxy();
    let Some(url) = value(&["https_proxy", "HTTPS_PROXY", "all_proxy", "ALL_PROXY"]) else {
        return Some(builder);
    };
    let bypass = value(&["no_proxy", "NO_PROXY"]).and_then(|list| NoProxy::from_string(list));
    Some(builder.proxy(Proxy::https(url).ok()?.no_proxy(bypass)))
}
