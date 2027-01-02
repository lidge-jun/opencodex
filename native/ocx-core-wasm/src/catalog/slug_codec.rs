//! Pure Codex-facing routed model slug codec and equivalence keys.

use std::collections::BTreeSet;

use serde_json::json;

use super::types::CatalogModel;

pub fn encode_routed_model_id(id: &str) -> String {
    if id.contains('/') {
        id.replace('/', "-")
    } else {
        id.to_string()
    }
}

pub fn routed_slug(provider: &str, id: &str) -> String {
    format!("{provider}/{}", encode_routed_model_id(id))
}

pub fn catalog_model_slug(model: &CatalogModel) -> String {
    model
        .alias
        .clone()
        .unwrap_or_else(|| routed_slug(&model.provider, &model.id))
}

pub fn slug_equivalence_key(slug: &str) -> String {
    match slug.find('/') {
        Some(slash) if slash > 0 => json!([
            "routed",
            &slug[..slash],
            encode_routed_model_id(&slug[slash + 1..]),
        ])
        .to_string(),
        _ => json!(["exact", slug]).to_string(),
    }
}

pub fn slugs_equivalent(a: &str, b: &str) -> bool {
    a == b || slug_equivalence_key(a) == slug_equivalence_key(b)
}

pub fn slug_equals(stored: &str, provider: &str, id: &str) -> bool {
    stored == format!("{provider}/{id}") || stored == routed_slug(provider, id)
}

pub fn has_routed_slug(slugs: &BTreeSet<String>, provider: &str, id: &str) -> bool {
    slugs.contains(&format!("{provider}/{id}"))
        || (id.contains('/') && slugs.contains(&routed_slug(provider, id)))
}
