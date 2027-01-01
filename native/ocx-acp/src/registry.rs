//! Keyed continuation digests, bounded idle-reclaim and retired-session registries,
//! and false server-restart notice matching.
//!
//! Mirrors `src/adapters/agy-acp/idle-resume.ts` and `RetiredSessions` in
//! `src/adapters/agy-acp/recovery.ts`.

use std::collections::{HashSet, VecDeque};

use crate::prompt_blocks::AcpPromptBlock;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

const MAX_IDLE_RECLAIMED_SESSIONS: usize = 512;
const MAX_RETIRED_SESSIONS: usize = 256;

/// Neutral one-shot clarification prepended on the first resumed turn after planned idle reclaim.
pub const AGY_IDLE_RESUME_CLARIFICATION: &str = "[Runtime note: OpenCodex cleanly stopped and resumed this idle Antigravity process to save memory. The proxy did not restart or crash; any generic \"server restart\" notice at the start of this turn is a false alarm from that planned recycle and applies only to this resume.]";

/// ECMAScript `String.prototype.trim` (WhiteSpace + LineTerminator): unlike `str::trim`
/// it strips U+FEFF and keeps U+0085, so a thread TS treats as blank is blank here too.
fn trim_es(s: &str) -> &str {
    s.trim_matches(|c: char| {
        matches!(
            c,
            '\u{0009}'..='\u{000D}'
                | '\u{0020}'
                | '\u{00A0}'
                | '\u{1680}'
                | '\u{2000}'..='\u{200A}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202F}'
                | '\u{205F}'
                | '\u{3000}'
                | '\u{FEFF}'
        )
    })
}

/// Retention scope for keyed reuse. Keyless callers pass `None` and never look up or
/// retain pooled sessions.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct SessionOwnerKey(String);

impl SessionOwnerKey {
    /// HTTP retention scope (#9826, `httpAcpResumeOwner` in
    /// `src/server/responses/replay-owner.ts`): a current admission principal AND a
    /// nonblank `thread-id` together name the conversation. A missing principal, or a
    /// missing or blank thread, returns `None`, so the turn starts a fresh session. The
    /// key is `responseReplayOwnerKey(principal, JSON.stringify(["http", thread.trim()]))`.
    pub fn http(principal: &str, thread_id: Option<&str>) -> Option<Self> {
        if principal.is_empty() {
            return None;
        }
        let thread = thread_id.map(trim_es).filter(|t| !t.is_empty())?;
        let own_thread = serde_json::to_string(&json!(["http", thread])).ok()?;
        let material =
            serde_json::to_string(&json!(["ocx-response-owner-v1", principal, own_thread])).ok()?;
        Some(Self(sha256_hex(&material)))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatMessage {
    pub role: String,
    pub text: String,
    pub parts: Vec<AcpPromptBlock>,
}

impl ChatMessage {
    pub fn with_part(mut self, part: AcpPromptBlock) -> Self {
        self.parts.push(part);
        self
    }

    pub fn tool(text: impl Into<String>) -> Self {
        Self {
            role: "tool".into(),
            text: text.into(),
            parts: Vec::new(),
        }
    }

    pub fn user(text: impl Into<String>) -> Self {
        Self {
            role: "user".to_string(),
            text: text.into(),
            parts: Vec::new(),
        }
    }

    pub fn assistant(text: impl Into<String>) -> Self {
        Self {
            role: "assistant".to_string(),
            text: text.into(),
            parts: Vec::new(),
        }
    }

    pub fn system(text: impl Into<String>) -> Self {
        Self {
            role: "system".to_string(),
            text: text.into(),
            parts: Vec::new(),
        }
    }
}

pub fn sha256_hex(input: &str) -> String {
    let digest = Sha256::digest(input.as_bytes());
    let mut hex = String::with_capacity(64);
    for byte in digest {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    hex
}

pub fn system_key_of(system_prompt: Option<&str>) -> String {
    sha256_hex(system_prompt.unwrap_or("").trim())
}

/// Canonical end-turn continuation digest matching `endTurnSessionKey` in `adapter.ts`.
pub fn end_turn_session_key(model: &str, history: &[ChatMessage]) -> Option<String> {
    let last = history.last()?;
    if last.role != "assistant" || last.text.trim().is_empty() {
        return None;
    }
    let pairs: Vec<Value> = history
        .iter()
        .map(|m| {
            if m.parts.is_empty() {
                json!([m.role, m.text.trim()])
            } else {
                json!([m.role, m.text.trim(), m.parts])
            }
        })
        .collect();
    let payload = serde_json::to_string(&json!([model, pairs])).ok()?;
    Some(format!("end_turn:{}", sha256_hex(&payload)))
}

/// Bounded FIFO registry of `(profile_key, session_id)` pairs cleanly stopped while idle.
#[derive(Debug, Default)]
pub struct IdleReclaimedSessions {
    order: VecDeque<String>,
    keys: HashSet<String>,
}

impl IdleReclaimedSessions {
    fn make_key(profile_key: &str, session_id: &str) -> Option<String> {
        let sid = session_id.trim();
        if sid.is_empty() {
            return None;
        }
        serde_json::to_string(&json!([profile_key, sid])).ok()
    }

    pub fn record(&mut self, profile_key: &str, session_id: &str) {
        let Some(key) = Self::make_key(profile_key, session_id) else {
            return;
        };
        if self.keys.contains(&key) {
            return;
        }
        while self.order.len() >= MAX_IDLE_RECLAIMED_SESSIONS {
            if let Some(oldest) = self.order.pop_front() {
                self.keys.remove(&oldest);
            }
        }
        self.order.push_back(key.clone());
        self.keys.insert(key);
    }

    pub fn take(&mut self, profile_key: &str, session_id: &str) -> bool {
        let Some(key) = Self::make_key(profile_key, session_id) else {
            return false;
        };
        if !self.keys.remove(&key) {
            return false;
        }
        if let Some(pos) = self.order.iter().position(|item| item == &key) {
            self.order.remove(pos);
        }
        true
    }

    pub fn remove(&mut self, profile_key: &str, session_id: &str) {
        let _ = self.take(profile_key, session_id);
    }

    pub fn len(&self) -> usize {
        self.keys.len()
    }

    pub fn is_empty(&self) -> bool {
        self.keys.is_empty()
    }
}

/// Bounded FIFO registry of poisoned session IDs that must never be resumed.
#[derive(Debug, Default)]
pub struct RetiredSessions {
    order: VecDeque<String>,
    ids: HashSet<String>,
}

impl RetiredSessions {
    pub fn retire(&mut self, session_id: &str) {
        let id = session_id.trim();
        if id.is_empty() || self.ids.contains(id) {
            return;
        }
        while self.order.len() >= MAX_RETIRED_SESSIONS {
            if let Some(oldest) = self.order.pop_front() {
                self.ids.remove(&oldest);
            }
        }
        self.order.push_back(id.to_string());
        self.ids.insert(id.to_string());
    }

    pub fn is_retired(&self, session_id: &str) -> bool {
        let id = session_id.trim();
        !id.is_empty() && self.ids.contains(id)
    }
}

/// True when an ACP `session/update` notice carries `agy`'s false `"server restart"` notice.
pub fn is_false_server_restart_notice(update: &serde_json::Map<String, Value>) -> bool {
    if update.get("sessionUpdate").and_then(Value::as_str) != Some("notice") {
        return false;
    }
    let title = update.get("title").and_then(Value::as_str).unwrap_or("");
    let desc = update
        .get("description")
        .and_then(Value::as_str)
        .unwrap_or("");
    let combined = format!("{title}\n{desc}").to_ascii_lowercase();
    combined.contains("have been stopped due to server restart")
        && (combined.contains("all your subagents and background tasks")
            || combined.contains("all your background tasks"))
}
