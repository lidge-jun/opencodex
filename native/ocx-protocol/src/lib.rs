//! Pure protocol helpers under evaluation. No network, filesystem or user state.
#![forbid(unsafe_code)]

/// Match src/lib/sse-fields.ts on one decoded line without the line ending.
/// An absent field differs from a present field with an empty value.
pub fn sse_field_value<'a>(line: &'a str, field: &str) -> Option<&'a str> {
    let suffix = line.strip_prefix(field)?;
    if suffix.is_empty() {
        return Some("");
    }
    let value = suffix.strip_prefix(':')?;
    Some(value.strip_prefix(' ').unwrap_or(value))
}

#[cfg(test)]
mod tests {
    use super::sse_field_value;

    #[test]
    fn optional_space_and_field_identity() {
        for (line, expected) in [
            ("data", Some("")),
            ("data:", Some("")),
            ("data:끝", Some("끝")),
            ("data:  x ", Some(" x ")),
            ("data:\tx", Some("\tx")),
            ("database: x", None),
            (": heartbeat", None),
        ] {
            assert_eq!(sse_field_value(line, "data"), expected);
        }
    }
}
