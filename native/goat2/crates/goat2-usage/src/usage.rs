//! Token usage lifted from v1 providerRuntime.ts:260-284.
#[cfg(goat2_contract_schema)]
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
#[cfg(goat2_contract_schema)]
use ts_rs::TS;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(goat2_contract_schema, derive(TS, JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct TokenUsageCost {
    #[cfg_attr(goat2_contract_schema, ts(type = "number"))]
    #[cfg_attr(goat2_contract_schema, schemars(with = "f64"))]
    pub amount: serde_json::Number,
    #[serde(with = "crate::serde_util::currency")]
    #[cfg_attr(goat2_contract_schema, ts(as = "String"))]
    #[cfg_attr(goat2_contract_schema, schemars(with = "String"))]
    #[cfg_attr(
        goat2_contract_schema,
        schemars(
            length(min = 1, max = 32),
            regex(
                pattern = r"^[^\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff](?:[\s\S]*[^\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff])?$"
            )
        )
    )]
    pub currency: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(goat2_contract_schema, derive(TS, JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ThreadTokenUsageSnapshot {
    #[serde(with = "crate::serde_util::safe_u64")]
    #[cfg_attr(goat2_contract_schema, ts(as = "u64"))]
    #[cfg_attr(goat2_contract_schema, schemars(with = "u64"))]
    pub used_tokens: u64,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "crate::serde_util::safe_u64_opt "
    )]
    #[cfg_attr(goat2_contract_schema, ts(as = "Option<u64>", optional))]
    #[cfg_attr(goat2_contract_schema, schemars(with = "Option<u64>"))]
    pub total_processed_tokens: Option<u64>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "crate::serde_util::positive_safe_u64_opt "
    )]
    #[cfg_attr(goat2_contract_schema, ts(as = "Option<u64>", optional))]
    #[cfg_attr(goat2_contract_schema, schemars(with = "Option<u64>", range(min = 1)))]
    pub max_tokens: Option<u64>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "crate::serde_util::safe_u64_opt "
    )]
    #[cfg_attr(goat2_contract_schema, ts(as = "Option<u64>", optional))]
    #[cfg_attr(goat2_contract_schema, schemars(with = "Option<u64>"))]
    pub input_tokens: Option<u64>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "crate::serde_util::safe_u64_opt "
    )]
    #[cfg_attr(goat2_contract_schema, ts(as = "Option<u64>", optional))]
    #[cfg_attr(goat2_contract_schema, schemars(with = "Option<u64>"))]
    pub cached_input_tokens: Option<u64>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "crate::serde_util::safe_u64_opt "
    )]
    #[cfg_attr(goat2_contract_schema, ts(as = "Option<u64>", optional))]
    #[cfg_attr(goat2_contract_schema, schemars(with = "Option<u64>"))]
    pub output_tokens: Option<u64>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "crate::serde_util::safe_u64_opt "
    )]
    #[cfg_attr(goat2_contract_schema, ts(as = "Option<u64>", optional))]
    #[cfg_attr(goat2_contract_schema, schemars(with = "Option<u64>"))]
    pub reasoning_output_tokens: Option<u64>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "crate::serde_util::safe_u64_opt "
    )]
    #[cfg_attr(goat2_contract_schema, ts(as = "Option<u64>", optional))]
    #[cfg_attr(goat2_contract_schema, schemars(with = "Option<u64>"))]
    pub last_used_tokens: Option<u64>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "crate::serde_util::safe_u64_opt "
    )]
    #[cfg_attr(goat2_contract_schema, ts(as = "Option<u64>", optional))]
    #[cfg_attr(goat2_contract_schema, schemars(with = "Option<u64>"))]
    pub last_input_tokens: Option<u64>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "crate::serde_util::safe_u64_opt "
    )]
    #[cfg_attr(goat2_contract_schema, ts(as = "Option<u64>", optional))]
    #[cfg_attr(goat2_contract_schema, schemars(with = "Option<u64>"))]
    pub last_cached_input_tokens: Option<u64>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "crate::serde_util::safe_u64_opt "
    )]
    #[cfg_attr(goat2_contract_schema, ts(as = "Option<u64>", optional))]
    #[cfg_attr(goat2_contract_schema, schemars(with = "Option<u64>"))]
    pub last_output_tokens: Option<u64>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "crate::serde_util::safe_u64_opt "
    )]
    #[cfg_attr(goat2_contract_schema, ts(as = "Option<u64>", optional))]
    #[cfg_attr(goat2_contract_schema, schemars(with = "Option<u64>"))]
    pub last_reasoning_output_tokens: Option<u64>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "crate::serde_util::safe_u64_opt "
    )]
    #[cfg_attr(goat2_contract_schema, ts(as = "Option<u64>", optional))]
    #[cfg_attr(goat2_contract_schema, schemars(with = "Option<u64>"))]
    pub tool_uses: Option<u64>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "crate::serde_util::safe_u64_opt "
    )]
    #[cfg_attr(goat2_contract_schema, ts(as = "Option<u64>", optional))]
    #[cfg_attr(goat2_contract_schema, schemars(with = "Option<u64>"))]
    pub duration_ms: Option<u64>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "crate::serde_util::positive_safe_u64_opt "
    )]
    #[cfg_attr(goat2_contract_schema, ts(as = "Option<u64>", optional))]
    #[cfg_attr(goat2_contract_schema, schemars(with = "Option<u64>", range(min = 1)))]
    pub auto_compact_threshold: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(goat2_contract_schema, ts(optional))]
    pub compacts_automatically: Option<bool>,
    /// Provider-reported diagnostic for this request only. Never includes free-form text.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(goat2_contract_schema, ts(optional))]
    pub cache_miss_cause: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(goat2_contract_schema, ts(optional))]
    pub cost: Option<TokenUsageCost>,
}

crate::open_enum! {
    /// v1 `ServerProviderUsageWindow.kind`.
    pub enum UsageWindowKind {
    Session => "session",
    Weekly => "weekly",
    Monthly => "monthly",
    Other => "other",
    }
}

/// v1 `ServerProviderUsageWindow` (subset): one rate-limit window of an account, e.g. "Weekly".
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(goat2_contract_schema, derive(TS, JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ProviderUsageWindow {
    /// Stable per provider, so a sparse update merges with a full probe.
    pub id: String,
    pub kind: UsageWindowKind,
    pub label: String,
    /// When present, this limit applies only to these provider model ids.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(goat2_contract_schema, ts(optional))]
    pub model_ids: Option<Vec<String>>,
    /// 0 to 100.
    #[serde(with = "crate::serde_util::percent")]
    #[cfg_attr(goat2_contract_schema, ts(as = "f64"))]
    #[cfg_attr(
        goat2_contract_schema,
        schemars(with = "f64", range(min = 0.0, max = 100.0))
    )]
    pub used_percent: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(goat2_contract_schema, ts(optional))]
    pub resets_at: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "crate::serde_util::safe_u64_opt"
    )]
    #[cfg_attr(goat2_contract_schema, ts(as = "Option<u64>", optional))]
    #[cfg_attr(goat2_contract_schema, schemars(with = "Option<u64>"))]
    pub window_duration_mins: Option<u64>,
    /// The engine's own verdict; `false` wins over a full percentage.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(goat2_contract_schema, ts(optional))]
    pub exhausted: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(goat2_contract_schema, ts(optional))]
    pub observed_at: Option<String>,
}

crate::open_enum! {
    /// How far to trust a usage snapshot (GOAT 2; absent = the last observation succeeded).
    pub enum ProviderUsageStatus {
    /// The driver's latest read failed; `windows` are the last ones the driver still holds, or
    /// empty when it holds none.
    Unavailable => "unavailable",
    /// Set by the host only: the session that produced the snapshot ended without a newer
    /// report. It replaces `unavailable` too: the session that could report again is gone. The
    /// host records a driver-sent `stale` as absent and logs it once, so a driver cannot make a
    /// live session's usage look ended.
    Stale => "stale",
    }
}

/// Maximum character length of [`ProviderUsageSnapshot::status_detail`] and
/// [`ProviderWireUsage::status_detail`].
pub const MAX_USAGE_STATUS_DETAIL_CHARS: usize = 256;

fn is_hidden_format_char(c: char) -> bool {
    matches!(
        c,
        '\u{061C}'
            | '\u{200B}'..='\u{200F}'
            | '\u{202A}'..='\u{202E}'
            | '\u{2066}'..='\u{2069}'
            | '\u{FEFF}'
    )
}

/// Normalize and bound a usage status detail string for safe single-line display.
///
/// Strips bidi/zero-width format characters, replaces control characters with spaces, collapses
/// whitespace runs into single ASCII spaces, trims, drops empty strings, and truncates strings
/// longer than [`MAX_USAGE_STATUS_DETAIL_CHARS`] to `MAX_USAGE_STATUS_DETAIL_CHARS - 1` characters
/// plus `'…'`.
pub fn sanitize_usage_status_detail(raw: Option<String>) -> Option<String> {
    let raw = raw?;
    let mut out = String::with_capacity(raw.len().min(MAX_USAGE_STATUS_DETAIL_CHARS));
    let mut pending_space = false;
    for c in raw.chars() {
        if is_hidden_format_char(c) {
            continue;
        }
        if c.is_control() || c.is_whitespace() {
            if !out.is_empty() {
                pending_space = true;
            }
        } else {
            if pending_space {
                out.push(' ');
                pending_space = false;
            }
            out.push(c);
        }
    }
    if out.is_empty() {
        return None;
    }
    if out.chars().count() > MAX_USAGE_STATUS_DETAIL_CHARS {
        let mut truncated: String = out
            .chars()
            .take(MAX_USAGE_STATUS_DETAIL_CHARS - 1)
            .collect();
        let trimmed_len = truncated.trim_end().len();
        truncated.truncate(trimmed_len);
        truncated.push('…');
        return Some(truncated);
    }
    Some(out)
}

/// Paid credits an account can go on with once its plan limits are used up.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(goat2_contract_schema, derive(TS, JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ProviderCreditsSnapshot {
    /// The account has credits it can spend now: false once they are used up or a spend limit is reached.
    pub has_credits: bool,
    pub unlimited: bool,
    /// The provider's own decimal text, absent when it names none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(goat2_contract_schema, ts(optional))]
    pub balance: Option<String>,
}

impl ProviderCreditsSnapshot {
    /// Whether the account can go on with credits: unlimited ones or a balance above zero.
    pub fn spendable(&self) -> bool {
        self.has_credits
            && (self.unlimited
                || self
                    .balance
                    .as_deref()
                    .and_then(|b| {
                        b.trim()
                            .trim_start_matches('$')
                            .replace(',', "")
                            .parse::<f64>()
                            .ok()
                    })
                    .is_some_and(|b| b.is_finite() && b > 0.0))
    }
}

/// Earned resets of an account's plan limits that were not redeemed yet.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(goat2_contract_schema, derive(TS, JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ProviderResetCredits {
    pub available_count: u32,
    /// When the next one expires; absent when none does or the provider gave no details.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(goat2_contract_schema, ts(optional))]
    pub next_expires_at: Option<String>,
    /// The provider's opaque id of the reset that expires next.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(goat2_contract_schema, ts(optional))]
    pub next_credit_id: Option<String>,
}

/// What redeeming one of [ProviderResetCredits] did (provider_consume_reset_credit).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(goat2_contract_schema, derive(TS, JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum ProviderResetCreditOutcome {
    /// A reset was spent and the account's limits started over.
    Reset,
    /// No limit can be reset now; nothing was spent.
    NothingToReset,
    /// The account has no reset to spend.
    NoCredit,
    /// The same attempt already spent its reset earlier.
    AlreadyRedeemed,
}

/// The latest rate limits the host saw for one provider instance (and account), from engine
/// events only (v1 `account.rate-limits.updated`, `ServerProviderUsageLimits` subset). Feeds the
/// composer usage ring; nothing is fetched when a menu opens. `checkedAt` is when the driver
/// last handed these windows over. The Codex driver (lane B, goat2 b99b3a1138c) hands changed
/// windows over at once and unchanged ones again on an observation at least 60 s after that
/// session's last hand-over (a rate-limit update, or its one read when the session opens; a new
/// session hands its windows over at once), so `checkedAt` is the last time a session verified
/// them, up to 60 s behind its latest observation. A replayed frame
/// carries the stored value, not a fresh observation, so a UI labels it "as of checkedAt".
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(goat2_contract_schema, derive(TS, JsonSchema))]
#[serde(rename_all = "camelCase")]
#[cfg_attr(goat2_contract_schema, ts(concrete(I = crate::ids::ProviderInstanceId)))]
pub struct ProviderUsageSnapshot<I = String> {
    #[cfg_attr(goat2_contract_schema, ts(as = "crate::ids::ProviderInstanceId"))]
    #[cfg_attr(
        goat2_contract_schema,
        schemars(with = "crate::ids::ProviderInstanceId")
    )]
    pub provider_instance_id: I,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(goat2_contract_schema, ts(optional))]
    pub account_id: Option<String>,
    pub checked_at: String,
    pub windows: Vec<ProviderUsageWindow>,
    /// Absent-only (null invalid); older snapshots read as absent.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "crate::serde_util::present_nonnull"
    )]
    #[cfg_attr(goat2_contract_schema, ts(optional))]
    #[cfg_attr(goat2_contract_schema, schemars(with = "ProviderUsageStatus"))]
    pub status: Option<ProviderUsageStatus>,
    /// Concise, secret-free diagnostic detail (for example why `status` is `unavailable`);
    /// absent-only (null invalid); older snapshots read as absent.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "crate::serde_util::present_nonnull"
    )]
    #[cfg_attr(goat2_contract_schema, ts(optional))]
    #[cfg_attr(goat2_contract_schema, schemars(with = "String"))]
    pub status_detail: Option<String>,
    /// Paid credits of the account, when the provider reports them (Codex). Older hosts omit it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(goat2_contract_schema, ts(optional))]
    pub credits: Option<Box<ProviderCreditsSnapshot>>,
    /// Earned resets of the plan limits the account can still redeem (Codex). Older hosts omit it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(goat2_contract_schema, ts(optional))]
    pub reset_credits: Option<Box<ProviderResetCredits>>,
}

/// Provider usage safe for a providers frame. Account identifiers never cross the wire: the
/// account appears only as [Self::account_key] (an opaque hash) and [Self::account_label] (a
/// masked email), both computed by the host that runs the provider ([usage_account_identity]).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(goat2_contract_schema, derive(TS, JsonSchema))]
#[serde(rename_all = "camelCase")]
#[cfg_attr(goat2_contract_schema, ts(concrete(I = crate::ids::ProviderInstanceId)))]
pub struct ProviderWireUsage<I = String> {
    #[cfg_attr(goat2_contract_schema, ts(as = "crate::ids::ProviderInstanceId"))]
    #[cfg_attr(
        goat2_contract_schema,
        schemars(with = "crate::ids::ProviderInstanceId")
    )]
    pub provider_instance_id: I,
    pub checked_at: String,
    pub windows: Vec<ProviderUsageWindow>,
    /// As [ProviderUsageSnapshot::status]; absent-only.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "crate::serde_util::present_nonnull"
    )]
    #[cfg_attr(goat2_contract_schema, ts(optional))]
    #[cfg_attr(goat2_contract_schema, schemars(with = "ProviderUsageStatus"))]
    pub status: Option<ProviderUsageStatus>,
    /// Concise, secret-free diagnostic detail (for example why `status` is `unavailable`);
    /// absent-only (null invalid); older snapshots read as absent.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "crate::serde_util::present_nonnull"
    )]
    #[cfg_attr(goat2_contract_schema, ts(optional))]
    #[cfg_attr(goat2_contract_schema, schemars(with = "String"))]
    pub status_detail: Option<String>,
    /// Which provider account these limits belong to (lane goat2_p6_fleet_usage): an opaque key the
    /// host running the provider computes with [usage_account_identity] from its own sign-in data
    /// only. Readings from several machines are one account exactly when their keys are equal; a
    /// UI or another host never derives, guesses or rewrites one. Absent when the account is not
    /// known (no signed-in email, a custom endpoint, a driver that reports no account): such a
    /// reading is never merged with another. A key this build cannot read (wrong shape, not a
    /// string) reads as absent, never dropping the reading. Older hosts omit it.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "read_account_key"
    )]
    #[cfg_attr(goat2_contract_schema, ts(optional))]
    #[cfg_attr(
        goat2_contract_schema,
        schemars(
            with = "String",
            regex(pattern = r"^acct[1-9][0-9]{0,2}_[0-9a-f]{32}$")
        )
    )]
    pub account_key: Option<String>,
    /// The account as people may see it on every machine: the masked email
    /// (`b•••@example.com`), never the address. Present only with [Self::account_key]; a label
    /// not of that masked shape ([is_usage_account_label]: a raw email, empty, too long, control
    /// or space characters) or not a string reads as absent.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "read_account_label"
    )]
    #[cfg_attr(goat2_contract_schema, ts(optional))]
    #[cfg_attr(
        goat2_contract_schema,
        schemars(with = "String", length(min = 1, max = 96))
    )]
    pub account_label: Option<String>,
    /// How the instance reached its provider when these limits were read (Track C-2): its own
    /// login, or a custom endpoint whose limits belong to an upstream account the host cannot name
    /// (Codex through OpenCodex). With the window resets, a UI may say two custom-route readings
    /// without an account key are likely one account; it never merges them on this alone. Names no
    /// endpoint, plan or account. Absent from older hosts; a value this build cannot read reads as
    /// absent.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "read_route"
    )]
    #[cfg_attr(goat2_contract_schema, ts(optional))]
    pub route: Option<ProviderUsageRoute>,
    /// Paid credits of the account, when the provider reports them (Codex). Older hosts omit it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(goat2_contract_schema, ts(optional))]
    pub credits: Option<Box<ProviderCreditsSnapshot>>,
    /// Earned resets of the plan limits the account can still redeem (Codex). Older hosts omit it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(goat2_contract_schema, ts(optional))]
    pub reset_credits: Option<Box<ProviderResetCredits>>,
}

/// [ProviderWireUsage::route].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(goat2_contract_schema, derive(TS, JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum ProviderUsageRoute {
    /// The provider's own login on this machine.
    Native,
    /// A custom endpoint (`auth.endpoint`): the limits are its upstream account's.
    Custom,
}

impl<I> From<ProviderUsageSnapshot<I>> for ProviderWireUsage<I> {
    fn from(value: ProviderUsageSnapshot<I>) -> Self {
        Self {
            provider_instance_id: value.provider_instance_id,
            checked_at: value.checked_at,
            windows: value.windows,
            status: value.status,
            status_detail: sanitize_usage_status_detail(value.status_detail),
            account_key: None,
            account_label: None,
            route: None,
            credits: value.credits,
            reset_credits: value.reset_credits,
        }
    }
}

/// Longest [ProviderWireUsage::account_label], in characters.
pub const MAX_USAGE_ACCOUNT_LABEL_CHARS: usize = 96;

/// True for a key of the shape any rule version makes: `acct<version>_` and 32 lowercase hex.
pub fn is_usage_account_key(key: &str) -> bool {
    let Some(rest) = key.strip_prefix("acct") else {
        return false;
    };
    let Some((version, hex)) = rest.split_once('_') else {
        return false;
    };
    !version.is_empty()
        && version.len() <= 3
        && version.bytes().all(|b| b.is_ascii_digit())
        && !version.starts_with('0')
        && hex.len() == 32
        && hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// True for a label of the masked shape [usage_account_identity] makes (`b•••@domain`, maybe cut
/// with a trailing ellipsis): a raw email or any other text from a peer is not one.
pub fn is_usage_account_label(label: &str) -> bool {
    let mut chars = label.chars();
    let first = chars.next();
    first.is_some_and(|c| !c.is_whitespace() && c != '@')
        && chars.by_ref().take(3).all(|c| c == '\u{2022}')
        && chars.next() == Some('@')
        && !chars.clone().any(|c| c == '@')
        && label.chars().count() > 5
        && label.chars().count() <= MAX_USAGE_ACCOUNT_LABEL_CHARS
        && !label
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || is_hidden_format_char(c))
}

/// A string when the value is one; anything else (null, a number, an object) reads as absent so a
/// malformed optional field never drops the reading it is on.
#[derive(Deserialize)]
#[serde(untagged)]
enum LenientString {
    Text(String),
    Other(serde::de::IgnoredAny),
}

fn read_lenient<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    Ok(match LenientString::deserialize(d)? {
        LenientString::Text(text) => Some(text),
        LenientString::Other(_) => None,
    })
}

fn read_account_key<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    Ok(read_lenient(d)?.filter(|key| is_usage_account_key(key)))
}

fn read_account_label<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    Ok(read_lenient(d)?.filter(|label| is_usage_account_label(label)))
}

fn read_route<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<Option<ProviderUsageRoute>, D::Error> {
    Ok(match read_lenient(d)?.as_deref() {
        Some("native") => Some(ProviderUsageRoute::Native),
        Some("custom") => Some(ProviderUsageRoute::Custom),
        _ => None,
    })
}

mod non_neg_f64 {
    use serde::{Deserialize, Deserializer, Serializer, de, ser};

    pub fn check(value: f64) -> Result<f64, String> {
        if value.is_finite() && value >= 0.0 {
            Ok(value)
        } else {
            Err(format!(
                "expected a finite non-negative number, got {value}"
            ))
        }
    }

    pub fn serialize<S: Serializer>(value: &f64, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_f64(check(*value).map_err(<S::Error as ser::Error>::custom)?)
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(deserializer: D) -> Result<f64, D::Error> {
        check(f64::deserialize(deserializer)?).map_err(<D::Error as de::Error>::custom)
    }
}

mod non_neg_f64_opt {
    use serde::{Deserialize, Deserializer, Serializer, de, ser};

    pub fn serialize<S: Serializer>(value: &Option<f64>, serializer: S) -> Result<S::Ok, S::Error> {
        match value {
            Some(v) => serializer.serialize_some(
                &super::non_neg_f64::check(*v).map_err(<S::Error as ser::Error>::custom)?,
            ),
            None => serializer.serialize_none(),
        }
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(
        deserializer: D,
    ) -> Result<Option<f64>, D::Error> {
        let opt = Option::<f64>::deserialize(deserializer)?;
        match opt {
            Some(v) => super::non_neg_f64::check(v)
                .map(Some)
                .map_err(<D::Error as de::Error>::custom),
            None => Ok(None),
        }
    }
}

crate::open_enum! {
    /// Provider family recorded in the Usage Ledger.
    pub enum UsageLedgerProvider {
        Codex => "codex",
        Claude => "claude",
        Gemini => "gemini",
        Antigravity => "antigravity",
        OpenCode => "opencode",
        Cursor => "cursor",
        Grok => "grok",
        Pi => "pi",
        Omo => "omo",
        Other => "other",
    }
}

/// Time aggregation bucket for the Usage Ledger.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[cfg_attr(goat2_contract_schema, derive(TS, JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum UsageLedgerWindow {
    Today,
    Week7d,
    Month30d,
    Quarter90d,
    All,
}

/// Aggregated token and USD cost totals for a window or group in the Usage Ledger.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(goat2_contract_schema, derive(TS, JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct UsageLedgerAggregate {
    #[serde(with = "crate::serde_util::safe_u64")]
    #[cfg_attr(goat2_contract_schema, ts(as = "u64"))]
    #[cfg_attr(goat2_contract_schema, schemars(with = "u64"))]
    pub event_count: u64,
    #[serde(with = "crate::serde_util::safe_u64")]
    #[cfg_attr(goat2_contract_schema, ts(as = "u64"))]
    #[cfg_attr(goat2_contract_schema, schemars(with = "u64"))]
    pub input_tokens: u64,
    #[serde(with = "crate::serde_util::safe_u64")]
    #[cfg_attr(goat2_contract_schema, ts(as = "u64"))]
    #[cfg_attr(goat2_contract_schema, schemars(with = "u64"))]
    pub cache_read_tokens: u64,
    #[serde(with = "crate::serde_util::safe_u64")]
    #[cfg_attr(goat2_contract_schema, ts(as = "u64"))]
    #[cfg_attr(goat2_contract_schema, schemars(with = "u64"))]
    pub cache_write_tokens: u64,
    #[serde(with = "crate::serde_util::safe_u64")]
    #[cfg_attr(goat2_contract_schema, ts(as = "u64"))]
    #[cfg_attr(goat2_contract_schema, schemars(with = "u64"))]
    pub output_tokens: u64,
    #[serde(with = "crate::serde_util::safe_u64")]
    #[cfg_attr(goat2_contract_schema, ts(as = "u64"))]
    #[cfg_attr(goat2_contract_schema, schemars(with = "u64"))]
    pub reasoning_tokens: u64,
    #[serde(with = "crate::serde_util::safe_u64")]
    #[cfg_attr(goat2_contract_schema, ts(as = "u64"))]
    #[cfg_attr(goat2_contract_schema, schemars(with = "u64"))]
    pub total_tokens: u64,
    #[serde(with = "crate::serde_util::fraction")]
    #[cfg_attr(goat2_contract_schema, ts(as = "f64"))]
    #[cfg_attr(
        goat2_contract_schema,
        schemars(with = "f64", range(min = 0.0, max = 1.0))
    )]
    pub cache_hit_rate: f64,
    #[serde(with = "non_neg_f64")]
    #[cfg_attr(goat2_contract_schema, ts(as = "f64"))]
    #[cfg_attr(goat2_contract_schema, schemars(with = "f64", range(min = 0.0)))]
    pub estimated_cost_usd: f64,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "non_neg_f64_opt"
    )]
    #[cfg_attr(goat2_contract_schema, ts(as = "Option<f64>", optional))]
    #[cfg_attr(
        goat2_contract_schema,
        schemars(with = "Option<f64>", range(min = 0.0))
    )]
    pub reported_cost_usd: Option<f64>,
    #[serde(with = "non_neg_f64")]
    #[cfg_attr(goat2_contract_schema, ts(as = "f64"))]
    #[cfg_attr(goat2_contract_schema, schemars(with = "f64", range(min = 0.0)))]
    pub effective_cost_usd: f64,
    #[serde(with = "crate::serde_util::safe_u64")]
    #[cfg_attr(goat2_contract_schema, ts(as = "u64"))]
    #[cfg_attr(goat2_contract_schema, schemars(with = "u64"))]
    pub priced_event_count: u64,
    #[serde(with = "crate::serde_util::safe_u64")]
    #[cfg_attr(goat2_contract_schema, ts(as = "u64"))]
    #[cfg_attr(goat2_contract_schema, schemars(with = "u64"))]
    pub unpriced_event_count: u64,
}

/// Usage aggregated for a single provider.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(goat2_contract_schema, derive(TS, JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct UsageLedgerProviderRow {
    pub provider: UsageLedgerProvider,
    pub aggregate: UsageLedgerAggregate,
}

/// Usage aggregated for a single `(provider, model)` pair.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(goat2_contract_schema, derive(TS, JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct UsageLedgerModelRow {
    pub provider: UsageLedgerProvider,
    pub model: String,
    pub aggregate: UsageLedgerAggregate,
}

/// Usage aggregated for a single `(day, provider)` pair (`day` formatted `YYYY-MM-DD`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(goat2_contract_schema, derive(TS, JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct UsageLedgerDailyRow {
    pub day: String,
    pub provider: UsageLedgerProvider,
    /// Distinct sessions of this provider with usage on this day. Absent from older hosts.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "crate::serde_util::safe_u64_opt"
    )]
    #[cfg_attr(goat2_contract_schema, ts(as = "Option<u64>", optional))]
    #[cfg_attr(goat2_contract_schema, schemars(with = "Option<u64>"))]
    pub session_count: Option<u64>,
    pub aggregate: UsageLedgerAggregate,
}

/// Most [UsageLedgerBucket::by_hour] rows a host sends (24 hours times 16 providers).
pub const MAX_USAGE_LEDGER_HOURLY_ROWS: usize = 24 * 16;

/// Usage aggregated for a single `(hour, provider)` pair of the host's current calendar day. `hour` is
/// formatted `YYYY-MM-DDTHH` in the same time zone as [UsageLedgerDailyRow::day].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(goat2_contract_schema, derive(TS, JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct UsageLedgerHourlyRow {
    pub hour: String,
    pub provider: UsageLedgerProvider,
    /// Distinct sessions of this provider with usage in this hour.
    #[serde(with = "crate::serde_util::safe_u64")]
    #[cfg_attr(goat2_contract_schema, ts(as = "u64"))]
    #[cfg_attr(goat2_contract_schema, schemars(with = "u64"))]
    pub session_count: u64,
    pub aggregate: UsageLedgerAggregate,
}

/// Usage aggregated for a single `(provider, sessionId)` pair.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(goat2_contract_schema, derive(TS, JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct UsageLedgerSessionRow {
    pub provider: UsageLedgerProvider,
    pub session_id: String,
    pub models: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(goat2_contract_schema, ts(optional))]
    pub first_seen: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(goat2_contract_schema, ts(optional))]
    pub last_seen: Option<String>,
    pub aggregate: UsageLedgerAggregate,
}

/// Complete grouped Usage Ledger report for one time window.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(goat2_contract_schema, derive(TS, JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct UsageLedgerBucket {
    pub window: UsageLedgerWindow,
    pub totals: UsageLedgerAggregate,
    pub by_provider: Vec<UsageLedgerProviderRow>,
    pub by_model: Vec<UsageLedgerModelRow>,
    pub by_day: Vec<UsageLedgerDailyRow>,
    pub by_session: Vec<UsageLedgerSessionRow>,
    /// Hourly rows of the current day, on the `today` bucket only, at most
    /// [MAX_USAGE_LEDGER_HOURLY_ROWS]. Absent when empty and from older hosts.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[cfg_attr(
        goat2_contract_schema,
        ts(optional, as = "Option<Vec<UsageLedgerHourlyRow>>")
    )]
    #[cfg_attr(goat2_contract_schema, schemars(length(max = 384)))]
    pub by_hour: Vec<UsageLedgerHourlyRow>,
}

/// Multi-window Usage Ledger snapshot produced by the host.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(goat2_contract_schema, derive(TS, JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct UsageLedgerSnapshot {
    pub generated_at: String,
    pub today: UsageLedgerBucket,
    #[serde(rename = "week7d")]
    pub week_7d: UsageLedgerBucket,
    #[serde(rename = "month30d")]
    pub month_30d: UsageLedgerBucket,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        rename = "quarter90d"
    )]
    #[cfg_attr(goat2_contract_schema, ts(optional))]
    pub quarter_90d: Option<UsageLedgerBucket>,
    pub all: UsageLedgerBucket,
}

/// The totals of every window of one machine's ledger.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(goat2_contract_schema, derive(TS, JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct UsageLedgerWindowTotals {
    pub today: UsageLedgerAggregate,
    #[serde(rename = "week7d")]
    pub week_7d: UsageLedgerAggregate,
    #[serde(rename = "month30d")]
    pub month_30d: UsageLedgerAggregate,
    /// Absent when the machine's ledger has no 90-day window (older hosts).
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        rename = "quarter90d"
    )]
    #[cfg_attr(goat2_contract_schema, ts(optional))]
    pub quarter_90d: Option<UsageLedgerAggregate>,
    pub all: UsageLedgerAggregate,
}
