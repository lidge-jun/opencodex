//! Rendering the merged spans of one snapshot, then the bounded exposed-boundary rounds: a
//! replacement can expose an immediately adjacent boundary (an AWS key glued to a card number or
//! a prefix-bounded token), so the gap right after each new marker is checked with anchored rules
//! and never re-scans a rendered marker.
//!
//! Memory: the first render allocates the text once at its exact length and keeps no marker
//! list; its gaps are recomputed from the spans. Marker lists exist only when a boundary was
//! actually exposed and a second render follows.

use crate::cards::collect_exposed_card_at_start;
use crate::rules::{CompiledRule, TextRule};
use crate::spans::{ByteRange, RedactSpan, ScanOptions, collect_boundary_start_span, merge_spans};

/// Renders after the first, each checking only the markers the previous render wrote.
const MAX_EXPOSED_ROUNDS: usize = 4;

/// Walks sorted disjoint spans and yields where each one's marker lands in the rendered text.
#[derive(Default)]
struct MarkerCursor {
    emitted: usize,
    out_pos: usize,
}

impl MarkerCursor {
    fn next(&mut self, span: &RedactSpan, opts: &ScanOptions<'_>) -> ByteRange {
        let start = self.out_pos + span.start.saturating_sub(self.emitted);
        let end = start + opts.formats.marker_len(opts.replacement, span.format);
        self.out_pos = end;
        self.emitted = span.end;
        ByteRange { start, end }
    }
}

/// The exact length of `text` with `spans` rendered, so the output is allocated once.
fn rendered_len(text_len: usize, spans: &[RedactSpan], opts: &ScanOptions<'_>) -> usize {
    spans.iter().fold(text_len, |len, span| {
        len.saturating_sub(span.end.saturating_sub(span.start))
            .saturating_add(opts.formats.marker_len(opts.replacement, span.format))
    })
}

/// Renders `spans` over `text` without recording where the markers land.
fn render_text(text: &[u8], spans: &[RedactSpan], opts: &ScanOptions<'_>) -> Vec<u8> {
    let mut out = Vec::with_capacity(rendered_len(text.len(), spans, opts));
    let mut emitted = 0;
    for span in spans {
        out.extend_from_slice(&text[emitted..span.start]);
        opts.formats
            .write_marker(&mut out, opts.replacement, span.format);
        emitted = span.end;
    }
    out.extend_from_slice(&text[emitted..]);
    out
}

/// Renders `spans` over `text` that already holds `prior_protected` markers. Returns the text,
/// every protected range in it (the prior ones moved, plus the new markers) and the new markers.
fn render_spans(
    text: &[u8],
    spans: &[RedactSpan],
    prior_protected: &[ByteRange],
    opts: &ScanOptions<'_>,
) -> (Vec<u8>, Vec<ByteRange>, Vec<ByteRange>) {
    let mut out = Vec::with_capacity(rendered_len(text.len(), spans, opts));
    let mut new_markers = Vec::with_capacity(spans.len());
    let mut all_protected = Vec::with_capacity(prior_protected.len() + spans.len());
    let mut emitted = 0;
    let mut prot_idx = 0;
    for span in spans {
        while let Some(&prot) = prior_protected.get(prot_idx)
            && prot.end <= span.start
        {
            let start = out.len() + (prot.start - emitted);
            let end = out.len() + (prot.end - emitted);
            all_protected.push(ByteRange { start, end });
            prot_idx += 1;
        }
        out.extend_from_slice(&text[emitted..span.start]);
        let marker_start = out.len();
        opts.formats
            .write_marker(&mut out, opts.replacement, span.format);
        let range = ByteRange {
            start: marker_start,
            end: out.len(),
        };
        new_markers.push(range);
        all_protected.push(range);
        emitted = span.end;
    }
    while let Some(&prot) = prior_protected.get(prot_idx) {
        let start = out.len() + (prot.start - emitted);
        let end = out.len() + (prot.end - emitted);
        all_protected.push(ByteRange { start, end });
        prot_idx += 1;
    }
    out.extend_from_slice(&text[emitted..]);
    (out, all_protected, new_markers)
}

fn next_protected_start_after(protected: &[ByteRange], offset: usize, text_len: usize) -> usize {
    let idx = protected.partition_point(|range| range.start < offset);
    protected.get(idx).map_or(text_len, |range| range.start)
}

/// Collects the anchored matches at the start of `out[gap_start..gap_end]`.
fn scan_exposed_gap(
    out: &[u8],
    gap_start: usize,
    gap_end: usize,
    all_rules: &[(u32, &CompiledRule)],
    opts: &mut ScanOptions<'_>,
    exposed: &mut Vec<RedactSpan>,
) {
    if gap_start >= gap_end {
        return;
    }
    let first_byte = out[gap_start];
    if !(first_byte.is_ascii_alphanumeric() || matches!(first_byte, b'-' | b'_')) {
        return;
    }
    let gap = &out[gap_start..gap_end];
    for &(priority, compiled) in all_rules {
        if !compiled.rule.can_match_exposed_boundary() {
            continue;
        }
        if matches!(compiled.rule, TextRule::Luhn { .. }) {
            collect_exposed_card_at_start(gap, gap_start, compiled, priority, exposed);
        } else {
            collect_boundary_start_span(gap, gap_start, compiled, priority, opts, exposed);
        }
    }
}

/// Renders the merged (sorted, disjoint, non-empty list of) spans over `snapshot`, then closes
/// exposed boundaries for up to [MAX_EXPOSED_ROUNDS] more renders. Fails closed (the whole text
/// becomes the replacement) if a marker format could not be recorded.
pub(crate) fn render_closing_exposed(
    snapshot: &[u8],
    merged: Vec<RedactSpan>,
    all_rules: &[(u32, &CompiledRule)],
    opts: &mut ScanOptions<'_>,
) -> Vec<u8> {
    let mut out = render_text(snapshot, &merged, opts);
    #[cfg(test)]
    crate::spans::record_render_round();

    // Every marker of the first render is new, and the first protected range starting at or after
    // a marker's end is the marker itself when it is empty, else the next marker.
    let mut found = Vec::new();
    let mut cursor = MarkerCursor::default();
    for (i, span) in merged.iter().enumerate() {
        let marker = cursor.next(span, opts);
        let gap_end = if marker.start == marker.end {
            marker.end
        } else {
            merged.get(i + 1).map_or(out.len(), |next| {
                marker.end + next.start.saturating_sub(span.end)
            })
        };
        scan_exposed_gap(&out, marker.end, gap_end, all_rules, opts, &mut found);
    }
    let mut exposed = merge_spans(found);
    if opts.formats.exhausted() {
        return opts.replacement.to_vec();
    }
    if exposed.is_empty() {
        return out;
    }
    let mut cursor = MarkerCursor::default();
    let mut protected: Vec<ByteRange> = merged.iter().map(|span| cursor.next(span, opts)).collect();
    drop(merged);

    // Renders 1 to MAX_EXPOSED_ROUNDS - 1 after the first, each followed by a scan of its markers.
    for _ in 1..MAX_EXPOSED_ROUNDS {
        let (next_out, next_protected, new_markers) =
            render_spans(&out, &exposed, &protected, opts);
        #[cfg(test)]
        crate::spans::record_render_round();
        out = next_out;
        protected = next_protected;
        let mut found = Vec::new();
        for marker in &new_markers {
            let gap_end = next_protected_start_after(&protected, marker.end, out.len());
            scan_exposed_gap(&out, marker.end, gap_end, all_rules, opts, &mut found);
        }
        exposed = merge_spans(found);
        if opts.formats.exhausted() {
            return opts.replacement.to_vec();
        }
        if exposed.is_empty() {
            return out;
        }
    }
    // The last render: nothing scans after it, so it records no markers.
    #[cfg(test)]
    crate::spans::record_render_round();
    render_text(&out, &exposed, opts)
}
