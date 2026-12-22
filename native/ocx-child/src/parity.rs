use serde::{Deserialize, Serialize};

use crate::relay_auth::{is_valid_hex64, is_valid_link_id};

pub const LINK_CHILD_PARITY_MAX_BYTES: usize = 1024;
const MIN_EPOCH_MS: u64 = 1_000_000_000_000;
const MAX_EPOCH_MS: u64 = 9_999_999_999_999;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LinkChildParityReport {
    pub link_id: String,
    pub last_apply_at: Option<u64>,
    pub runtime_started_at: u64,
    pub applied_codex_settings_digest: Option<String>,
    pub sequence: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub applied_codex_routing_digest: Option<String>,
}

impl LinkChildParityReport {
    pub fn validate(&self) -> bool {
        if !is_valid_link_id(&self.link_id) {
            return false;
        }
        if !(MIN_EPOCH_MS..=MAX_EPOCH_MS).contains(&self.runtime_started_at) {
            return false;
        }
        if let Some(ts) = self.last_apply_at
            && !(MIN_EPOCH_MS..=MAX_EPOCH_MS).contains(&ts)
        {
            return false;
        }
        if let Some(digest) = &self.applied_codex_settings_digest
            && !is_valid_hex64(digest)
        {
            return false;
        }
        if self
            .applied_codex_routing_digest
            .as_deref()
            .is_some_and(|s| !is_valid_hex64(s))
        {
            return false;
        }
        if self.last_apply_at.is_none() != self.applied_codex_settings_digest.is_none() {
            return false;
        }
        self.sequence <= 9_007_199_254_740_991 // Number.MAX_SAFE_INTEGER
    }

    pub fn to_bounded_json(&self) -> Result<Vec<u8>, String> {
        if !self.validate() {
            return Err("invalid child parity report".to_owned());
        }
        let bytes = serde_json::to_vec(self)
            .map_err(|e| format!("failed serializing child parity report: {e}"))?;
        if bytes.len() > LINK_CHILD_PARITY_MAX_BYTES {
            return Err("child parity report exceeds 1024 bytes".to_owned());
        }
        Ok(bytes)
    }
}

fn json_safe_nonneg_int(val: &serde_json::Value) -> Option<u64> {
    const MAX_SAFE: u64 = 9_007_199_254_740_991;
    if let Some(u) = val.as_u64() {
        return (u <= MAX_SAFE).then_some(u);
    }
    if let Some(f) = val.as_f64()
        && f.is_finite()
        && f >= 0.0
        && f <= (MAX_SAFE as f64)
        && f.fract() == 0.0
    {
        return Some(f as u64);
    }
    None
}

/// Strict exact-key parser for the base report with optional routing digest `ocx-child` sends, capped at
/// `LINK_CHILD_PARITY_MAX_BYTES` (1 KiB). It is narrower than the Home's TypeScript parser
/// (`parseLinkChildParityReport` in `src/link/child-parity.ts`), which also accepts the extended
/// report carrying `appliedRouteIntentDigest` and `routeClientOutcomes` and caps the body at 8 KiB.
/// `ocx-child` never reads route intent, so it never sends those fields.
pub fn parse_link_child_parity_report(raw_json: &str) -> Option<LinkChildParityReport> {
    if raw_json.len() > LINK_CHILD_PARITY_MAX_BYTES {
        return None;
    }
    let val: serde_json::Value = serde_json::from_str(raw_json).ok()?;
    let obj = val.as_object()?;
    let applied_codex_routing_digest = match obj.len() {
        5 => None,
        6 => Some(obj.get("appliedCodexRoutingDigest")?.as_str()?.to_owned()),
        _ => return None,
    };
    let link_id = obj.get("linkId")?.as_str()?.to_owned();
    let last_apply_at = match obj.get("lastApplyAt")? {
        serde_json::Value::Null => None,
        other => Some(json_safe_nonneg_int(other)?),
    };
    let runtime_started_at = json_safe_nonneg_int(obj.get("runtimeStartedAt")?)?;
    let applied_codex_settings_digest = match obj.get("appliedCodexSettingsDigest")? {
        serde_json::Value::Null => None,
        serde_json::Value::String(s) => Some(s.clone()),
        _ => return None,
    };
    let sequence = json_safe_nonneg_int(obj.get("sequence")?)?;
    let parsed = LinkChildParityReport {
        link_id,
        last_apply_at,
        runtime_started_at,
        applied_codex_settings_digest,
        sequence,
        applied_codex_routing_digest,
    };
    parsed.validate().then_some(parsed)
}

#[test]
fn routing_parity_is_optional_and_strict() {
    let mut value = serde_json::json!({"linkId":"lnk_0123456789abcdef","lastApplyAt":null,"runtimeStartedAt":1700000000000_u64,"appliedCodexSettingsDigest":null,"sequence":1});
    for len in [5, 6] {
        if len == 6 {
            value["appliedCodexRoutingDigest"] = "a".repeat(64).into();
        }
        let report = parse_link_child_parity_report(&value.to_string()).unwrap();
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&report.to_bounded_json().unwrap())
                .unwrap(),
            value
        );
    }
    for invalid in [
        serde_json::Value::Null,
        "g".repeat(64).into(),
        "a".repeat(63).into(),
    ] {
        value["appliedCodexRoutingDigest"] = invalid;
        assert!(parse_link_child_parity_report(&value.to_string()).is_none());
    }
    value["extra"] = true.into();
    assert!(parse_link_child_parity_report(&value.to_string()).is_none());
}
