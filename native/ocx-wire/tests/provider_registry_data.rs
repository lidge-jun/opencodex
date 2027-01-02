//! Rust parity guard for `data/providers/registry.v1.json` via `ocx_wire::JsonDoc`.
#![forbid(unsafe_code)]

use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::Path;

use ocx_wire::{JsonDoc, JsonObject, JsonValue};

const EXPECTED_REGISTRY_V1_SHA256: &str =
    "7b8cb1f6ed932a2f6612b98d84cc089f9d0828f9bc9273234d5a854d849be0a7";

const SHA256_K: [u32; 64] = [
    0x428a_2f98,
    0x7137_4491,
    0xb5c0_fbcf,
    0xe9b5_dba5,
    0x3956_c25b,
    0x59f1_11f1,
    0x923f_82a4,
    0xab1c_5ed5,
    0xd807_aa98,
    0x1283_5b01,
    0x2431_85be,
    0x550c_7dc3,
    0x72be_5d74,
    0x80de_b1fe,
    0x9bdc_06a7,
    0xc19b_f174,
    0xe49b_69c1,
    0xefbe_4786,
    0x0fc1_9dc6,
    0x240c_a1cc,
    0x2de9_2c6f,
    0x4a74_84aa,
    0x5cb0_a9dc,
    0x76f9_88da,
    0x983e_5152,
    0xa831_c66d,
    0xb003_27c8,
    0xbf59_7fc7,
    0xc6e0_0bf3,
    0xd5a7_9147,
    0x06ca_6351,
    0x1429_2967,
    0x27b7_0a85,
    0x2e1b_2138,
    0x4d2c_6dfc,
    0x5338_0d13,
    0x650a_7354,
    0x766a_0abb,
    0x81c2_c92e,
    0x9272_2c85,
    0xa2bf_e8a1,
    0xa81a_664b,
    0xc24b_8b70,
    0xc76c_51a3,
    0xd192_e819,
    0xd699_0624,
    0xf40e_3585,
    0x106a_a070,
    0x19a4_c116,
    0x1e37_6c08,
    0x2748_774c,
    0x34b0_bcb5,
    0x391c_0cb3,
    0x4ed8_aa4a,
    0x5b9c_ca4f,
    0x682e_6ff3,
    0x748f_82ee,
    0x78a5_636f,
    0x84c8_7814,
    0x8cc7_0208,
    0x90be_fffa,
    0xa450_6ceb,
    0xbef9_a3f7,
    0xc671_78f2,
];

fn sha256_hex(input: &[u8]) -> String {
    let mut state: [u32; 8] = [
        0x6a09_e667,
        0xbb67_ae85,
        0x3c6e_f372,
        0xa54f_f53a,
        0x510e_527f,
        0x9b05_688c,
        0x1f83_d9ab,
        0x5be0_cd19,
    ];
    let bit_len = u64::try_from(input.len())
        .ok()
        .and_then(|n| n.checked_mul(8))
        .expect("SHA-256 input bit length overflow");
    let padded_min = input
        .len()
        .checked_add(9)
        .expect("SHA-256 padded length overflow");
    let mut padded = Vec::with_capacity(padded_min.div_ceil(64) * 64);
    padded.extend_from_slice(input);
    padded.push(0x80);
    while padded.len() % 64 != 56 {
        padded.push(0);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());

    for chunk in padded.chunks_exact(64) {
        let mut w = [0u32; 64];
        for (i, word) in chunk.chunks_exact(4).enumerate() {
            w[i] = u32::from_be_bytes([word[0], word[1], word[2], word[3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }

        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = state;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = h
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(SHA256_K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            h = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }

        for (slot, delta) in state.iter_mut().zip([a, b, c, d, e, f, g, h]) {
            *slot = slot.wrapping_add(delta);
        }
    }

    let mut hex = String::with_capacity(64);
    for word in state {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{word:08x}");
    }
    hex
}

fn read_data_file(rel_path: &str) -> String {
    let full = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .join(rel_path);
    fs::read_to_string(&full)
        .unwrap_or_else(|err| panic!("failed to read {}: {err}", full.display()))
}

fn required_non_empty_str<'a>(obj: &'a JsonObject, field: &str, ctx: &str) -> &'a str {
    let value = obj
        .get(field)
        .and_then(JsonValue::as_str)
        .unwrap_or_else(|| panic!("{ctx}: missing string field `{field}`"));
    assert!(
        !value.trim().is_empty(),
        "{ctx}: string field `{field}` must not be empty"
    );
    value
}

fn required_string_array<'a>(obj: &'a JsonObject, field: &str, ctx: &str) -> Vec<&'a str> {
    let arr = obj
        .get(field)
        .and_then(JsonValue::as_array)
        .unwrap_or_else(|| panic!("{ctx}: missing array field `{field}`"));
    arr.iter()
        .enumerate()
        .map(|(idx, item)| {
            item.as_str()
                .unwrap_or_else(|| panic!("{ctx}: `{field}[{idx}]` must be a string"))
        })
        .collect()
}

#[test]
fn sha256_matches_nist_vectors() {
    assert_eq!(
        sha256_hex(b""),
        "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
    );
    assert_eq!(
        sha256_hex(b"abc"),
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
    assert_eq!(
        sha256_hex(b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"),
        "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
    );
}

#[test]
fn parses_registry_v1_validates_schema_hash_ids_capabilities_and_order() {
    let raw_registry = read_data_file("data/providers/registry.v1.json");
    let raw_schema = read_data_file("data/providers/registry.schema.json");
    let raw_cap_map = read_data_file("data/providers/capability-map.json");

    assert!(
        !raw_registry.starts_with('\u{feff}'),
        "registry.v1.json must not start with UTF-8 BOM"
    );
    assert!(
        !raw_registry.contains('\r'),
        "registry.v1.json must be LF-normalized"
    );
    assert!(
        raw_registry.ends_with('\n'),
        "registry.v1.json must end with LF"
    );
    assert_eq!(
        sha256_hex(raw_registry.as_bytes()),
        EXPECTED_REGISTRY_V1_SHA256,
        "registry.v1.json SHA-256 drifted from expected bundled digest"
    );

    let schema_doc = JsonDoc::parse_str(&raw_schema).expect("registry.schema.json parses");
    assert_eq!(
        schema_doc.get("$schema").and_then(JsonValue::as_str),
        Some("https://json-schema.org/draft/2020-12/schema")
    );
    assert_eq!(
        schema_doc
            .get_path(&["properties", "schemaVersion", "const"])
            .and_then(JsonValue::as_f64),
        Some(1.0)
    );

    let cap_doc = JsonDoc::parse_str(&raw_cap_map).expect("capability-map.json parses");
    let cap_obj = cap_doc
        .root()
        .as_object()
        .expect("capability-map.json root must be an object");
    let mut cap_map: BTreeMap<String, &str> = BTreeMap::new();
    for (k, v) in cap_obj.iter() {
        let key = k.as_str().expect("capability-map keys must be valid UTF-8");
        let val = v
            .as_str()
            .unwrap_or_else(|| panic!("capability-map[{key}] must be a string"));
        assert_eq!(
            val,
            format!("provider.{key}"),
            "capability-map[{key}] must map to provider.{key}"
        );
        cap_map.insert(key.to_owned(), val);
    }

    let doc = JsonDoc::parse_str(&raw_registry).expect("registry.v1.json parses via JsonDoc");
    assert_eq!(
        doc.get("schemaVersion").and_then(JsonValue::as_f64),
        Some(1.0)
    );

    let providers = doc
        .get("providers")
        .and_then(JsonValue::as_array)
        .expect("registry.v1.json must contain providers array");
    assert!(!providers.is_empty(), "providers array must not be empty");

    let valid_auth_kinds: HashSet<&str> =
        ["forward", "oauth", "key", "local"].into_iter().collect();
    let mut seen_ids = HashSet::with_capacity(providers.len());
    let mut guard_holders: Vec<&str> = Vec::new();

    for (idx, item) in providers.iter().enumerate() {
        let obj = item
            .as_object()
            .unwrap_or_else(|| panic!("providers[{idx}] must be an object"));
        let id = required_non_empty_str(obj, "id", &format!("providers[{idx}]"));
        let lowered = id.to_ascii_lowercase();
        assert!(
            seen_ids.insert(lowered),
            "duplicate provider id `{id}` at index {idx}"
        );

        let ctx = format!("provider `{id}`");
        let _label = required_non_empty_str(obj, "label", &ctx);
        let _adapter = required_non_empty_str(obj, "adapter", &ctx);
        let _base_url = required_non_empty_str(obj, "baseUrl", &ctx);
        let auth_kind = required_non_empty_str(obj, "authKind", &ctx);
        assert!(
            valid_auth_kinds.contains(auth_kind),
            "{ctx}: invalid authKind `{auth_kind}`"
        );

        let requires = required_string_array(obj, "requires", &ctx);
        assert!(!requires.is_empty(), "{ctx}: requires[] must not be empty");
        let mut expected_requires = Vec::new();
        for (key, _) in obj.iter() {
            let key_str = key.as_str().expect("provider keys must be valid UTF-8");
            if matches!(key_str, "requires" | "evidence" | "metadata") {
                continue;
            }
            let cap = cap_map
                .get(key_str)
                .unwrap_or_else(|| panic!("{ctx}: unmapped registry field `{key_str}`"));
            expected_requires.push(*cap);
        }
        assert_eq!(
            requires, expected_requires,
            "{ctx}: requires[] must match exact field capabilities in declaration order"
        );

        let evidence = required_string_array(obj, "evidence", &ctx);
        assert!(!evidence.is_empty(), "{ctx}: evidence[] must not be empty");
        for entry in evidence {
            assert!(
                !entry.trim().is_empty(),
                "{ctx}: evidence[] entries must not be blank"
            );
        }

        if let Some(guard) = obj.get("modelServiceTierCapabilityBaseUrlGuard") {
            assert_eq!(
                guard.as_str(),
                Some("openrouter-canonical"),
                "{ctx}: unexpected modelServiceTierCapabilityBaseUrlGuard"
            );
            guard_holders.push(id);
        }
    }

    assert_eq!(
        guard_holders,
        vec!["openrouter"],
        "only openrouter may declare openrouter-canonical guard"
    );

    let reparsed = JsonDoc::parse_str(&doc.to_json_string()).expect("re-serialized doc parses");
    assert_eq!(
        doc, reparsed,
        "JsonDoc round-trip must preserve registry.v1.json losslessly"
    );
}

#[test]
fn preserves_known_shared_base_url_lookup_precedence_groups() {
    let raw_registry = read_data_file("data/providers/registry.v1.json");
    let doc = JsonDoc::parse_str(&raw_registry).expect("registry.v1.json parses via JsonDoc");
    let providers = doc
        .get("providers")
        .and_then(JsonValue::as_array)
        .expect("providers array");

    let rows: Vec<(&str, &str, &str)> = providers
        .iter()
        .map(|item| {
            let obj = item.as_object().expect("provider object");
            (
                obj.get("id").and_then(JsonValue::as_str).expect("id"),
                obj.get("adapter")
                    .and_then(JsonValue::as_str)
                    .expect("adapter"),
                obj.get("baseUrl")
                    .and_then(JsonValue::as_str)
                    .expect("baseUrl"),
            )
        })
        .collect();

    let ids_by_base_and_adapter = |base_url: &str, adapter: Option<&str>| -> Vec<&str> {
        rows.iter()
            .filter(|(_, a, u)| *u == base_url && adapter.is_none_or(|want| *a == want))
            .map(|(id, _, _)| *id)
            .collect()
    };

    assert_eq!(
        ids_by_base_and_adapter("https://api.orcarouter.ai/v1", Some("openai-chat")),
        vec!["orcarouter-oauth", "orcarouter"]
    );
    assert_eq!(
        ids_by_base_and_adapter("https://api.anthropic.com", Some("anthropic")),
        vec!["anthropic", "anthropic2", "anthropic-apikey"]
    );
    assert_eq!(
        ids_by_base_and_adapter("https://api.anthropic.com", None),
        vec!["anthropic", "anthropic2", "anthropic-apikey", "claude-cli"]
    );
    assert_eq!(
        ids_by_base_and_adapter("https://api.kimi.com/coding/v1", None),
        vec!["kimi", "kimi-responses", "kimi-code"]
    );
    assert_eq!(
        ids_by_base_and_adapter("https://api.kimi.com/coding/v1", Some("openai-chat")),
        vec!["kimi", "kimi-code"]
    );
    assert_eq!(
        ids_by_base_and_adapter("https://api.meta.ai/v1", Some("openai-responses")),
        vec!["meta-model", "meta-muse"]
    );
    assert_eq!(
        ids_by_base_and_adapter("https://api.cline.bot/api/v1", Some("openai-chat")),
        vec!["cline-pass", "cline"]
    );
    assert_eq!(
        ids_by_base_and_adapter("http://localhost:8000/v1", None),
        vec!["vllm", "omlx", "rapid-mlx"]
    );
    assert_eq!(
        ids_by_base_and_adapter("http://localhost:8000/v1", Some("openai-chat")),
        vec!["vllm", "rapid-mlx"]
    );
    assert_eq!(
        ids_by_base_and_adapter("https://api.fireworks.ai/inference/v1", Some("openai-chat")),
        vec!["fireworks", "firepass"]
    );
}
