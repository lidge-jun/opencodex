//! xAI Grok CLI proxy root-union flattening and pairwise disjointness analysis.
//! Mirrors `src/adapters/xai-tool-schema.ts` and `src/adapters/xai-schema-analysis.ts`.
//! Operates directly on `ocx_wire::JsonValue` to preserve ECMAScript key ordering.

use std::collections::HashSet;

use ocx_wire::{JsString, JsonObject, JsonValue};
use url::Url;

use crate::definition::ProviderConfig;
use crate::ordered_map::OrderedMap;
use crate::quirks::schema::lookup_local_json_pointer;

const XAI_VARIANT_MERGE_KEYS: &[&str] = &[
    "type",
    "properties",
    "required",
    "additionalProperties",
    "description",
    "title",
    "$comment",
    "$defs",
    "definitions",
];

const XAI_MAX_SCHEMA_DEPTH: usize = 64;
const XAI_MAX_SCHEMA_NODES: usize = 4_096;
const XAI_MAX_ROOT_VARIANTS: usize = 256;

pub fn is_xai_schema_target(provider: &ProviderConfig) -> bool {
    Url::parse(&provider.base_url)
        .ok()
        .and_then(|u| u.host_str().map(|h| h == "cli-chat-proxy.grok.com"))
        .unwrap_or(false)
}

struct XaiBudget {
    remaining_nodes: usize,
    remaining_variants: usize,
}

fn string_required_fields(value: Option<&JsonValue>) -> Vec<String> {
    value
        .and_then(JsonValue::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default()
}

fn json_type_of(value: &JsonValue) -> &'static str {
    match value {
        JsonValue::Null => "null",
        JsonValue::Array(_) => "array",
        JsonValue::String(_) => "string",
        JsonValue::Bool(_) => "boolean",
        JsonValue::Number(n) => {
            if n.is_finite() && n.fract() == 0.0 {
                "integer"
            } else {
                "number"
            }
        }
        JsonValue::Object(_) => "object",
    }
}

fn types_overlap(left: &str, right: &str) -> bool {
    left == right
        || (left == "integer" && right == "number")
        || (left == "number" && right == "integer")
}

fn literal_values(schema: &JsonValue) -> Option<Vec<&JsonValue>> {
    let obj = schema.as_object()?;
    if let Some(c) = obj.get("const") {
        return Some(vec![c]);
    }
    if let Some(arr) = obj.get("enum").and_then(JsonValue::as_array) {
        return Some(arr.iter().collect());
    }
    None
}

fn declared_types(schema: &JsonValue) -> Option<Vec<String>> {
    let obj = schema.as_object()?;
    match obj.get("type")? {
        JsonValue::String(s) => s.as_str().map(|t| vec![t.to_owned()]),
        JsonValue::Array(arr) => {
            let mut out = Vec::with_capacity(arr.len());
            for item in arr {
                out.push(item.as_str()?.to_owned());
            }
            Some(out)
        }
        _ => None,
    }
}

fn schemas_are_provably_disjoint(left: &JsonValue, right: &JsonValue) -> bool {
    let left_vals = literal_values(left);
    let right_vals = literal_values(right);
    if let (Some(lv), Some(rv)) = (&left_vals, &right_vals) {
        let seen: HashSet<String> = rv.iter().map(|v| v.to_json_string()).collect();
        return lv.iter().all(|v| !seen.contains(&v.to_json_string()));
    }
    let left_types = declared_types(left);
    let right_types = declared_types(right);
    let excluded = |vals: &[&JsonValue], types: &[String]| {
        vals.iter()
            .all(|v| !types.iter().any(|t| types_overlap(json_type_of(v), t)))
    };
    if let (Some(lv), Some(rt)) = (&left_vals, &right_types) {
        return excluded(lv, rt);
    }
    if let (Some(rv), Some(lt)) = (&right_vals, &left_types) {
        return excluded(rv, lt);
    }
    if let (Some(lt), Some(rt)) = (&left_types, &right_types) {
        return !lt.iter().any(|l| rt.iter().any(|r| types_overlap(l, r)));
    }
    false
}

pub fn xai_schemas_are_pairwise_disjoint(schemas: &[JsonValue]) -> bool {
    for i in 0..schemas.len() {
        for j in (i + 1)..schemas.len() {
            if !schemas_are_provably_disjoint(&schemas[i], &schemas[j]) {
                return false;
            }
        }
    }
    true
}

fn compose_object_schemas(inherited: &JsonObject, branch: &JsonObject) -> JsonObject {
    let mut composed = inherited.clone();
    for (k, v) in branch.iter() {
        composed.set(k.as_ref(), v.clone());
    }
    let inh_props = inherited.get("properties").and_then(JsonValue::as_object);
    let br_props = branch.get("properties").and_then(JsonValue::as_object);
    if inh_props.is_some() || br_props.is_some() {
        let mut props = inh_props.cloned().unwrap_or_default();
        if let Some(bp) = br_props {
            for (name, val) in bp.iter() {
                let ns = name.to_string_lossy();
                if let Some(iv) = inh_props.and_then(|p| p.get(ns.as_ref()))
                    && iv.to_json_string() != val.to_json_string()
                {
                    let mut all_of = JsonObject::new();
                    all_of.set("allOf", JsonValue::Array(vec![iv.clone(), val.clone()]));
                    props.set(name.as_ref(), JsonValue::Object(all_of));
                } else {
                    props.set(name.as_ref(), val.clone());
                }
            }
        }
        composed.set("properties", JsonValue::Object(props));
    }
    let mut req = Vec::new();
    let mut seen = HashSet::new();
    for name in string_required_fields(inherited.get("required"))
        .into_iter()
        .chain(string_required_fields(branch.get("required")))
    {
        if seen.insert(name.clone()) {
            req.push(JsonValue::from(name));
        }
    }
    if req.is_empty() {
        composed.remove("required");
    } else {
        composed.set("required", JsonValue::Array(req));
    }
    composed
}

fn resolve_refs(
    schema: &JsonValue,
    root: &JsonValue,
    budget: &mut XaiBudget,
    stack: &mut HashSet<String>,
    depth: usize,
) -> Option<JsonValue> {
    let Some(obj) = schema.as_object() else {
        return Some(schema.clone());
    };
    if depth >= XAI_MAX_SCHEMA_DEPTH || budget.remaining_nodes == 0 {
        return None;
    }
    budget.remaining_nodes -= 1;

    if let Some(ref_str) = obj.get("$ref").and_then(JsonValue::as_str) {
        if stack.contains(ref_str) {
            return None;
        }
        let target = lookup_local_json_pointer(root, ref_str)?;
        stack.insert(ref_str.to_owned());
        let resolved_target = resolve_refs(target, root, budget, stack, depth + 1);
        stack.remove(ref_str);
        let resolved_target = resolved_target?;
        let mut rest = obj.clone();
        rest.remove("$ref");
        if rest.is_empty() {
            return Some(resolved_target);
        }
        let resolved_rest = resolve_refs(&JsonValue::Object(rest), root, budget, stack, depth + 1)?;
        let (Some(rt), Some(rr)) = (resolved_target.as_object(), resolved_rest.as_object()) else {
            return None;
        };
        return Some(JsonValue::Object(compose_object_schemas(rt, rr)));
    }

    let mut resolved = JsonObject::new();
    for (k, v) in obj.iter() {
        let ks = k.to_string_lossy();
        if (ks == "oneOf" || ks == "anyOf")
            && let Some(arr) = v.as_array()
        {
            let mut items = Vec::with_capacity(arr.len());
            for item in arr {
                items.push(resolve_refs(item, root, budget, stack, depth + 1)?);
            }
            resolved.set(k.as_ref(), JsonValue::Array(items));
        } else if ks == "properties"
            && let Some(props) = v.as_object()
        {
            let mut next_props = JsonObject::new();
            for (pn, pv) in props.iter() {
                next_props.set(
                    pn.as_ref(),
                    resolve_refs(pv, root, budget, stack, depth + 1)?,
                );
            }
            resolved.set(k.as_ref(), JsonValue::Object(next_props));
        } else {
            resolved.set(k.as_ref(), v.clone());
        }
    }
    Some(JsonValue::Object(resolved))
}

struct RootExpansion {
    variants: Vec<JsonObject>,
    is_union: bool,
    exclusive: bool,
    nested_union: bool,
}

fn expand_root_objects(
    schema: &JsonValue,
    budget: &mut XaiBudget,
    depth: usize,
) -> Option<RootExpansion> {
    let obj = schema.as_object()?;
    if depth >= XAI_MAX_SCHEMA_DEPTH {
        return None;
    }
    let comp_key = ["oneOf", "anyOf"]
        .into_iter()
        .find(|&k| obj.get(k).and_then(JsonValue::as_array).is_some());
    let Some(comp_key) = comp_key else {
        if let Some(t) = obj.get("type")
            && t.as_str() != Some("object")
        {
            return None;
        }
        if budget.remaining_variants == 0 {
            return None;
        }
        budget.remaining_variants -= 1;
        let mut leaf = obj.clone();
        leaf.set("type", JsonValue::from("object"));
        return Some(RootExpansion {
            variants: vec![leaf],
            is_union: false,
            exclusive: false,
            nested_union: false,
        });
    };

    let mut siblings = JsonObject::new();
    for (k, v) in obj.iter() {
        if k.as_ref() != comp_key {
            siblings.set(k.as_ref(), v.clone());
        }
    }
    let branches = obj.get(comp_key)?.as_array()?;
    let mut expanded = Vec::new();
    let mut exclusive = comp_key == "oneOf";
    let mut nested_union = false;
    for branch in branches {
        let nested = expand_root_objects(branch, budget, depth + 1)?;
        exclusive |= nested.exclusive;
        nested_union |= nested.is_union || nested.nested_union;
        for v in nested.variants {
            expanded.push(compose_object_schemas(&siblings, &v));
        }
    }
    (!expanded.is_empty()).then_some(RootExpansion {
        variants: expanded,
        is_union: true,
        exclusive,
        nested_union,
    })
}

fn variant_is_concrete_object(variant: &JsonObject) -> bool {
    if let Some(t) = variant.get("type")
        && t.as_str() != Some("object")
    {
        return false;
    }
    variant
        .iter()
        .all(|(k, _)| XAI_VARIANT_MERGE_KEYS.contains(&k.to_string_lossy().as_ref()))
}

fn unique_schemas(values: &[JsonValue]) -> Vec<JsonValue> {
    let mut unique = Vec::new();
    let mut seen = HashSet::new();
    for v in values {
        let key = v.to_json_string();
        if seen.insert(key) {
            unique.push(v.clone());
        }
    }
    unique
}

pub fn normalize_xai_tool_parameters(parameters: &JsonValue) -> Option<JsonValue> {
    if !parameters.is_object() {
        return None;
    }
    let mut budget = XaiBudget {
        remaining_nodes: XAI_MAX_SCHEMA_NODES,
        remaining_variants: XAI_MAX_ROOT_VARIANTS,
    };
    let resolved = resolve_refs(parameters, parameters, &mut budget, &mut HashSet::new(), 0)?;
    let mut normalized_root = resolved.as_object()?.clone();
    normalized_root.remove("$schema");

    let expansion =
        expand_root_objects(&JsonValue::Object(normalized_root.clone()), &mut budget, 0)?;
    let variants = expansion.variants;
    if variants.len() == 1 {
        return variant_is_concrete_object(&variants[0])
            .then(|| JsonValue::Object(variants[0].clone()));
    }
    if !variants.iter().all(variant_is_concrete_object) {
        return None;
    }

    // Check required sets match across all variants.
    let first_req = {
        let mut r = string_required_fields(variants[0].get("required"));
        r.sort();
        r
    };
    if !variants.iter().skip(1).all(|v| {
        let mut r = string_required_fields(v.get("required"));
        r.sort();
        r == first_req
    }) {
        return None;
    }

    // Merge additionalProperties.
    let ap_vals: Vec<Option<&JsonValue>> = variants
        .iter()
        .map(|v| v.get("additionalProperties"))
        .collect();
    let explicit_ap: Vec<&JsonValue> = ap_vals.iter().copied().flatten().collect();
    let merged_ap: Option<JsonValue> = if explicit_ap.is_empty() {
        None
    } else if explicit_ap.len() != variants.len() {
        return None;
    } else {
        let has_false = explicit_ap.iter().any(|v| v.as_bool() == Some(false));
        let permissive: Vec<JsonValue> = explicit_ap
            .iter()
            .filter(|v| v.as_bool() != Some(false))
            .map(|v| (*v).clone())
            .collect();
        if has_false && !permissive.is_empty() {
            return None;
        }
        if has_false {
            Some(JsonValue::Bool(false))
        } else {
            let unique = unique_schemas(&permissive);
            if unique.len() != 1 {
                return None;
            }
            Some(unique.into_iter().next().unwrap())
        }
    };

    // Lossless property merge check.
    let mut prop_values: OrderedMap<Vec<JsonValue>> = OrderedMap::new();
    let mut key_order: Vec<JsString> = Vec::new();
    let mut seen_keys: HashSet<String> = HashSet::new();
    for v in &variants {
        if let Some(props) = v.get("properties").and_then(JsonValue::as_object) {
            for (k, _) in props.iter() {
                let ks = k.to_string_lossy().into_owned();
                if seen_keys.insert(ks) {
                    key_order.push(k.into_owned());
                }
            }
        }
    }
    let mut conflicts = 0usize;
    for key in &key_order {
        let mut vals = Vec::with_capacity(variants.len());
        for v in &variants {
            let prop_val = v
                .get("properties")
                .and_then(JsonValue::as_object)
                .and_then(|p| p.get_key(key))?;
            vals.push(prop_val.clone());
        }
        let first_s = vals[0].to_json_string();
        if vals.iter().skip(1).any(|x| x.to_json_string() != first_s) {
            conflicts += 1;
        }
        prop_values.insert(key.to_string_lossy().into_owned(), vals);
    }
    if conflicts > 1 {
        return None;
    }

    let mut out = JsonObject::new();
    for (k, v) in normalized_root.iter() {
        let ks = k.to_string_lossy();
        if !matches!(
            ks.as_ref(),
            "oneOf" | "anyOf" | "type" | "properties" | "required" | "additionalProperties"
        ) {
            out.set(k.as_ref(), v.clone());
        }
    }
    out.set("type", JsonValue::from("object"));

    let mut properties = JsonObject::new();
    let mut differing_names: Vec<String> = Vec::new();
    for key in &key_order {
        let ks = key.to_string_lossy();
        let vals = prop_values.get(ks.as_ref())?;
        let unique = unique_schemas(vals);
        if unique.len() == 1 {
            properties.set(key, unique.into_iter().next().unwrap());
            continue;
        }
        if expansion.exclusive && expansion.nested_union {
            return None;
        }
        differing_names.push(ks.into_owned());
        let mut union_obj = JsonObject::new();
        if expansion.exclusive && !xai_schemas_are_pairwise_disjoint(&unique) {
            union_obj.set("oneOf", JsonValue::Array(unique));
        } else {
            union_obj.set("anyOf", JsonValue::Array(unique));
        }
        properties.set(key, JsonValue::Object(union_obj));
    }
    out.set("properties", JsonValue::Object(properties));

    let mut required = string_required_fields(variants[0].get("required"));
    if expansion.exclusive && !differing_names.is_empty() {
        for name in differing_names {
            if !required.contains(&name) {
                required.push(name);
            }
        }
    }
    if !required.is_empty() {
        out.set(
            "required",
            JsonValue::Array(required.into_iter().map(JsonValue::from).collect()),
        );
    }
    if let Some(ap) = merged_ap {
        out.set("additionalProperties", ap);
    }
    Some(JsonValue::Object(out))
}
