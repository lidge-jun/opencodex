//! Signed extensions to the immutable relay-auth/2 challenge. Only authentication
//! mechanisms survive a preflight. Body features never enter the process cache.
use std::collections::VecDeque;
use std::sync::Mutex;

use hmac::{Hmac, Mac};
use sha2::Sha256;

use super::{PEER_FEATURES, RelayCredentials, UpstreamError};
use crate::link_ws_advert::only;
use crate::platform::{hex_decode_lower, hex_encode};
use crate::relay_auth::{
    LINK_RELAY_CONNECTION_HEADER, LINK_RELAY_CONNECTION_PROOF_HEADER, LINK_RELAY_PROOF_HEADER,
    RelayChallenge, compute_connection_proof, relay_proof_matches,
};

const CAPS: &str = "x-opencodex-link-caps";
const PROOF: &str = "x-opencodex-link-caps-proof";
const V2: &str = "relay-auth/2";
pub(super) const AUTH: &[&str] = &[V2];
pub(super) const REASON: &str = "link_required_capability_unsupported";
type Headers = [(String, String)];

fn proof(creds: &RelayCredentials, nonce: &str, raw: &str) -> Option<String> {
    let key = hex_decode_lower(&creds.token_fingerprint)?;
    let mut mac = Hmac::<Sha256>::new_from_slice(&key).ok()?;
    mac.update(b"opencodex-link-caps-v1\0");
    for value in [&creds.api_key_id[..], &creds.link_id, nonce] {
        mac.update(value.as_bytes());
        mac.update(&[0]);
    }
    mac.update(raw.as_bytes());
    Some(hex_encode(&mac.finalize().into_bytes()))
}

fn parse(raw: &str) -> Option<Vec<(&str, bool)>> {
    if raw.len() >= 64 * 85 {
        return None;
    }
    let mut previous = "";
    let mut ids = Vec::new();
    for token in raw.split(',') {
        let id = token.strip_suffix(";req").unwrap_or(token);
        if ids.len() >= 64
            || id <= previous
            || id.len() > 80
            || !id.as_bytes()[0].is_ascii_alphanumeric()
            || !id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._/-".contains(&b))
        {
            return None;
        }
        previous = id;
        ids.push((id, id != token));
    }
    Some(ids)
}

fn verified<'a>(
    headers: &'a Headers,
    creds: &RelayCredentials,
    nonce: &str,
) -> Result<Option<Vec<&'a str>>, UpstreamError> {
    // Only an absent pair confirms a legacy v2 Home. An invalid extension
    // keeps baseline features but cannot lift an authenticated refusal.
    if !headers
        .iter()
        .any(|(name, _)| name.eq_ignore_ascii_case(CAPS) || name.eq_ignore_ascii_case(PROOF))
    {
        return Ok(Some(vec![]));
    }
    let Some(raw) = only(headers, CAPS) else {
        return Ok(None);
    };
    let Some(ids) = parse(raw) else {
        return Ok(None);
    };
    if !relay_proof_matches(only(headers, PROOF), proof(creds, nonce, raw).as_deref()) {
        return Ok(None);
    }
    let mut supported = Vec::new();
    for (id, required) in ids {
        if AUTH.contains(&id) || PEER_FEATURES.split(',').any(|feature| feature == id) {
            supported.push(id);
        } else if required {
            return Err(UpstreamError::UnsupportedRequired);
        }
    }
    Ok(Some(supported))
}

fn generation<'a>(headers: &'a Headers, creds: &RelayCredentials, nonce: &str) -> Option<&'a str> {
    let id = only(headers, LINK_RELAY_CONNECTION_HEADER)?;
    let mac = compute_connection_proof(
        &creds.token_fingerprint,
        &creds.api_key_id,
        &creds.link_id,
        nonce,
        id,
    )?;
    relay_proof_matches(
        only(headers, LINK_RELAY_CONNECTION_PROOF_HEADER),
        Some(&mac),
    )
    .then_some(id)
}

struct Observation {
    key: String,
    generation: String,
    auth: Vec<String>,
}

struct Slot {
    link: String,
    seq: u64,
    observation: Option<Observation>,
}

static LINKS: Mutex<VecDeque<Slot>> = Mutex::new(VecDeque::new());

pub(super) struct Attempt {
    seq: u64,
    previous: Option<Observation>,
}

// Consume on start, so dropped or rejected preflights and concurrent attempts cannot
// reuse an old generation. Only the newest attempt may publish its observation.
fn begin(links: &mut VecDeque<Slot>, link: &str, seq: u64) -> Attempt {
    let previous = links
        .iter()
        .position(|slot| slot.link == link)
        .and_then(|i| links.remove(i));
    if links.len() == 256 {
        links.pop_front();
    }
    links.push_back(Slot {
        link: link.to_owned(),
        seq,
        observation: None,
    });
    Attempt {
        seq,
        previous: previous.and_then(|s| s.observation),
    }
}

fn lock_links() -> std::sync::MutexGuard<'static, VecDeque<Slot>> {
    LINKS.lock().unwrap_or_else(|e| e.into_inner())
}

// Separate from the newest-started upgrade slot. An unanswered successor
// cannot suppress a refusal or a recovery. An older answer cannot undo either.
struct Answer {
    link: String,
    key: String,
    seq: u64,
    refused: bool,
}

static ANSWERS: Mutex<VecDeque<Answer>> = Mutex::new(VecDeque::new());

fn record_answer(answers: &mut VecDeque<Answer>, link: &str, key: &str, seq: u64, refused: bool) {
    if let Some(i) = answers.iter().position(|a| a.link == link && a.key == key) {
        if answers[i].seq >= seq {
            return;
        }
        answers.remove(i);
    }
    if answers.len() == 256 {
        answers.pop_front();
    }
    answers.push_back(Answer {
        link: link.to_owned(),
        key: key.to_owned(),
        seq,
        refused,
    });
}

pub(super) fn refused(link: &str, key: &str) -> bool {
    ANSWERS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .iter()
        .any(|a| a.link == link && a.key == key && a.refused)
}

impl Attempt {
    pub(super) fn new(link: &str) -> Self {
        let mut links = lock_links();
        begin(&mut links, link, crate::link_ws_advert::next_preflight())
    }

    fn choose<'a>(
        self,
        links: &mut VecDeque<Slot>,
        key: &str,
        generation: Option<&str>,
        caps: &[&str],
        supported: &[&'a str],
    ) -> &'a str {
        let Some(slot) = links.iter_mut().find(|s| s.seq == self.seq) else {
            return V2;
        };
        let Some(id) = generation else { return V2 };
        let available = supported.iter().copied().filter(|v| caps.contains(v));
        let selected = self
            .previous
            .filter(|p| p.key == key && p.generation == id)
            .and_then(|p| {
                available
                    .clone()
                    .find(|v| p.auth.iter().any(|old| old == v))
            })
            .unwrap_or(V2);
        if !caps.is_empty() {
            slot.observation = Some(Observation {
                key: key.to_owned(),
                generation: id.to_owned(),
                auth: available.map(str::to_owned).collect(),
            });
        }
        selected
    }

    pub(super) fn verify(
        self,
        headers: &Headers,
        creds: &RelayCredentials,
        challenge: &RelayChallenge,
    ) -> Result<(Option<String>, bool, &'static str), UpstreamError> {
        if !relay_proof_matches(
            only(headers, LINK_RELAY_PROOF_HEADER),
            Some(&challenge.expected_listener_proof),
        ) {
            return Err(UpstreamError::RelayAuthFailed(
                "listener HMAC proof mismatch".to_owned(),
            ));
        }
        let nonce = &challenge.nonce;
        let caps = verified(headers, creds, nonce);
        if !matches!(caps, Ok(None)) {
            record_answer(
                &mut ANSWERS.lock().unwrap_or_else(|e| e.into_inner()),
                &creds.link_id,
                &creds.api_key_id,
                self.seq,
                caps.is_err(),
            );
        }
        let id = generation(headers, creds, nonce);
        let on = crate::link_ws_advert::answer_is_on(
            headers,
            &creds.token_fingerprint,
            &creds.api_key_id,
            &creds.link_id,
            nonce,
        );
        crate::link_ws_advert::apply(&creds.link_id, self.seq, on);
        let caps = caps?.unwrap_or_default();
        if creds.requirement_refused() {
            return Err(UpstreamError::UnsupportedRequired);
        }
        let auth = self.choose(&mut lock_links(), &creds.api_key_id, id, &caps, AUTH);
        Ok((id.map(str::to_owned), on, auth))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::platform::SecretBytes;

    fn credentials() -> RelayCredentials {
        RelayCredentials {
            api_key_id: "key:22".into(),
            link_id: "lnk_cafecafecafecafe".into(),
            token_fingerprint: "aa".repeat(32),
            raw_token: SecretBytes::new(vec![]),
        }
    }

    #[test]
    fn node_hmac_vector_and_decision_order() {
        let creds = credentials();
        let nonce = "bb".repeat(32);
        let raw = "future/1;req,relay-auth/2";
        let mac = "7fd6aeacee03891a314ba10278fb5fb726a3913c4599c69c16f00dbeeae7cd2b";
        assert_eq!(proof(&creds, &nonce, raw).as_deref(), Some(mac));
        let mut headers = vec![
            (CAPS.to_owned(), raw.to_owned()),
            (PROOF.to_owned(), mac.to_owned()),
        ];
        let challenge = RelayChallenge {
            nonce: nonce.clone(),
            caller_proof: String::new(),
            expected_listener_proof: "cc".repeat(32),
        };
        assert!(matches!(
            Attempt::new(&creds.link_id).verify(&headers, &creds, &challenge),
            Err(UpstreamError::RelayAuthFailed(_))
        ));
        assert!(matches!(
            verified(&headers, &creds, &nonce),
            Err(UpstreamError::UnsupportedRequired)
        ));
        headers[1].1.replace_range(..1, "6");
        assert!(verified(&headers, &creds, &nonce).unwrap().is_none());
        headers[1].1 = mac.into();
        for i in 0..2 {
            headers.push((headers[i].0.to_uppercase(), headers[i].1.clone()));
            assert!(verified(&headers, &creds, &nonce).unwrap().is_none());
            headers.pop();
        }
        headers[0].1 = "future/1,relay-auth/2;req".into();
        headers[1].1 = proof(&creds, &nonce, &headers[0].1).unwrap();
        assert_eq!(verified(&headers, &creds, &nonce).unwrap(), Some(vec![V2]));
        assert_eq!(verified(&[], &creds, &nonce).unwrap(), Some(vec![]));
    }

    #[test]
    fn grammar_and_verified_generation() {
        for raw in ["", "a,,b", "a,a;req", "b,a", "a, b", "a;REQ", ";req", "ä"] {
            assert!(parse(raw).is_none());
        }
        let max = (0..64)
            .map(|i| format!("{i:080};req"))
            .collect::<Vec<_>>()
            .join(",");
        assert_eq!(parse(&max).unwrap().len(), 64);
        assert!(parse(&"a".repeat(81)).is_none());
        assert!(
            parse(
                &(0..65)
                    .map(|i| format!("{i:02}"))
                    .collect::<Vec<_>>()
                    .join(",")
            )
            .is_none()
        );
        let creds = credentials();
        let nonce = "bb".repeat(32);
        let mac = compute_connection_proof(
            &creds.token_fingerprint,
            &creds.api_key_id,
            &creds.link_id,
            &nonce,
            "boot:1",
        )
        .unwrap();
        let mut headers = vec![
            (LINK_RELAY_CONNECTION_HEADER.to_owned(), "boot:1".to_owned()),
            (LINK_RELAY_CONNECTION_PROOF_HEADER.to_owned(), mac),
        ];
        assert_eq!(generation(&headers, &creds, &nonce), Some("boot:1"));
        headers[0].1 = "swap:1".into();
        assert_eq!(generation(&headers, &creds, &nonce), None);
        assert_eq!(generation(&[], &creds, &nonce), None);
    }

    #[test]
    fn only_newer_authenticated_answers_change_a_pairs_refusal() {
        let mut answers = VecDeque::new();
        record_answer(&mut answers, "link", "key", 2, true);
        record_answer(&mut answers, "link", "other", 3, false);
        record_answer(&mut answers, "link", "key", 1, false);
        assert!(answers[0].refused);
        record_answer(&mut answers, "link", "key", 5, false);
        record_answer(&mut answers, "link", "key", 4, true);
        assert!(!answers[1].refused);
        assert_eq!(answers[1].seq, 5);
    }

    #[test]
    fn auth_is_next_connection_only_and_never_survives_a_swap_or_rejection() {
        let mut links = VecDeque::new();
        let supported = &["relay-auth/3", V2];
        let old = Some("home:1");
        let new = Some("swap:1");
        let next = |book: &mut VecDeque<Slot>, seq, key: &str, id: Option<&str>, caps: &[&str]| {
            begin(book, "link", seq).choose(book, key, id, caps, supported)
        };
        assert_eq!(next(&mut links, 1, "k", old, supported), V2);
        assert_eq!(next(&mut links, 2, "k", old, supported), supported[0]);
        let delayed = begin(&mut links, "link", 3);
        assert_eq!(next(&mut links, 4, "k", new, supported), V2);
        assert_eq!(
            delayed.choose(&mut links, "k", old, supported, supported),
            V2
        );
        assert_eq!(next(&mut links, 5, "k", new, supported), supported[0]);
        assert_eq!(next(&mut links, 6, "k", Some("swap:2"), supported), V2);
        assert_eq!(next(&mut links, 7, "k", None, supported), V2);
        assert_eq!(next(&mut links, 8, "k", new, supported), V2);
        assert_eq!(next(&mut links, 9, "other", new, supported), V2);
        assert_eq!(next(&mut links, 10, "other", new, &[]), V2);
        assert_eq!(next(&mut links, 11, "other", new, supported), V2);
        drop(begin(&mut links, "link", 12));
        assert_eq!(next(&mut links, 13, "other", new, supported), V2);
    }
}
