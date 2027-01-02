//! Bounded JSON container counter checked before parsing untrusted frames.

pub const MAX_JSON_BODY_CONTAINERS: usize = 1_000_000;

#[derive(Debug, Clone)]
pub struct JsonContainerCounter {
    limit: usize,
    count: usize,
    in_string: bool,
    escaped: bool,
}

impl JsonContainerCounter {
    pub fn new(limit: usize) -> Self {
        Self {
            limit,
            count: 0,
            in_string: false,
            escaped: false,
        }
    }

    pub fn count(&self) -> usize {
        self.count
    }

    pub fn limit(&self) -> usize {
        self.limit
    }

    /// Feeds UTF-8 bytes; returns `true` as soon as container count exceeds `limit`.
    pub fn add(&mut self, bytes: &[u8]) -> bool {
        let mut idx = 0;
        while idx < bytes.len() {
            let b = bytes[idx];
            idx += 1;
            if self.in_string {
                if self.escaped {
                    self.escaped = false;
                    continue;
                }
                if b == b'"' {
                    self.in_string = false;
                } else if b == b'\\' {
                    self.escaped = true;
                }
                continue;
            }
            match b {
                b'"' => self.in_string = true,
                b'{' | b'[' => {
                    self.count = self.count.saturating_add(1);
                    if self.count > self.limit {
                        return true;
                    }
                }
                _ => {}
            }
        }
        false
    }
}

/// Counts `{` and `[` outside JSON strings. Returns `None` if `limit` is exceeded.
pub fn count_json_containers(bytes: &[u8], uncounted_len: usize, limit: usize) -> Option<usize> {
    if bytes.len() <= uncounted_len {
        return Some(0);
    }
    let mut counter = JsonContainerCounter::new(limit);
    if counter.add(bytes) {
        None
    } else {
        Some(counter.count())
    }
}

pub fn exceeds_json_container_limit(bytes: &[u8], limit: usize) -> bool {
    count_json_containers(bytes, limit, limit).is_none()
}

pub fn json_container_limit_message(limit: usize) -> String {
    format!(
        "OpenCodex refused this request before parsing it: its JSON body has more than {limit} objects and arrays. This is a local proxy limit, not a provider refusal."
    )
}

#[cfg(test)]
mod tests {
    use super::{JsonContainerCounter, count_json_containers, exceeds_json_container_limit};

    #[test]
    fn ignores_brackets_inside_escaped_strings() {
        let payload = br#"{"text":"[[[{{{ \"\\\"{{{\"","arr":[1,2,{"k":"}"}]}"#;
        assert_eq!(count_json_containers(payload, 0, 100), Some(3));
    }

    #[test]
    fn rejects_payload_exceeding_container_limit() {
        let payload = b"[[[[[]]]]]";
        assert_eq!(count_json_containers(payload, 0, 4), None);
        assert!(exceeds_json_container_limit(payload, 4));
        assert_eq!(count_json_containers(payload, 0, 5), Some(5));
    }

    #[test]
    fn handles_chunked_escape_boundary() {
        let mut counter = JsonContainerCounter::new(10);
        assert!(!counter.add(br#"{"a":"\"#));
        assert!(!counter.add(br#""[[{"b":[]}"#));
        assert!(!counter.add(br#""}"#));
        assert_eq!(counter.count(), 1);
    }
}
