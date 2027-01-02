#![forbid(unsafe_code)]

use std::collections::BTreeMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};

use ocx_host::media_and_sidecar::images_artifacts::{
    DestinationKind, DnsResolver, ForwardAccountMode, ImageAdmissionDecision, ImageBudget,
    ImageExtension, ImagePoolAdmissionInput, KeyScopeRule, MAX_DECODED_BYTES_PER_RESPONSE,
    assess_url_destination, decode_validated_image_base64, evaluate_images_admission,
    is_valid_artifact_id, read_bounded_chunks, resolve_public_addresses,
    resolve_safe_artifact_path, sniff_image_extension, sniff_video_extension,
    validate_images_upstream_bearer, validate_public_https_download,
};
use ocx_host::media_and_sidecar::videos::{
    VIDEO_HANDLE_KEY_FILE, VIDEO_HANDLE_PREFIX, VideoAdmissionKind, VideoHandleClaims,
    VideoProviderRow, VideoRoute, load_or_create_video_handle_key, match_video_route,
    open_video_handle, resolve_video_create_target, sanitize_public_video_job,
    sanitize_video_content_type, seal_video_handle, validate_input_reference,
    validate_video_content_variant, video_handle_principal,
};
use serde_json::{Map, Value, json};

struct CountingDns {
    calls: AtomicUsize,
    answers: Vec<Vec<IpAddr>>,
}

impl CountingDns {
    fn new(answers: Vec<Vec<IpAddr>>) -> Self {
        Self {
            calls: AtomicUsize::new(0),
            answers,
        }
    }
}

impl DnsResolver for CountingDns {
    fn resolve(&self, _hostname: &str) -> Result<Vec<IpAddr>, String> {
        let idx = self.calls.fetch_add(1, Ordering::SeqCst);
        self.answers
            .get(idx)
            .cloned()
            .ok_or_else(|| "no answer".to_string())
    }
}

#[test]
fn ssrf_destination_classification_matches_ts_authority() {
    assert_eq!(
        assess_url_destination("http://127.0.0.1/test")
            .unwrap()
            .kind,
        DestinationKind::Loopback
    );
    assert_eq!(
        assess_url_destination("http://169.254.1.1/latest")
            .unwrap()
            .kind,
        DestinationKind::LinkLocal
    );
    assert_eq!(
        assess_url_destination("http://10.0.0.1/test").unwrap().kind,
        DestinationKind::Private
    );
    assert_eq!(
        assess_url_destination("http://192.168.1.1/test")
            .unwrap()
            .kind,
        DestinationKind::Private
    );
    assert_eq!(
        assess_url_destination("http://172.16.0.1/test")
            .unwrap()
            .kind,
        DestinationKind::Private
    );
    assert_eq!(
        assess_url_destination("http://169.254.170.2/test")
            .unwrap()
            .kind,
        DestinationKind::Metadata
    );
    assert_eq!(
        assess_url_destination("http://metadata.google.internal/x")
            .unwrap()
            .kind,
        DestinationKind::Metadata
    );
    assert_eq!(
        assess_url_destination("http://localhost/test")
            .unwrap()
            .kind,
        DestinationKind::Localhost
    );
    // WHATWG shorthand / hex / decimal IPv4 expansion
    for loopback in [
        "https://127.1/image.png",
        "https://127.0.1/image.png",
        "https://0x7f.0.0.1/image.png",
        "https://2130706433/image.png",
        "https://0177.0.0.1/image.png",
    ] {
        assert_eq!(
            assess_url_destination(loopback).unwrap().kind,
            DestinationKind::Loopback,
            "failed for {loopback}"
        );
    }
    assert_eq!(
        assess_url_destination("https://10.1/image.png")
            .unwrap()
            .kind,
        DestinationKind::Private
    );
    // IPv6 ranges & mapped IPv4
    let site_local = assess_url_destination("https://[fec0::1]/img.png").unwrap();
    assert_eq!(site_local.kind, DestinationKind::Private);
    assert!(site_local.detail.contains("site-local"));
    let mcast = assess_url_destination("https://[ff02::1]/img.png").unwrap();
    assert_eq!(mcast.kind, DestinationKind::Private);
    assert!(mcast.detail.contains("multicast"));
    let doc = assess_url_destination("https://[2001:db8::1]/img.png").unwrap();
    assert_eq!(doc.kind, DestinationKind::Private);
    assert!(doc.detail.contains("documentation"));
    assert_eq!(
        assess_url_destination("https://[2001:4860:4860::8888]/img.png")
            .unwrap()
            .kind,
        DestinationKind::Public
    );
    assert_eq!(
        assess_url_destination("https://[::ffff:127.0.0.1]/img.png")
            .unwrap()
            .kind,
        DestinationKind::Loopback
    );
    assert_eq!(
        assess_url_destination("https://[::ffff:7f00:1]/img.png")
            .unwrap()
            .kind,
        DestinationKind::Loopback
    );
    assert_eq!(
        assess_url_destination("https://[::ffff:0a00:1]/img.png")
            .unwrap()
            .kind,
        DestinationKind::Private
    );
    assert_eq!(
        assess_url_destination("https://[64:ff9b::127.0.0.1]/img.png")
            .unwrap()
            .kind,
        DestinationKind::Loopback
    );
    assert_eq!(
        assess_url_destination("https://[64:ff9b::8.8.8.8]/img.png")
            .unwrap()
            .kind,
        DestinationKind::Public
    );
    assert_eq!(
        assess_url_destination("https://8.8.8.8/img.png")
            .unwrap()
            .kind,
        DestinationKind::Public
    );
    assert_eq!(
        assess_url_destination("https://example.com/img.png")
            .unwrap()
            .kind,
        DestinationKind::Hostname
    );
    assert!(assess_url_destination("not a url").is_none());
}

#[test]
fn ssrf_dns_pinning_scheme_enforcement_and_rebinding_protection() {
    let mixed = CountingDns::new(vec![vec![
        IpAddr::V4(Ipv4Addr::new(93, 184, 216, 34)),
        IpAddr::V4(Ipv4Addr::LOCALHOST),
    ]]);
    let err = resolve_public_addresses("https://mixed.example/img.png", "image", false, &mixed)
        .unwrap_err();
    assert!(err.contains("loopback") || err.contains("127.0.0.1"));

    let v6_site = CountingDns::new(vec![vec![IpAddr::V6(
        "fec0::1".parse::<Ipv6Addr>().unwrap(),
    )]]);
    assert!(
        resolve_public_addresses("https://v6.example/img.png", "image", false, &v6_site)
            .unwrap_err()
            .contains("site-local")
    );

    let rebind = CountingDns::new(vec![
        vec![IpAddr::V4(Ipv4Addr::new(93, 184, 216, 34))],
        vec![IpAddr::V4(Ipv4Addr::LOCALHOST)],
    ]);
    let pinned = validate_public_https_download("https://rebind.example/img.png", "image", &rebind)
        .expect("first public lookup pins");
    assert_eq!(pinned.address, IpAddr::V4(Ipv4Addr::new(93, 184, 216, 34)));
    assert_eq!(rebind.calls.load(Ordering::SeqCst), 1);

    for bad_scheme in [
        "http://public.example/img.png",
        "ftp://public.example/img.png",
        "gopher://public.example/img.png",
    ] {
        let err = validate_public_https_download(bad_scheme, "image", &rebind).unwrap_err();
        assert!(
            err.contains("HTTPS"),
            "expected HTTPS refusal for {bad_scheme}"
        );
    }
}

#[test]
fn single_buffer_bounded_reader_enforces_cap_and_avoids_duplication() {
    let declared_over = read_bounded_chunks(Some(1024), 100, vec![vec![1u8; 50]]);
    assert!(declared_over.oversized);
    assert!(declared_over.bytes.is_empty());
    assert_eq!(declared_over.chunks_pulled, 0);

    // Understated Content-Length stops pulling as soon as cap is crossed.
    let chunks = vec![vec![0u8; 5], vec![1u8], vec![2u8], vec![3u8]];
    let under = read_bounded_chunks(Some(1), 5, chunks);
    assert!(under.oversized);
    assert!(under.bytes.is_empty());
    assert_eq!(under.chunks_pulled, 2);

    // Exact-size streaming stays inside a single Vec bounded by max_bytes.
    let ok = read_bounded_chunks(Some(16), 16, vec![vec![b'a'; 8], vec![b'b'; 8]]);
    assert!(!ok.oversized);
    assert_eq!(ok.bytes.len(), 16);
    assert!(ok.bytes.capacity() <= 16);
}

#[test]
fn image_video_magic_sniffing_base64_budget_and_artifact_paths() {
    let png = b"\x89PNG\r\n\x1a\nrest";
    assert_eq!(sniff_image_extension(png), Some(ImageExtension::Png));
    assert_eq!(
        sniff_image_extension(&[0xff, 0xd8, 0xff, 0xe0]),
        Some(ImageExtension::Jpg)
    );
    assert_eq!(
        sniff_image_extension(b"RIFF1234WEBP"),
        Some(ImageExtension::Webp)
    );
    assert_eq!(sniff_image_extension(b"GIF89a"), Some(ImageExtension::Gif));
    assert_eq!(sniff_image_extension(b"<html>bad</html>"), None);

    assert_eq!(
        sniff_video_extension(b"\x00\x00\x00\x18ftypmp42"),
        Ok("mp4")
    );
    assert_eq!(
        sniff_video_extension(b"\x1a\x45\xdf\xa312345678"),
        Ok("webm")
    );
    assert!(sniff_video_extension(b"short").is_err());

    let tiny_png_b64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwADhQGAWjR9awAAAABJRU5ErkJggg==";
    let (decoded, ext) = decode_validated_image_base64(tiny_png_b64).expect("valid png");
    assert_eq!(ext, ImageExtension::Png);
    assert!(!decoded.is_empty());
    assert!(decode_validated_image_base64("not!valid!base64").is_err());

    let mut budget = ImageBudget::default();
    assert!(budget.charge(MAX_DECODED_BYTES_PER_RESPONSE).is_ok());
    assert!(budget.charge(1).is_err());

    assert!(is_valid_artifact_id("img-2027-01-02.png"));
    assert!(!is_valid_artifact_id("../escape.png"));
    assert!(!is_valid_artifact_id("dir/file.png"));
    assert!(!is_valid_artifact_id("script.html"));
    assert!(resolve_safe_artifact_path(&PathBuf::from("/tmp/art"), "../escape.png").is_none());
}

#[test]
fn images_pool_admission_enforces_proxy_secret_isolation_and_key_scopes() {
    let secret = "pool-admission-fixture".to_string();
    let base = ImagePoolAdmissionInput {
        requested_model: Some("gpt-image-2".into()),
        strict_model_header: None,
        caller_bearer: Some(secret.clone()),
        proxy_admission_secrets: vec![secret.clone()],
        key_scope: None,
        forward_provider_name: Some("openai".into()),
        forward_mode: Some(ForwardAccountMode::Pool),
        keyed_provider_name: Some("openai-apikey".into()),
        cca_enabled: false,
    };
    assert_eq!(
        evaluate_images_admission(&base),
        ImageAdmissionDecision::UseForwardPool {
            provider: "openai".into()
        }
    );

    // Proxy admission bearer is ineligible for Direct forwarding -> uses keyed instead.
    let direct = ImagePoolAdmissionInput {
        forward_mode: Some(ForwardAccountMode::Direct),
        ..base.clone()
    };
    assert_eq!(
        evaluate_images_admission(&direct),
        ImageAdmissionDecision::UseKeyed {
            provider: "openai-apikey".into()
        }
    );

    // Scoped key denies forbidden provider before resolving any credential.
    let scoped_deny = ImagePoolAdmissionInput {
        key_scope: Some(KeyScopeRule {
            allowed_providers: Some(vec!["another-provider".into()]),
            allowed_models: None,
        }),
        ..base.clone()
    };
    assert!(matches!(
        evaluate_images_admission(&scoped_deny),
        ImageAdmissionDecision::Refuse {
            status: 403,
            error_type: "model_not_allowed_for_key",
            ..
        }
    ));

    // Strict model header validation.
    let bad_strict = ImagePoolAdmissionInput {
        strict_model_header: Some("yes".into()),
        ..base.clone()
    };
    assert!(matches!(
        evaluate_images_admission(&bad_strict),
        ImageAdmissionDecision::Refuse { status: 400, .. }
    ));

    let secrets = std::slice::from_ref(&secret);
    assert!(validate_images_upstream_bearer("valid-pool-token", secrets).is_ok());
    assert!(validate_images_upstream_bearer(&secret, secrets).is_err());
    assert!(validate_images_upstream_bearer("bad,token", secrets).is_err());
    assert!(validate_images_upstream_bearer("bad\ntoken", secrets).is_err());
}

#[test]
fn video_routes_target_resolution_and_public_job_sanitization() {
    assert_eq!(
        match_video_route("POST", "/v1/videos"),
        Some(VideoRoute::Create)
    );
    assert_eq!(
        match_video_route("GET", "/v1/videos/video_ocx_abc"),
        Some(VideoRoute::Retrieve {
            handle: "video_ocx_abc".into()
        })
    );
    assert_eq!(
        match_video_route("GET", "/v1/videos/video_ocx_abc/content"),
        Some(VideoRoute::Content {
            handle: "video_ocx_abc".into()
        })
    );
    assert_eq!(
        match_video_route("DELETE", "/v1/videos/video_ocx_abc"),
        None
    );

    let mut providers = BTreeMap::new();
    providers.insert(
        "aistudio".into(),
        VideoProviderRow {
            enabled: true,
            paused: false,
            video_api: Some("openai".into()),
        },
    );
    providers.insert(
        "plain".into(),
        VideoProviderRow {
            enabled: true,
            paused: false,
            video_api: None,
        },
    );
    let target = resolve_video_create_target(&providers, None, Some("aistudio/google/veo-like"))
        .expect("resolves slash model");
    assert_eq!(target.provider_name, "aistudio");
    assert_eq!(target.model_id.as_deref(), Some("google/veo-like"));
    assert!(resolve_video_create_target(&providers, Some("aistudio"), Some("typo/m")).is_err());
    assert!(resolve_video_create_target(&providers, None, Some("plain/m")).is_err());

    assert!(validate_video_content_variant(Some("thumbnail")).is_ok());
    assert!(validate_video_content_variant(Some("../x")).is_err());
    assert_eq!(
        sanitize_video_content_type(Some("text/html; charset=utf-8")),
        "application/octet-stream"
    );
    assert_eq!(sanitize_video_content_type(Some("video/mp4")), "video/mp4");
    assert!(validate_input_reference("image/png", 1024).is_ok());
    assert!(validate_input_reference("image/svg+xml", 1024).is_err());

    let secret = "synthetic-video-row-key";
    let mut raw = Map::new();
    raw.insert("id".into(), json!("video_up_1"));
    raw.insert("object".into(), json!(secret));
    raw.insert("status".into(), json!(secret));
    raw.insert("model".into(), json!(secret));
    raw.insert(
        "debug".into(),
        json!({ "auth": format!("Bearer {secret}") }),
    );
    raw.insert("progress".into(), json!(42.4));
    raw.insert("created_at".into(), json!(1_700_000_000u64));
    raw.insert(
        "error".into(),
        json!({ "code": secret, "message": format!("upstream said {secret}") }),
    );
    let clean = sanitize_public_video_job(&raw, "video_ocx_safe", Some("m"));
    let serialized = clean.to_string();
    assert!(!serialized.contains(secret));
    assert_eq!(clean["id"], "video_ocx_safe");
    assert_eq!(clean["object"], "video");
    assert_eq!(clean["progress"], 42);
    assert_eq!(clean["error"]["message"], "video generation failed");
    assert!(clean.get("status").is_none());
    assert!(clean["error"].get("code").is_none());
}

#[test]
fn video_handle_key_file_persists_and_fails_closed() {
    let mut suffix = [0u8; 8];
    getrandom::fill(&mut suffix).expect("csprng");
    let tag: String = suffix.iter().map(|b| format!("{b:02x}")).collect();
    let dir = std::env::temp_dir().join(format!("ocx-p14-video-key-{tag}"));
    let _ = std::fs::remove_dir_all(&dir);
    let key1 = load_or_create_video_handle_key(&dir).expect("create key");
    let key2 = load_or_create_video_handle_key(&dir).expect("reload key");
    assert_eq!(key1, key2);
    let leftovers: Vec<_> = std::fs::read_dir(&dir)
        .unwrap()
        .filter_map(Result::ok)
        .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
        .collect();
    assert!(leftovers.is_empty());

    // Malformed key file fails closed.
    std::fs::write(dir.join(VIDEO_HANDLE_KEY_FILE), "not-a-key\n").unwrap();
    assert!(load_or_create_video_handle_key(&dir).is_err());

    #[cfg(unix)]
    {
        use std::os::unix::fs::{PermissionsExt, symlink};
        let key_path = dir.join(VIDEO_HANDLE_KEY_FILE);
        std::fs::write(&key_path, format!("{}\n", "ab".repeat(32))).unwrap();
        std::fs::set_permissions(&key_path, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert!(load_or_create_video_handle_key(&dir).is_err());
        std::fs::remove_file(&key_path).unwrap();
        let elsewhere = dir.join("elsewhere");
        std::fs::write(&elsewhere, format!("{}\n", "ab".repeat(32))).unwrap();
        std::fs::set_permissions(&elsewhere, std::fs::Permissions::from_mode(0o600)).unwrap();
        symlink(&elsewhere, &key_path).unwrap();
        assert!(load_or_create_video_handle_key(&dir).is_err());
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn live_ts_rust_video_handle_bidirectional_cross_check() {
    let key = [0x07u8; 32];
    let other_key = [0x08u8; 32];
    let claims = VideoHandleClaims {
        provider: "aistudio".into(),
        upstream_id: "video_68d7".into(),
        model: Some("gemini-omni-1.1-flash".into()),
    };
    let principal = video_handle_principal(
        &VideoAdmissionKind::Configured {
            key_id: "alice".into(),
        },
        None,
        Some("Bearer secret-one"),
        None,
    )
    .expect("principal");
    let rust_handle = seal_video_handle(&claims, &principal, &key).expect("rust seal");
    assert!(rust_handle.starts_with(VIDEO_HANDLE_PREFIX));
    assert_eq!(
        open_video_handle(&rust_handle, &principal, &key).as_ref(),
        Some(&claims)
    );
    assert!(open_video_handle(&rust_handle, &principal, &other_key).is_none());
    assert!(open_video_handle(&rust_handle, "configured:bob:deadbeef", &key).is_none());

    // Execute live Bun TypeScript authority (`src/server/video-handle.ts`) to cross-verify:
    // 1) TS opens the Rust-minted handle.
    // 2) TS mints its own handle that Rust opens.
    // 3) TS rejects a Rust handle sealed with a different key.
    // 4) TS principal matches Rust principal byte-for-byte.
    let repo_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .to_path_buf();
    let script = r#"
import { openVideoHandle, sealVideoHandle, setVideoHandleKeyForTests, videoHandlePrincipal } from "./src/server/video-handle.ts";
const input = JSON.parse(await Bun.stdin.text());
setVideoHandleKeyForTests(Buffer.from(input.keyHex, "hex"));
const tsPrincipal = videoHandlePrincipal(
  { kind: "configured", keyId: "alice", source: "bearer" },
  new Headers({ authorization: "Bearer secret-one" }),
);
const openedFromRust = openVideoHandle(input.rustHandle, tsPrincipal);
const tsHandle = sealVideoHandle(input.claims, tsPrincipal);
setVideoHandleKeyForTests(Buffer.from(input.otherKeyHex, "hex"));
const openedWithWrongKey = openVideoHandle(input.rustHandle, tsPrincipal);
console.log(JSON.stringify({ tsPrincipal, openedFromRust, tsHandle, openedWithWrongKey }));
"#;
    let payload = json!({
        "keyHex": "07".repeat(32),
        "otherKeyHex": "08".repeat(32),
        "rustHandle": rust_handle,
        "claims": {
            "provider": claims.provider,
            "upstreamId": claims.upstream_id,
            "model": claims.model,
        },
    });
    #[expect(
        clippy::disallowed_methods,
        reason = "Live TS <-> Rust cross-check test invokes bun against src/server/video-handle.ts"
    )]
    let mut child = std::process::Command::new("bun")
        .arg("-e")
        .arg(script)
        .current_dir(&repo_root)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .expect("spawn bun for live TS <-> Rust video handle cross-check");
    {
        use std::io::Write;
        let stdin = child.stdin.as_mut().expect("stdin");
        stdin
            .write_all(payload.to_string().as_bytes())
            .expect("write payload");
    }
    let output = child.wait_with_output().expect("wait bun");
    assert!(
        output.status.success(),
        "bun cross-check failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let out: Value = serde_json::from_slice(&output.stdout).expect("parse bun json");
    assert_eq!(out["tsPrincipal"].as_str(), Some(principal.as_str()));
    assert_eq!(out["openedFromRust"]["provider"], "aistudio");
    assert_eq!(out["openedFromRust"]["upstreamId"], "video_68d7");
    assert_eq!(out["openedFromRust"]["model"], "gemini-omni-1.1-flash");
    assert!(out["openedWithWrongKey"].is_null());

    let ts_handle = out["tsHandle"].as_str().expect("tsHandle");
    assert_eq!(
        open_video_handle(ts_handle, &principal, &key).as_ref(),
        Some(&claims)
    );
    assert!(open_video_handle(ts_handle, &principal, &other_key).is_none());
}
