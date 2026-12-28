//! The generation of an OAuth credential: a digest that changes when its tokens or expiry change.
//!
//! TypeScript computes it as SHA-256 over JSON.stringify of an array (credentialGeneration in
//! src/oauth/store.ts) and compares the digest with stored ones, so the bytes that are hashed have to be
//! the same. That covers the order of object keys and the way JavaScript writes numbers.

use std::fmt::{self, Write as _};

use serde::Deserialize;
use serde::de::{Deserializer, MapAccess, SeqAccess, Visitor};
use sha2::{Digest, Sha256};

/// The parts of a stored credential that its generation covers. Other fields, such as the email, are
/// ignored. It holds secrets, so it has no Debug output.
pub struct Credential(StoredCredential);

/// The text is not a stored credential. It carries no detail, because a parser message can quote a token.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct InvalidCredential;

impl fmt::Display for InvalidCredential {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("not a stored credential")
    }
}

impl std::error::Error for InvalidCredential {}

impl Credential {
    /// Read a credential as the store writes it. A token with half of a surrogate pair is refused: Rust
    /// text cannot hold one, and no request could send it.
    pub fn from_json(text: &str) -> Result<Self, InvalidCredential> {
        serde_json::from_str(text)
            .map(Self)
            .map_err(|_| InvalidCredential)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredCredential {
    refresh: String,
    access: String,
    expires: f64,
    #[serde(default)]
    workbuddy: Option<OrderedObject>,
    #[serde(default)]
    m365: Option<OrderedObject>,
    #[serde(default)]
    github_copilot_host: Option<String>,
}

/// The lowercase hex SHA-256 that credentialGeneration returns in TypeScript.
pub fn credential_generation(credential: &Credential) -> String {
    let mut out = String::with_capacity(64);
    for byte in Sha256::digest(canonical_json(&credential.0)) {
        let _ = write!(out, "{byte:02x}");
    }
    out
}

fn canonical_json(credential: &StoredCredential) -> String {
    let mut out = String::from("[");
    write_string(&mut out, &credential.refresh);
    out.push(',');
    write_string(&mut out, &credential.access);
    out.push(',');
    write_number(&mut out, credential.expires);
    for metadata in [&credential.workbuddy, &credential.m365]
        .into_iter()
        .flatten()
    {
        out.push(',');
        metadata.write(&mut out);
    }
    // TypeScript leaves out an empty host.
    if let Some(host) = credential
        .github_copilot_host
        .as_deref()
        .filter(|host| !host.is_empty())
    {
        out.push(',');
        write_string(&mut out, host);
    }
    out.push(']');
    out
}

/// A JSON value whose objects keep the order of their keys. serde_json sorts them.
enum OrderedJson {
    Null,
    Bool(bool),
    Number(f64),
    String(String),
    Array(Vec<OrderedJson>),
    Object(OrderedObject),
}

struct OrderedObject(Vec<(String, OrderedJson)>);

impl OrderedObject {
    fn write(&self, out: &mut String) {
        out.push('{');
        for (index, (key, value)) in self.0.iter().enumerate() {
            if index > 0 {
                out.push(',');
            }
            write_string(out, key);
            out.push(':');
            value.write(out);
        }
        out.push('}');
    }
}

impl OrderedJson {
    fn write(&self, out: &mut String) {
        match self {
            Self::Null => out.push_str("null"),
            Self::Bool(value) => out.push_str(if *value { "true" } else { "false" }),
            Self::Number(value) => write_number(out, *value),
            Self::String(value) => write_string(out, value),
            Self::Array(items) => {
                out.push('[');
                for (index, item) in items.iter().enumerate() {
                    if index > 0 {
                        out.push(',');
                    }
                    item.write(out);
                }
                out.push(']');
            }
            Self::Object(object) => object.write(out),
        }
    }
}

/// serde_json escapes the same characters as JSON.stringify, in the same way.
fn write_string(out: &mut String, text: &str) {
    out.push_str(&serde_json::Value::from(text).to_string());
}

/// Number::toString of ECMAScript: plain digits from 1e-6 up to 1e21, otherwise an exponent with a sign.
fn write_number(out: &mut String, value: f64) {
    if !value.is_finite() {
        out.push_str("null");
        return;
    }
    if value == 0.0 {
        out.push('0');
        return;
    }
    if value < 0.0 {
        out.push('-');
    }
    // serde_json picks the same shortest digits as JavaScript. The standard library does not: of two
    // equally close candidates it takes the larger one, so 963430854813712.25 would end in 3 and not in 2.
    let text = serde_json::Value::from(value.abs()).to_string();
    let (mantissa, exponent) = text.split_once('e').unwrap_or((&text, "0"));
    let (whole, fraction) = mantissa.split_once('.').unwrap_or((mantissa, ""));
    let written = format!("{whole}{fraction}");
    let digits = written.trim_start_matches('0');
    // The decimal point belongs after this many digits.
    let point = exponent.parse::<i32>().unwrap_or(0) + whole.len() as i32
        - (written.len() - digits.len()) as i32;
    let digits = digits.trim_end_matches('0');
    let count = digits.len() as i32;
    if (1..=21).contains(&point) {
        if count <= point {
            out.push_str(digits);
            out.extend(std::iter::repeat_n('0', (point - count) as usize));
        } else {
            let (whole, fraction) = digits.split_at(point as usize);
            let _ = write!(out, "{whole}.{fraction}");
        }
    } else if (-5..=0).contains(&point) {
        out.push_str("0.");
        out.extend(std::iter::repeat_n('0', -point as usize));
        out.push_str(digits);
    } else {
        let (first, rest) = digits.split_at(1);
        out.push_str(first);
        if !rest.is_empty() {
            let _ = write!(out, ".{rest}");
        }
        let _ = write!(out, "e{:+}", point - 1);
    }
}

impl<'de> Deserialize<'de> for OrderedObject {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct ObjectVisitor;
        impl<'de> Visitor<'de> for ObjectVisitor {
            type Value = OrderedObject;

            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("a JSON object")
            }

            fn visit_map<A: MapAccess<'de>>(self, map: A) -> Result<OrderedObject, A::Error> {
                read_object(map)
            }
        }
        deserializer.deserialize_map(ObjectVisitor)
    }
}

/// A repeated key keeps its first place and its last value, as in JSON.parse.
fn read_object<'de, A: MapAccess<'de>>(mut map: A) -> Result<OrderedObject, A::Error> {
    let mut entries: Vec<(String, OrderedJson)> = Vec::new();
    while let Some((key, value)) = map.next_entry::<String, OrderedJson>()? {
        match entries.iter_mut().find(|(known, _)| *known == key) {
            Some(entry) => entry.1 = value,
            None => entries.push((key, value)),
        }
    }
    Ok(OrderedObject(entries))
}

impl<'de> Deserialize<'de> for OrderedJson {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct ValueVisitor;
        impl<'de> Visitor<'de> for ValueVisitor {
            type Value = OrderedJson;

            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("a JSON value")
            }

            fn visit_unit<E>(self) -> Result<OrderedJson, E> {
                Ok(OrderedJson::Null)
            }

            fn visit_bool<E>(self, value: bool) -> Result<OrderedJson, E> {
                Ok(OrderedJson::Bool(value))
            }

            // JavaScript reads every number as a double.
            fn visit_u64<E>(self, value: u64) -> Result<OrderedJson, E> {
                Ok(OrderedJson::Number(value as f64))
            }

            fn visit_i64<E>(self, value: i64) -> Result<OrderedJson, E> {
                Ok(OrderedJson::Number(value as f64))
            }

            fn visit_f64<E>(self, value: f64) -> Result<OrderedJson, E> {
                Ok(OrderedJson::Number(value))
            }

            fn visit_str<E>(self, value: &str) -> Result<OrderedJson, E> {
                Ok(OrderedJson::String(value.to_owned()))
            }

            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<OrderedJson, A::Error> {
                let mut items = Vec::new();
                while let Some(item) = seq.next_element()? {
                    items.push(item);
                }
                Ok(OrderedJson::Array(items))
            }

            fn visit_map<A: MapAccess<'de>>(self, map: A) -> Result<OrderedJson, A::Error> {
                read_object(map).map(OrderedJson::Object)
            }
        }
        deserializer.deserialize_any(ValueVisitor)
    }
}

#[cfg(test)]
mod tests {
    use super::{Credential, canonical_json, write_number};

    /// The expected texts are what String(value) gives in Bun.
    #[test]
    fn numbers_are_written_as_in_javascript() {
        for (value, expected) in [
            (0.0, "0"),
            (-0.0, "0"),
            (100.0, "100"),
            (-12.5, "-12.5"),
            (0.1 + 0.2, "0.30000000000000004"),
            (0.000001, "0.000001"),
            (0.00000123, "0.00000123"),
            (0.0000001, "1e-7"),
            (123456789012345680000.0, "123456789012345680000"),
            (1e21, "1e+21"),
            (1.25e21, "1.25e+21"),
            (9007199254740993.0, "9007199254740992"),
            (963430854813712.0 + 0.25, "963430854813712.2"),
            (1888570120608320.0 + 0.25, "1888570120608320.2"),
            (5e-324, "5e-324"),
            (f64::MAX, "1.7976931348623157e+308"),
            (f64::INFINITY, "null"),
            (f64::NAN, "null"),
        ] {
            let mut text = String::new();
            write_number(&mut text, value);
            assert_eq!(text, expected);
        }
    }

    #[test]
    fn hashed_text_keeps_key_order_and_the_last_repeated_value() {
        let credential = Credential::from_json(
            r#"{"refresh":"r","access":"a","expires":1,"email":"ignored","workbuddy":{"uid":"1","domain":"d","uid":"2"},"m365":null}"#,
        )
        .unwrap();
        assert_eq!(
            canonical_json(&credential.0),
            r#"["r","a",1,{"uid":"2","domain":"d"}]"#
        );
    }

    #[test]
    fn an_unreadable_credential_is_refused_without_quoting_it() {
        for text in [
            r#"{"refresh":"r","access":"a","expires":"fixture-secret"}"#,
            r#"{"refresh":"\ud800","access":"fixture-secret","expires":1}"#,
            r#"{"refresh":"fixture-secret"}"#,
            "fixture-secret",
        ] {
            let error = Credential::from_json(text).err().unwrap();
            assert_eq!(error.to_string(), "not a stored credential");
            assert_eq!(format!("{error:?}"), "InvalidCredential");
        }
    }
}
