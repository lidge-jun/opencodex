//! Marker decorations (a rule's separator and wrap, and a preserved `Authorization` scheme word),
//! stored once per redaction call. A span carries a 4-byte [FormatId] instead of its own heap
//! buffers, so a large text with hundreds of thousands of secrets keeps its span list small.

use std::num::NonZeroU32;

/// Index of a [MarkerFormat] in a [MarkerFormats] table (1-based, so `Option<FormatId>` is 4 bytes).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct FormatId(NonZeroU32);

/// The bytes written around the replacement: `separator`, then `scheme` and a space when one is
/// preserved, then `wrap`, the replacement, and `wrap` again.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct MarkerFormat {
    separator: Vec<u8>,
    scheme: Option<Vec<u8>>,
    wrap: Vec<u8>,
}

impl MarkerFormat {
    fn is(&self, separator: &[u8], scheme: Option<&[u8]>, wrap: &[u8]) -> bool {
        self.separator == separator && self.scheme.as_deref() == scheme && self.wrap == wrap
    }

    fn len(&self) -> usize {
        self.separator.len()
            + self.scheme.as_ref().map_or(0, |scheme| scheme.len() + 1)
            + 2 * self.wrap.len()
    }
}

/// The distinct formats of one redaction call. Separators and wraps come from the ruleset and a
/// scheme is `Bearer` or `Basic` in some letter case, so the table stays a few hundred entries at
/// most however many spans share them.
#[derive(Debug, Default)]
pub(crate) struct MarkerFormats {
    formats: Vec<(FormatId, MarkerFormat)>,
    /// Set when an id could not be represented; the caller then redacts the whole text.
    exhausted: bool,
    /// A smaller id space, so tests reach the exhausted path.
    #[cfg(test)]
    limit: Option<usize>,
}

impl MarkerFormats {
    #[cfg(test)]
    pub(crate) fn with_limit(limit: usize) -> Self {
        Self {
            limit: Some(limit),
            ..Self::default()
        }
    }

    /// The id the next new format gets, if one can be represented.
    fn next_id(&self) -> Option<FormatId> {
        #[cfg(test)]
        if self.limit.is_some_and(|limit| self.formats.len() >= limit) {
            return None;
        }
        let id = u32::try_from(self.formats.len() + 1).ok()?;
        NonZeroU32::new(id).map(FormatId)
    }

    /// The id of this decoration, or `None` when it writes nothing around the replacement.
    /// Once an id cannot be represented the table is exhausted and the caller must fail closed.
    pub(crate) fn intern(
        &mut self,
        separator: &[u8],
        scheme: Option<&[u8]>,
        wrap: &[u8],
    ) -> Option<FormatId> {
        if self.exhausted || (separator.is_empty() && scheme.is_none() && wrap.is_empty()) {
            return None;
        }
        if let Some((id, _)) = self
            .formats
            .iter()
            .find(|(_, format)| format.is(separator, scheme, wrap))
        {
            return Some(*id);
        }
        let Some(id) = self.next_id() else {
            // Unreachable with the shipped ruleset (see the table bound above). Fail closed: the
            // caller checks [Self::exhausted] before rendering and never emits a partly decorated
            // text.
            self.exhausted = true;
            return None;
        };
        self.formats.push((
            id,
            MarkerFormat {
                separator: separator.to_vec(),
                scheme: scheme.map(<[u8]>::to_vec),
                wrap: wrap.to_vec(),
            },
        ));
        Some(id)
    }

    pub(crate) fn exhausted(&self) -> bool {
        self.exhausted
    }

    fn get(&self, id: FormatId) -> Option<&MarkerFormat> {
        let index = usize::try_from(id.0.get()).ok()?.checked_sub(1)?;
        self.formats.get(index).map(|(_, format)| format)
    }

    /// The length [Self::write_marker] writes for `format`.
    pub(crate) fn marker_len(&self, replacement: &[u8], format: Option<FormatId>) -> usize {
        replacement.len()
            + format
                .and_then(|id| self.get(id))
                .map_or(0, MarkerFormat::len)
    }

    /// Writes the replacement for one span with its decoration.
    pub(crate) fn write_marker(
        &self,
        out: &mut Vec<u8>,
        replacement: &[u8],
        format: Option<FormatId>,
    ) {
        let Some(format) = format.and_then(|id| self.get(id)) else {
            out.extend_from_slice(replacement);
            return;
        };
        out.extend_from_slice(&format.separator);
        if let Some(scheme) = &format.scheme {
            out.extend_from_slice(scheme);
            out.push(b' ');
        }
        out.extend_from_slice(&format.wrap);
        out.extend_from_slice(replacement);
        out.extend_from_slice(&format.wrap);
    }
}
