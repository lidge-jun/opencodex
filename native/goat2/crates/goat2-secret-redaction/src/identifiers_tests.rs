use serde_json::json;

use super::*;

const UDID_NEW: &str = "00008140-001A2B3C4D5E001E";
const UDID_OLD: &str = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
const SIMULATOR: &str = "7F48C86F-2ED9-4006-9172-0D77F2046F44";

fn scrub(text: &str) -> String {
    let mut names = Pseudonyms::new();
    let once = names.scrub(text);
    assert_eq!(names.scrub(&once), once, "a second pass changed {text:?}");
    assert_eq!(scrub_fresh(&once), once, "a later export changed {text:?}");
    once
}

fn scrub_fresh(text: &str) -> String {
    Pseudonyms::new().scrub(text)
}

#[test]
fn addresses_are_replaced_in_every_form_errors_use() {
    for (text, want) in [
        (
            "connect 192.168.1.24:8443 refused",
            "connect [IP_1]:8443 refused",
        ),
        (
            "from 10.0.0.7, 10.0.0.7 and 10.0.0.8",
            "from [IP_1], [IP_1] and [IP_2]",
        ),
        (
            "dial tcp [fe80::1c3e:aff:fe12:9b%en0]:443: refused",
            "dial tcp [IP_1]:443: refused",
        ),
        ("dial tcp [2001:db8::17]:443", "dial tcp [IP_1]:443"),
        (
            "lookup [2001:db8::17: missing bracket",
            "lookup [IP_1]: missing bracket",
        ),
        (
            "no route to 2001:db8::17: timed out",
            "no route to [IP_1]: timed out",
        ),
        ("peer=fd7a:115c:a1e0::ab12.", "peer=[IP_1]."),
        (
            "2001:0db8:85a3:0000:0000:8a2e:0370:7334 left",
            "[IP_1] left",
        ),
        ("addr:2001:db8::17", "addr:[IP_1]"),
        ("mapped ::ffff:192.168.1.24 closed", "mapped [IP_1] closed"),
        (r"failed\n192.168.1.24\nfe80::1", r"failed\n[IP_2]\n[IP_1]"),
        ("http://192.168.1.24:80/x", "http://[IP_1]:80/x"),
        ("ws://[fd00::12]:9/x", "ws://[IP_1]:9/x"),
        ("no route to dead:beef::cafe", "no route to [IP_1]"),
        ("dial [dead::beef]:443", "dial [IP_1]:443"),
        ("peer=dead::beef", "peer=[IP_1]"),
    ] {
        assert_eq!(scrub(text), want);
    }
}

#[test]
fn text_that_only_resembles_an_address_stays() {
    for text in [
        "listening on 127.0.0.1:4310 and [::1]:4310 and 0.0.0.0",
        "goat2_host::ws::phone failed at 12:34:56.789",
        "std::f32::consts and a::b and de::Error and dead::beef",
        "version v1.2.3.4, build 10.0.19045.4291, 1.2.3.4.5",
        "2026-12-27T10:11:12.123456789+00:00",
        "SHA256 AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89",
        "[REDACTED] [REDACTED_PATH] ?[REDACTED_QUERY]",
        "+20 files, 3/4 done, -1 left",
    ] {
        assert_eq!(scrub(text), text);
    }
}

#[test]
fn mac_addresses_are_replaced_with_and_without_colons() {
    let mut names = Pseudonyms::new();
    let text =
        "bssid a4:83:e7:12:9b:0c, A4-83-E7-12-9B-0C, a483.e712.9b0c, a483e7129b0c (8:0:27:1:2:3)";
    let out = names.scrub(text);
    assert_eq!(out, "bssid [MAC_1], [MAC_1], [MAC_1], [MAC_1] ([MAC_2])");
    assert_eq!(names.scrub(&out), out);
    for text in [
        "commit a483e7129b0c",
        "0.1.0-nightly+a483e7129b0c",
        "ref 550e8400-e29b-41d4-a716-446655440000",
        "00:00:00:00:00:00",
        "123456789012 bytes",
    ] {
        assert_eq!(scrub(text), text);
    }
    assert_eq!(scrub("mac=001122334455"), "mac=[MAC_1]");
}

#[test]
fn device_ids_are_replaced_in_full_and_short_and_keep_one_name() {
    let text = format!(
        "00008140 lost, {UDID_NEW} gone, …001E and 4D5E001E, {} again, {UDID_OLD}, {SIMULATOR}, 7F48C86F",
        UDID_NEW.to_lowercase()
    );
    let mut names = Pseudonyms::new();
    names.learn(&text);
    assert_eq!(names.replaced(), 0, "reading ahead counts nothing");
    let out = names.scrub(&text);
    assert_eq!(names.replaced(), 8);
    // Each device keeps one number, whichever form comes first.
    let one = "[DEVICE_1]";
    assert_eq!(
        out,
        format!(
            "{one} lost, {one} gone, …{one} and {one}, {one} again, [DEVICE_2], [DEVICE_3], [DEVICE_3]"
        )
    );
    assert_eq!(names.scrub(&out), out);

    assert_eq!(
        scrub("udid: 001E, serial=R5CT10ABCDE"),
        "udid: [DEVICE_1], serial=[DEVICE_2]"
    );
    assert_eq!(scrub("device=bridge-0123456789abcdef"), "device=[DEVICE_1]");
    for word in ["simulator", "Device", "udid:"] {
        let text = format!("{word} 7f48c86f-2ed9-4006-9172-0d77f2046f44 is gone");
        assert_eq!(scrub(&text), format!("{word} [DEVICE_1] is gone"));
    }
    let path = "/CoreSimulator/Devices/7f48c86f-2ed9-4006-9172-0d77f2046f44/data";
    assert_eq!(scrub(path), "/CoreSimulator/Devices/[DEVICE_1]/data");
    // Ids of this app, models and words stay.
    for text in [
        "run 550e8400-e29b-41d4-a716-446655440000",
        "device=iPhone15,2 device: ready serial: none",
        "device=emulator-5554",
    ] {
        assert_eq!(scrub(text), text);
    }
}

#[test]
fn chat_and_person_ids_are_replaced_by_name_and_by_shape() {
    for (text, want) in [
        ("chat_id=-1001234567890 failed", "chat_id=[CHAT_1] failed"),
        ("supergroup -1001234567890", "supergroup [CHAT_1]"),
        ("chat 123456789 muted", "chat [CHAT_1] muted"),
        (
            "team_id=T01ABCDEF23 channel_id=C01ABCDEF23 slack_user_id=U01ABCDEF23",
            "team_id=[CHAT_1] channel_id=[CHAT_2] slack_user_id=[PERSON_1]",
        ),
        ("slack:C01ABCDEF23", "slack:[CHAT_1]"),
        ("<@U01ABCDEF23> asked", "<@[CHAT_1]> asked"),
        ("discord 123456789012345678 gone", "discord [CHAT_1] gone"),
        ("to 821012345678@s.whatsapp.net", "to [CHAT_1]"),
        ("group 1203630212345@g.us", "group [CHAT_1]"),
        ("sender +821012345678", "sender [PERSON_1]"),
        (r#"{\"chatId\":\"98765\"}"#, r#"{\"chatId\":\"[CHAT_1]\"}"#),
        (
            "personId: Some(\"p-77120\")",
            "personId: Some(\"[PERSON_1]\")",
        ),
        ("userId=dave", "userId=[PERSON_1]"),
        ("userId: alice", "userId: [PERSON_1]"),
        (
            "chatId: general, senderId: \"mina\"",
            "chatId: [CHAT_1], senderId: \"[PERSON_1]\"",
        ),
    ] {
        assert_eq!(scrub(text), want);
    }
    for text in [
        "chat: the reply failed, user: none, channel closed",
        "user_id=null chat_id=None user_id: missing, chat_id is required, chat_id: required",
        "CONTINUED UNAVAILABLE DEADLINE",
        "slack: 3 messages",
    ] {
        assert_eq!(scrub(text), text);
    }
}

#[test]
fn json_fields_are_judged_by_their_name_also_as_numbers() {
    let value = json!({
        "chatId": -1001234567890_i64,
        "fields": { "channel_id": "C01ABCDEF23", "udid": UDID_NEW, "count": 1234567, "user_id": null },
        "message": "phone 00008140 left the chat 98765 (R5CT10ABCDE)",
        "serial": "R5CT10ABCDE",
        "10.1.2.3": true,
    });
    let mut names = Pseudonyms::new();
    names.learn_json(&value);
    let out = names.scrub_json(value);
    let text = out.to_string();
    for gone in [
        "1234567890",
        "C01ABCDEF23",
        "00008140",
        "98765",
        "R5CT10ABCDE",
        "10.1.2.3",
    ] {
        assert!(!text.contains(gone), "{gone} is left in {text}");
    }
    assert_eq!(out["fields"]["count"], 1_234_567);
    assert!(out["fields"]["user_id"].is_null());
    assert!(
        out["message"]
            .as_str()
            .unwrap()
            .contains(out["serial"].as_str().unwrap())
    );
    assert_eq!(names.scrub_json(out.clone()), out);
    assert!(!has_identifiers(&text));
}

#[test]
fn a_hostile_text_costs_no_more_than_its_length() {
    for unit in [
        "1:", "::", "a:", "1.", "[[IP_", "…", "chat_id=", "C0", "-100", "0000:",
    ] {
        let text = unit.repeat(200_000 / unit.len());
        let _ = scrub_fresh(&text);
    }
}

#[test]
fn the_client_and_the_host_clean_a_text_the_same_way() {
    let vectors: serde_json::Value =
        serde_json::from_str(include_str!("../tests/fixtures/identifiers.json")).unwrap();
    for case in vectors["cases"].as_array().unwrap() {
        let text = case["text"].as_str().unwrap();
        let mut ids = Pseudonyms::new();
        ids.learn(text);
        let scrubbed = ids.scrub(text);
        assert_eq!(scrubbed, case["scrubbed"].as_str().unwrap());
        assert!(!has_identifiers(&scrubbed), "{scrubbed}");
    }
}

#[test]
fn a_name_that_a_field_called_an_id_is_replaced_everywhere() {
    let mut ids = Pseudonyms::new();
    ids.learn_json(&json!({ "userId": "alice", "channelId": "general" }));
    assert_eq!(
        ids.scrub("Alice failed, malice did not"),
        "[PERSON_1] failed, malice did not"
    );
    assert_eq!(ids.scrub("a general failure"), "a general failure");
}
