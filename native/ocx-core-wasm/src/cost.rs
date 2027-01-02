//! Pure zero-I/O token-to-cost calculation for `ocx-core-wasm`.
//!
//! Matches `src/usage/{cost,entry-cost,provider-cost}.ts` without OS I/O, network, clock,
//! or randomness, using 64-bit integer-safe token arithmetic above `2^32` and IEEE-754 f64.

use serde::{Deserialize, Serialize};

use crate::quota::MAX_SAFE_JS_INTEGER;

pub const CACHE_WRITE_1H_OVER_5M: f64 = 2.0 / 1.25;
pub const MAX_COST_TOKENS: u64 = 1_000_000_000_000;
pub const MAX_COST4_RATE: f64 = 1_000_000.0;
pub const MAX_CREDIT_PRICE_USD: f64 = 1_000_000.0;
pub const MAX_PROVIDER_CREDITS: f64 = 1_000_000_000.0;
pub const MICRO_USD_SCALE: f64 = 1_000_000.0;

#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Cost4 {
    pub input: f64,
    pub output: f64,
    pub cache_read: f64,
    pub cache_write: f64,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
pub struct ExtraTokenRates {
    pub reasoning: Option<f64>,
    pub audio_input: Option<f64>,
    pub audio_output: Option<f64>,
    pub image_input: Option<f64>,
    pub image_output: Option<f64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum UsageStatus {
    #[default]
    Reported,
    Estimated,
    Unreported,
    Unsupported,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UsageTokenCounts {
    pub input_tokens: f64,
    pub output_tokens: f64,
    pub cached_input_tokens: Option<f64>,
    pub cache_read_input_tokens: Option<f64>,
    pub cache_creation_input_tokens: Option<f64>,
    pub cache_creation_1h_input_tokens: Option<f64>,
    pub reasoning_output_tokens: Option<f64>,
    pub audio_input_tokens: Option<f64>,
    pub audio_output_tokens: Option<f64>,
    pub image_input_tokens: Option<f64>,
    pub image_output_tokens: Option<f64>,
    pub provider_credits: Option<f64>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CostTokens {
    pub input: f64,
    pub output: f64,
    pub cache_read: f64,
    pub cache_write: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cache_write_1h: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub audio_input: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub audio_output: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image_input: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image_output: Option<f64>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct CostTokensU64 {
    pub input: u64,
    pub output: u64,
    pub cache_read: u64,
    pub cache_write: u64,
    pub cache_write_1h: Option<u64>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CostBreakdown {
    pub input: f64,
    pub output: f64,
    pub cache_read: f64,
    pub cache_write: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audio: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image: Option<f64>,
    pub total: f64,
}

pub type ProviderCost = Cost4;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PromptLengthComparison {
    Gt,
    Gte,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ConfirmedPriorityRelation {
    Exclusive,
    LowerBound,
    Stack,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ContextTierName {
    Long,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum PromptLengthMode {
    Automatic,
    Flat,
    Custom,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RawPromptLengthPricing {
    mode: PromptLengthMode,
    threshold_tokens: Option<f64>,
    comparison: Option<PromptLengthComparison>,
    rates: Option<Cost4>,
}

impl TryFrom<RawPromptLengthPricing> for PromptLengthPricing {
    type Error = &'static str;

    fn try_from(raw: RawPromptLengthPricing) -> Result<Self, Self::Error> {
        let has_custom =
            raw.threshold_tokens.is_some() || raw.comparison.is_some() || raw.rates.is_some();
        match raw.mode {
            PromptLengthMode::Automatic if !has_custom => Ok(Self::Automatic),
            PromptLengthMode::Flat if !has_custom => Ok(Self::Flat),
            PromptLengthMode::Custom => Ok(Self::Custom {
                threshold_tokens: raw.threshold_tokens.ok_or("missing thresholdTokens")?,
                comparison: raw.comparison.ok_or("missing comparison")?,
                rates: raw.rates.ok_or("missing rates")?,
            }),
            _ => Err("unexpected custom fields on non-custom promptLengthPricing"),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "mode",
    rename_all = "lowercase",
    try_from = "RawPromptLengthPricing"
)]
pub enum PromptLengthPricing {
    Automatic,
    Flat,
    #[serde(rename_all = "camelCase")]
    Custom {
        threshold_tokens: f64,
        comparison: PromptLengthComparison,
        rates: Cost4,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ContextTierRule {
    pub threshold_input_tokens: f64,
    pub inclusive: bool,
    pub multiplier: Cost4,
    pub confirmed_priority_relation: Option<ConfirmedPriorityRelation>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PriceEntrySource {
    User,
    Catalog,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PriceTableEntry {
    pub provider: String,
    pub model_id: String,
    pub cost4: Cost4,
    pub extra_rates: Option<ExtraTokenRates>,
    pub prompt_length_pricing: Option<PromptLengthPricing>,
    pub context_tier: Option<ContextTierRule>,
    pub multiplier: Option<f64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(tag = "source", rename_all = "kebab-case")]
pub enum CreditBilling {
    #[serde(rename_all = "camelCase")]
    ProviderCredits {
        provider_credits: f64,
        credit_price_usd: f64,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UnpricedReason {
    UnmeasuredUsage,
    InvalidUsage,
    TokensOutOfBounds,
    MissingPrice,
    InvalidPrice,
    CreditUnrepresentable,
    Overflow,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CostError {
    InvalidTokens,
    TokensOutOfBounds,
    InvalidRates,
    Overflow,
}

impl std::fmt::Display for CostError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let msg = match self {
            Self::InvalidTokens => "token counts must be finite non-negative numbers",
            Self::TokensOutOfBounds => "token counts exceed MAX_COST_TOKENS",
            Self::InvalidRates => "price rates must be finite non-negative numbers",
            Self::Overflow => "cost calculation overflowed finite f64 range",
        };
        f.write_str(msg)
    }
}

impl std::error::Error for CostError {}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
pub struct UsageCostRequest {
    pub usage_status: UsageStatus,
    pub usage: Option<UsageTokenCounts>,
    pub tokens: Option<CostTokens>,
    pub provider: Option<String>,
    pub model_id: Option<String>,
    pub cost4: Option<Cost4>,
    pub extra_rates: Option<ExtraTokenRates>,
    pub price_table: Option<Vec<PriceTableEntry>>,
    pub user_overlays: Option<Vec<PriceTableEntry>>,
    pub prompt_length_pricing: Option<PromptLengthPricing>,
    pub context_tier: Option<ContextTierRule>,
    pub confirmed_fast: bool,
    pub priority_multiplier: Option<f64>,
    pub ultrafast_multiplier: Option<f64>,
    pub credit_price_usd: Option<f64>,
    pub reported_provider_cost: Option<ProviderCost>,
    pub accept_reported_cost: bool,
    pub cache_observed: Option<bool>,
    pub observed_input_tokens: Option<f64>,
    pub cache_read_tokens: Option<f64>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageCostResponse {
    pub priced: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unpriced_reason: Option<UnpricedReason>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tokens: Option<CostTokens>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost: Option<CostBreakdown>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub price_source: Option<PriceEntrySource>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_tier: Option<ContextTierName>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom_threshold_applied: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub priority_multiplier: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub priority_lower_bound: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub billing: Option<CreditBilling>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reported_cost: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_hit_rate: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SumProviderCostsRequest {
    pub readings: Vec<Option<ProviderCost>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SumProviderCostsResponse {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost: Option<ProviderCost>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total: Option<f64>,
}

fn norm_zero(v: f64) -> f64 {
    if v == 0.0 { 0.0 } else { v }
}

pub fn finite_non_negative(v: f64) -> bool {
    v.is_finite() && v >= 0.0
}

pub fn is_measured_status(status: UsageStatus) -> bool {
    matches!(status, UsageStatus::Reported | UsageStatus::Estimated)
}

fn all_ok(xs: &[f64]) -> bool {
    xs.iter().copied().all(finite_non_negative)
}

pub fn valid_cost4(c: &Cost4) -> bool {
    all_ok(&[c.input, c.output, c.cache_read, c.cache_write])
}

fn extra_rate_list(e: &ExtraTokenRates) -> [Option<f64>; 5] {
    let ExtraTokenRates {
        reasoning,
        audio_input,
        audio_output,
        image_input,
        image_output,
    } = *e;
    [
        reasoning,
        audio_input,
        audio_output,
        image_input,
        image_output,
    ]
}

pub fn has_non_zero_cost(c: &Cost4, extra: Option<&ExtraTokenRates>) -> bool {
    [c.input, c.output, c.cache_read, c.cache_write]
        .into_iter()
        .any(|r| r != 0.0)
        || extra.is_some_and(|e| extra_rate_list(e).into_iter().flatten().any(|r| r != 0.0))
}

pub fn valid_extra_rates(e: &ExtraTokenRates) -> bool {
    extra_rate_list(e)
        .into_iter()
        .flatten()
        .all(finite_non_negative)
}

pub fn scale_cost4(c: Cost4, k: f64) -> Cost4 {
    Cost4 {
        input: norm_zero(c.input * k),
        output: norm_zero(c.output * k),
        cache_read: norm_zero(c.cache_read * k),
        cache_write: norm_zero(c.cache_write * k),
    }
}

pub fn usd_to_micro_usd(usd: f64) -> Option<i128> {
    if !usd.is_finite() {
        return None;
    }
    let scaled = (usd * MICRO_USD_SCALE).round();
    (scaled.is_finite() && scaled.abs() <= (i128::MAX as f64 / 2.0)).then_some(scaled as i128)
}

fn subtract_cached(input: f64, cache_read: f64, cache_write: f64) -> Option<f64> {
    let max_safe = MAX_SAFE_JS_INTEGER as f64;
    if [input, cache_read, cache_write]
        .into_iter()
        .all(|v| v.fract() == 0.0 && v <= max_safe)
    {
        let cached = (cache_read as u64).checked_add(cache_write as u64)?;
        return (input as u64).checked_sub(cached).map(|n| n as f64);
    }
    let cached = cache_read + cache_write;
    (cached.is_finite() && cached <= input).then(|| norm_zero((input - cached).max(0.0)))
}

pub fn normalize_cost_tokens(usage: &UsageTokenCounts) -> Option<CostTokens> {
    let (input, output) = (usage.input_tokens, usage.output_tokens);
    let cache_write = usage.cache_creation_input_tokens.unwrap_or(0.0);
    let primary_read = usage
        .cache_read_input_tokens
        .or(usage.cached_input_tokens)
        .unwrap_or(0.0);
    let mut candidates = [primary_read, f64::NAN];
    let mut len = 1usize;
    if usage.cache_read_input_tokens.is_none()
        && let (Some(cached), Some(created)) =
            (usage.cached_input_tokens, usage.cache_creation_input_tokens)
    {
        candidates[1] = (cached - created).max(0.0);
        len = 2;
    }
    for &cache_read in &candidates[..len] {
        if !all_ok(&[input, output, cache_read, cache_write]) {
            return None;
        }
        let Some(uncached) = subtract_cached(input, cache_read, cache_write) else {
            continue;
        };
        let cache_write_1h = usage
            .cache_creation_1h_input_tokens
            .filter(|&w| finite_non_negative(w) && w > 0.0)
            .map(|w| w.min(cache_write));
        return normalize_direct_tokens(&CostTokens {
            input: uncached,
            output,
            cache_read,
            cache_write,
            cache_write_1h,
            reasoning: usage.reasoning_output_tokens,
            audio_input: usage.audio_input_tokens,
            audio_output: usage.audio_output_tokens,
            image_input: usage.image_input_tokens,
            image_output: usage.image_output_tokens,
        });
    }
    None
}

fn token_buckets(t: &CostTokens) -> [f64; 10] {
    [
        t.input,
        t.output,
        t.cache_read,
        t.cache_write,
        t.cache_write_1h.unwrap_or(0.0),
        t.reasoning.unwrap_or(0.0),
        t.audio_input.unwrap_or(0.0),
        t.audio_output.unwrap_or(0.0),
        t.image_input.unwrap_or(0.0),
        t.image_output.unwrap_or(0.0),
    ]
}

fn normalize_direct_tokens(t: &CostTokens) -> Option<CostTokens> {
    all_ok(&token_buckets(t)).then(|| CostTokens {
        input: norm_zero(t.input),
        output: norm_zero(t.output),
        cache_read: norm_zero(t.cache_read),
        cache_write: norm_zero(t.cache_write),
        cache_write_1h: t.cache_write_1h.map(norm_zero),
        reasoning: t.reasoning.map(norm_zero),
        audio_input: t.audio_input.map(norm_zero),
        audio_output: t.audio_output.map(norm_zero),
        image_input: t.image_input.map(norm_zero),
        image_output: t.image_output.map(norm_zero),
    })
}

pub fn cost_tokens_within_bound(tokens: &CostTokens) -> bool {
    let max_tok = MAX_COST_TOKENS as f64;
    token_buckets(tokens)
        .into_iter()
        .all(|v| finite_non_negative(v) && v <= max_tok)
}

pub fn calculate_cost_u64(
    tokens: &CostTokensU64,
    cost4: &Cost4,
) -> Result<CostBreakdown, CostError> {
    let max = tokens
        .input
        .max(tokens.output)
        .max(tokens.cache_read)
        .max(tokens.cache_write)
        .max(tokens.cache_write_1h.unwrap_or(0));
    if max > MAX_COST_TOKENS {
        return Err(CostError::TokensOutOfBounds);
    }
    let converted = CostTokens {
        input: tokens.input as f64,
        output: tokens.output as f64,
        cache_read: tokens.cache_read as f64,
        cache_write: tokens.cache_write as f64,
        cache_write_1h: tokens
            .cache_write_1h
            .filter(|&w| w > 0)
            .map(|w| w.min(tokens.cache_write) as f64),
        ..Default::default()
    };
    calculate_cost(&converted, cost4, None)
}

fn scaled(rate: f64, tok: f64) -> f64 {
    norm_zero(rate * tok / 1_000_000.0)
}

fn modality_cost(
    in_r: Option<f64>,
    out_r: Option<f64>,
    in_t: Option<f64>,
    out_t: Option<f64>,
) -> Option<f64> {
    (in_r.is_some() || out_r.is_some()).then(|| {
        norm_zero(
            scaled(in_r.unwrap_or(0.0), in_t.unwrap_or(0.0))
                + scaled(out_r.unwrap_or(0.0), out_t.unwrap_or(0.0)),
        )
    })
}

pub fn calculate_cost(
    tokens: &CostTokens,
    cost4: &Cost4,
    extra: Option<&ExtraTokenRates>,
) -> Result<CostBreakdown, CostError> {
    if !all_ok(&token_buckets(tokens)) {
        return Err(CostError::InvalidTokens);
    }
    if !cost_tokens_within_bound(tokens) {
        return Err(CostError::TokensOutOfBounds);
    }
    if !valid_cost4(cost4) || extra.is_some_and(|e| !valid_extra_rates(e)) {
        return Err(CostError::InvalidRates);
    }
    let (input, output, cache_read) = (
        scaled(cost4.input, tokens.input),
        scaled(cost4.output, tokens.output),
        scaled(cost4.cache_read, tokens.cache_read),
    );
    let w1h = tokens.cache_write_1h.unwrap_or(0.0).min(tokens.cache_write);
    let cache_write = norm_zero(
        (cost4.cache_write * (tokens.cache_write - w1h)
            + cost4.cache_write * CACHE_WRITE_1H_OVER_5M * w1h)
            / 1_000_000.0,
    );
    let reasoning = extra
        .and_then(|e| e.reasoning)
        .map(|r| scaled(r, tokens.reasoning.unwrap_or(0.0)));
    let audio = extra.and_then(|e| {
        modality_cost(
            e.audio_input,
            e.audio_output,
            tokens.audio_input,
            tokens.audio_output,
        )
    });
    let image = extra.and_then(|e| {
        modality_cost(
            e.image_input,
            e.image_output,
            tokens.image_input,
            tokens.image_output,
        )
    });
    let total = norm_zero(
        input
            + output
            + cache_read
            + cache_write
            + reasoning.unwrap_or(0.0)
            + audio.unwrap_or(0.0)
            + image.unwrap_or(0.0),
    );
    if !total.is_finite() {
        return Err(CostError::Overflow);
    }
    Ok(CostBreakdown {
        input,
        output,
        cache_read,
        cache_write,
        reasoning,
        audio,
        image,
        total,
    })
}

pub fn provider_cost_total(cost: &ProviderCost) -> f64 {
    norm_zero(cost.input + cost.output + cost.cache_read + cost.cache_write)
}

pub fn valid_provider_cost(cost: &ProviderCost) -> Option<ProviderCost> {
    valid_cost4(cost)
        .then(|| scale_cost4(*cost, 1.0))
        .filter(|n| provider_cost_total(n).is_finite())
}

pub fn sum_provider_costs(readings: &[Option<ProviderCost>]) -> Option<ProviderCost> {
    if readings.is_empty() {
        return None;
    }
    let mut sum = ProviderCost::default();
    for reading in readings {
        let valid = valid_provider_cost(reading.as_ref()?)?;
        sum.input += valid.input;
        sum.output += valid.output;
        sum.cache_read += valid.cache_read;
        sum.cache_write += valid.cache_write;
    }
    valid_provider_cost(&sum)
}

pub fn calculate_cache_hit_rate(
    cache_observed: bool,
    observed_input_tokens: f64,
    cache_read_tokens: f64,
) -> Option<f64> {
    (cache_observed
        && observed_input_tokens.is_finite()
        && observed_input_tokens > 0.0
        && cache_read_tokens.is_finite())
    .then(|| norm_zero((cache_read_tokens / observed_input_tokens).clamp(0.0, 1.0)))
}

pub fn is_long_context(rule: &ContextTierRule, raw_input_tokens: f64) -> bool {
    raw_input_tokens.is_finite()
        && rule.threshold_input_tokens.is_finite()
        && if rule.inclusive {
            raw_input_tokens >= rule.threshold_input_tokens
        } else {
            raw_input_tokens > rule.threshold_input_tokens
        }
}

#[derive(Default)]
struct PromptLengthOutcome {
    cost4: Cost4,
    context_tier: Option<ContextTierName>,
    priority_lower_bound: bool,
    custom_threshold_applied: bool,
}

fn apply_prompt_length_pricing(
    cost4: Cost4,
    raw_input: Option<f64>,
    confirmed_fast: bool,
    policy: Option<PromptLengthPricing>,
    rule: Option<ContextTierRule>,
) -> Result<PromptLengthOutcome, UnpricedReason> {
    let unchanged = PromptLengthOutcome {
        cost4,
        ..Default::default()
    };
    let rel = rule.and_then(|r| r.confirmed_priority_relation);
    let is_excl = confirmed_fast && rel == Some(ConfirmedPriorityRelation::Exclusive);
    let is_floor = confirmed_fast && rel == Some(ConfirmedPriorityRelation::LowerBound);
    match policy {
        Some(PromptLengthPricing::Flat) => return Ok(unchanged),
        Some(PromptLengthPricing::Custom {
            threshold_tokens,
            comparison,
            rates,
        }) => {
            if !finite_non_negative(threshold_tokens) || !valid_cost4(&rates) {
                return Err(UnpricedReason::InvalidPrice);
            }
            let crossed = raw_input.is_some_and(|raw| {
                raw.is_finite()
                    && match comparison {
                        PromptLengthComparison::Gte => raw >= threshold_tokens,
                        PromptLengthComparison::Gt => raw > threshold_tokens,
                    }
            });
            if !crossed || is_excl {
                return Ok(unchanged);
            }
            return Ok(PromptLengthOutcome {
                cost4: rates,
                context_tier: None,
                priority_lower_bound: is_floor,
                custom_threshold_applied: true,
            });
        }
        Some(PromptLengthPricing::Automatic) | None => {}
    }
    let (Some(raw), Some(rule)) = (raw_input, rule) else {
        return Ok(unchanged);
    };
    if !valid_cost4(&rule.multiplier) {
        return Err(UnpricedReason::InvalidPrice);
    }
    if !is_long_context(&rule, raw) || is_excl {
        return Ok(unchanged);
    }
    let m = rule.multiplier;
    Ok(PromptLengthOutcome {
        cost4: Cost4 {
            input: norm_zero(cost4.input * m.input),
            output: norm_zero(cost4.output * m.output),
            cache_read: norm_zero(cost4.cache_read * m.cache_read),
            cache_write: norm_zero(cost4.cache_write * m.cache_write),
        },
        context_tier: Some(ContextTierName::Long),
        priority_lower_bound: is_floor,
        custom_threshold_applied: false,
    })
}

struct ResolvedRates {
    cost4: Cost4,
    extra_rates: Option<ExtraTokenRates>,
    prompt_length_pricing: Option<PromptLengthPricing>,
    context_tier: Option<ContextTierRule>,
    source: PriceEntrySource,
}

fn resolve_entry(
    entry: &PriceTableEntry,
    cost4: Cost4,
    source: PriceEntrySource,
    req: &UsageCostRequest,
) -> Result<ResolvedRates, UnpricedReason> {
    if !valid_cost4(&entry.cost4)
        || entry
            .extra_rates
            .as_ref()
            .is_some_and(|e| !valid_extra_rates(e))
    {
        return Err(UnpricedReason::InvalidPrice);
    }
    Ok(ResolvedRates {
        cost4,
        extra_rates: entry.extra_rates.or(req.extra_rates),
        prompt_length_pricing: entry.prompt_length_pricing.or(req.prompt_length_pricing),
        context_tier: entry.context_tier.or(req.context_tier),
        source,
    })
}

fn resolve_rates(req: &UsageCostRequest) -> Result<Option<ResolvedRates>, UnpricedReason> {
    if let Some(cost4) = req.cost4 {
        if !valid_cost4(&cost4)
            || req
                .extra_rates
                .as_ref()
                .is_some_and(|e| !valid_extra_rates(e))
        {
            return Err(UnpricedReason::InvalidPrice);
        }
        return Ok(Some(ResolvedRates {
            cost4,
            extra_rates: req.extra_rates,
            prompt_length_pricing: req.prompt_length_pricing,
            context_tier: req.context_tier,
            source: PriceEntrySource::Catalog,
        }));
    }
    let (Some(p), Some(m)) = (req.provider.as_deref(), req.model_id.as_deref()) else {
        return Ok(None);
    };
    if let Some(e) = req
        .user_overlays
        .as_deref()
        .and_then(|l| l.iter().find(|e| e.provider == p && e.model_id == m))
    {
        return resolve_entry(e, e.cost4, PriceEntrySource::User, req).map(Some);
    }
    let Some(e) = req
        .price_table
        .as_deref()
        .and_then(|l| l.iter().find(|e| e.provider == p && e.model_id == m))
    else {
        return Ok(None);
    };
    let mut resolved = resolve_entry(e, e.cost4, PriceEntrySource::Catalog, req)?;
    if !has_non_zero_cost(&e.cost4, e.extra_rates.as_ref()) {
        return Ok(None);
    }
    if let Some(k) = e.multiplier {
        if !k.is_finite() || k <= 0.0 || k > 1_000.0 {
            return Err(UnpricedReason::InvalidPrice);
        }
        resolved.cost4 = scale_cost4(e.cost4, k);
    }
    Ok(Some(resolved))
}

enum CreditResolution {
    Absent,
    Billed(CostBreakdown, CreditBilling),
    Unrepresentable,
}

fn evaluate_credit_cost(
    credit_price_usd: Option<f64>,
    usage: Option<&UsageTokenCounts>,
) -> CreditResolution {
    let (Some(price), Some(usage)) = (credit_price_usd, usage) else {
        return CreditResolution::Absent;
    };
    let Some(credits) = usage.provider_credits else {
        return if usage.output_tokens == 0.0 {
            CreditResolution::Unrepresentable
        } else {
            CreditResolution::Absent
        };
    };
    let total = norm_zero(credits * price);
    if !finite_non_negative(credits)
        || credits > MAX_PROVIDER_CREDITS
        || !finite_non_negative(price)
        || price > MAX_CREDIT_PRICE_USD
        || !total.is_finite()
    {
        return CreditResolution::Unrepresentable;
    }
    CreditResolution::Billed(
        CostBreakdown {
            total,
            ..Default::default()
        },
        CreditBilling::ProviderCredits {
            provider_credits: norm_zero(credits),
            credit_price_usd: norm_zero(price),
        },
    )
}

fn apply_speed_multipliers(
    req: &UsageCostRequest,
    prompt_len: &PromptLengthOutcome,
    relation: Option<ConfirmedPriorityRelation>,
) -> Result<(Cost4, Option<f64>, bool), UnpricedReason> {
    let mut cost4 = prompt_len.cost4;
    let mut applied_priority = None;
    let mut lower_bound = prompt_len.priority_lower_bound;
    let non_stack_long =
        prompt_len.context_tier.is_some() && relation != Some(ConfirmedPriorityRelation::Stack);
    if let Some(uf) = req.ultrafast_multiplier {
        if !uf.is_finite() || uf <= 0.0 {
            return Err(UnpricedReason::InvalidPrice);
        }
        if non_stack_long {
            lower_bound = true;
        } else {
            cost4 = scale_cost4(cost4, uf);
        }
    } else if let Some(pm) = req.priority_multiplier {
        if !pm.is_finite() || pm <= 0.0 {
            return Err(UnpricedReason::InvalidPrice);
        }
        let blocked_custom = prompt_len.custom_threshold_applied
            && req.confirmed_fast
            && relation == Some(ConfirmedPriorityRelation::LowerBound);
        if !non_stack_long && !blocked_custom && pm != 1.0 {
            cost4 = scale_cost4(cost4, pm);
            applied_priority = Some(pm);
        }
    }
    Ok((cost4, applied_priority, lower_bound))
}

fn reported_cost_fallback(
    req: &UsageCostRequest,
    normalized: Option<CostTokens>,
    cache_hit_rate: Option<f64>,
) -> Option<UsageCostResponse> {
    let credit_absent = matches!(
        evaluate_credit_cost(req.credit_price_usd, req.usage.as_ref()),
        CreditResolution::Absent
    );
    if !req.accept_reported_cost || normalized.is_none() || !credit_absent {
        return None;
    }
    let v = valid_provider_cost(req.reported_provider_cost.as_ref()?)?;
    let cost = CostBreakdown {
        input: v.input,
        output: v.output,
        cache_read: v.cache_read,
        cache_write: v.cache_write,
        total: provider_cost_total(&v),
        ..Default::default()
    };
    Some(UsageCostResponse {
        priced: true,
        tokens: normalized,
        cost: Some(cost),
        reported_cost: Some(true),
        cache_hit_rate,
        ..Default::default()
    })
}

fn try_evaluate_usage_cost(
    req: &UsageCostRequest,
    hit_rate: Option<f64>,
    tokens_out: &mut Option<CostTokens>,
) -> Result<UsageCostResponse, UnpricedReason> {
    if !is_measured_status(req.usage_status) {
        return Err(UnpricedReason::UnmeasuredUsage);
    }
    let normalized = match (req.tokens.as_ref(), req.usage.as_ref()) {
        (Some(t), _) => normalize_direct_tokens(t),
        (None, Some(u)) => normalize_cost_tokens(u),
        (None, None) => return Err(UnpricedReason::InvalidUsage),
    };
    *tokens_out = normalized;
    let Some(resolved) = resolve_rates(req)? else {
        return reported_cost_fallback(req, normalized, hit_rate)
            .ok_or(UnpricedReason::MissingPrice);
    };
    let raw_input = req
        .usage
        .map(|u| u.input_tokens)
        .or_else(|| normalized.map(|t| t.input + t.cache_read + t.cache_write));
    let prompt_len = apply_prompt_length_pricing(
        resolved.cost4,
        raw_input,
        req.confirmed_fast,
        resolved.prompt_length_pricing,
        resolved.context_tier,
    )?;
    let rel = resolved
        .context_tier
        .and_then(|r| r.confirmed_priority_relation);
    let (eff_cost4, applied_priority, lower_bound) =
        apply_speed_multipliers(req, &prompt_len, rel)?;
    let mut resp = UsageCostResponse {
        priced: true,
        tokens: normalized,
        price_source: Some(resolved.source),
        context_tier: prompt_len.context_tier,
        custom_threshold_applied: prompt_len.custom_threshold_applied.then_some(true),
        priority_multiplier: applied_priority,
        cache_hit_rate: hit_rate,
        ..Default::default()
    };
    match evaluate_credit_cost(req.credit_price_usd, req.usage.as_ref()) {
        CreditResolution::Unrepresentable => return Err(UnpricedReason::CreditUnrepresentable),
        CreditResolution::Billed(cost, billing) => {
            resp.cost = Some(cost);
            resp.billing = Some(billing);
            return Ok(resp);
        }
        CreditResolution::Absent => {}
    }
    let tokens = normalized.ok_or(UnpricedReason::InvalidUsage)?;
    let cost =
        calculate_cost(&tokens, &eff_cost4, resolved.extra_rates.as_ref()).map_err(
            |e| match e {
                CostError::InvalidTokens => UnpricedReason::InvalidUsage,
                CostError::TokensOutOfBounds => UnpricedReason::TokensOutOfBounds,
                CostError::InvalidRates => UnpricedReason::InvalidPrice,
                CostError::Overflow => UnpricedReason::Overflow,
            },
        )?;
    resp.cost = Some(cost);
    resp.priority_lower_bound = lower_bound.then_some(true);
    Ok(resp)
}

pub fn evaluate_usage_cost(req: &UsageCostRequest) -> UsageCostResponse {
    let hit_rate = match (
        req.cache_observed,
        req.observed_input_tokens,
        req.cache_read_tokens,
    ) {
        (Some(obs), Some(inp), Some(read)) => calculate_cache_hit_rate(obs, inp, read),
        _ => None,
    };
    let mut tokens = None;
    try_evaluate_usage_cost(req, hit_rate, &mut tokens).unwrap_or_else(|r| UsageCostResponse {
        priced: false,
        unpriced_reason: Some(r),
        tokens,
        cache_hit_rate: hit_rate,
        ..Default::default()
    })
}
