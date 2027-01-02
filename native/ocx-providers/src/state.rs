//! Provider catalog runtime state, engine readiness (`engine-state.v1.json`),
//! and fail-closed unknown-capability selector/destination reservations.
//! Mirrors `src/providers/registry/catalog.ts`.

use std::collections::{BTreeMap, HashMap};

use ocx_wire::{JsonDoc, JsonValue};
use sha2::{Digest, Sha256};

use crate::capability::{CapabilityMap, ProviderCapabilityError};
use crate::definition::{
    LoadedRegistry, ProviderAuthKind, ProviderConfig, ProviderRegistryEntry, load_provider_registry,
};
use crate::destination::{
    has_unresolved_placeholder, normalized_provider_endpoint, registry_owns_routed_transport,
};
use crate::ordered_map::{OrderedMap, obj_str, obj_u64};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EngineKind {
    Ts,
    Rust,
}

impl EngineKind {
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "ts" => Some(Self::Ts),
            "rust" => Some(Self::Rust),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ts => "ts",
            Self::Rust => "rust",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EngineState {
    pub schema_version: u64,
    pub default_engine: EngineKind,
    pub providers: OrderedMap<EngineKind>,
}

impl EngineState {
    pub fn parse_str(input: &str) -> Result<Self, String> {
        let doc =
            JsonDoc::parse_str(input).map_err(|err| format!("Invalid engine-state JSON: {err}"))?;
        let root = doc
            .root()
            .as_object()
            .ok_or_else(|| "engine-state root must be a JSON object".to_owned())?;
        let schema_version = obj_u64(root, "schemaVersion")
            .ok_or_else(|| "engine-state missing integer schemaVersion".to_owned())?;
        if schema_version != 1 {
            return Err(format!(
                "engine-state unsupported schemaVersion {schema_version}"
            ));
        }
        let default_raw = obj_str(root, "defaultEngine")
            .ok_or_else(|| "engine-state missing defaultEngine".to_owned())?;
        let default_engine = EngineKind::parse(default_raw)
            .ok_or_else(|| format!("engine-state invalid defaultEngine: {default_raw}"))?;
        let providers_obj = root
            .get("providers")
            .and_then(JsonValue::as_object)
            .ok_or_else(|| "engine-state missing providers object".to_owned())?;
        let mut providers = OrderedMap::new();
        for (k, v) in providers_obj.iter() {
            let id = k.to_string_lossy().into_owned();
            let raw = v
                .as_str()
                .ok_or_else(|| format!("engine-state value for {id} must be a string"))?;
            let engine = EngineKind::parse(raw)
                .ok_or_else(|| format!("engine-state invalid engine for {id}: {raw}"))?;
            providers.insert(id, engine);
        }
        Ok(Self {
            schema_version,
            default_engine,
            providers,
        })
    }

    pub fn engine_for(&self, provider_id: &str) -> EngineKind {
        self.providers
            .get(provider_id)
            .copied()
            .unwrap_or(self.default_engine)
    }
}

#[derive(Debug, Clone)]
pub struct ProviderCatalog {
    pub entries: Vec<ProviderRegistryEntry>,
    pub ordered: Vec<ProviderRegistryEntry>,
    pub unavailable: BTreeMap<String, ProviderCapabilityError>,
    pub registry_sha256: String,
    pub engine_state: Option<EngineState>,
    selectors: HashMap<String, ProviderCapabilityError>,
}

impl ProviderCatalog {
    pub fn load(
        registry_json: &str,
        capability_map_json: &str,
        engine_state_json: Option<&str>,
    ) -> Result<Self, String> {
        let capability_map = CapabilityMap::parse_str(capability_map_json)?;
        let loaded = load_provider_registry(registry_json, &capability_map)?;
        let engine_state = match engine_state_json {
            Some(raw) => Some(EngineState::parse_str(raw)?),
            None => None,
        };
        let registry_sha256 = sha256_hex(registry_json.as_bytes());
        Ok(Self::from_loaded(loaded, registry_sha256, engine_state))
    }

    pub fn from_loaded(
        loaded: LoadedRegistry,
        registry_sha256: String,
        engine_state: Option<EngineState>,
    ) -> Self {
        let mut selectors = HashMap::new();
        for row in &loaded.ordered {
            if let Some(error) = loaded.unavailable.get(&row.id) {
                selectors.insert(row.id.to_ascii_lowercase(), error.clone());
                if let Some(ref alias) = row.alias {
                    selectors.insert(alias.to_ascii_lowercase(), error.clone());
                }
            }
        }
        Self {
            entries: loaded.entries,
            ordered: loaded.ordered,
            unavailable: loaded.unavailable,
            registry_sha256,
            engine_state,
            selectors,
        }
    }

    /// Look up an available provider registry entry by exact `id` or `alias` (case-insensitive).
    pub fn get_entry(&self, name: &str) -> Option<&ProviderRegistryEntry> {
        let lower = name.to_ascii_lowercase();
        self.entries.iter().find(|entry| {
            entry.id.to_ascii_lowercase() == lower
                || entry
                    .alias
                    .as_deref()
                    .is_some_and(|a| a.to_ascii_lowercase() == lower)
        })
    }

    /// Engine readiness for a provider; defaults to `EngineKind::Ts` unless explicitly opted in.
    pub fn engine_for_provider(&self, provider_id: &str) -> EngineKind {
        self.engine_state
            .as_ref()
            .map_or(EngineKind::Ts, |s| s.engine_for(provider_id))
    }

    fn ordered_destination(&self, provider: &ProviderConfig) -> Option<&ProviderRegistryEntry> {
        if provider.base_url.is_empty() {
            return None;
        }
        if provider.auth_mode.is_some() && provider.auth_mode != Some(ProviderAuthKind::Key) {
            return None;
        }
        let endpoint = normalized_provider_endpoint(&provider.base_url);
        let eligible = |entry: &ProviderRegistryEntry| {
            entry.auth_kind == ProviderAuthKind::Key
                && entry.allow_base_url_override != Some(true)
                && !has_unresolved_placeholder(&entry.base_url)
        };
        if let Some(direct) = self.ordered.iter().find(|entry| {
            eligible(entry)
                && entry.adapter == provider.adapter
                && normalized_provider_endpoint(&entry.base_url) == endpoint
        }) {
            return Some(direct);
        }
        self.ordered.iter().find(|entry| {
            eligible(entry)
                && entry.destination_aliases.as_deref().is_some_and(|aliases| {
                    aliases.iter().any(|alias| {
                        alias.adapter == provider.adapter
                            && normalized_provider_endpoint(&alias.base_url) == endpoint
                    })
                })
        })
    }

    /// Resolve the available registry entry a configured provider actually points at by transport.
    pub fn registry_entry_for_provider_destination(
        &self,
        provider: &ProviderConfig,
    ) -> Option<&ProviderRegistryEntry> {
        let entry = self.ordered_destination(provider)?;
        if self.unavailable.contains_key(&entry.id) {
            None
        } else {
            Some(entry)
        }
    }

    /// Fail-closed check: returns `Some(ProviderCapabilityError)` if the named selector or
    /// transport destination belongs to an unavailable provider row, blocking ONLY that row.
    pub fn provider_capability_error(
        &self,
        name: &str,
        provider: Option<&ProviderConfig>,
    ) -> Option<&ProviderCapabilityError> {
        if self.selectors.is_empty() {
            return None;
        }
        if let Some(named) = self.selectors.get(&name.to_ascii_lowercase()) {
            return Some(named);
        }
        let provider = provider?;
        if provider.base_url.trim().is_empty() {
            return None;
        }
        let endpoint = normalized_provider_endpoint(&provider.base_url);
        if endpoint.is_empty() {
            return None;
        }
        if let Some(own) = self.entries.iter().find(|row| row.id == name)
            && normalized_provider_endpoint(&own.base_url) == endpoint
            && registry_owns_routed_transport(own, provider)
        {
            return None;
        }
        if provider.auth_mode.is_none() || provider.auth_mode == Some(ProviderAuthKind::Key) {
            for row in &self.ordered {
                let Some(error) = self.unavailable.get(&row.id) else {
                    continue;
                };
                if row.allow_base_url_override == Some(true)
                    || has_unresolved_placeholder(&row.base_url)
                {
                    continue;
                }
                if row.auth_kind != ProviderAuthKind::Key
                    && !(row.auth_kind == ProviderAuthKind::Oauth
                        && row.allow_key_auth_override == Some(true))
                {
                    continue;
                }
                if row.adapter != provider.adapter && !error.missing.starts_with("adapter.") {
                    continue;
                }
                if normalized_provider_endpoint(&row.base_url) == endpoint {
                    return Some(error);
                }
            }
        }
        if let Some(matched) = self.ordered_destination(provider)
            && let Some(err) = self.unavailable.get(&matched.id)
        {
            return Some(err);
        }
        if let Some(choice_row) = self.ordered.iter().find(|row| {
            row.adapter == provider.adapter
                && row.base_url_choices.as_deref().is_some_and(|choices| {
                    choices.iter().any(|item| {
                        item.base_url
                            .as_deref()
                            .is_some_and(|u| normalized_provider_endpoint(u) == endpoint)
                    })
                })
        }) {
            return self.unavailable.get(&choice_row.id);
        }
        None
    }

    pub fn assert_provider_available(
        &self,
        name: &str,
        provider: Option<&ProviderConfig>,
    ) -> Result<(), ProviderCapabilityError> {
        if let Some(err) = self.provider_capability_error(name, provider) {
            return Err(err.clone());
        }
        Ok(())
    }
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut hex = String::with_capacity(64);
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    for byte in digest {
        hex.push(DIGITS[(byte >> 4) as usize] as char);
        hex.push(DIGITS[(byte & 0x0f) as usize] as char);
    }
    hex
}
