//! Which published release the app offers: the stable channel, or previews for a person who opted in.
//!
//! Stable reads the one configured feed, GitHub's latest release. A published release cannot change its assets and
//! GitHub's latest is never a prerelease, so no release can point at the newest preview. The preview channel therefore
//! also reads the repository's release index, for version numbers only, and then the feed inside that preview's own
//! release. The index is not trusted: it cannot name a URL, a key or a signature, and a stale one can only withhold an
//! update. `src/desktop-update/channel.ts` follows the same rules for `ocx update --desktop --tag preview`.
//!
//! On both channels an update is offered only after its trusted comment, which names the version and the file, has
//! verified against the updater key. The plugin verifies the package itself at download and again at install.

use crate::{
    logging, marker_preference::MarkerPreference, proxy::ProxyError, tray::TrayState, updater,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use ring::signature::{UnparsedPublicKey, ED25519};
use semver::Version;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::future::Future;
use std::path::PathBuf;
use std::sync::atomic::Ordering;
use std::time::Duration;
use tauri::{menu::CheckMenuItem, AppHandle, Manager, Runtime, Wry};
use tauri_plugin_updater::{Error, Update, Updater, UpdaterExt};
use updater_http::{redirect, ClientBuilder, Response, StatusCode, Url};

const RELEASE_INDEX: &str = "https://github.com/lidge-jun/opencodex/releases.atom";
const INDEX_ID: &str =
    "<id>tag:github.com,2008:https://github.com/lidge-jun/opencodex/releases</id>";
const RELEASE_ORIGIN: &str = "https://github.com";
const RELEASE_PATH: &str = "/lidge-jun/opencodex/releases/";
/// Where GitHub serves release assets from. Anything else is refused.
const ASSET_HOSTS: [&str; 2] = [
    "release-assets.githubusercontent.com",
    "objects.githubusercontent.com",
];
const RELEASE_HOST: &str = "github.com";
const MAX_REDIRECTS: usize = 3;
const MAX_INDEX_BYTES: usize = 8 * 1024 * 1024;
const MAX_FEED_BYTES: usize = 256 * 1024;
const MAX_CHECKSUM_BYTES: usize = 4096;
const MAX_SIGNATURE_CHARS: usize = 5464;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

/// Present while this installation has opted in to previews.
const MARKER: &str = "preview-updates";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Channel {
    Stable,
    Preview,
}

pub struct Preference(MarkerPreference);

impl Preference {
    pub fn load(directory: Option<PathBuf>) -> Self {
        Self(MarkerPreference::load(directory, MARKER))
    }

    pub fn channel(&self) -> Channel {
        if self.0.enabled() {
            Channel::Preview
        } else {
            Channel::Stable
        }
    }

    /// True when the channel was saved. A failed save keeps the current one.
    pub fn set(&self, channel: Channel) -> bool {
        match self.0.set(channel == Channel::Preview) {
            Ok(()) => true,
            Err(error) => {
                logging::log_once("could not save the update channel", &error.to_string());
                false
            }
        }
    }
}

pub fn channel(app: &AppHandle) -> Channel {
    app.state::<Preference>().channel()
}

/// Move this installation to `channel`. False when an update is installing or the choice could not be saved.
fn switch(app: &AppHandle, channel: Channel) -> bool {
    let state = app.state::<TrayState>();
    app.state::<updater::CheckGeneration>().change_channel(
        &state.installing,
        || app.state::<Preference>().set(channel),
        || {
            *app.state::<updater::PendingUpdate>()
                .0
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner) = None;
            state.update_pending.store(false, Ordering::Release);
            app.state::<updater::DesktopUpdateState>().withdraw();
        },
    )
}

/// Report the update state to the proxy for the dashboard badge. The channel is named only while previews are on: a
/// proxy from before this setting refuses the field, and then gets the same report without it.
pub async fn report<Sent>(channel: Channel, state: Value, post: impl Fn(Value) -> Sent)
where
    Sent: Future<Output = Result<(), ProxyError>>,
{
    if channel == Channel::Preview {
        let mut named = state.clone();
        named["channel"] = "preview".into();
        let answer = post(named).await;
        if !matches!(
            answer,
            Err(ProxyError::Http(reqwest::StatusCode::BAD_REQUEST))
        ) {
            return;
        }
    }
    let _ = post(state).await;
}

/// The tray's "Get preview updates" item.
pub fn toggle(app: &AppHandle, item: &CheckMenuItem<Wry>) {
    let wanted = match channel(app) {
        Channel::Stable => Channel::Preview,
        Channel::Preview => Channel::Stable,
    };
    let changed = switch(app, wanted);
    // The native menu flips the checkmark before dispatching the event.
    let _ = item.set_checked(channel(app) == Channel::Preview);
    if changed {
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            let _ = updater::check_and_show(&app).await;
        });
    }
}

/// The manifest key a Linux install must resolve, or None to keep the updater's default
/// os-arch key (linux-x86_64, windows-x86_64, darwin-*).
///
/// A deb install cannot apply the AppImage payload: the updater validates the downloaded
/// bytes as a real .deb before installing through package-manager elevation, so it must
/// resolve the deb's own manifest key. The bundle type is patched into the binary at
/// packaging time, so the answer is embedded per artifact, not detected at runtime. The
/// AppImage keeps the default key, which is also what installs from releases before the
/// deb target existed already resolve.
#[cfg(any(target_os = "linux", test))]
fn linux_updater_target(bundle: Option<tauri_utils::config::BundleType>) -> Option<&'static str> {
    match bundle {
        Some(tauri_utils::config::BundleType::Deb) => Some("linux-x86_64-deb"),
        _ => None,
    }
}

#[cfg(target_os = "linux")]
fn configured_updater_target() -> Option<&'static str> {
    linux_updater_target(tauri_utils::platform::bundle_type())
}

#[cfg(not(target_os = "linux"))]
fn configured_updater_target() -> Option<&'static str> {
    None
}

/// The package this installation is updated with.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Package {
    MacApp,
    Msi,
    AppImage,
    Deb,
}

impl Package {
    fn installed() -> Self {
        if cfg!(target_os = "macos") {
            Self::MacApp
        } else if cfg!(target_os = "windows") {
            Self::Msi
        } else if configured_updater_target().is_some() {
            Self::Deb
        } else {
            Self::AppImage
        }
    }

    fn asset(self, version: &Version) -> String {
        let suffix = match self {
            Self::MacApp => "macos.app.tar.gz",
            Self::Msi => "windows-x64.msi",
            Self::AppImage => "linux-x86_64.AppImage",
            Self::Deb => "linux-amd64.deb",
        };
        format!("OpenCodex-{version}-{suffix}")
    }

    /// Whether the signed `file:` is the name the bundler gives this package of this version.
    fn signed_as(self, file: &str, version: &Version) -> bool {
        match self {
            Self::MacApp => file == "OpenCodex.app.tar.gz",
            Self::Msi => file
                .strip_prefix(&format!("OpenCodex_{version}_x64_"))
                .and_then(|rest| rest.strip_suffix(".msi"))
                .is_some_and(is_language_tag),
            Self::AppImage => file == format!("OpenCodex_{version}_amd64.AppImage"),
            Self::Deb => file == format!("OpenCodex_{version}_amd64.deb"),
        }
    }
}

fn release_asset(version: &Version, name: &str) -> String {
    format!("{RELEASE_ORIGIN}{RELEASE_PATH}download/v{version}/{name}")
}

/// "en-US": a language of 2 or 3 letters, then parts of 2 to 8 letters or digits.
fn is_language_tag(tag: &str) -> bool {
    let mut parts = tag.split('-');
    parts.next().is_some_and(|language| {
        (2..=3).contains(&language.len()) && language.bytes().all(|b| b.is_ascii_alphabetic())
    }) && parts.all(|part| {
        (2..=8).contains(&part.len()) && part.bytes().all(|b| b.is_ascii_alphanumeric())
    })
}

/// The trusted comment of a Tauri signature box, once the updater key's signature over it has verified.
/// That signature covers the package signature and the comment, so it needs no downloaded package.
fn signed_comment(signature: &str, public_key: &str) -> Result<String, &'static str> {
    const MALFORMED: &str = "the update signature is malformed";
    if signature.len() > MAX_SIGNATURE_CHARS {
        return Err(MALFORMED);
    }
    let text = |encoded: &str| {
        STANDARD
            .decode(encoded)
            .ok()
            .and_then(|bytes| String::from_utf8(bytes).ok())
            .ok_or(MALFORMED)
    };
    let bytes = |encoded: Option<&str>, length: usize| {
        encoded
            .and_then(|line| STANDARD.decode(line).ok())
            .filter(|bytes| bytes.len() == length)
            .ok_or(MALFORMED)
    };
    let key_box = text(public_key)?;
    let key = bytes(key_box.lines().nth(1), 42)?;
    let signature_box = text(signature)?;
    let lines: Vec<&str> = signature_box.lines().collect();
    let [untrusted, packet, comment, comment_signature] = lines[..] else {
        return Err(MALFORMED);
    };
    if !untrusted.starts_with("untrusted comment: ") {
        return Err(MALFORMED);
    }
    let packet = bytes(Some(packet), 74)?;
    let comment_signature = bytes(Some(comment_signature), 64)?;
    let comment = comment.strip_prefix("trusted comment: ").ok_or(MALFORMED)?;
    if &packet[..2] != b"ED" || &key[..2] != b"Ed" || packet[2..10] != key[2..10] {
        return Err("the update is not signed by the OpenCodex updater key");
    }
    UnparsedPublicKey::new(&ED25519, &key[10..])
        .verify(
            &[&packet[10..], comment.as_bytes()].concat(),
            &comment_signature,
        )
        .map_err(|_| "the update signature did not verify")?;
    Ok(comment.to_owned())
}

/// What a feed announced for this installation.
struct Announced<'a> {
    version: &'a Version,
    url: &'a str,
    signature: &'a str,
}

/// Whether an announced release is an update that may be offered: false when it is not newer than `installed`, an error
/// when the feed is wrong. `release` is the preview whose own release the feed was read from; without it the feed is the
/// stable channel's, which never announces a prerelease.
fn admit(
    update: Announced,
    release: Option<&Version>,
    installed: &Version,
    package: Package,
    public_key: &str,
) -> Result<bool, String> {
    let version = update.version;
    match release {
        None if !version.pre.is_empty() => {
            return Err(format!("the stable feed names the prerelease {version}"))
        }
        Some(release) if version != release => {
            return Err(format!("the feed of release {release} names {version}"))
        }
        _ => {}
    }
    // Releases from before versions were signed are not an error while they are not an update.
    if version.cmp_precedence(installed).is_le() {
        return Ok(false);
    }
    if update.url != release_asset(version, &package.asset(version)) {
        return Err(format!(
            "the feed does not name the release asset of {version}"
        ));
    }
    let comment = signed_comment(update.signature, public_key)?;
    let field = |name: &str| comment.split('\t').find_map(|part| part.strip_prefix(name));
    if field("version:") != Some(version.to_string().as_str()) {
        return Err(format!("the update is not signed as version {version}"));
    }
    if !field("file:").is_some_and(|file| package.signed_as(file, version)) {
        return Err(format!(
            "the update is not signed as this installation's package of {version}"
        ));
    }
    Ok(true)
}

/// The preview versions the release index lists, newest first. Titles and notes are XML-escaped in it, so they
/// cannot contain an entry id. An answer that is not the complete index of this repository is refused: an error page or
/// a cut-off one would otherwise read as "no previews".
fn listed_previews(index: &str) -> Result<Vec<Version>, String> {
    let digits = |text: &str| !text.is_empty() && text.bytes().all(|b| b.is_ascii_digit());
    let tags: Vec<&str> = index
        .split("<id>tag:github.com,2008:Repository/")
        .skip(1)
        .filter_map(|entry| {
            let (repository, tag) = entry.split_once('<')?.0.split_once('/')?;
            (digits(repository) && !tag.is_empty()).then_some(tag)
        })
        .collect();
    let complete = index.contains(INDEX_ID) && index.trim_end().ends_with("</feed>");
    if !complete || tags.len() != index.matches("<entry>").count() {
        return Err("the release list is not complete".into());
    }
    let mut versions: Vec<Version> = tags
        .into_iter()
        .filter_map(|tag| {
            let version = Version::parse(tag.strip_prefix('v')?).ok()?;
            let (date, ordinal) = version
                .pre
                .strip_prefix("preview.")
                .map(|rest| rest.split_once('.').unwrap_or((rest, "0")))?;
            (date.len() == 8 && digits(date) && digits(ordinal) && version.build.is_empty())
                .then_some(version)
        })
        .collect();
    versions.sort_by(|left, right| right.cmp(left));
    Ok(versions)
}

struct Offer<U> {
    version: Version,
    update: U,
}

/// The published releases, as this installation can see them.
trait Releases {
    type Update;
    /// The stable release, when it is newer than the installed version.
    async fn stable(&self) -> Result<Option<Offer<Self::Update>>, String>;
    async fn index(&self) -> Result<String, String>;
    /// A preview's own feed. None when it has none, as for a release that is still a draft.
    async fn preview(&self, version: &Version) -> Result<Option<Offer<Self::Update>>, String>;
}

async fn resolve<R: Releases>(
    channel: Channel,
    installed: &Version,
    releases: &R,
) -> Result<Option<R::Update>, String> {
    let stable = releases.stable().await?;
    if channel == Channel::Preview {
        let floor = stable.as_ref().map_or(installed, |offer| &offer.version);
        match newest_preview(floor, releases).await {
            Ok(Some(update)) => return Ok(Some(update)),
            Ok(None) => {}
            // A person on previews must not get stuck on one, so a newer stable release is still offered.
            Err(error) if stable.is_some() => {
                logging::log_once("preview channel unavailable", &error)
            }
            Err(error) => return Err(error),
        }
    }
    Ok(stable.map(|offer| offer.update))
}

async fn newest_preview<R: Releases>(
    floor: &Version,
    releases: &R,
) -> Result<Option<R::Update>, String> {
    for version in listed_previews(&releases.index().await?)? {
        if version.cmp_precedence(floor).is_le() {
            break;
        }
        if let Some(offer) = releases.preview(&version).await? {
            return Ok(Some(offer.update));
        }
    }
    Ok(None)
}

fn redirect_allowed(url: &Url) -> bool {
    let host = url.host_str().unwrap_or_default();
    url.scheme() == "https"
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && (ASSET_HOSTS.contains(&host)
            || (host == RELEASE_HOST && url.path().starts_with(RELEASE_PATH)))
}

fn redirect_policy() -> redirect::Policy {
    redirect::Policy::custom(|attempt| {
        if attempt.previous().len() > MAX_REDIRECTS {
            attempt.error("too many redirects")
        } else if redirect_allowed(attempt.url()) {
            attempt.follow()
        } else {
            attempt.error("a redirect left the OpenCodex release source")
        }
    })
}

/// Every updater request, the plugin's own included: HTTPS only, and redirects only to GitHub's release hosts.
fn restrict(client: ClientBuilder) -> ClientBuilder {
    client.https_only(true).redirect(redirect_policy())
}

/// One bounded response, or None for 404.
async fn get(url: &str, limit: usize) -> Result<Option<Vec<u8>>, String> {
    // Both HTTP clients, this one and the plugin's, use the process-wide TLS provider. Setting it again is refused, which
    // is fine.
    let _ = rustls::crypto::ring::default_provider().install_default();
    let client = restrict(ClientBuilder::new())
        .user_agent("opencodex-desktop-updater")
        .timeout(REQUEST_TIMEOUT)
        .build()
        .map_err(|error| error.to_string())?;
    let response = client
        .get(url)
        .send()
        .await
        .map_err(|error| error.to_string())?;
    body(response, limit).await
}

async fn body(mut response: Response, limit: usize) -> Result<Option<Vec<u8>>, String> {
    if response.status() == StatusCode::NOT_FOUND {
        return Ok(None);
    }
    if response.status() != StatusCode::OK {
        return Err(format!(
            "the release source answered HTTP {}",
            response.status().as_u16()
        ));
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|error| error.to_string())? {
        if body.len() + chunk.len() > limit {
            return Err("the release source answered with too much data".into());
        }
        body.extend_from_slice(&chunk);
    }
    Ok(Some(body))
}

struct GithubReleases {
    stable_feed: String,
    updater: Updater,
    installed: Version,
    package: Package,
    public_key: String,
}

impl GithubReleases {
    fn new<R: Runtime>(app: &AppHandle<R>) -> Result<Self, String> {
        let config = app.config().plugins.0.get("updater");
        let setting = |pointer: &str| {
            config
                .and_then(|config| config.pointer(pointer))
                .and_then(|value| value.as_str())
                .map(str::to_owned)
                .ok_or(format!("the updater configuration has no {pointer}"))
        };
        let stable_feed = setting("/endpoints/0")?;
        let public_key = setting("/pubkey")?;
        // The plugin would drop a release that is not newer without a word, and with it a feed that names the wrong
        // one. It hands over every release, and `admit` alone decides which one is an update.
        let mut builder = app
            .updater_builder()
            .version_comparator(|_, _| true)
            .configure_client(restrict);
        if let Some(target) = configured_updater_target() {
            builder = builder.target(target);
        }
        Ok(Self {
            stable_feed,
            updater: builder.build().map_err(|error| error.to_string())?,
            installed: app.package_info().version.clone(),
            package: Package::installed(),
            public_key,
        })
    }

    fn admitted(
        &self,
        update: Option<Update>,
        release: Option<&Version>,
    ) -> Result<Option<Offer<Update>>, String> {
        let Some(update) = update else {
            return Ok(None);
        };
        let version = Version::parse(&update.version).map_err(|error| error.to_string())?;
        // The plugin also reads "v1.2.3".
        if update.raw_json["version"] != update.version {
            return Err("the update feed names no valid version".into());
        }
        let announced = Announced {
            version: &version,
            url: update.download_url.as_str(),
            signature: &update.signature,
        };
        let newer = admit(
            announced,
            release,
            &self.installed,
            self.package,
            &self.public_key,
        )?;
        Ok(newer.then_some(Offer { version, update }))
    }

    /// The offer in the stable feed, or in the own feed of the preview `release`.
    fn in_feed(
        &self,
        feed: &[u8],
        release: Option<&Version>,
    ) -> Result<Option<Offer<Update>>, String> {
        let manifest = serde_json::from_slice(feed).map_err(|error| error.to_string())?;
        let update = self
            .updater
            .restore_update(manifest)
            .map_err(|error| error.to_string())?;
        self.admitted(update, release)
    }
}

impl Releases for GithubReleases {
    type Update = Update;

    async fn stable(&self) -> Result<Option<Offer<Update>>, String> {
        let feed = get(&self.stable_feed, MAX_FEED_BYTES)
            .await?
            .ok_or("the stable update feed is missing")?;
        self.in_feed(&feed, None)
    }

    async fn index(&self) -> Result<String, String> {
        let body = get(RELEASE_INDEX, MAX_INDEX_BYTES)
            .await?
            .ok_or("the release index is missing")?;
        String::from_utf8(body).map_err(|error| error.to_string())
    }

    async fn preview(&self, version: &Version) -> Result<Option<Offer<Update>>, String> {
        let feed = release_asset(version, "latest.json");
        match get(&feed, MAX_FEED_BYTES).await? {
            Some(feed) => self.in_feed(&feed, Some(version)),
            None => Ok(None),
        }
    }
}

/// The update `channel` offers this installation, if any.
pub async fn check(app: &AppHandle, channel: Channel) -> Result<Option<Update>, String> {
    let releases = GithubReleases::new(app)?;
    resolve(channel, &releases.installed, &releases).await
}

pub enum DownloadFailure {
    Package(Error),
    Checksum,
}

/// Download the package, which the plugin verifies, and on the preview channel also compare it with the published
/// checksum.
pub async fn download(app: &AppHandle, update: &Update) -> Result<Vec<u8>, DownloadFailure> {
    let package = update
        .download(|_, _| {}, || {})
        .await
        .map_err(DownloadFailure::Package)?;
    if channel(app) == Channel::Preview {
        let checksum = get(
            &format!("{}.sha256", update.download_url),
            MAX_CHECKSUM_BYTES,
        )
        .await
        .map_err(|error| DownloadFailure::Package(Error::Network(error)))?
        .ok_or(DownloadFailure::Checksum)?;
        let name = update.download_url.path().rsplit('/').next();
        if !checksum_matches(&checksum, name.unwrap_or_default(), &package) {
            return Err(DownloadFailure::Checksum);
        }
    }
    Ok(package)
}

/// Whether a published `<asset>.sha256` names exactly this asset and these bytes.
fn checksum_matches(checksum: &[u8], name: &str, package: &[u8]) -> bool {
    let digest: String = Sha256::digest(package)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    std::str::from_utf8(checksum).is_ok_and(|line| {
        line.trim_end()
            .split_once(' ')
            .is_some_and(|(published, file)| {
                published.eq_ignore_ascii_case(&digest)
                    && file.strip_prefix([' ', '*']) == Some(name)
            })
    })
}

#[cfg(test)]
#[path = "updater_channel_tests.rs"]
mod tests;
