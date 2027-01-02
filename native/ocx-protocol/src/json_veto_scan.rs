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
pub(crate) const REPLAY_REFUSAL_CODES: &[&str] =
    &["upstream_response_refused", "upstream_reset_replay_refused"];

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct VetoVerdict {
    pub(crate) explicit_veto: bool,
    pub(crate) refusal_code: Option<&'static str>,
}

impl VetoVerdict {
    pub(crate) fn merge(&mut self, other: Self) {
        self.explicit_veto |= other.explicit_veto;
        self.refusal_code = self.refusal_code.or(other.refusal_code);
    }

    pub(crate) fn is_vetoed(self) -> bool {
        self.explicit_veto || self.refusal_code.is_some()
    }
}

/// Provider-error replay veto scanner matching `replayRefusalProviderErrorVerdict`
/// (includes legacy `error.last_error`).
pub(crate) fn scan_body_replay_veto(input: &str) -> bool {
    scan_veto_verdict(input, true).is_some_and(VetoVerdict::is_vetoed)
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
        refusal_code: Option<&'static str>,
    },
    CarrierObject {
        role: CarrierRole,
        depth: usize,
        parent_slot: Option<usize>,
        expect_first: bool,
        retryable: Option<bool>,
        own_refusal_code: Option<&'static str>,
        sub_explicit: [bool; 6],
        sub_refusal: [Option<&'static str>; 6],
    },
}

fn child_spec_for(
    role: CarrierRole,
    depth: usize,
    key: &str,
    include_legacy_error_last_error: bool,
) -> ChildSpec {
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
        (CarrierRole::RootError, "last_error") if include_legacy_error_last_error => {
            ChildSpec::Object {
                role: CarrierRole::Generic,
                depth: 1,
                slot: 1,
            }
        }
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

fn scan_veto_verdict(input: &str, include_legacy_error_last_error: bool) -> Option<VetoVerdict> {
    let mut cursor = JsonCursor::new(input);
    cursor.skip_ws();
    if cursor.peek() != Some(b'{') {
        return None;
    }
    let verdict = scan_branch(
        &mut cursor,
        ChildSpec::Object {
            role: CarrierRole::Root,
            depth: 0,
            slot: 0,
        },
        0,
        include_legacy_error_last_error,
    )?;
    cursor.skip_ws();
    cursor.is_eof().then_some(verdict)
}

pub(crate) fn scan_nested(
    cursor: &mut JsonCursor<'_>,
    key: &str,
    depth: usize,
    json_depth: usize,
) -> Option<VetoVerdict> {
    let spec = child_spec_for(CarrierRole::Generic, depth, key, false);
    scan_branch(cursor, spec, json_depth, false)
}

fn scan_branch(
    cursor: &mut JsonCursor<'_>,
    spec: ChildSpec,
    json_depth: usize,
    include_legacy_error_last_error: bool,
) -> Option<VetoVerdict> {
    let mut stack = Vec::new();
    scan_value(cursor, &mut stack, spec, json_depth)?;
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
                scan_value(cursor, &mut stack, ChildSpec::Skip, json_depth)?;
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
                scan_value(cursor, &mut stack, ChildSpec::Skip, json_depth)?;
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
                        refusal_code,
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
                            refusal_code,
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
                scan_value(cursor, &mut stack, spec, json_depth)?;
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
                        role: popped_role,
                        parent_slot,
                        retryable,
                        own_refusal_code,
                        sub_explicit,
                        sub_refusal,
                        ..
                    }) = stack.pop()
                    else {
                        return None;
                    };
                    // Select refusal code in exact TS traversal order (`upstream-retry.ts:223-244`):
                    // own -> cause(4) -> details(5) -> carrier-specific children.
                    let slot_order: &[usize] = match popped_role {
                        CarrierRole::Root => &[4, 5, 0, 1, 2, 3],
                        CarrierRole::Response => &[4, 5, 0, 1, 2],
                        CarrierRole::RootError => &[4, 5, 1],
                        CarrierRole::Generic => &[4, 5],
                    };
                    let verdict = VetoVerdict {
                        explicit_veto: retryable == Some(false) || sub_explicit.iter().any(|&v| v),
                        refusal_code: own_refusal_code
                            .or_else(|| slot_order.iter().find_map(|&idx| sub_refusal[idx])),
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

                let spec =
                    child_spec_for(cur_role, cur_depth, &key, include_legacy_error_last_error);
                if let VetoFrame::CarrierObject {
                    sub_explicit,
                    sub_refusal,
                    ..
                } = &mut stack[top_idx]
                    && let ChildSpec::Object { slot, .. } | ChildSpec::Details { slot, .. } = spec
                {
                    sub_explicit[slot] = false;
                    sub_refusal[slot] = None;
                }
                scan_value(cursor, &mut stack, spec, json_depth)?;
            }
        }
    }

    Some(root_verdict)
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
            refusal_code,
            ..
        }) => {
            *explicit_veto |= child.explicit_veto;
            if refusal_code.is_none() {
                *refusal_code = child.refusal_code;
            }
        }
        Some(VetoFrame::CarrierObject {
            sub_explicit,
            sub_refusal,
            ..
        }) => {
            if let Some(slot) = parent_slot {
                sub_explicit[slot] = child.explicit_veto;
                sub_refusal[slot] = child.refusal_code;
            }
        }
        _ => {}
    }
}

fn clear_primitive_field(stack: &mut [VetoFrame], spec: ChildSpec) {
    if let Some(VetoFrame::CarrierObject {
        retryable,
        own_refusal_code,
        ..
    }) = stack.last_mut()
    {
        match spec {
            ChildSpec::RetryableField => *retryable = None,
            ChildSpec::CodeField => *own_refusal_code = None,
            _ => {}
        }
    }
}

fn scan_value(
    cursor: &mut JsonCursor<'_>,
    stack: &mut Vec<VetoFrame>,
    spec: ChildSpec,
    json_depth: usize,
) -> Option<()> {
    cursor.count_value(json_depth + stack.len());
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
                    own_refusal_code: None,
                    sub_explicit: [false; 6],
                    sub_refusal: [None; 6],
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
                    own_refusal_code: None,
                    sub_explicit: [false; 6],
                    sub_refusal: [None; 6],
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
                    refusal_code: None,
                }),
                _ => stack.push(VetoFrame::SkipArray { expect_first: true }),
            }
            Some(())
        }
        b'"' => {
            if spec == ChildSpec::CodeField {
                let s = cursor.parse_string()?;
                if let Some(VetoFrame::CarrierObject {
                    own_refusal_code, ..
                }) = stack.last_mut()
                {
                    *own_refusal_code = REPLAY_REFUSAL_CODES
                        .iter()
                        .copied()
                        .find(|&code| code == s.as_str());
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
