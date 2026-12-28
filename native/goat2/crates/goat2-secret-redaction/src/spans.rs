use crate::cards::{TextEdges, collect_card_spans_in_slice};
use crate::markers::{FormatId, MarkerFormats};
use crate::render::render_closing_exposed;
use crate::rules::{
    CompiledRule, RULES, TextRule, decode_json_ascii, decode_percent_ascii,
    is_authorization_header, split_auth_scheme, trim_ascii_spaces,
};

#[cfg(test)]
#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct ScanStats {
    pub(crate) slice_bytes: usize,
    pub(crate) match_steps: usize,
    pub(crate) merge_steps: usize,
    pub(crate) boundary_steps: usize,
    pub(crate) render_rounds: usize,
}

#[cfg(test)]
impl ScanStats {
    pub(crate) fn total_work(self) -> usize {
        self.slice_bytes + self.match_steps + self.merge_steps + self.boundary_steps
    }
}

#[cfg(test)]
thread_local! {
    static SCAN_STATS: std::cell::Cell<ScanStats> = const { std::cell::Cell::new(ScanStats {
        slice_bytes: 0,
        match_steps: 0,
        merge_steps: 0,
        boundary_steps: 0,
        render_rounds: 0,
    }) };
}

#[cfg(test)]
pub(crate) fn reset_scan_stats() {
    SCAN_STATS.with(|cell| cell.set(ScanStats::default()));
}

#[cfg(test)]
pub(crate) fn scan_stats() -> ScanStats {
    SCAN_STATS.with(std::cell::Cell::get)
}

#[cfg(test)]
pub(crate) fn record_render_round() {
    SCAN_STATS.with(|cell| {
        let mut s = cell.get();
        s.render_rounds += 1;
        cell.set(s);
    });
}

#[cfg(test)]
fn record_slice_bytes(bytes: usize) {
    SCAN_STATS.with(|cell| {
        let mut s = cell.get();
        s.slice_bytes += bytes;
        cell.set(s);
    });
}

#[cfg(test)]
fn record_match_step() {
    SCAN_STATS.with(|cell| {
        let mut s = cell.get();
        s.match_steps += 1;
        cell.set(s);
    });
}

#[cfg(test)]
fn record_merge_step() {
    SCAN_STATS.with(|cell| {
        let mut s = cell.get();
        s.merge_steps += 1;
        cell.set(s);
    });
}

#[cfg(test)]
fn record_boundary_steps(steps: usize) {
    SCAN_STATS.with(|cell| {
        let mut s = cell.get();
        s.boundary_steps += steps;
        cell.set(s);
    });
}

/// One candidate replacement: 24 bytes, no heap (its decoration lives in [MarkerFormats]).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct RedactSpan {
    pub(crate) start: usize,
    pub(crate) end: usize,
    pub(crate) priority: u32,
    pub(crate) format: Option<FormatId>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct ByteRange {
    pub(crate) start: usize,
    pub(crate) end: usize,
}

/// Binary-search check: whether `[start, end)` is completely contained within any sorted disjoint
/// PEM block in `pem_blocks`.
pub(crate) fn pem_block_containing(pem_blocks: &[ByteRange], start: usize, end: usize) -> bool {
    if pem_blocks.is_empty() {
        return false;
    }
    let idx = pem_blocks.partition_point(|block| {
        #[cfg(test)]
        record_match_step();
        block.end <= start
    });
    pem_blocks
        .get(idx)
        .is_some_and(|block| block.start <= start && end <= block.end)
}

/// Partitions `[0, text_len)` into sorted non-empty segments outside `pem_blocks`.
pub(crate) fn non_pem_segments(text_len: usize, pem_blocks: &[ByteRange]) -> Vec<ByteRange> {
    if pem_blocks.is_empty() {
        return if text_len == 0 {
            Vec::new()
        } else {
            vec![ByteRange {
                start: 0,
                end: text_len,
            }]
        };
    }
    let mut segments = Vec::with_capacity(pem_blocks.len() + 1);
    let mut cursor = 0;
    for block in pem_blocks {
        if cursor < block.start {
            segments.push(ByteRange {
                start: cursor,
                end: block.start,
            });
        }
        cursor = cursor.max(block.end);
    }
    if cursor < text_len {
        segments.push(ByteRange {
            start: cursor,
            end: text_len,
        });
    }
    segments
}

/// Sorts candidate spans by `(start ASC, priority ASC, end DESC)` and union-merges overlapping
/// spans in a single linear pass. Adjacent non-overlapping spans (`next.start == last.end`) remain
/// separate so back-to-back secrets emit distinct markers. Merges in place (no second list) and
/// releases the unused capacity, so a text with many secrets holds one span list at a time.
pub(crate) fn merge_spans(mut spans: Vec<RedactSpan>) -> Vec<RedactSpan> {
    if spans.len() <= 1 {
        return spans;
    }
    spans.sort_unstable_by(|a, b| {
        #[cfg(test)]
        record_merge_step();
        a.start
            .cmp(&b.start)
            .then_with(|| a.priority.cmp(&b.priority))
            .then_with(|| b.end.cmp(&a.end))
    });
    // `dedup_by` hands each span with the last kept one; returning true folds it into that one.
    spans.dedup_by(|span, last| {
        #[cfg(test)]
        record_merge_step();
        if last.start < last.end && span.start < last.end {
            if span.end > last.end {
                last.end = span.end;
            }
            if last.format.is_none() && span.start == last.start {
                last.format = span.format;
            }
            return true;
        }
        if last.start == last.end && span.start == last.start {
            last.end = span.end;
            if last.format.is_none() {
                last.format = span.format;
            }
            return true;
        }
        false
    });
    spans.shrink_to_fit();
    spans
}

pub(crate) struct ScanOptions<'a> {
    pub(crate) replacement: &'a [u8],
    preserve_auth_scheme: bool,
    pub(crate) formats: MarkerFormats,
}

fn build_credential_span(
    slice: &[u8],
    base_offset: usize,
    compiled: &CompiledRule,
    caps: &regex::bytes::Captures<'_>,
    priority: u32,
    opts: &mut ScanOptions<'_>,
) -> Option<RedactSpan> {
    let (id, keep, redact_group, separator, wrap, auth_header) = match &compiled.rule {
        TextRule::Regex {
            id,
            keep,
            redact_group,
            separator,
            wrap,
            ..
        } => (
            id.as_str(),
            keep,
            *redact_group,
            separator.as_bytes(),
            wrap.as_bytes(),
            opts.preserve_auth_scheme && id == "header-line",
        ),
        TextRule::Named { id, keep, wrap, .. } => {
            (id.as_str(), keep, None, &b""[..], wrap.as_bytes(), false)
        }
        TextRule::Luhn { .. } => return None,
    };

    let whole = caps.get(0)?;
    let whole_end = whole.end();
    if compiled
        .not_followed_by
        .as_ref()
        .is_some_and(|pattern| pattern.is_match(&slice[whole_end..]))
    {
        return None;
    }
    if compiled
        .followed_by
        .as_ref()
        .is_some_and(|pattern| !pattern.is_match(&slice[whole_end..]))
    {
        return None;
    }
    if let TextRule::Named {
        name_group,
        decode_name,
        ..
    } = &compiled.rule
    {
        let raw = caps.get(*name_group).map_or(&b""[..], |m| m.as_bytes());
        let name = match decode_name.as_deref() {
            Some("percent-ascii") => decode_percent_ascii(raw),
            Some("json-ascii") => decode_json_ascii(raw),
            _ => raw.to_vec(),
        };
        if !RULES.secret_name.is_match(&name) {
            return None;
        }
    }

    // The keep captures cover the contiguous prefix of the match.
    let start = whole.start()
        + keep
            .iter()
            .filter_map(|&g| caps.get(g))
            .map(|m| m.len())
            .sum::<usize>();
    let end = match redact_group {
        Some(group) => start + caps.get(group)?.len(),
        None => whole_end,
    };
    let value = &slice[start..end];
    if matches!(id, "query-secret-param" | "secret-assignment")
        && (value == opts.replacement || value.eq_ignore_ascii_case(b"%5BREDACTED%5D"))
    {
        return None;
    }
    if matches!(
        id,
        "url-userinfo"
            | "secret-assignment-json-escaped-double"
            | "secret-assignment-json-escaped-unclosed"
            | "secret-assignment-quoted-double"
            | "secret-assignment-unclosed-double"
            | "secret-assignment-quoted-single"
            | "secret-assignment-unclosed-single"
    ) && value == opts.replacement
    {
        return None;
    }

    let mut scheme_kept = None;
    if auth_header
        && caps
            .get(2)
            .is_some_and(|header| is_authorization_header(header.as_bytes()))
    {
        let trimmed = trim_ascii_spaces(value);
        if trimmed.is_empty() {
            return None;
        }
        if let Some((scheme, rest)) = split_auth_scheme(trimmed) {
            // Leave a bare scheme for the multi-line boundary scrubber.
            if rest.is_empty() {
                return None;
            }
            scheme_kept = Some(scheme);
        }
    }
    let format = opts.formats.intern(separator, scheme_kept, wrap);
    Some(RedactSpan {
        start: base_offset + start,
        end: base_offset + end,
        priority,
        format,
    })
}

fn collect_credential_spans_in_slice(
    slice: &[u8],
    base_offset: usize,
    compiled: &CompiledRule,
    priority: u32,
    opts: &mut ScanOptions<'_>,
    pem_blocks: &[ByteRange],
    out: &mut Vec<RedactSpan>,
) {
    #[cfg(test)]
    record_slice_bytes(slice.len());
    let has_redact_group = matches!(
        compiled.rule,
        TextRule::Regex {
            redact_group: Some(_),
            ..
        }
    );
    if !has_redact_group {
        for caps in compiled.regex.captures_iter(slice) {
            #[cfg(test)]
            record_match_step();
            if let Some(span) =
                build_credential_span(slice, base_offset, compiled, &caps, priority, opts)
            {
                if !pem_blocks.is_empty() && pem_block_containing(pem_blocks, span.start, span.end)
                {
                    continue;
                }
                out.push(span);
            }
        }
        return;
    }
    let mut search = 0;
    while search < slice.len() {
        #[cfg(test)]
        record_match_step();
        let Some(caps) = compiled.regex.captures_at(slice, search) else {
            break;
        };
        let Some(whole) = caps.get(0) else {
            break;
        };
        let mut next_search = whole.end();
        if let Some(span) =
            build_credential_span(slice, base_offset, compiled, &caps, priority, opts)
        {
            let local_end = span.end - base_offset;
            if local_end > whole.start() && local_end < next_search {
                // Resume before trailing delimiter (e.g. `@` in url-userinfo) so chained URLs
                // keep their left boundary on pass 1.
                next_search = local_end;
            }
            if pem_blocks.is_empty() || !pem_block_containing(pem_blocks, span.start, span.end) {
                out.push(span);
            }
        }
        search = next_search.max(whole.start() + 1);
    }
}

pub(crate) fn collect_boundary_start_span(
    tail: &[u8],
    base_offset: usize,
    compiled: &CompiledRule,
    priority: u32,
    opts: &mut ScanOptions<'_>,
    out: &mut Vec<RedactSpan>,
) {
    let Some(anchored) = compiled.anchored_regex.as_ref() else {
        return;
    };
    // Record the slice handed to the boundary probe unconditionally (including on non-matches)
    // so an unbounded tail regression (`&snapshot[seg.start..]`) immediately shows O(N^2) growth.
    #[cfg(test)]
    record_boundary_steps(tail.len().max(1));
    let Some(caps) = anchored.captures(tail) else {
        return;
    };
    if let Some(span) = build_credential_span(tail, base_offset, compiled, &caps, priority, opts) {
        out.push(span);
    }
}

/// Single-snapshot redaction engine:
/// 1. Collects and union-merges sorted PEM block boundaries from the immutable snapshot.
/// 2. Segments non-PEM regions via binary-search-friendly sorted boundaries.
/// 3. Collects all credential & card candidate spans against the immutable snapshot.
/// 4. Union-merges overlapping spans in O(M log M) and renders in one pass.
/// 5. Checks post-render exposed card boundaries (excluding rendered marker intervals).
pub(crate) fn redact_snapshot(
    snapshot: &[u8],
    first: &[CompiledRule],
    base: &[CompiledRule],
    replacement: &[u8],
    preserve_auth_scheme: bool,
    edges: TextEdges,
) -> Vec<u8> {
    let formats = MarkerFormats::default();
    redact_snapshot_with(
        snapshot,
        first,
        base,
        replacement,
        preserve_auth_scheme,
        formats,
        edges,
    )
}

/// [redact_snapshot] with a given (empty) format table; tests pass a small one.
pub(crate) fn redact_snapshot_with(
    snapshot: &[u8],
    first: &[CompiledRule],
    base: &[CompiledRule],
    replacement: &[u8],
    preserve_auth_scheme: bool,
    formats: MarkerFormats,
    edges: TextEdges,
) -> Vec<u8> {
    if snapshot.is_empty() {
        return Vec::new();
    }
    let mut opts = ScanOptions {
        replacement,
        preserve_auth_scheme,
        formats,
    };
    let all_rules: Vec<(u32, &CompiledRule)> = (0u32..).zip(first.iter().chain(base)).collect();

    // 1. Collect PEM spans first and merge them into sorted disjoint boundaries.
    let mut pem_candidates = Vec::new();
    for &(priority, compiled) in &all_rules {
        if compiled.rule.is_pem() {
            collect_credential_spans_in_slice(
                snapshot,
                0,
                compiled,
                priority,
                &mut opts,
                &[],
                &mut pem_candidates,
            );
        }
    }
    let merged_pems = merge_spans(pem_candidates);
    let pem_blocks: Vec<ByteRange> = merged_pems
        .iter()
        .filter(|span| span.start < span.end)
        .map(|span| ByteRange {
            start: span.start,
            end: span.end,
        })
        .collect();
    let segments = non_pem_segments(snapshot.len(), &pem_blocks);

    // 2. Collect all candidate spans against the immutable snapshot.
    let mut candidates = merged_pems;
    for &(priority, compiled) in &all_rules {
        if compiled.rule.is_pem() {
            continue;
        }
        if matches!(compiled.rule, TextRule::Luhn { .. }) {
            for seg in &segments {
                collect_card_spans_in_slice(
                    &snapshot[seg.start..seg.end],
                    seg.start,
                    compiled,
                    priority,
                    TextEdges {
                        start: seg.start == 0 && edges.start,
                        end: seg.end == snapshot.len() && edges.end,
                    },
                    replacement,
                    &mut candidates,
                );
            }
            continue;
        }
        if compiled.rule.is_structural() {
            collect_credential_spans_in_slice(
                snapshot,
                0,
                compiled,
                priority,
                &mut opts,
                &pem_blocks,
                &mut candidates,
            );
            if !pem_blocks.is_empty() && compiled.rule.needs_pem_boundary_start_check() {
                for seg in &segments {
                    if seg.start > 0 {
                        collect_boundary_start_span(
                            &snapshot[seg.start..seg.end],
                            seg.start,
                            compiled,
                            priority,
                            &mut opts,
                            &mut candidates,
                        );
                    }
                }
            }
        } else {
            for seg in &segments {
                collect_credential_spans_in_slice(
                    &snapshot[seg.start..seg.end],
                    seg.start,
                    compiled,
                    priority,
                    &mut opts,
                    &[],
                    &mut candidates,
                );
            }
        }
    }

    // 3. Union-merge overlapping spans, render once, then close exposed boundaries.
    let merged = merge_spans(candidates);
    if opts.formats.exhausted() {
        return replacement.to_vec();
    }
    if merged.is_empty() {
        return snapshot.to_vec();
    }
    render_closing_exposed(snapshot, merged, &all_rules, &mut opts)
}

/// Inspects `snapshot` against `base` rules (filtered by `high_confidence_only`) and returns the
/// earliest matching rule ID and byte span without mutating the input or returning secret bytes.
pub(crate) fn find_first_rule_match(
    snapshot: &[u8],
    base: &'static [CompiledRule],
    replacement: &[u8],
    high_confidence_only: bool,
) -> Option<(&'static str, usize, usize)> {
    if snapshot.is_empty() {
        return None;
    }
    let mut opts = ScanOptions {
        replacement,
        preserve_auth_scheme: false,
        formats: MarkerFormats::default(),
    };
    let mut best: Option<(usize, u32, &'static str, usize)> = None;
    let mut consider = |start: usize, end: usize, priority: u32, rule_id: &'static str| {
        if start >= end {
            return;
        }
        let replace = match best {
            None => true,
            Some((best_start, best_prio, _, _)) => {
                start < best_start || (start == best_start && priority < best_prio)
            }
        };
        if replace {
            best = Some((start, priority, rule_id, end));
        }
    };

    let mut pem_candidates = Vec::new();
    for (idx, compiled) in base.iter().enumerate() {
        if compiled.rule.is_pem() {
            let before = pem_candidates.len();
            collect_credential_spans_in_slice(
                snapshot,
                0,
                compiled,
                idx as u32,
                &mut opts,
                &[],
                &mut pem_candidates,
            );
            for span in &pem_candidates[before..] {
                consider(span.start, span.end, span.priority, compiled.rule.id());
            }
        }
    }
    let merged_pems = merge_spans(pem_candidates);
    let pem_blocks: Vec<ByteRange> = merged_pems
        .iter()
        .filter(|span| span.start < span.end)
        .map(|span| ByteRange {
            start: span.start,
            end: span.end,
        })
        .collect();
    let segments = non_pem_segments(snapshot.len(), &pem_blocks);

    let mut spans = Vec::new();
    for (idx, compiled) in base.iter().enumerate() {
        if compiled.rule.is_pem() {
            continue;
        }
        if high_confidence_only && compiled.rule.is_text_context_only() {
            continue;
        }
        spans.clear();
        let priority = idx as u32;
        if matches!(compiled.rule, TextRule::Luhn { .. }) {
            for seg in &segments {
                collect_card_spans_in_slice(
                    &snapshot[seg.start..seg.end],
                    seg.start,
                    compiled,
                    priority,
                    TextEdges {
                        start: seg.start == 0,
                        end: seg.end == snapshot.len(),
                    },
                    replacement,
                    &mut spans,
                );
            }
        } else if compiled.rule.is_structural() {
            collect_credential_spans_in_slice(
                snapshot,
                0,
                compiled,
                priority,
                &mut opts,
                &pem_blocks,
                &mut spans,
            );
            if !pem_blocks.is_empty() && compiled.rule.needs_pem_boundary_start_check() {
                for seg in &segments {
                    if seg.start > 0 {
                        collect_boundary_start_span(
                            &snapshot[seg.start..seg.end],
                            seg.start,
                            compiled,
                            priority,
                            &mut opts,
                            &mut spans,
                        );
                    }
                }
            }
        } else {
            for seg in &segments {
                collect_credential_spans_in_slice(
                    &snapshot[seg.start..seg.end],
                    seg.start,
                    compiled,
                    priority,
                    &mut opts,
                    &[],
                    &mut spans,
                );
            }
        }
        for span in &spans {
            consider(span.start, span.end, span.priority, compiled.rule.id());
        }
    }

    best.map(|(start, _, rule_id, end)| (rule_id, start, end))
}
