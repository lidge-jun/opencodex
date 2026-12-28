//! Wire mirror of src/protocols/runtime-capabilities.ts. The transport authenticates the
//! response before negotiation. An engine name never selects a feature set.
use serde::{Deserialize, Deserializer, Serialize};
use std::collections::BTreeMap;

pub const MANAGEMENT_READ: &str = "management-read/1";
pub const SYSTEM_RESTART: &str = "system-restart/1";
pub const EXPECTED_BUILD: &str = "expected-build/1";
const KNOWN: [&str; 3] = [MANAGEMENT_READ, SYSTEM_RESTART, EXPECTED_BUILD];
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

// Presence is mandatory, even when the build is a source checkout without a SHA.
fn nullable_sha<'de, D: Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    Option::<String>::deserialize(d)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeCapabilities {
    pub schema: u32,
    pub component: String,
    pub version: String,
    #[serde(deserialize_with = "nullable_sha")]
    pub build_sha: Option<String>,
    pub engine: String,
    pub protocol: String,
    pub state_read: BTreeMap<String, [u64; 2]>,
    pub required: Vec<String>,
    pub optional: Vec<String>,
    pub abi: BTreeMap<String, u64>,
}

/// None means the authenticated endpoint was missing. Grant no extensions on this path.
pub fn negotiate(
    status: u16,
    body: Option<RuntimeCapabilities>,
) -> Result<Option<RuntimeCapabilities>, String> {
    if status == 404 {
        return Ok(None);
    }
    let invalid =
        || "Invalid runtime capabilities. Update the CLI and proxy before connecting.".to_owned();
    let mut caps = body.ok_or_else(invalid)?;
    if status != 200
        || caps.schema != 1
        || caps.component != "proxy"
        || caps.version.is_empty()
        || caps.engine.is_empty()
        || caps.protocol.is_empty()
        || caps.build_sha.as_ref().is_some_and(|s| {
            s.len() != 40
                || !s
                    .bytes()
                    .all(|c| c.is_ascii_digit() || matches!(c, b'a'..=b'f'))
        })
        || caps
            .state_read
            .values()
            .any(|[lo, hi]| *lo == 0 || lo > hi || *hi > MAX_SAFE_INTEGER)
        || caps
            .abi
            .values()
            .any(|v| !(1..=MAX_SAFE_INTEGER).contains(v))
        || caps
            .required
            .iter()
            .chain(&caps.optional)
            .any(String::is_empty)
    {
        return Err(invalid());
    }
    if let Some(name) = caps.required.iter().find(|s| !KNOWN.contains(&s.as_str())) {
        let feature = if name.len() <= 111
            && name
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"._-/".contains(&c))
        {
            name.as_str()
        } else {
            "(unrecognized)"
        };
        return Err(format!(
            "Unsupported required proxy capability {feature}. Update the CLI before connecting."
        ));
    }
    caps.optional.retain(|s| KNOWN.contains(&s.as_str()));
    Ok(Some(caps))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    const FUTURE: &str = include_str!("../../../tests/fixtures/runtime-capabilities.json");

    #[test]
    fn preserves_future_engine_and_filters_optional() {
        let caps: RuntimeCapabilities = serde_json::from_str(FUTURE).unwrap();
        let wire = serde_json::to_value(&caps).unwrap();
        assert_eq!(wire["stateRead"]["config"], json!([1, 2]));
        assert_eq!(wire.get("buildSha"), Some(&Value::Null));
        let result = negotiate(200, Some(caps)).unwrap().unwrap();
        assert_eq!(result.engine, "rust-m1");
        assert!(result.optional.is_empty());
        assert_eq!(result.required, [MANAGEMENT_READ]);
    }

    #[test]
    fn keeps_every_known_optional_feature() {
        let mut caps: RuntimeCapabilities = serde_json::from_str(FUTURE).unwrap();
        caps.optional = vec![
            SYSTEM_RESTART.into(),
            "future/2".into(),
            EXPECTED_BUILD.into(),
        ];
        let result = negotiate(200, Some(caps)).unwrap().unwrap();
        assert_eq!(result.optional, [SYSTEM_RESTART, EXPECTED_BUILD]);
    }

    #[test]
    fn refuses_unknown_requirements_and_malformed_contracts() {
        let mut caps: RuntimeCapabilities = serde_json::from_str(FUTURE).unwrap();
        caps.required.push("future/2".into());
        let reason = negotiate(200, Some(caps)).unwrap_err();
        assert!(reason.contains("future/2") && reason.contains("Update"));
        let mut body: Value = serde_json::from_str(FUTURE).unwrap();
        body["stateRead"]["config"] = json!([2, 1]);
        assert!(negotiate(200, Some(serde_json::from_value(body.clone()).unwrap())).is_err());
        body.as_object_mut().unwrap().remove("buildSha");
        assert!(serde_json::from_value::<RuntimeCapabilities>(body).is_err());
    }

    #[test]
    fn baseline_only_for_missing_endpoint() {
        assert_eq!(negotiate(404, None), Ok(None));
        for status in [200, 401, 403, 500] {
            assert!(negotiate(status, None).is_err());
        }
    }
}
