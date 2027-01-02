const NEGATION_LOOKBEHIND_CHARS: usize = 120;

fn is_word_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

pub(crate) fn is_word_boundary_left(bytes: &[u8], idx: usize) -> bool {
    idx == 0 || !is_word_byte(bytes[idx - 1])
}

pub(crate) fn is_word_boundary_right(bytes: &[u8], idx: usize) -> bool {
    idx >= bytes.len() || !is_word_byte(bytes[idx])
}

pub(crate) fn has_ascii_word(lower: &str, word: &str) -> bool {
    let bytes = lower.as_bytes();
    let wlen = word.len();
    let mut start = 0;
    while let Some(pos) = lower[start..].find(word) {
        let abs = start + pos;
        let end = abs + wlen;
        if is_word_boundary_left(bytes, abs) && is_word_boundary_right(bytes, end) {
            return true;
        }
        start = abs + 1;
    }
    false
}

pub(crate) fn has_ascii_word_prefix(lower: &str, prefix: &str) -> bool {
    let bytes = lower.as_bytes();
    let mut start = 0;
    while let Some(pos) = lower[start..].find(prefix) {
        let abs = start + pos;
        if is_word_boundary_left(bytes, abs) {
            return true;
        }
        start = abs + 1;
    }
    false
}

pub(crate) fn strip_ci_word<'a>(text: &'a str, word: &str) -> Option<&'a str> {
    if text.len() < word.len() {
        return None;
    }
    let head = text.get(..word.len())?;
    if !head.eq_ignore_ascii_case(word) {
        return None;
    }
    let rest = &text[word.len()..];
    if rest.as_bytes().first().is_some_and(|&b| is_word_byte(b)) {
        return None;
    }
    Some(rest)
}

pub(crate) fn contains_spaced_words(lower: &str, words: &[&str]) -> bool {
    let Some((&first, tail)) = words.split_first() else {
        return false;
    };
    let bytes = lower.as_bytes();
    let mut start = 0;
    while let Some(pos) = lower[start..].find(first) {
        let abs = start + pos;
        let mut cur = abs + first.len();
        if is_word_boundary_left(bytes, abs) && is_word_boundary_right(bytes, cur) {
            let mut matched = true;
            for &w in tail {
                let ws_start = cur;
                while cur < bytes.len() && bytes[cur].is_ascii_whitespace() {
                    cur += 1;
                }
                if cur == ws_start || !lower[cur..].starts_with(w) {
                    matched = false;
                    break;
                }
                cur += w.len();
                if !is_word_boundary_right(bytes, cur) {
                    matched = false;
                    break;
                }
            }
            if matched {
                return true;
            }
        }
        start = abs + 1;
    }
    false
}

fn strip_parentheticals(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'('
            && let Some(rel_close) = s[i + 1..].find(')')
            && !s[i + 1..i + 1 + rel_close].contains('(')
        {
            out.push(' ');
            i = i + 1 + rel_close + 1;
            continue;
        }
        let ch = s[i..].chars().next().unwrap_or(' ');
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn find_ci_phrase_span(lower: &str, phrase: &str, start_from: usize) -> Option<(usize, usize)> {
    let mut words = phrase.split(' ');
    let first = words.next()?;
    let rest_words: Vec<&str> = words.collect();
    let bytes = lower.as_bytes();
    let mut cursor = start_from;
    while cursor < lower.len() {
        let abs = cursor + lower[cursor..].find(first)?;
        let mut end = abs + first.len();
        if is_word_boundary_left(bytes, abs) && is_word_boundary_right(bytes, end) {
            let mut ok = true;
            for &w in &rest_words {
                let tail = &lower[end..];
                let after_ws = tail.trim_start();
                if after_ws.len() == tail.len() {
                    ok = false;
                    break;
                }
                let word_slice = if w == "let" {
                    after_ws.strip_prefix(',').map_or(after_ws, str::trim_start)
                } else {
                    after_ws
                };
                if let Some(after_w) = strip_ci_word(word_slice, w) {
                    end = lower.len() - after_w.len();
                } else {
                    ok = false;
                    break;
                }
            }
            if ok {
                return Some((abs, end));
            }
        }
        cursor = abs + 1;
    }
    None
}

fn fold_asides(input: &str) -> String {
    let mut text = input.to_owned();
    let asides = [
        "as far as we can tell",
        "as far as i can tell",
        "per our checks",
        "per the tokenizer",
        "in fact",
        "appear to",
        "seem to",
        "actually",
        "really",
        "truly",
        "ever",
        "yet",
        "approach let alone",
        "come close to let alone",
        "let alone",
    ];
    for aside in asides {
        let mut search_from = 0usize;
        loop {
            let lower = text.to_ascii_lowercase();
            let Some((pos, end_word)) = find_ci_phrase_span(&lower, aside, search_from) else {
                break;
            };
            let trimmed_before = text[..pos].trim_end();
            let start = trimmed_before
                .strip_suffix(',')
                .map_or(trimmed_before.len(), |b| b.trim_end().len());
            let after_ws = text[end_word..].trim_start();
            let end = after_ws
                .strip_prefix(',')
                .map_or(text.len() - after_ws.len(), |a| {
                    text.len() - a.trim_start().len()
                });
            text = format!("{} {}", &text[..start], &text[end..]);
            search_from = start.saturating_add(1).min(text.len());
        }
    }
    text
}

fn has_overflow_count_evidence(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    let tokens: Vec<&str> = lower.split_whitespace().collect();
    for i in 0..tokens.len() {
        let cur = tokens[i].trim_matches(|c: char| !c.is_ascii_alphanumeric() && c != '>');
        if cur.chars().all(|c| c.is_ascii_digit()) && !cur.is_empty() {
            let mut j = i + 1;
            if j < tokens.len() && matches!(tokens[j], "token" | "tokens") {
                j += 1;
            }
            if j + 1 < tokens.len()
                && matches!(tokens[j], ">" | "exceeds" | "exceed" | "past")
                && tokens[j + 1]
                    .trim_matches(|c: char| !c.is_ascii_digit())
                    .chars()
                    .next()
                    .is_some_and(|c| c.is_ascii_digit())
            {
                return true;
            }
        }
        if let Some((lhs, rhs)) = cur.split_once('>')
            && !lhs.is_empty()
            && !rhs.is_empty()
            && lhs.chars().all(|c| c.is_ascii_digit())
            && rhs.chars().all(|c| c.is_ascii_digit())
        {
            return true;
        }
    }
    for verb in ["exceeded", "exceeds", "past", "over"] {
        for noun in [
            "the limit",
            "limit",
            "the maximum",
            "maximum",
            "the context window",
            "context window",
            "the context length",
            "context length",
            "the context limit",
            "context limit",
        ] {
            let pattern = format!("{verb} {noun} by ");
            if let Some(pos) = lower.find(&pattern) {
                let after = &lower[pos + pattern.len()..];
                if after.as_bytes().first().is_some_and(u8::is_ascii_digit) {
                    return true;
                }
            }
        }
    }
    false
}

fn has_modal_prohibition(clause_lower: &str) -> bool {
    for modal in ["must", "should", "shall", "may"] {
        if contains_spaced_words(clause_lower, &[modal, "not"])
            || contains_spaced_words(clause_lower, &[modal, "never"])
        {
            return true;
        }
    }
    has_ascii_word(clause_lower, "cannot")
        || clause_lower.contains("can't")
        || clause_lower.contains("can\u{2019}t")
        || clause_lower.contains("mustn't")
        || clause_lower.contains("mustn\u{2019}t")
        || clause_lower.contains("shouldn't")
        || clause_lower.contains("shouldn\u{2019}t")
}

fn has_negator(clause_lower: &str) -> bool {
    for neg in [
        "not", "never", "no", "none", "nothing", "neither", "nor", "nobody", "without",
    ] {
        if has_ascii_word(clause_lower, neg) {
            return true;
        }
    }
    let bytes = clause_lower.as_bytes();
    for (idx, _) in clause_lower
        .match_indices("n't")
        .chain(clause_lower.match_indices("n\u{2019}t"))
    {
        let pat_len = if clause_lower[idx..].starts_with("n't") {
            3
        } else {
            "n\u{2019}t".len()
        };
        if idx > 0
            && bytes[idx - 1].is_ascii_lowercase()
            && is_word_boundary_right(bytes, idx + pat_len)
        {
            return true;
        }
    }
    false
}

pub(crate) fn is_negated_before(text: &str, predicate_start: usize) -> bool {
    let mut lookbehind_start = predicate_start;
    let mut count = 0;
    for (idx, _) in text[..predicate_start].char_indices().rev() {
        lookbehind_start = idx;
        count += 1;
        if count >= NEGATION_LOOKBEHIND_CHARS {
            break;
        }
    }
    let mut window = strip_parentheticals(&text[lookbehind_start..predicate_start]);
    window = fold_asides(&window);
    if let Some(open_p) = window.rfind('(')
        && window.rfind(')').is_none_or(|close_p| open_p > close_p)
    {
        window = window[open_p + 1..].to_owned();
    }
    let lower = window.to_ascii_lowercase();
    let mut clause_start = 0usize;
    for (idx, ch) in lower.char_indices() {
        if matches!(ch, ',' | '.' | ';' | ':' | '!' | '?' | '\n') {
            clause_start = idx + ch.len_utf8();
        }
    }
    for conj in [
        "and", "but", "because", "although", "though", "while", "whereas", "since",
    ] {
        let mut s = 0;
        while let Some(pos) = lower[s..].find(conj) {
            let abs = s + pos;
            let end = abs + conj.len();
            if is_word_boundary_left(lower.as_bytes(), abs)
                && is_word_boundary_right(lower.as_bytes(), end)
                && end > clause_start
            {
                clause_start = end;
            }
            s = abs + 1;
        }
    }
    let clause = &lower[clause_start..];
    if has_modal_prohibition(clause) {
        return !has_overflow_count_evidence(text);
    }
    has_negator(clause)
}

fn has_capacity_words(slice_lower: &str, wide: bool) -> bool {
    let exact_common = [
        "busy",
        "capacity",
        "load",
        "service",
        "allocation",
        "retry",
        "shard",
        "shards",
    ];
    let prefix_common = ["overload", "throttl"];
    for w in exact_common {
        if has_ascii_word(slice_lower, w) {
            return true;
        }
    }
    for p in prefix_common {
        if has_ascii_word_prefix(slice_lower, p) {
            return true;
        }
    }
    if has_ascii_word_prefix(slice_lower, if wide { "queu" } else { "queue" }) {
        return true;
    }
    if contains_spaced_words(slice_lower, &["peak", "hour"])
        || contains_spaced_words(slice_lower, &["peak", "hours"])
        || contains_spaced_words(slice_lower, &["try", "again"])
    {
        return true;
    }
    if !wide {
        return false;
    }
    let wide_exact = [
        "kv", "gpu", "gpus", "memory", "replica", "replicas", "worker", "workers", "pool", "pools",
        "retries", "retried", "retrying", "scale", "scaled", "scales", "scaling",
    ];
    let wide_prefix = ["load", "servic", "allocat", "cach", "stall"];
    for w in wide_exact {
        if has_ascii_word(slice_lower, w) {
            return true;
        }
    }
    for p in wide_prefix {
        if has_ascii_word_prefix(slice_lower, p) {
            return true;
        }
    }
    contains_spaced_words(slice_lower, &["trying", "again"])
}

fn has_capacity_framing(text: &str, index: usize) -> bool {
    let before = &text[..index];
    let start = before.rfind(['.', '!', '?', '\n']).map_or(0, |p| p + 1);
    let after = &text[index..];
    let clause_stop = after
        .find([';', '.', '!', '?', '\n'])
        .map_or(text.len(), |p| index + p);
    if has_capacity_words(&text[start..clause_stop].to_ascii_lowercase(), true) {
        return true;
    }
    let resume = after
        .find(['.', '!', '?', '\n'])
        .map_or(text.len(), |p| index + p + 1);
    let end = text[resume..]
        .find(['.', '!', '?', '\n'])
        .map_or(text.len(), |p| resume + p + 1);
    has_capacity_words(&text[clause_stop..end].to_ascii_lowercase(), false)
}

fn match_context_noun_at(lower: &str, pos: usize) -> Option<usize> {
    let rest = &lower[pos..];
    if !is_word_boundary_left(lower.as_bytes(), pos) {
        return None;
    }
    let after_model = if let Some(r) = rest.strip_prefix("model's") {
        if r.starts_with(char::is_whitespace) {
            r.trim_start()
        } else {
            rest
        }
    } else if let Some(r) = rest.strip_prefix("model\u{2019}s") {
        if r.starts_with(char::is_whitespace) {
            r.trim_start()
        } else {
            rest
        }
    } else if let Some(r) = strip_ci_word(rest, "model") {
        if r.starts_with(char::is_whitespace) {
            r.trim_start()
        } else {
            rest
        }
    } else {
        rest
    };
    let after_ctx = strip_ci_word(after_model, "context")?;
    if !after_ctx.starts_with(char::is_whitespace) {
        return None;
    }
    let after_ws = after_ctx.trim_start();
    for noun in ["window", "length", "limit"] {
        if let Some(after_noun) = strip_ci_word(after_ws, noun) {
            return Some(lower.len() - after_noun.len());
        }
    }
    None
}

fn strip_ci_phrase<'a>(text: &'a str, phrase: &str) -> Option<&'a str> {
    let mut cur = text;
    for (idx, word) in phrase.split(' ').enumerate() {
        if idx > 0 {
            if !cur.starts_with(char::is_whitespace) {
                return None;
            }
            cur = cur.trim_start();
        }
        cur = strip_ci_word(cur, word)?;
    }
    Some(cur)
}

pub(crate) fn has_too_long_verdict(text: &str, lower: &str) -> bool {
    let subjects = ["prompt", "input", "request", "message", "messages"];
    let copulas = ["is", "are", "was", "were"];
    for subj in subjects {
        let mut s = 0;
        while let Some(pos) = lower[s..].find(subj) {
            let abs = s + pos;
            let after_s = abs + subj.len();
            if is_word_boundary_left(lower.as_bytes(), abs)
                && is_word_boundary_right(lower.as_bytes(), after_s)
            {
                let rest = lower[after_s..].trim_start();
                for cop in copulas {
                    if let Some(after_cop) = strip_ci_word(rest, cop)
                        && after_cop.starts_with(char::is_whitespace)
                    {
                        let pred_start_in_lower = lower.len() - after_cop.trim_start().len();
                        let pred_rest = &lower[pred_start_in_lower..];
                        if let Some(after_too) = strip_ci_word(pred_rest, "too")
                            && after_too.starts_with(char::is_whitespace)
                            && let Some(after_long) = strip_ci_word(after_too.trim_start(), "long")
                            && after_long.starts_with(char::is_whitespace)
                            && let Some(after_for) = strip_ci_word(after_long.trim_start(), "for")
                        {
                            let scan_end = after_for
                                .find([';', '!', '?', '\n', '.'])
                                .unwrap_or(after_for.len())
                                .min(60);
                            let base = lower.len() - after_for.len();
                            for offset in 0..scan_end {
                                if lower.is_char_boundary(base + offset)
                                    && match_context_noun_at(lower, base + offset).is_some()
                                    && !is_negated_before(text, pred_start_in_lower)
                                {
                                    return true;
                                }
                            }
                        }
                    }
                }
            }
            s = abs + 1;
        }
    }
    false
}

pub(crate) fn has_position_verdict(text: &str, lower: &str) -> bool {
    let subjects = [
        "history",
        "conversation",
        "input",
        "prompt",
        "request",
        "turn",
        "message",
        "messages",
    ];
    let predicates = [
        "at or past",
        "at the absolute limit",
        "at the limit",
        "at absolute limit",
        "at limit",
        "exceeding",
        "exceeded",
        "exceeds",
        "exceed",
        "reached",
        "beyond",
        "past",
        "over",
    ];
    let fillers = [
        "the",
        "this",
        "that",
        "its",
        "their",
        "our",
        "your",
        "a",
        "an",
        "selected",
        "maximum",
        "allowed",
        "available",
    ];
    for subj in subjects {
        let mut s = 0;
        while let Some(pos) = lower[s..].find(subj) {
            let abs = s + pos;
            let end_s = abs + subj.len();
            if is_word_boundary_left(lower.as_bytes(), abs)
                && is_word_boundary_right(lower.as_bytes(), end_s)
            {
                let mut starts = vec![end_s];
                let after_ws = lower[end_s..].trim_start_matches([' ', '\t']);
                if after_ws.len() < lower[end_s..].len() {
                    for aux in ["is", "are", "was", "were", "has", "have", "had"] {
                        if let Some(after_aux) = strip_ci_word(after_ws, aux) {
                            starts.push(lower.len() - after_aux.len());
                            break;
                        }
                    }
                }
                for mut cursor in starts {
                    for skip in 0..=3 {
                        if skip > 0 {
                            let ws = lower[cursor..].trim_start();
                            if ws.len() == lower[cursor..].len() {
                                break;
                            }
                            cursor = lower.len() - ws.len();
                            let word_end = lower[cursor..]
                                .find(|c: char| {
                                    !c.is_ascii_alphabetic() && c != '\'' && c != '\u{2019}'
                                })
                                .unwrap_or(lower.len() - cursor);
                            if word_end == 0 {
                                break;
                            }
                            cursor += word_end;
                        }
                        let ws_start = lower[cursor..].trim_start();
                        if ws_start.len() == lower[cursor..].len() {
                            continue;
                        }
                        let pred_pos = lower.len() - ws_start.len();
                        for pred in predicates {
                            if let Some(after_pred) = strip_ci_phrase(&lower[pred_pos..], pred) {
                                let mut after = after_pred;
                                if !after.starts_with([' ', '\t']) {
                                    continue;
                                }
                                after = after.trim_start_matches([' ', '\t']);
                                for _ in 0..2 {
                                    let mut matched_filler = false;
                                    for f in fillers {
                                        if let Some(r) = strip_ci_word(after, f)
                                            && r.starts_with(char::is_whitespace)
                                        {
                                            after = r.trim_start();
                                            matched_filler = true;
                                            break;
                                        }
                                    }
                                    if !matched_filler {
                                        break;
                                    }
                                }
                                let noun_pos = lower.len() - after.len();
                                if match_context_noun_at(lower, noun_pos).is_some()
                                    && !is_negated_before(text, pred_pos)
                                {
                                    return true;
                                }
                            }
                        }
                    }
                }
            }
            s = abs + 1;
        }
    }
    false
}

fn skip_optional_paren(s: &str) -> &str {
    let t = s.trim_start();
    if let Some(rest) = t.strip_prefix('(')
        && let Some(close) = rest.find(')')
        && !rest[..close].contains('(')
    {
        return rest[close + 1..].trim_start();
    }
    t
}

pub(crate) fn has_state_verdict(text: &str, lower: &str, allow_ambiguous: bool) -> bool {
    let link_words = [
        "is",
        "are",
        "was",
        "were",
        "has",
        "have",
        "had",
        "been",
        "now",
        "currently",
        "already",
        "completely",
        "fully",
        "totally",
        "entirely",
        "still",
        "just",
        "absolutely",
    ];
    let mut pos = 0;
    while pos < lower.len() {
        if let Some(after_noun_idx) = match_context_noun_at(lower, pos) {
            let mut cur = &lower[after_noun_idx..];
            loop {
                let any_ws_trimmed = cur.trim_start();
                if any_ws_trimmed.starts_with('(')
                    && let Some(close) = any_ws_trimmed.find(')')
                    && !any_ws_trimmed[1..close].contains('(')
                {
                    cur = &any_ws_trimmed[close + 1..];
                    continue;
                }
                let ws_trimmed = cur.trim_start_matches([' ', '\t']);
                let mut advanced = false;
                if cur.starts_with([' ', '\t']) {
                    for lw in link_words {
                        if let Some(r) = strip_ci_word(ws_trimmed, lw) {
                            cur = r;
                            advanced = true;
                            break;
                        }
                    }
                }
                if !advanced {
                    break;
                }
            }
            let after_ws = cur.trim_start_matches([' ', '\t']);
            let pred_start = lower.len() - after_ws.len();
            if let Some(after_full) = strip_ci_word(after_ws, "full") {
                let tail = skip_optional_paren(after_full);
                if (tail.is_empty() || tail.starts_with(['.', '!', '?', ';', ':', '\n']))
                    && !is_negated_before(text, pred_start)
                    && allow_ambiguous
                    && !has_capacity_framing(text, pred_start)
                {
                    return true;
                }
            }
            if strip_ci_word(after_ws, "exhausted").is_some()
                && !is_negated_before(text, pred_start)
                && allow_ambiguous
                && !has_capacity_framing(text, pred_start)
            {
                return true;
            }
            if strip_ci_phrase(after_ws, "at its limit").is_some()
                && !is_negated_before(text, pred_start)
                && allow_ambiguous
                && !has_capacity_framing(text, pred_start)
            {
                return true;
            }
            for exc in ["exceeding", "exceeded", "exceeds", "exceed"] {
                if let Some(after_exc) = strip_ci_word(after_ws, exc) {
                    let tail = skip_optional_paren(after_exc);
                    let valid_tail = tail.is_empty()
                        || tail.starts_with(['.', '!', '?', ';', ':', '\n', ','])
                        || strip_ci_word(tail, "by").is_some_and(|r| {
                            r.starts_with(char::is_whitespace)
                                && r.trim_start()
                                    .as_bytes()
                                    .first()
                                    .is_some_and(u8::is_ascii_digit)
                        });
                    if valid_tail && !is_negated_before(text, pred_start) {
                        return true;
                    }
                }
            }
            pos = after_noun_idx;
        } else {
            let ch = lower[pos..].chars().next().unwrap_or(' ');
            pos += ch.len_utf8();
        }
    }
    false
}
