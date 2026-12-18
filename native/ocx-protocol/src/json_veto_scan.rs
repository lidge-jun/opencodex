//! Non-recursive, zero-tree RFC 8259 streaming replay-veto scanner matching
//! `replayRefusalProviderErrorVerdict` in `src/lib/upstream-retry.ts:211-255`
//! and `src/lib/turn-replay-receipt.ts:46-51`.
//!
//! Validates the full JSON payload in O(N) time without building a `JsonValue`
//! tree, so deeply nested or large flat unrelated fields never fail-open.

use crate::json_cursor::JsonCursor;

const MAX_REPLAY_ENVELOPE_DEPTH: usize = 12;

/// Matches `isReplayRefusalCode` in `src/lib/upstream-retry.ts:207-209`
/// and `HINTS` in `src/lib/turn-replay-receipt.ts:22`.
pub(crate) const REPLAY_REFUSAL_CODES: &[&str] = &[
    "upstream_response_refused",
    "upstream_reset_replay_refused",
];

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct VetoVerdict {
    pub(crate) explicit_veto: bool,
    pub(crate) has_refusal_code: bool,
}

impl VetoVerdict {
    pub(crate) fn is_vetoed(self) -> bool {
        self.explicit_veto || self.has_refusal_code
    }
}

/// Returns `true` if `input` is valid JSON carrying an explicit `retryable: false`
/// or replay-refusal code on any protocol carrier path (up to depth 12).
pub(crate) fn scan_body_replay_veto(input: &str) -> bool {
    scan_veto_verdict(input).is_some_and(VetoVerdict::is_vetoed)
}

/// Returns `true` if `input` is valid JSON carrying a replay-refusal code
/// (`upstream_response_refused` / `upstream_reset_replay_refused`) on any
/// protocol carrier path (used by `responsesCompletionError`).
pub(crate) fn scan_replay_refusal_code(input: &str) -> bool {
    scan_veto_verdict(input).is_some_and(|v| v.has_refusal_code)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CarrierRole {
    Root,
    RootError,
    Response,
    Generic,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ChildSpec {
    Skip,
    Object {
        role: CarrierRole,
        depth: usize,
        slot: usize,
    },
    Details {
        depth: usize,
        slot: usize,
    },
    RetryableField,
    CodeField,
}

#[derive(Debug, Clone)]
enum VetoFrame {
    SkipArray {
        expect_first: bool,
    },
    SkipObject {
        expect_first: bool,
    },
    DetailsArray {
        depth: usize,
        parent_slot: Option<usize>,
        expect_first: bool,
        explicit_veto: bool,
        has_refusal_code: bool,
    },
    CarrierObject {
        role: CarrierRole,
        depth: usize,
        parent_slot: Option<usize>,
        expect_first: bool,
        retryable: Option<bool>,
        code_is_refusal: bool,
        sub_explicit: [bool; 6],
        sub_refusal: [bool; 6],
    },
}

fn child_spec_for(role: CarrierRole, depth: usize, key: &str) -> ChildSpec {
    if key == "retryable" {
        return ChildSpec::RetryableField;
    }
    if key == "code" {
        return ChildSpec::CodeField;
    }
    match (role, key) {
        (CarrierRole::Root, "error") => ChildSpec::Object {
            role: CarrierRole::RootError,
            depth: 1,
            slot: 0,
        },
        (CarrierRole::Root, "last_error") => ChildSpec::Object {
            role: CarrierRole::Generic,
            depth: 1,
            slot: 1,
        },
        (CarrierRole::Root, "incomplete_details") => ChildSpec::Object {
            role: CarrierRole::Generic,
            depth: 1,
            slot: 2,
        },
        (CarrierRole::Root, "response") => ChildSpec::Object {
            role: CarrierRole::Response,
            depth: 1,
            slot: 3,
        },
        (CarrierRole::RootError, "last_error") => ChildSpec::Object {
            role: CarrierRole::Generic,
            depth: 1,
            slot: 1,
        },
        (CarrierRole::Response, "error") => ChildSpec::Object {
            role: CarrierRole::Generic,
            depth: 2,
            slot: 0,
        },
        (CarrierRole::Response, "last_error") => ChildSpec::Object {
            role: CarrierRole::Generic,
            depth: 2,
            slot: 1,
        },
        (CarrierRole::Response, "incomplete_details") => ChildSpec::Object {
            role: CarrierRole::Generic,
            depth: 2,
            slot: 2,
        },
        (_, "cause") if depth < MAX_REPLAY_ENVELOPE_DEPTH => ChildSpec::Object {
            role: CarrierRole::Generic,
            depth: depth + 1,
            slot: 4,
        },
        (_, "details") if depth < MAX_REPLAY_ENVELOPE_DEPTH => ChildSpec::Details {
            depth: depth + 1,
            slot: 5,
        },
        _ => ChildSpec::Skip,
    }
}

pub(crate) fn scan_veto_verdict(input: &str) -> Option<VetoVerdict> {
    let mut cursor = JsonCursor::new(input);
    cursor.skip_ws();
    if cursor.peek() != Some(b'{') {
        return None;
    }
    cursor.advance();

    let mut stack = vec![VetoFrame::CarrierObject {
        role: CarrierRole::Root,
        depth: 0,
        parent_slot: None,
        expect_first: true,
        retryable: None,
        code_is_refusal: false,
        sub_explicit: [false; 6],
        sub_refusal: [false; 6],
    }];
    let mut root_verdict = VetoVerdict::default();

    while !stack.is_empty() {
        cursor.skip_ws();
        let top_idx = stack.len() - 1;
        match &mut stack[top_idx] {
            VetoFrame::SkipArray { expect_first } => {
                if cursor.peek() == Some(b']') {
                    cursor.advance();
                    stack.pop();
                    continue;
                }
                if !*expect_first {
                    if cursor.peek() != Some(b',') {
                        return None;
                    }
                    cursor.advance();
                    cursor.skip_ws();
                }
                *expect_first = false;
                scan_value(&mut cursor, &mut stack, ChildSpec::Skip)?;
            }
            VetoFrame::SkipObject { expect_first } => {
                if cursor.peek() == Some(b'}') {
                    cursor.advance();
                    stack.pop();
                    continue;
                }
                if !*expect_first {
                    if cursor.peek() != Some(b',') {
                        return None;
                    }
                    cursor.advance();
                    cursor.skip_ws();
                }
                *expect_first = false;
                cursor.skip_string()?;
                cursor.skip_ws();
                if cursor.peek() != Some(b':') {
                    return None;
                }
                cursor.advance();
                cursor.skip_ws();
                scan_value(&mut cursor, &mut stack, ChildSpec::Skip)?;
            }
            VetoFrame::DetailsArray {
                depth,
                expect_first,
                ..
            } => {
                if cursor.peek() == Some(b']') {
                    cursor.advance();
                    let Some(VetoFrame::DetailsArray {
                        parent_slot,
                        explicit_veto,
                        has_refusal_code,
                        ..
                    }) = stack.pop()
                    else {
                        return None;
                    };
                    propagate(
                        &mut stack,
                        &mut root_verdict,
                        parent_slot,
                        VetoVerdict {
                            explicit_veto,
                            has_refusal_code,
                        },
                    );
                    continue;
                }
                if !*expect_first {
                    if cursor.peek() != Some(b',') {
                        return None;
                    }
                    cursor.advance();
                    cursor.skip_ws();
                }
                *expect_first = false;
                let next_depth = *depth + 1;
                let spec = if next_depth <= MAX_REPLAY_ENVELOPE_DEPTH {
                    ChildSpec::Details {
                        depth: next_depth,
                        slot: 0,
                    }
                } else {
                    ChildSpec::Skip
                };
                scan_value(&mut cursor, &mut stack, spec)?;
            }
            VetoFrame::CarrierObject {
                role,
                depth,
                expect_first,
                ..
            } => {
                if cursor.peek() == Some(b'}') {
                    cursor.advance();
                    let Some(VetoFrame::CarrierObject {
                        parent_slot,
                        retryable,
                        code_is_refusal,
                        sub_explicit,
                        sub_refusal,
                        ..
                    }) = stack.pop()
                    else {
                        return None;
                    };
                    let verdict = VetoVerdict {
                        explicit_veto: retryable == Some(false)
                            || sub_explicit.iter().any(|&v| v),
                        has_refusal_code: code_is_refusal || sub_refusal.iter().any(|&v| v),
                    };
                    propagate(&mut stack, &mut root_verdict, parent_slot, verdict);
                    continue;
                }
                if !*expect_first {
                    if cursor.peek() != Some(b',') {
                        return None;
                    }
                    cursor.advance();
                    cursor.skip_ws();
                }
                *expect_first = false;
                let cur_role = *role;
                let cur_depth = *depth;
                let key = cursor.parse_string()?;
                cursor.skip_ws();
                if cursor.peek() != Some(b':') {
                    return None;
                }
                cursor.advance();
                cursor.skip_ws();

                let spec = child_spec_for(cur_role, cur_depth, &key);
                // Last-key-wins: clear overwritten sub-carrier slot before scanning new value.
                if let VetoFrame::CarrierObject {
                    sub_explicit,
                    sub_refusal,
                    ..
                } = &mut stack[top_idx]
                    && let ChildSpec::Object { slot, .. } | ChildSpec::Details { slot, .. } = spec
                {
                    sub_explicit[slot] = false;
                    sub_refusal[slot] = false;
                }
                scan_value(&mut cursor, &mut stack, spec)?;
            }
        }
    }

    cursor.skip_ws();
    cursor.is_eof().then_some(root_verdict)
}

fn propagate(
    stack: &mut [VetoFrame],
    root_verdict: &mut VetoVerdict,
    parent_slot: Option<usize>,
    child: VetoVerdict,
) {
    match stack.last_mut() {
        None => *root_verdict = child,
        Some(VetoFrame::DetailsArray {
            explicit_veto,
            has_refusal_code,
            ..
        }) => {
            *explicit_veto |= child.explicit_veto;
            *has_refusal_code |= child.has_refusal_code;
        }
        Some(VetoFrame::CarrierObject {
            sub_explicit,
            sub_refusal,
            ..
        }) => {
            if let Some(slot) = parent_slot {
                sub_explicit[slot] = child.explicit_veto;
                sub_refusal[slot] = child.has_refusal_code;
            }
        }
        _ => {}
    }
}

fn clear_primitive_field(stack: &mut [VetoFrame], spec: ChildSpec) {
    if let Some(VetoFrame::CarrierObject {
        retryable,
        code_is_refusal,
        ..
    }) = stack.last_mut()
    {
        match spec {
            ChildSpec::RetryableField => *retryable = None,
            ChildSpec::CodeField => *code_is_refusal = false,
            _ => {}
        }
    }
}

fn scan_value(cursor: &mut JsonCursor<'_>, stack: &mut Vec<VetoFrame>, spec: ChildSpec) -> Option<()> {
    let b = cursor.peek()?;
    let parent_is_details_array = matches!(stack.last(), Some(VetoFrame::DetailsArray { .. }));
    match b {
        b'{' => {
            cursor.advance();
            clear_primitive_field(stack, spec);
            match spec {
                ChildSpec::Object { role, depth, slot } => stack.push(VetoFrame::CarrierObject {
                    role,
                    depth,
                    parent_slot: Some(slot),
                    expect_first: true,
                    retryable: None,
                    code_is_refusal: false,
                    sub_explicit: [false; 6],
                    sub_refusal: [false; 6],
                }),
                ChildSpec::Details { depth, slot } => stack.push(VetoFrame::CarrierObject {
                    role: CarrierRole::Generic,
                    depth,
                    parent_slot: if parent_is_details_array {
                        None
                    } else {
                        Some(slot)
                    },
                    expect_first: true,
                    retryable: None,
                    code_is_refusal: false,
                    sub_explicit: [false; 6],
                    sub_refusal: [false; 6],
                }),
                _ => stack.push(VetoFrame::SkipObject { expect_first: true }),
            }
            Some(())
        }
        b'[' => {
            cursor.advance();
            clear_primitive_field(stack, spec);
            match spec {
                ChildSpec::Details { depth, slot } => stack.push(VetoFrame::DetailsArray {
                    depth,
                    parent_slot: if parent_is_details_array {
                        None
                    } else {
                        Some(slot)
                    },
                    expect_first: true,
                    explicit_veto: false,
                    has_refusal_code: false,
                }),
                _ => stack.push(VetoFrame::SkipArray { expect_first: true }),
            }
            Some(())
        }
        b'"' => {
            if spec == ChildSpec::CodeField {
                let s = cursor.parse_string()?;
                if let Some(VetoFrame::CarrierObject {
                    code_is_refusal, ..
                }) = stack.last_mut()
                {
                    *code_is_refusal = REPLAY_REFUSAL_CODES.contains(&s.as_str());
                }
            } else {
                cursor.skip_string()?;
                clear_primitive_field(stack, spec);
            }
            Some(())
        }
        b't' => {
            cursor.expect_lit(b"true")?;
            if spec == ChildSpec::RetryableField {
                if let Some(VetoFrame::CarrierObject { retryable, .. }) = stack.last_mut() {
                    *retryable = Some(true);
                }
            } else {
                clear_primitive_field(stack, spec);
            }
            Some(())
        }
        b'f' => {
            cursor.expect_lit(b"false")?;
            if spec == ChildSpec::RetryableField {
                if let Some(VetoFrame::CarrierObject { retryable, .. }) = stack.last_mut() {
                    *retryable = Some(false);
                }
            } else {
                clear_primitive_field(stack, spec);
            }
            Some(())
        }
        b'n' => {
            cursor.expect_lit(b"null")?;
            clear_primitive_field(stack, spec);
            Some(())
        }
        b'-' | b'0'..=b'9' => {
            cursor.skip_number()?;
            clear_primitive_field(stack, spec);
            Some(())
        }
        _ => None,
    }
}
