//! Routed-model slug codec, after `src/providers/slug-codec.ts`.
//!
//! A configured model id may itself contain `/` (`org/model`). Codex-facing
//! surfaces advertise it with exactly one slash, `provider/org-model`; internal state
//! (upstream requests, logs, usage, combo targets) keeps the native id. A selector is
//! decoded by an exact lookup against the provider's known ids, never a blind
//! `-` to `/` replace: native exact match, then a unique alias match, then
//! pass-through unchanged. An encoded form shared by two known ids is refused, unless
//! the request is an exact known id with a slash.

/// `SLUG_ALIAS_SEPARATOR`: stands in for `/` inside the model part of a slug.
const SEPARATOR: &str = "-";

/// `encodeRoutedModelId`: native id to its Codex-facing form; a no-op without `/`.
pub fn encode_routed_model_id(id: &str) -> String {
    id.replace('/', SEPARATOR)
}

/// `routedSlug`: `<provider>/<encoded id>`.
pub fn routed_slug(provider: &str, id: &str) -> String {
    format!("{provider}/{}", encode_routed_model_id(id))
}

/// `decodeRoutedModelIdOrThrow`: the native id `requested` names among `known`, or
/// an error when more than one known id shares its encoded form. Encoded forms never
/// contain `/`, so an exact known slash id can only mean itself.
pub fn decode_routed_model_id<'a, I>(requested: &str, known: I) -> Result<String, String>
where
    I: IntoIterator<Item = &'a str> + Clone,
{
    if requested.contains('/') && known.clone().into_iter().any(|id| id == requested) {
        return Ok(requested.to_owned());
    }
    let encoded_requested = encode_routed_model_id(requested);
    let mut matches: Vec<&str> = known
        .clone()
        .into_iter()
        .filter(|id| *id == requested || encode_routed_model_id(id) == encoded_requested)
        .collect();
    matches.dedup();
    if matches.len() > 1 {
        return Err(format!("ambiguous model id \"{requested}\""));
    }
    // decodeRoutedModelId: native exact > unique alias > pass-through.
    let mut alias: Option<&str> = None;
    for id in known {
        if id == requested {
            return Ok(requested.to_owned());
        }
        if id.contains('/') && encode_routed_model_id(id) == requested {
            if alias.is_some_and(|a| a != id) {
                return Ok(requested.to_owned());
            }
            alias = Some(id);
        }
    }
    Ok(alias.unwrap_or(requested).to_owned())
}

#[cfg(test)]
mod tests {
    use super::{decode_routed_model_id, encode_routed_model_id, routed_slug};

    #[test]
    fn encodes_like_the_typescript_codec() {
        assert_eq!(encode_routed_model_id("m1"), "m1");
        assert_eq!(encode_routed_model_id("org/model"), "org-model");
        assert_eq!(encode_routed_model_id("a/b/c"), "a-b-c");
        assert_eq!(routed_slug("p3", "org/model"), "p3/org-model");
        assert_eq!(routed_slug("p3", "m-r10"), "p3/m-r10");
    }

    #[test]
    fn decodes_by_exact_lookup_only() {
        let known = ["org/model", "plain"];
        let k = known.iter().copied();
        assert_eq!(
            decode_routed_model_id("org-model", k.clone()).unwrap(),
            "org/model"
        );
        // A raw full-slash selector keeps working.
        assert_eq!(
            decode_routed_model_id("org/model", k.clone()).unwrap(),
            "org/model"
        );
        assert_eq!(decode_routed_model_id("plain", k.clone()).unwrap(), "plain");
        // Unknown ids pass through for an honest upstream error; no blind '-' -> '/'.
        assert_eq!(decode_routed_model_id("x-y", k).unwrap(), "x-y");
        // Two known ids with one encoded form are refused rather than guessed,
        // except for an exact slash id.
        let ambiguous = ["a/b", "a-b"];
        assert!(decode_routed_model_id("a-b", ambiguous.iter().copied()).is_err());
        assert_eq!(
            decode_routed_model_id("a/b", ambiguous.iter().copied()).unwrap(),
            "a/b"
        );
        // Mixed spellings: each exact slash id resolves, every other spelling stays ambiguous.
        let mixed = ["a/b-c", "a-b/c"];
        for id in mixed {
            assert_eq!(
                decode_routed_model_id(id, mixed.iter().copied()).unwrap(),
                id
            );
        }
        for id in ["a/b/c", "a-b-c"] {
            assert!(decode_routed_model_id(id, mixed.iter().copied()).is_err());
        }
    }
}
