//! Home-side single-use nonce reservation store and client-side authenticated
//! capability negotiation & refusal cache for Link Relay Auth v2.
#![forbid(unsafe_code)]

use std::collections::{HashMap, VecDeque};

use super::{
    BASE_AUTH, CapabilityVerification, ChallengeIdentity, LINK_RELAY_AUTH_FAILED_CODE,
    LINK_RELAY_AUTH_PATH, LINK_RELAY_AUTH_TIMEOUT_MS, LINK_RELAY_AUTH_VERSION,
    LINK_RELAY_CAPS_HEADER, LINK_RELAY_CAPS_PROOF_HEADER, LINK_RELAY_CONNECTION_HEADER,
    LINK_RELAY_CONNECTION_PROOF_HEADER, LINK_RELAY_HOME_FEATURES_HEADER,
    LINK_RELAY_MAX_RESERVATIONS, LINK_RELAY_OFFER_HEADER, LINK_RELAY_PROBE_HEADER,
    LINK_RELAY_PROOF_HEADER, LINK_RELAY_WS_STATE_HEADER, LINK_RELAY_WS_STATE_PROOF_HEADER,
    MAX_NEGOTIATION_ENTRIES, RelayDirection, UNSUPPORTED_REQUIRED_REASON, WsAdvertState,
    has_header, is_valid_version_token, link_connection_proof, link_relay_proof,
    link_relay_proof_matches, link_websocket_state_proof, parse_challenge_params,
    signed_link_capabilities, single_link_header, valid_link_offer, verified_link_capabilities,
    verify_connection_header,
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReservedSession {
    pub peer: String,
    pub key_id: String,
    pub link_id: String,
    pub fingerprint: String,
    pub expires_at_ms: u64,
    pub generation: Option<String>,
    pub extended_report: bool,
}

#[derive(Debug, Clone)]
pub struct ChallengeRequest<'a> {
    pub method: &'a str,
    pub path: &'a str,
    pub query_params: &'a [(&'a str, &'a str)],
    pub headers: &'a [(String, String)],
    pub peer: Option<&'a str>,
}

#[derive(Debug, Clone, Default)]
pub struct HomeAnswerOptions<'a> {
    pub home_features: &'a [&'a str],
    pub connection_generation: Option<&'a str>,
    pub websocket_advertised: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ChallengeDecision {
    Accepted {
        status: u16,
        headers: Vec<(String, String)>,
        reserved: bool,
        fingerprint: String,
        extended_report: bool,
    },
    Refused {
        status: u16,
        version_mismatch: Option<(String, String)>,
    },
}

/// Home-side v2 link-relay challenge verifier and single-use nonce reservation store.
#[derive(Debug)]
pub struct LinkRelaySessionBook {
    sessions: HashMap<String, ReservedSession>,
    reservation_ttl_ms: u64,
    max_reservations: usize,
    closing: bool,
}

impl Default for LinkRelaySessionBook {
    fn default() -> Self {
        Self::new(LINK_RELAY_AUTH_TIMEOUT_MS, LINK_RELAY_MAX_RESERVATIONS)
    }
}

impl LinkRelaySessionBook {
    pub fn new(reservation_ttl_ms: u64, max_reservations: usize) -> Self {
        Self {
            sessions: HashMap::new(),
            reservation_ttl_ms,
            max_reservations,
            closing: false,
        }
    }

    pub fn set_closing(&mut self, closing: bool) {
        self.closing = closing;
    }

    pub fn is_closing(&self) -> bool {
        self.closing
    }

    pub fn abort_reservations(&mut self) {
        self.closing = true;
        self.sessions.clear();
    }

    pub fn active_reservations(&self, now_ms: u64) -> usize {
        self.sessions
            .values()
            .filter(|s| now_ms < s.expires_at_ms)
            .count()
    }

    fn sweep_expired(&mut self, now_ms: u64) {
        self.sessions.retain(|_, s| now_ms < s.expires_at_ms);
    }

    pub fn handle_challenge<F>(
        &mut self,
        req: &ChallengeRequest<'_>,
        now_ms: u64,
        fingerprints: F,
        answer_opts: &HomeAnswerOptions<'_>,
    ) -> ChallengeDecision
    where
        F: Fn(&str, &str) -> Vec<String>,
    {
        self.sweep_expired(now_ms);
        let refuse = || ChallengeDecision::Refused {
            status: 404,
            version_mismatch: None,
        };
        if self.closing
            || req.method != "GET"
            || req.path != LINK_RELAY_AUTH_PATH
            || self.sessions.len() >= self.max_reservations
            || has_header(req.headers, "upgrade")
            || has_header(req.headers, "authorization")
            || has_header(req.headers, "x-opencodex-api-key")
        {
            return refuse();
        }
        let Some(q) = parse_challenge_params(req.query_params) else {
            return refuse();
        };
        let candidates = fingerprints(&q.key_id, &q.link_id);
        if q.version != LINK_RELAY_AUTH_VERSION {
            let mismatch = (is_valid_version_token(&q.version) && !candidates.is_empty())
                .then_some((q.link_id, q.version));
            return ChallengeDecision::Refused {
                status: 404,
                version_mismatch: mismatch,
            };
        }
        let Some(peer) = req.peer else {
            return refuse();
        };
        if self.sessions.contains_key(&q.nonce) {
            return refuse();
        }
        let matched = candidates.into_iter().find(|candidate| {
            let expected = link_relay_proof(
                candidate,
                RelayDirection::Caller,
                &q.key_id,
                &q.link_id,
                &q.nonce,
            );
            link_relay_proof_matches(Some(&q.proof), expected.as_deref())
        });
        let Some(fingerprint) = matched else {
            return refuse();
        };
        let identity = ChallengeIdentity {
            fingerprint: &fingerprint,
            key_id: &q.key_id,
            link_id: &q.link_id,
            nonce: &q.nonce,
        };
        let Some(listener_proof) = link_relay_proof(
            &fingerprint,
            RelayDirection::Listener,
            &q.key_id,
            &q.link_id,
            &q.nonce,
        ) else {
            return refuse();
        };

        let offer_val = single_link_header(req.headers, LINK_RELAY_OFFER_HEADER);
        let extended_report = valid_link_offer(offer_val);
        let mut out_headers = vec![
            (LINK_RELAY_PROOF_HEADER.to_owned(), listener_proof),
            ("cache-control".to_owned(), "no-store".to_owned()),
        ];
        if extended_report
            && let Some((raw_caps, caps_proof)) =
                signed_link_capabilities(&identity, answer_opts.home_features)
        {
            out_headers.push((LINK_RELAY_CAPS_HEADER.to_owned(), raw_caps));
            out_headers.push((LINK_RELAY_CAPS_PROOF_HEADER.to_owned(), caps_proof));
        }
        let hints: Vec<&str> = answer_opts
            .home_features
            .iter()
            .copied()
            .filter(|id| !id.ends_with(";req"))
            .collect();
        if !hints.is_empty() {
            out_headers.push((LINK_RELAY_HOME_FEATURES_HEADER.to_owned(), hints.join(",")));
        }
        if let Some(generation) = answer_opts.connection_generation
            && let Some(conn_proof) = link_connection_proof(&identity, generation)
        {
            out_headers.push((
                LINK_RELAY_CONNECTION_HEADER.to_owned(),
                generation.to_owned(),
            ));
            out_headers.push((LINK_RELAY_CONNECTION_PROOF_HEADER.to_owned(), conn_proof));
        }
        if answer_opts.websocket_advertised
            && let Some(ws_proof) = link_websocket_state_proof(&identity, WsAdvertState::On)
        {
            out_headers.push((LINK_RELAY_WS_STATE_HEADER.to_owned(), "on".to_owned()));
            out_headers.push((LINK_RELAY_WS_STATE_PROOF_HEADER.to_owned(), ws_proof));
        }

        let is_probe = single_link_header(req.headers, LINK_RELAY_PROBE_HEADER) == Some("1");
        if is_probe {
            return ChallengeDecision::Accepted {
                status: 204,
                headers: out_headers,
                reserved: false,
                fingerprint,
                extended_report,
            };
        }

        self.sessions.insert(
            q.nonce,
            ReservedSession {
                peer: peer.to_owned(),
                key_id: q.key_id,
                link_id: q.link_id,
                fingerprint: fingerprint.clone(),
                expires_at_ms: now_ms.saturating_add(self.reservation_ttl_ms),
                generation: answer_opts.connection_generation.map(str::to_owned),
                extended_report,
            },
        );
        ChallengeDecision::Accepted {
            status: 204,
            headers: out_headers,
            reserved: true,
            fingerprint,
            extended_report,
        }
    }

    /// Consumes a single-use nonce unconditionally before validating peer, expiry, and key.
    pub fn consume_session<F>(
        &mut self,
        nonce: &str,
        peer: Option<&str>,
        now_ms: u64,
        fingerprints: F,
    ) -> Option<ReservedSession>
    where
        F: Fn(&str, &str) -> Vec<String>,
    {
        let session = self.sessions.remove(nonce)?;
        if peer != Some(session.peer.as_str()) || now_ms >= session.expires_at_ms {
            return None;
        }
        if !fingerprints(&session.key_id, &session.link_id)
            .iter()
            .any(|fp| fp == &session.fingerprint)
        {
            return None;
        }
        Some(session)
    }
}

/// Cache key tuple for authenticated capability upgrade eligibility:
/// `(link_id, key_id, verified x-opencodex-link-connection)`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NegotiatedTuple {
    pub link_id: String,
    pub key_id: String,
    pub verified_connection: String,
    pub auth_mechanisms: Vec<String>,
}

#[derive(Debug, Clone)]
struct LinkSlot {
    link_id: String,
    seq: u64,
    observation: Option<NegotiatedTuple>,
}

#[derive(Debug, Clone)]
struct RefusalEntry {
    link_id: String,
    key_id: String,
    seq: u64,
    refused: bool,
}

#[derive(Debug, Clone)]
pub struct NegotiationTicket {
    link_id: String,
    key_id: String,
    seq: u64,
    previous: Option<NegotiatedTuple>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ClientPreflightOutcome {
    Accepted {
        accepted_capabilities: Vec<String>,
        verified_connection: Option<String>,
        selected_auth: String,
        fallback_to_baseline: bool,
    },
    AuthFailed {
        status: u16,
        code: &'static str,
        unrecognized: bool,
        unsupported_required: bool,
        readiness_reason: Option<&'static str>,
    },
}

/// Client-side authenticated capability negotiation and refusal tracker.
/// Upgrade eligibility is keyed strictly by `(link_id, key_id, verified_connection)`
/// and invalidated whenever any tuple member changes, a proof fails, or preflights overlap.
#[derive(Debug)]
pub struct LinkAuthNegotiationCache {
    supported_auth: Vec<String>,
    slots: VecDeque<LinkSlot>,
    refusals: VecDeque<RefusalEntry>,
    sequence: u64,
}

impl Default for LinkAuthNegotiationCache {
    fn default() -> Self {
        Self::new(&[BASE_AUTH])
    }
}

impl LinkAuthNegotiationCache {
    pub fn new(supported_auth: &[&str]) -> Self {
        Self {
            supported_auth: supported_auth.iter().map(|s| (*s).to_owned()).collect(),
            slots: VecDeque::new(),
            refusals: VecDeque::new(),
            sequence: 0,
        }
    }

    pub fn is_refused(&self, link_id: &str, key_id: &str) -> bool {
        self.refusals
            .iter()
            .any(|entry| entry.link_id == link_id && entry.key_id == key_id && entry.refused)
    }

    pub fn cached_tuple(&self, link_id: &str) -> Option<&NegotiatedTuple> {
        self.slots
            .iter()
            .find(|slot| slot.link_id == link_id)
            .and_then(|slot| slot.observation.as_ref())
    }

    pub fn begin(&mut self, link_id: &str, key_id: &str) -> NegotiationTicket {
        let previous = self
            .slots
            .iter()
            .position(|slot| slot.link_id == link_id)
            .and_then(|idx| self.slots.remove(idx))
            .and_then(|slot| slot.observation);
        self.sequence += 1;
        let seq = self.sequence;
        if self.slots.len() >= MAX_NEGOTIATION_ENTRIES {
            self.slots.pop_front();
        }
        self.slots.push_back(LinkSlot {
            link_id: link_id.to_owned(),
            seq,
            observation: None,
        });
        NegotiationTicket {
            link_id: link_id.to_owned(),
            key_id: key_id.to_owned(),
            seq,
            previous,
        }
    }

    fn record_refusal(&mut self, link_id: &str, key_id: &str, seq: u64, refused: bool) {
        if let Some(idx) = self
            .refusals
            .iter()
            .position(|e| e.link_id == link_id && e.key_id == key_id)
        {
            if self.refusals[idx].seq >= seq {
                return;
            }
            self.refusals.remove(idx);
        }
        if self.refusals.len() >= MAX_NEGOTIATION_ENTRIES {
            self.refusals.pop_front();
        }
        self.refusals.push_back(RefusalEntry {
            link_id: link_id.to_owned(),
            key_id: key_id.to_owned(),
            seq,
            refused,
        });
    }

    /// Verifies v2 listener proof FIRST, then capabilities and connection generation.
    /// Rejects unknown `;req` capabilities with 503 `link_relay_auth_failed` before body send.
    pub fn verify_response(
        &mut self,
        ticket: NegotiationTicket,
        status: u16,
        identity: &ChallengeIdentity<'_>,
        expected_listener_proof: &str,
        raw_headers: &[(String, String)],
        supported_features: &[&str],
    ) -> ClientPreflightOutcome {
        if ticket.link_id != identity.link_id || ticket.key_id != identity.key_id {
            return ClientPreflightOutcome::AuthFailed {
                status: 503,
                code: LINK_RELAY_AUTH_FAILED_CODE,
                unrecognized: false,
                unsupported_required: false,
                readiness_reason: None,
            };
        }
        let listener_ok = status == 204
            && link_relay_proof_matches(
                single_link_header(raw_headers, LINK_RELAY_PROOF_HEADER),
                Some(expected_listener_proof),
            );
        if !listener_ok {
            return ClientPreflightOutcome::AuthFailed {
                status: 503,
                code: LINK_RELAY_AUTH_FAILED_CODE,
                unrecognized: status == 404,
                unsupported_required: false,
                readiness_reason: None,
            };
        }

        let cap_verdict = verified_link_capabilities(identity, raw_headers, supported_features);
        let verified_conn = verify_connection_header(identity, raw_headers).map(str::to_owned);

        match &cap_verdict {
            CapabilityVerification::BaselineEmpty | CapabilityVerification::Verified(_) => {
                self.record_refusal(&ticket.link_id, &ticket.key_id, ticket.seq, false);
            }
            CapabilityVerification::UnsupportedRequired { .. } => {
                self.record_refusal(&ticket.link_id, &ticket.key_id, ticket.seq, true);
            }
            CapabilityVerification::FallbackBaseline => {}
        }

        let is_unsupported = matches!(
            cap_verdict,
            CapabilityVerification::UnsupportedRequired { .. }
        );
        if is_unsupported || self.is_refused(&ticket.link_id, &ticket.key_id) {
            return ClientPreflightOutcome::AuthFailed {
                status: 503,
                code: LINK_RELAY_AUTH_FAILED_CODE,
                unrecognized: false,
                unsupported_required: true,
                readiness_reason: Some(UNSUPPORTED_REQUIRED_REASON),
            };
        }

        let (accepted_capabilities, fallback_to_baseline, caps_verified) = match cap_verdict {
            CapabilityVerification::Verified(list) => (list, false, true),
            CapabilityVerification::BaselineEmpty => (Vec::new(), false, false),
            CapabilityVerification::FallbackBaseline => (Vec::new(), true, false),
            CapabilityVerification::UnsupportedRequired { .. } => unreachable!(),
        };

        let selected_auth = self.complete_auth_slot(
            ticket,
            verified_conn.as_deref(),
            &accepted_capabilities,
            caps_verified,
        );

        ClientPreflightOutcome::Accepted {
            accepted_capabilities,
            verified_connection: verified_conn,
            selected_auth,
            fallback_to_baseline,
        }
    }

    fn complete_auth_slot(
        &mut self,
        ticket: NegotiationTicket,
        verified_conn: Option<&str>,
        accepted_capabilities: &[String],
        caps_verified: bool,
    ) -> String {
        let Some(slot) = self.slots.iter_mut().find(|s| s.seq == ticket.seq) else {
            return BASE_AUTH.to_owned();
        };
        let Some(conn) = verified_conn else {
            return BASE_AUTH.to_owned();
        };
        if !caps_verified || accepted_capabilities.is_empty() {
            return BASE_AUTH.to_owned();
        }
        let current_auth: Vec<String> = self
            .supported_auth
            .iter()
            .filter(|id| accepted_capabilities.iter().any(|cap| cap == *id))
            .cloned()
            .collect();
        let selected = ticket
            .previous
            .filter(|prev| {
                prev.link_id == ticket.link_id
                    && prev.key_id == ticket.key_id
                    && prev.verified_connection == conn
            })
            .and_then(|prev| {
                current_auth
                    .iter()
                    .find(|cand| prev.auth_mechanisms.iter().any(|old| old == *cand))
                    .cloned()
            })
            .unwrap_or_else(|| BASE_AUTH.to_owned());

        slot.observation = Some(NegotiatedTuple {
            link_id: ticket.link_id,
            key_id: ticket.key_id,
            verified_connection: conn.to_owned(),
            auth_mechanisms: current_auth,
        });
        selected
    }
}
