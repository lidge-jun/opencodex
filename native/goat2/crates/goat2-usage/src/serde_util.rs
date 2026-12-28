//! Field rules of the usage types, checked when reading and writing.

use serde::{Deserialize, Deserializer};

/// ECMAScript `\s` (WhiteSpace and LineTerminator, ECMA-262), so serde and JSON Schema `\S` agree.
/// It differs from `char::is_whitespace`: it includes U+FEFF and excludes U+0085.
pub fn is_ecmascript_whitespace(c: char) -> bool {
    matches!(
        c,
        '\u{9}' | '\u{a}' | '\u{b}' | '\u{c}' | '\u{d}' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200a}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202f}'
                | '\u{205f}'
                | '\u{3000}'
                | '\u{feff}'
    )
}

/// Enforces [crate::limits::MAX_SAFE_WIRE_INTEGER] on a `u64` wire field in both directions, so
/// Rust never writes or accepts a counter JavaScript cannot represent exactly. Use with
/// `#[serde(with = "crate::serde_util::safe_u64")]`.
pub mod safe_u64 {
    use serde::{Deserialize, Deserializer, Serializer, de, ser};

    use crate::limits::MAX_SAFE_WIRE_INTEGER;

    fn message(value: u64) -> String {
        format!("{value} is above the safe wire integer {MAX_SAFE_WIRE_INTEGER}")
    }

    pub fn serialize<S: Serializer>(value: &u64, serializer: S) -> Result<S::Ok, S::Error> {
        if *value > MAX_SAFE_WIRE_INTEGER {
            return Err(<S::Error as ser::Error>::custom(message(*value)));
        }
        serializer.serialize_u64(*value)
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(deserializer: D) -> Result<u64, D::Error> {
        let value = u64::deserialize(deserializer)?;
        if value > MAX_SAFE_WIRE_INTEGER {
            return Err(<D::Error as de::Error>::custom(message(value)));
        }
        Ok(value)
    }
}

macro_rules! bounded_f64 {
    ($(#[$meta:meta])* $module:ident, $min:expr, $max:expr) => {
        $(#[$meta])*
        pub mod $module {
            use serde::{Deserialize, Deserializer, Serializer, de::Error, ser};

            fn check(value: f64) -> Result<f64, String> {
                if value.is_finite() && ($min..=$max).contains(&value) {
                    Ok(value)
                } else {
                    Err(format!("expected a number from {} to {}, got {value}", $min, $max))
                }
            }

            pub fn serialize<S: Serializer>(value: &f64, serializer: S) -> Result<S::Ok, S::Error> {
                serializer.serialize_f64(check(*value).map_err(<S::Error as ser::Error>::custom)?)
            }

            pub fn deserialize<'de, D: Deserializer<'de>>(deserializer: D) -> Result<f64, D::Error> {
                check(f64::deserialize(deserializer)?).map_err(D::Error::custom)
            }
        }
    };
}

bounded_f64!(
    /// A finite fraction from 0 to 1 in both directions (v1 `Fraction`, `computerUseOverlay.ts:20`).
    fraction, 0.0, 1.0
);
bounded_f64!(
    /// A finite percentage from 0 to 100 in both directions (v1 `usedPercent`).
    percent, 0.0, 100.0
);

/// [safe_u64] for `Option<u64>` fields (combine with `default` and `skip_serializing_if`).
pub mod safe_u64_opt {
    use serde::{Deserialize, Deserializer, Serializer};

    pub fn serialize<S: Serializer>(value: &Option<u64>, serializer: S) -> Result<S::Ok, S::Error> {
        match value {
            Some(v) => super::safe_u64::serialize(v, serializer),
            None => serializer.serialize_none(),
        }
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(
        deserializer: D,
    ) -> Result<Option<u64>, D::Error> {
        #[derive(Deserialize)]
        struct Wrap(#[serde(with = "super::safe_u64")] u64);
        Ok(Option::<Wrap>::deserialize(deserializer)?.map(|Wrap(v)| v))
    }
}

/// Positive safe wire integer, optional.
pub mod positive_safe_u64_opt {
    use serde::{Deserializer, Serializer, de, ser};
    pub fn serialize<S: Serializer>(value: &Option<u64>, serializer: S) -> Result<S::Ok, S::Error> {
        if *value == Some(0) {
            return Err(<S::Error as ser::Error>::custom("must be positive"));
        }
        super::safe_u64_opt::serialize(value, serializer)
    }
    pub fn deserialize<'de, D: Deserializer<'de>>(
        deserializer: D,
    ) -> Result<Option<u64>, D::Error> {
        let value = super::safe_u64_opt::deserialize(deserializer)?;
        if value == Some(0) {
            return Err(<D::Error as de::Error>::custom("must be positive"));
        }
        Ok(value)
    }
}
pub mod currency {
    use serde::{Deserialize, Deserializer, Serializer, de, ser};
    fn valid(v: &str) -> bool {
        !v.is_empty()
            && v.chars().count() <= 32
            && v.trim_matches(super::is_ecmascript_whitespace) == v
    }
    pub fn serialize<S: Serializer>(v: &str, s: S) -> Result<S::Ok, S::Error> {
        if !valid(v) {
            return Err(<S::Error as ser::Error>::custom("invalid currency"));
        }
        s.serialize_str(v)
    }
    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<String, D::Error> {
        let v = String::deserialize(d)?;
        if !valid(&v) {
            return Err(<D::Error as de::Error>::custom("invalid currency"));
        }
        Ok(v)
    }
}

/// An optional key whose present value must not be null.
pub fn present_nonnull<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    d: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}
