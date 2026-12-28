use super::*;
use ring::signature::{Ed25519KeyPair, KeyPair};
use std::cell::RefCell;
use std::collections::HashMap;
use tauri::async_runtime::block_on;
use tauri_utils::config::BundleType;

const STABLE_A: &str = "2.101.0";
const PREVIEW_B: &str = "2.102.0-preview.20261228.1";
const STABLE_B: &str = "2.102.0";

fn version(text: &str) -> Version {
    Version::parse(text).unwrap()
}

/// A fixture minisign key in Tauri's encoding.
struct Signer {
    pair: Ed25519KeyPair,
    id: [u8; 8],
}

impl Signer {
    fn new(seed: u8, id: u8) -> Self {
        Self {
            pair: Ed25519KeyPair::from_seed_unchecked(&[seed; 32]).unwrap(),
            id: [id; 8],
        }
    }

    fn public_key(&self) -> String {
        let key = [b"Ed", &self.id[..], self.pair.public_key().as_ref()].concat();
        STANDARD.encode(format!(
            "untrusted comment: fixture\n{}\n",
            STANDARD.encode(key)
        ))
    }

    /// `shown` is the comment the box carries, `signed` the one the key signed.
    fn sign(&self, signed: &str, shown: &str) -> String {
        let package = self.pair.sign(b"package digest");
        let global = self
            .pair
            .sign(&[package.as_ref(), signed.as_bytes()].concat());
        let packet = [b"ED", &self.id[..], package.as_ref()].concat();
        STANDARD.encode(format!(
            "untrusted comment: signature\n{}\ntrusted comment: {shown}\n{}\n",
            STANDARD.encode(packet),
            STANDARD.encode(global.as_ref())
        ))
    }
}

fn comment(file: &str, version: &str) -> String {
    format!("timestamp:1\tfile:{file}\tversion:{version}")
}

#[test]
fn only_the_stable_feed_is_configured_and_signed_versions_are_required() {
    let config: serde_json::Value =
        serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
    let updater = &config["plugins"]["updater"];
    assert_eq!(
        updater["endpoints"],
        serde_json::json!([release_latest_feed()])
    );
    assert_eq!(updater["requireSignedVersion"], true);
    assert!(updater.get("allowDowngrades").is_none());
}

fn release_latest_feed() -> String {
    format!("{RELEASE_ORIGIN}{RELEASE_PATH}latest/download/latest.json")
}

#[test]
fn a_new_installation_is_on_stable_and_the_choice_is_remembered() {
    let directory = std::env::temp_dir().join(format!("ocx-channel-{}", uuid::Uuid::new_v4()));
    let load = || Preference::load(Some(directory.clone()));
    assert_eq!(load().channel(), Channel::Stable);
    assert!(load().set(Channel::Preview));
    assert_eq!(load().channel(), Channel::Preview);
    assert!(load().set(Channel::Stable));
    assert_eq!(load().channel(), Channel::Stable);
    std::fs::remove_dir(directory).unwrap();
    // A choice that cannot be saved is not taken.
    let nowhere = Preference::load(None);
    assert!(!nowhere.set(Channel::Preview));
    assert_eq!(nowhere.channel(), Channel::Stable);
}

#[test]
fn an_update_is_admitted_only_for_its_exact_release_and_signature() {
    let signer = Signer::new(1, 7);
    let key = signer.public_key();
    let preview = version(PREVIEW_B);
    let file = "OpenCodex.app.tar.gz";
    let url = release_asset(&preview, &Package::MacApp.asset(&preview));
    let good = comment(file, PREVIEW_B);
    let try_admit = |announced: &str, release: Option<&str>, url: &str, signature: &str| {
        let release = release.map(version);
        admit(
            Announced {
                version: &version(announced),
                url,
                signature,
            },
            release.as_ref(),
            &version(STABLE_A),
            Package::MacApp,
            &key,
        )
    };
    let signature = signer.sign(&good, &good);
    assert_eq!(
        try_admit(PREVIEW_B, Some(PREVIEW_B), &url, &signature),
        Ok(true)
    );
    // The stable channel never takes a prerelease, however well it is signed.
    let refused = try_admit(PREVIEW_B, None, &url, &signature).unwrap_err();
    assert!(refused.contains("prerelease"), "{refused}");
    let refused = try_admit(
        PREVIEW_B,
        Some("2.103.0-preview.20261229"),
        &url,
        &signature,
    )
    .unwrap_err();
    assert!(refused.contains("names"), "{refused}");
    for other in [
        url.replace("lidge-jun", "someone"),
        url.replace("https", "http"),
        url.replace("github.com", "example.com"),
        release_asset(&version(STABLE_A), &Package::MacApp.asset(&preview)),
        release_asset(&preview, &Package::Deb.asset(&preview)),
        format!("{url}?x"),
    ] {
        let refused = try_admit(PREVIEW_B, Some(PREVIEW_B), &other, &signature).unwrap_err();
        assert!(refused.contains("release asset"), "{refused}");
    }
    let unversioned = format!("timestamp:1\tfile:{file}");
    let other_version = comment(file, STABLE_A);
    let other_file = comment("OpenCodex_x64_en-US.msi", PREVIEW_B);
    for (signature, reason) in [
        // Right-looking fields that the key never signed.
        (signer.sign(&unversioned, &good), "did not verify"),
        (Signer::new(2, 7).sign(&good, &good), "did not verify"),
        (Signer::new(1, 8).sign(&good, &good), "updater key"),
        ("not a signature".into(), "malformed"),
        (String::new(), "malformed"),
        (
            STANDARD.encode(
                String::from_utf8(STANDARD.decode(&signature).unwrap())
                    .unwrap()
                    .replacen("untrusted", "trusted", 1),
            ),
            "malformed",
        ),
        (
            {
                let padded = format!("{good}\tpad:{}", "x".repeat(4096));
                signer.sign(&padded, &padded)
            },
            "malformed",
        ),
        // Signed by the key, for something else.
        (
            signer.sign(&unversioned, &unversioned),
            "not signed as version",
        ),
        (
            signer.sign(&other_version, &other_version),
            "not signed as version",
        ),
        (signer.sign(&other_file, &other_file), "package"),
    ] {
        let refused = try_admit(PREVIEW_B, Some(PREVIEW_B), &url, &signature).unwrap_err();
        assert!(refused.contains(reason), "{refused}");
    }
}

/// The box of the published v2.100.38 macOS archive, against the real key: the format is the release signer's, and a
/// signature from before versions were signed is not enough.
#[test]
fn a_published_signature_verifies_with_the_configured_key_but_names_no_version() {
    let config: serde_json::Value =
        serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
    let key = config["plugins"]["updater"]["pubkey"].as_str().unwrap();
    let signature = "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVTQnY3NXVoTEIyckVnekdRRkdJVi9acUt0Zi96ZHJhd1hoYnEweE95bGZ3WE4zdHV6a2JJMzVuY0NiWUtHZU1IRmFBeC9lY1h1MDl1K3h4L0hYRXR3ZVRwc0I1RGl0bUE4PQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzk4MzQ4Mjc1CWZpbGU6T3BlbkNvZGV4LmFwcC50YXIuZ3oKQ1Y4WTJRQjhHV0MvVWJSSG9UeE1DWitTd0RJc1lOTzA1Ni9sUGJBaEtzeFdOT2xLK2Nic0IwUlBSSmRrQXc4ZG1xYmJNUFpVWm1Db1FNd3BwbDdBQ1E9PQo=";
    let stable = version("2.100.38");
    let signed = signed_comment(signature, key).unwrap();
    assert!(signed.ends_with("file:OpenCodex.app.tar.gz"), "{signed}");
    let announced = Announced {
        version: &stable,
        url: &release_asset(&stable, &Package::MacApp.asset(&stable)),
        signature,
    };
    let offered = |installed: &str| {
        admit(
            Announced { ..announced },
            None,
            &version(installed),
            Package::MacApp,
            key,
        )
    };
    let refused = offered("2.100.37").unwrap_err();
    assert!(refused.contains("not signed as version"), "{refused}");
    // The same release is no error for an app that already has it.
    assert_eq!(offered("2.100.38"), Ok(false));
    assert_eq!(offered("2.101.0-preview.20261228"), Ok(false));
}

/// The real plugin, configured as in this app but with the fixture key.
fn plugin(
    installed: &str,
    signer: &Signer,
) -> (tauri::App<tauri::test::MockRuntime>, GithubReleases) {
    let mut config: serde_json::Value =
        serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
    let mut updater = config["plugins"]["updater"].take();
    updater["pubkey"] = signer.public_key().into();
    let mut context = tauri::test::mock_context(tauri::test::noop_assets());
    context
        .config_mut()
        .plugins
        .0
        .insert("updater".into(), updater);
    context.package_info_mut().version = version(installed);
    let app = tauri::test::mock_builder()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .build(context)
        .unwrap();
    let releases = GithubReleases::new(app.handle()).unwrap();
    (app, releases)
}

/// A complete feed for `text`, signed for every package.
fn feed(text: &str, signer: &Signer) -> serde_json::Value {
    let v = version(text);
    let entry = |package: Package, file: String| {
        let signed = comment(&file, text);
        serde_json::json!({
            "url": release_asset(&v, &package.asset(&v)),
            "signature": signer.sign(&signed, &signed),
        })
    };
    let mac = entry(Package::MacApp, "OpenCodex.app.tar.gz".into());
    serde_json::json!({ "version": text, "platforms": {
        "darwin-aarch64": mac, "darwin-x86_64": mac,
        "windows-x86_64": entry(Package::Msi, format!("OpenCodex_{v}_x64_en-US.msi")),
        "linux-x86_64": entry(Package::AppImage, format!("OpenCodex_{v}_amd64.AppImage")),
        "linux-x86_64-deb": entry(Package::Deb, format!("OpenCodex_{v}_amd64.deb")),
    }})
}

#[test]
fn the_real_plugin_hands_over_every_feed_so_a_wrong_one_is_refused_and_not_ignored() {
    let signer = Signer::new(1, 7);
    let read = |installed: &str, announced: &str, release: Option<&str>| {
        let (_app, releases) = plugin(installed, &signer);
        let feed = feed(announced, &signer);
        let release = release.map(version);
        let offer = releases.in_feed(feed.to_string().as_bytes(), release.as_ref());
        offer.map(|offer| offer.map(|offer| offer.update.version))
    };
    assert_eq!(read(STABLE_A, PREVIEW_B, Some(PREVIEW_B)), offer(PREVIEW_B));
    assert_eq!(read(STABLE_A, STABLE_B, None), offer(STABLE_B));
    // Not newer is no update and no error.
    assert_eq!(read(STABLE_B, STABLE_B, None), Ok(None));
    assert_eq!(read(PREVIEW_B, STABLE_A, None), Ok(None));
    // A prerelease on the stable feed is refused, also when it is older than the installed version.
    for installed in [STABLE_A, PREVIEW_B, STABLE_B, "2.103.0"] {
        let refused = read(installed, PREVIEW_B, None).unwrap_err();
        assert!(refused.contains("prerelease"), "{refused}");
    }
    // A preview's feed that names another version is refused, also when that version is older.
    for announced in ["2.100.0", STABLE_A, STABLE_B, "2.102.0-preview.20261228"] {
        let refused = read(STABLE_A, announced, Some(PREVIEW_B)).unwrap_err();
        assert!(refused.contains("the feed of release"), "{refused}");
    }
    let (_app, releases) = plugin(STABLE_A, &signer);
    let mut prefixed = feed(PREVIEW_B, &signer);
    prefixed["version"] = format!("v{PREVIEW_B}").into();
    let preview = version(PREVIEW_B);
    let refused = releases.in_feed(prefixed.to_string().as_bytes(), Some(&preview));
    assert!(refused.is_err_and(|error| error.contains("no valid version")));
    for release in [Some(&preview), None] {
        assert!(releases.in_feed(b"<html>", release).is_err());
    }
    assert_eq!(releases.stable_feed, release_latest_feed());
}

#[test]
fn build_metadata_alone_is_never_an_update() {
    let signer = Signer::new(1, 7);
    let (_app, releases) = plugin("2.102.0", &signer);
    let rebuilt = feed("2.102.0+rebuild", &signer).to_string();
    assert!(releases
        .in_feed(rebuilt.as_bytes(), None)
        .unwrap()
        .is_none());
}

#[test]
fn every_package_has_its_own_asset_and_signed_name() {
    let v = version(PREVIEW_B);
    let packages = [
        (
            Package::MacApp,
            "macos.app.tar.gz",
            "OpenCodex.app.tar.gz".to_owned(),
        ),
        (
            Package::Msi,
            "windows-x64.msi",
            format!("OpenCodex_{v}_x64_en-US.msi"),
        ),
        (
            Package::AppImage,
            "linux-x86_64.AppImage",
            format!("OpenCodex_{v}_amd64.AppImage"),
        ),
        (
            Package::Deb,
            "linux-amd64.deb",
            format!("OpenCodex_{v}_amd64.deb"),
        ),
    ];
    for (package, suffix, signed) in &packages {
        assert_eq!(package.asset(&v), format!("OpenCodex-{v}-{suffix}"));
        for (_, _, name) in &packages {
            assert_eq!(package.signed_as(name, &v), name == signed);
        }
    }
}

/// The same table drives `src/desktop-update/targets.ts` in `tests/update/update-desktop-channel.test.ts`.
#[test]
fn signed_names_are_accepted_exactly_as_by_the_command_and_the_release_check() {
    let table: serde_json::Value = serde_json::from_str(include_str!(
        "../../../tests/fixtures/desktop-update-signed-names.json"
    ))
    .unwrap();
    let v = version(table["version"].as_str().unwrap());
    for case in table["names"].as_array().unwrap() {
        let file = case["file"].as_str().unwrap();
        for (package, target) in [
            (Package::MacApp, "mac"),
            (Package::Msi, "msi"),
            (Package::AppImage, "appimage"),
            (Package::Deb, "deb"),
        ] {
            assert_eq!(
                package.signed_as(file, &v),
                case["target"] == target,
                "{file} as {target}"
            );
        }
    }
}

fn index(tags: &[&str]) -> String {
    let entries: String = tags
        .iter()
        .map(|tag| {
            format!("<entry><id>tag:github.com,2008:Repository/1273824907/{tag}</id></entry>")
        })
        .collect();
    format!("<feed><id>tag:github.com,2008:https://github.com/lidge-jun/opencodex/releases</id>{entries}</feed>")
}

#[test]
fn the_index_yields_only_well_formed_previews_newest_first() {
    let tags = [
        "v2.102.0-preview.20261227.2",
        "v2.102.0",
        "v2.102.0-preview.20261228.1",
        "v2.102.0-preview.20261227.10",
        "v2.102.0-preview.1",
        "v2.102.0-beta.20261228",
        "2.102.0-preview.20261228",
        "v02.1.0-preview.20261228",
        "v2.102.0-preview.20261228.01",
        "v2.102.0-preview.20261228.1.1",
        "v2.102.0-preview.20261228+x",
        "evil/v2.102.0-preview.20261228",
    ];
    let listed: Vec<String> = listed_previews(&index(&tags))
        .unwrap()
        .iter()
        .map(Version::to_string)
        .collect();
    assert_eq!(
        listed,
        [
            "2.102.0-preview.20261228.1",
            "2.102.0-preview.20261227.10",
            "2.102.0-preview.20261227.2"
        ]
    );
    let notes = "<content>&lt;entry&gt;&lt;id&gt;tag:github.com,2008:Repository/1/v9.9.9-preview.20261228&lt;/id&gt;</content></entry>";
    let escaped = index(&["v1.0.0"]).replace("</entry>", notes);
    assert!(escaped.contains(notes));
    assert_eq!(listed_previews(&escaped), Ok(Vec::new()));
}

#[test]
fn an_answer_that_is_not_the_whole_list_is_a_failed_check_and_not_an_empty_list() {
    let tag = format!("v{PREVIEW_B}");
    let whole = index(&[&tag, "v2.101.0"]);
    for wrong in [
        String::new(),
        "<html><body>Something went wrong</body></html>".into(),
        whole[..whole.len() - 10].into(),
        whole[..whole.find("<entry>").unwrap()].into(),
        whole.replace("lidge-jun", "someone"),
        whole.replacen("Repository/1273824907/", "Release/", 1),
        whole.replacen("<entry>", "<entry></entry><entry>", 1),
    ] {
        assert!(listed_previews(&wrong).is_err(), "{wrong}");
        let mut world = Published::new(STABLE_A, STABLE_A, &[(PREVIEW_B, Ok(Some(())))]);
        world.index = Ok(wrong);
        assert!(world.check(Channel::Preview).is_err());
        world.stable = Ok(version(STABLE_B));
        assert_eq!(world.check(Channel::Preview), offer(STABLE_B));
    }
    assert_eq!(listed_previews(&index(&[])), Ok(Vec::new()));
}

type Preview = Result<Option<()>, String>;

/// Published releases as one installation sees them.
struct Published {
    installed: Version,
    stable: Result<Version, String>,
    index: Result<String, String>,
    previews: HashMap<String, Preview>,
    asked: RefCell<Vec<String>>,
}

impl Published {
    fn new(installed: &str, stable: &str, previews: &[(&str, Preview)]) -> Self {
        let tags: Vec<String> = previews.iter().map(|(tag, _)| format!("v{tag}")).collect();
        let tags: Vec<&str> = tags.iter().map(String::as_str).collect();
        Self {
            installed: version(installed),
            stable: Ok(version(stable)),
            index: Ok(index(&tags)),
            previews: previews
                .iter()
                .map(|(tag, answer)| ((*tag).to_owned(), answer.clone()))
                .collect(),
            asked: RefCell::default(),
        }
    }

    fn check(&self, channel: Channel) -> Result<Option<String>, String> {
        self.asked.borrow_mut().clear();
        block_on(resolve(channel, &self.installed, self))
    }
}

impl Releases for Published {
    type Update = String;

    async fn stable(&self) -> Result<Option<Offer<String>>, String> {
        self.asked.borrow_mut().push("stable".into());
        let version = self.stable.clone()?;
        Ok((version > self.installed).then(|| Offer {
            update: version.to_string(),
            version,
        }))
    }

    async fn index(&self) -> Result<String, String> {
        self.asked.borrow_mut().push("index".into());
        self.index.clone()
    }

    async fn preview(&self, version: &Version) -> Result<Option<Offer<String>>, String> {
        let version = version.clone();
        self.asked.borrow_mut().push(version.to_string());
        Ok(self.previews[&version.to_string()]
            .clone()?
            .map(|()| Offer {
                update: version.to_string(),
                version,
            }))
    }
}

fn offer(version: &str) -> Result<Option<String>, String> {
    Ok(Some(version.into()))
}

#[test]
fn the_stable_channel_never_asks_for_previews() {
    let mut world = Published::new(STABLE_A, STABLE_A, &[(PREVIEW_B, Ok(Some(())))]);
    assert_eq!(world.check(Channel::Stable), Ok(None));
    assert_eq!(*world.asked.borrow(), ["stable"]);
    world.stable = Ok(version(STABLE_B));
    assert_eq!(world.check(Channel::Stable), offer(STABLE_B));
    assert_eq!(*world.asked.borrow(), ["stable"]);
}

#[test]
fn an_opted_in_app_goes_from_stable_to_preview_and_back_to_the_newer_stable() {
    let mut world = Published::new(STABLE_A, STABLE_A, &[(PREVIEW_B, Ok(Some(())))]);
    assert_eq!(world.check(Channel::Preview), offer(PREVIEW_B));
    world.installed = version(PREVIEW_B);
    assert_eq!(world.check(Channel::Preview), Ok(None));
    // Opting out keeps the installed preview until the stable release passes it.
    assert_eq!(world.check(Channel::Stable), Ok(None));
    world.stable = Ok(version(STABLE_B));
    for channel in [Channel::Preview, Channel::Stable] {
        assert_eq!(world.check(channel), offer(STABLE_B));
    }
    world.installed = version(STABLE_B);
    assert_eq!(world.check(Channel::Preview), Ok(None));
}

#[test]
fn a_preview_without_a_published_feed_is_skipped_and_older_ones_are_not_asked_for() {
    let held = "2.102.0-preview.20261229.1";
    let old = "2.101.0-preview.20261220.1";
    let world = Published::new(
        STABLE_A,
        STABLE_A,
        &[
            (held, Ok(None)),
            (PREVIEW_B, Ok(Some(()))),
            (old, Ok(Some(()))),
        ],
    );
    assert_eq!(world.check(Channel::Preview), offer(PREVIEW_B));
    assert_eq!(*world.asked.borrow(), ["stable", "index", held, PREVIEW_B]);
    let world = Published::new(STABLE_A, STABLE_A, &[(held, Ok(None)), (old, Ok(Some(())))]);
    assert_eq!(world.check(Channel::Preview), Ok(None));
    assert_eq!(*world.asked.borrow(), ["stable", "index", held]);
}

#[test]
fn an_unreadable_preview_channel_cannot_hold_back_a_newer_stable_release() {
    let broken = || Err("HTTP 503".to_owned());
    for index_down in [true, false] {
        let mut world = Published::new(
            PREVIEW_B,
            STABLE_B,
            &[("2.103.0-preview.20261229.1", broken().map(|()| None))],
        );
        if index_down {
            world.index = Err("HTTP 503".into());
        }
        assert_eq!(world.check(Channel::Preview), offer(STABLE_B));
        world.stable = Ok(version(STABLE_A));
        assert_eq!(world.check(Channel::Preview), Err("HTTP 503".into()));
    }
    // A failed stable read is a failed check on both channels.
    let mut world = Published::new(STABLE_A, STABLE_A, &[(PREVIEW_B, Ok(Some(())))]);
    world.stable = Err("offline".into());
    for channel in [Channel::Preview, Channel::Stable] {
        assert_eq!(world.check(channel), Err("offline".into()));
        assert_eq!(*world.asked.borrow(), ["stable"]);
    }
}

#[test]
fn redirects_stay_on_the_release_source() {
    let allowed = |url: &str| redirect_allowed(&Url::parse(url).unwrap());
    for url in [
        "https://github.com/lidge-jun/opencodex/releases/download/v2.101.0/latest.json",
        "https://release-assets.githubusercontent.com/github-production-release-asset/1?sig=x",
        "https://objects.githubusercontent.com/x",
    ] {
        assert!(allowed(url), "{url}");
    }
    for url in [
        "http://github.com/lidge-jun/opencodex/releases/download/x",
        "https://github.com/someone/opencodex/releases/download/x",
        "https://github.com/lidge-jun/opencodex/releases/../../../someone/x",
        "https://github.com/lidge-jun/opencodex/releases.atom",
        "https://github.com:8443/lidge-jun/opencodex/releases/x",
        "https://user@github.com/lidge-jun/opencodex/releases/x",
        "https://github.com.example.com/lidge-jun/opencodex/releases/x",
        "https://raw.githubusercontent.com/lidge-jun/opencodex/dev/x",
        "https://example.com/latest.json",
    ] {
        assert!(!allowed(url), "{url}");
    }
}

/// What `get` makes of one answer, from a loopback server and without the HTTPS rule.
fn answered(answer: &'static str, limit: usize) -> Result<Option<Vec<u8>>, String> {
    use std::io::{Read, Write};
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/", listener.local_addr().unwrap());
    let server = std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let _ = stream.read(&mut [0; 4096]).unwrap();
        stream.write_all(answer.as_bytes()).unwrap();
    });
    let _ = rustls::crypto::ring::default_provider().install_default();
    let client = ClientBuilder::new()
        .no_proxy()
        .redirect(redirect_policy())
        .build()
        .unwrap();
    let result = block_on(async {
        match client.get(url).send().await {
            Ok(response) => body(response, limit).await,
            Err(error) => Err(format!("redirect refused: {}", error.is_redirect())),
        }
    });
    server.join().unwrap();
    result
}

#[test]
fn only_a_404_means_missing_and_only_a_200_is_read() {
    let ok = "HTTP/1.1 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\nfeed";
    assert_eq!(answered(ok, 4), Ok(Some(b"feed".to_vec())));
    assert!(answered(ok, 3).unwrap_err().contains("too much data"));
    let missing = "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
    assert_eq!(answered(missing, 4), Ok(None));
    // The plugin reads a 204 as "no update", which would hide that the stable release is unknown.
    for (answer, status) in [
        (
            "HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n",
            "204",
        ),
        (
            "HTTP/1.1 503 Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            "503",
        ),
    ] {
        assert!(answered(answer, 4).unwrap_err().contains(status));
    }
    let elsewhere = "HTTP/1.1 302 Found\r\nLocation: https://example.com/latest.json\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
    assert_eq!(answered(elsewhere, 4), Err("redirect refused: true".into()));
}

#[test]
fn a_checksum_must_name_this_asset_and_these_bytes() {
    let digest = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
    let matches = |line: &str| checksum_matches(line.as_bytes(), "a.deb", b"abc");
    assert!(matches(&format!("{digest}  a.deb\n")));
    assert!(matches(&format!("{digest} *a.deb\r\n")));
    assert!(matches(&format!("{}  a.deb\n", digest.to_uppercase())));
    for line in [
        String::new(),
        digest.to_owned(),
        format!("{digest} a.deb"),
        format!("{digest}   a.deb"),
        format!("{digest}  b.deb"),
        format!("{}  a.deb", digest.replace('b', "c")),
        format!("{digest}  a.deb\n{digest}  a.deb"),
    ] {
        assert!(!matches(&line), "{line}");
    }
}

#[test]
fn the_badge_report_names_the_preview_channel_unless_the_proxy_predates_it() {
    let state = serde_json::json!({ "phase": "idle" });
    let named = serde_json::json!({ "phase": "idle", "channel": "preview" });
    let sent = |channel, status: Option<u16>| {
        let sent = RefCell::new(Vec::new());
        block_on(report(channel, state.clone(), |body| {
            let refused = status.filter(|_| body.get("channel").is_some());
            sent.borrow_mut().push(body);
            async move {
                refused.map_or(Ok(()), |status| {
                    Err(ProxyError::Http(
                        reqwest::StatusCode::from_u16(status).unwrap(),
                    ))
                })
            }
        }));
        sent.into_inner()
    };
    let stable = sent(Channel::Stable, None);
    let preview = sent(Channel::Preview, None);
    let older_proxy = sent(Channel::Preview, Some(400));
    let failing_proxy = sent(Channel::Preview, Some(503));
    assert_eq!(stable, std::slice::from_ref(&state));
    assert_eq!(preview, std::slice::from_ref(&named));
    assert_eq!(failing_proxy, std::slice::from_ref(&named));
    assert_eq!(older_proxy, [named, state]);
}

#[test]
fn deb_installs_resolve_their_own_updater_key() {
    assert_eq!(
        linux_updater_target(Some(BundleType::Deb)),
        Some("linux-x86_64-deb")
    );
}

#[test]
fn appimage_installs_keep_the_default_updater_key() {
    assert_eq!(linux_updater_target(Some(BundleType::AppImage)), None);
}

#[test]
fn unbundled_builds_keep_the_default_updater_key() {
    // Dev builds and any format without a patcher entry resolve the default key.
    assert_eq!(linux_updater_target(None), None);
}
