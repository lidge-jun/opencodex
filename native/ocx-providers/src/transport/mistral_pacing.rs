//! Pure deterministic-clock Mistral budget pacing & request pacing interval calculations.
//! Zero wall-clock sleeps or global clocks.
//! Mirrors `src/providers/mistral-transport.ts` and `src/providers/request-pacing.ts`.

use std::sync::atomic::{AtomicU64, Ordering};

use ocx_wire::JsonValue;

use crate::ordered_map::OrderedMap;
use crate::state::sha256_hex;

pub const MAX_IDENTITIES: usize = 128;
pub const DEFAULT_MAX_WAIT_MS: u64 = 60_000;
pub const MINUTE_MS: u64 = 60_000;

/// Injectable deterministic millisecond clock (zero wall-clock sleeps).
pub trait Clock {
    fn now_ms(&self) -> u64;
}

/// Deterministic manual clock for pure unit and parity tests.
#[derive(Debug, Default)]
pub struct ManualClock {
    now: AtomicU64,
}

impl ManualClock {
    pub fn new(initial_ms: u64) -> Self {
        Self {
            now: AtomicU64::new(initial_ms),
        }
    }

    pub fn advance(&self, delta_ms: u64) {
        self.now.fetch_add(delta_ms, Ordering::SeqCst);
    }

    pub fn set(&self, ms: u64) {
        self.now.store(ms, Ordering::SeqCst);
    }
}

impl Clock for ManualClock {
    fn now_ms(&self) -> u64 {
        self.now.load(Ordering::SeqCst)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MistralMinuteRefusal {
    Temporary,
    ChargeAboveAllowance,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PacingOverloadReason {
    QueueFull,
    QueueExpired,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PacingDecision {
    Admit {
        probe_generation: Option<u64>,
    },
    WaitMs(u64),
    WaitForProbe {
        max_remaining_ms: u64,
    },
    Overload {
        reason: PacingOverloadReason,
        retry_after_secs: u64,
    },
}

#[derive(Debug, Clone, Default)]
pub struct RequestPacingRule {
    pub requests_per_minute: Option<f64>,
    pub min_interval_ms: Option<f64>,
    pub max_concurrent_requests: Option<f64>,
}

pub fn normalized_interval_ms(rule: Option<&RequestPacingRule>) -> f64 {
    let Some(rule) = rule else { return 0.0 };
    let rpm_interval = rule
        .requests_per_minute
        .filter(|&v| v.is_finite() && v > 0.0)
        .map(|rpm| 60_000.0 / rpm)
        .unwrap_or(0.0);
    let fixed_interval = rule
        .min_interval_ms
        .filter(|&v| v.is_finite() && v > 0.0)
        .unwrap_or(0.0);
    rpm_interval.max(fixed_interval)
}

pub fn request_pacing_interval_ms(
    enabled: bool,
    provider_rule: Option<&RequestPacingRule>,
    model_rule: Option<&RequestPacingRule>,
    key_rule: Option<&RequestPacingRule>,
) -> f64 {
    if !enabled {
        return 0.0;
    }
    normalized_interval_ms(provider_rule)
        .max(normalized_interval_ms(model_rule))
        .max(normalized_interval_ms(key_rule))
}

/// Derives Mistral's credential+model pacing identity without keeping the raw key.
/// Matches `createHash("sha256").update(JSON.stringify([authorization, model])).digest("hex")`.
pub fn derive_mistral_pacing_identity(authorization: &str, model_id: &str) -> String {
    let arr = JsonValue::Array(vec![
        JsonValue::from(authorization),
        JsonValue::from(model_id),
    ]);
    sha256_hex(arr.to_json_string().as_bytes())
}

fn header_ci<'a>(headers: &'a [(&'a str, &'a str)], name: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(name))
        .map(|(_, v)| v.trim())
}

fn header_u64(headers: &[(&str, &str)], name: &str) -> Option<u64> {
    let raw = header_ci(headers, name)?;
    if raw.is_empty() || !raw.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let val: u64 = raw.parse().ok()?;
    (val <= 9_007_199_254_740_991).then_some(val)
}

/// Parses `Retry-After` as non-negative numeric seconds (integer or decimal) or RFC 7231 IMF-fixdate.
pub fn parse_retry_after_ms(headers: &[(&str, &str)], now_ms: u64) -> Option<u64> {
    let raw = header_ci(headers, "retry-after")?;
    if raw.is_empty() {
        return None;
    }
    if is_nonneg_decimal(raw)
        && let Ok(secs) = raw.parse::<f64>()
        && secs.is_finite()
    {
        return Some((secs * 1000.0).max(0.0).round() as u64);
    }
    let target_ms = parse_imf_fixdate_ms(raw)?;
    Some(target_ms.saturating_sub(now_ms))
}

fn is_nonneg_decimal(s: &str) -> bool {
    let mut parts = s.split('.');
    let Some(int_part) = parts.next() else {
        return false;
    };
    if int_part.is_empty() || !int_part.bytes().all(|b| b.is_ascii_digit()) {
        return false;
    }
    match parts.next() {
        None => true,
        Some(frac) => {
            parts.next().is_none() && !frac.is_empty() && frac.bytes().all(|b| b.is_ascii_digit())
        }
    }
}

/// Pure-Rust IMF-fixdate (`Sun, 06 Nov 1994 08:49:37 GMT`) -> Unix epoch ms.
/// Enforces RFC 7231 4-digit year bounds (`1970..=9999`) and checked arithmetic.
fn parse_imf_fixdate_ms(raw: &str) -> Option<u64> {
    let rest = raw.split_once(',')?.1.trim();
    let parts: Vec<&str> = rest.split_ascii_whitespace().collect();
    if parts.len() != 5 || parts[4] != "GMT" {
        return None;
    }
    if parts[0].len() != 2 || !parts[0].bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let day: u32 = parts[0].parse().ok()?;
    let month: u32 = match parts[1] {
        "Jan" => 1,
        "Feb" => 2,
        "Mar" => 3,
        "Apr" => 4,
        "May" => 5,
        "Jun" => 6,
        "Jul" => 7,
        "Aug" => 8,
        "Sep" => 9,
        "Oct" => 10,
        "Nov" => 11,
        "Dec" => 12,
        _ => return None,
    };
    if parts[2].len() != 4 || !parts[2].bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let year: i64 = parts[2].parse().ok()?;
    if !(1970..=9999).contains(&year) {
        return None;
    }
    let time_parts: Vec<&str> = parts[3].split(':').collect();
    if time_parts.len() != 3 || time_parts.iter().any(|p| p.len() != 2) {
        return None;
    }
    let hour: u64 = time_parts[0].parse().ok()?;
    let min: u64 = time_parts[1].parse().ok()?;
    let sec: u64 = time_parts[2].parse().ok()?;
    if !(1..=31).contains(&day) || hour > 23 || min > 59 || sec > 60 {
        return None;
    }
    let days = days_from_civil(year, month, day)?;
    let days_u64 = u64::try_from(days).ok()?;
    let total_secs = days_u64
        .checked_mul(86_400)?
        .checked_add(hour.checked_mul(3_600)?)?
        .checked_add(min.checked_mul(60)?)?
        .checked_add(sec)?;
    total_secs.checked_mul(1000)
}

fn days_from_civil(year: i64, month: u32, day: u32) -> Option<i64> {
    let y = year.checked_sub(i64::from(month <= 2))?;
    let era = if y >= 0 { y } else { y.checked_sub(399)? } / 400;
    let yoe = u64::try_from(y.checked_sub(era.checked_mul(400)?)?).ok()?;
    let m = u64::from(month);
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + u64::from(day) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era.checked_mul(146_097)?
        .checked_add(i64::try_from(doe).ok()?)?
        .checked_sub(719_468)
}

/// Classifies measured Mistral refusal headers (mirrors `mistralMinuteRefusal`).
pub fn mistral_minute_refusal(headers: &[(&str, &str)]) -> MistralMinuteRefusal {
    if header_u64(headers, "x-ratelimit-limit-tokens-month").is_some()
        && header_u64(headers, "x-ratelimit-remaining-tokens-month") == Some(0)
    {
        return MistralMinuteRefusal::Unknown;
    }
    let limit = header_u64(headers, "x-ratelimit-limit-tokens-minute");
    let remaining = header_u64(headers, "x-ratelimit-remaining-tokens-minute");
    let cost = header_u64(headers, "x-ratelimit-tokens-query-cost");
    if let (Some(lim), Some(c)) = (limit, cost)
        && lim > 0
        && c > lim
    {
        return MistralMinuteRefusal::ChargeAboveAllowance;
    }
    if let (Some(lim), Some(rem)) = (limit, remaining)
        && lim > 0
        && rem <= lim
        && (rem == 0 || cost.is_some_and(|c| c > rem))
    {
        return MistralMinuteRefusal::Temporary;
    }
    if header_u64(headers, "x-ratelimit-limit-req-minute").is_some_and(|v| v > 0)
        && header_u64(headers, "x-ratelimit-remaining-req-minute") == Some(0)
    {
        return MistralMinuteRefusal::Temporary;
    }
    MistralMinuteRefusal::Unknown
}

#[derive(Debug, Clone)]
struct RecoveryState {
    generation: u64,
    active_probe_generation: Option<u64>,
}

/// Pure, deterministic-clock Mistral budget pacer (zero wall-clock sleeps).
#[derive(Debug)]
pub struct MistralBudgetPacer<C: Clock> {
    clock: C,
    deadlines: OrderedMap<u64>,
    recoveries: OrderedMap<RecoveryState>,
    evicted_until: u64,
}

impl<C: Clock> MistralBudgetPacer<C> {
    pub fn new(clock: C) -> Self {
        Self {
            clock,
            deadlines: OrderedMap::new(),
            recoveries: OrderedMap::new(),
            evicted_until: 0,
        }
    }

    pub fn clock(&self) -> &C {
        &self.clock
    }

    pub fn observe(&mut self, identity: &str, headers: &[(&str, &str)], status: u16) {
        let tokens = header_u64(headers, "x-ratelimit-remaining-tokens-minute");
        let requests = header_u64(headers, "x-ratelimit-remaining-req-minute");
        if status != 429 && tokens != Some(0) && requests != Some(0) {
            return;
        }
        let now = self.clock.now_ms();
        let delay = parse_retry_after_ms(headers, now).or_else(|| {
            (status == 429 && mistral_minute_refusal(headers) == MistralMinuteRefusal::Temporary)
                .then_some(MINUTE_MS)
        });
        let Some(delay) = delay else { return };
        if delay == 0 {
            return;
        }

        self.deadlines.retain(|_, &deadline| deadline > now);
        if !self.deadlines.contains_key(identity) && self.deadlines.len() >= MAX_IDENTITIES {
            let evicted = self
                .deadlines
                .iter()
                .next()
                .map(|(k, &v)| (k.to_owned(), v));
            if let Some((evicted_key, evicted_deadline)) = evicted {
                self.evicted_until = self.evicted_until.max(evicted_deadline);
                self.deadlines.remove(&evicted_key);
            }
        }

        let prev = self.deadlines.get(identity).copied().unwrap_or(0);
        self.deadlines
            .insert(identity.to_owned(), prev.max(now.saturating_add(delay)));

        if status == 429 {
            if !self.recoveries.contains_key(identity) && self.recoveries.len() >= MAX_IDENTITIES {
                let idle_key = self
                    .recoveries
                    .iter()
                    .find(|(_, st)| st.active_probe_generation.is_none())
                    .map(|(k, _)| k.to_owned());
                match idle_key {
                    Some(k) => {
                        self.recoveries.remove(&k);
                    }
                    None => return,
                }
            }
            if let Some(st) = self.recoveries.get_mut(identity) {
                st.generation += 1;
            } else {
                self.recoveries.insert(
                    identity.to_owned(),
                    RecoveryState {
                        generation: 1,
                        active_probe_generation: None,
                    },
                );
            }
        }
    }

    pub fn plan_acquire(&mut self, identity: &str, max_wait_ms: u64) -> PacingDecision {
        let now = self.clock.now_ms();
        let deadline = now.saturating_add(max_wait_ms);
        let live_evicted = (self.evicted_until > now).then_some(self.evicted_until);
        let own = self.deadlines.get(identity).copied();
        let ready_at = match (own, live_evicted) {
            (Some(a), Some(b)) => Some(a.max(b)),
            (Some(a), None) | (None, Some(a)) => Some(a),
            (None, None) => None,
        };

        if let Some(ready) = ready_at {
            if ready > deadline {
                let delay = ready.saturating_sub(now);
                let retry_after_secs = delay.div_ceil(1000).max(1);
                return PacingDecision::Overload {
                    reason: PacingOverloadReason::QueueExpired,
                    retry_after_secs,
                };
            }
            if ready > now {
                return PacingDecision::WaitMs(ready.saturating_sub(now));
            }
        }

        let Some(state) = self.recoveries.get_mut(identity) else {
            self.deadlines.remove(identity);
            return PacingDecision::Admit {
                probe_generation: None,
            };
        };

        if state.active_probe_generation.is_some() {
            let remaining = deadline.saturating_sub(now);
            if remaining == 0 {
                return PacingDecision::Overload {
                    reason: PacingOverloadReason::QueueExpired,
                    retry_after_secs: 1,
                };
            }
            return PacingDecision::WaitForProbe {
                max_remaining_ms: remaining,
            };
        }

        state.active_probe_generation = Some(state.generation);
        PacingDecision::Admit {
            probe_generation: Some(state.generation),
        }
    }

    pub fn release_probe(&mut self, identity: &str, generation: u64, success: bool) {
        let now = self.clock.now_ms();
        let should_clear = if let Some(state) = self.recoveries.get_mut(identity) {
            if state.active_probe_generation != Some(generation) {
                return;
            }
            state.active_probe_generation = None;
            success && state.generation == generation
        } else {
            false
        };
        if should_clear {
            self.recoveries.remove(identity);
            if self.deadlines.get(identity).copied().unwrap_or(0) <= now {
                self.deadlines.remove(identity);
            }
        }
    }
}
