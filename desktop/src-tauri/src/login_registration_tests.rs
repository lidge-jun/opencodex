use super::*;
use std::cell::Cell;
use std::collections::{BTreeMap, BTreeSet};

const CASES: &str = include_str!("../../../tests/fixtures/desktop-login-registration-cases.json");
const HOME: &str = "/fixture/home";
const APP: &str = "/fixture/OpenCodex.app/Contents/MacOS/opencodex-desktop";
const OTHER_APP: &str = "/fixture/Other/OpenCodex.app/Contents/MacOS/opencodex-desktop";
const MISSING_APP: &str = "/fixture/Gone/OpenCodex.app/Contents/MacOS/opencodex-desktop";
const PLIST: &str = "/fixture/home/Library/LaunchAgents/OpenCodex.plist";
const REAL_PLIST: &str = "/fixture/home/Real.plist";
const OTHER_PLIST: &str = "/fixture/home/Other.plist";

fn sibling(app: &str) -> String {
    format!("{}/ocx", app.rsplit_once('/').unwrap().0)
}

struct Fake {
    files: BTreeSet<String>,
    links: BTreeMap<String, String>,
    plist: Option<Value>,
    disabled: Option<String>,
    disabled_after: Option<String>,
    loaded: Result<String, RunError>,
    touch: bool,
    disabled_reads: Cell<u32>,
    plutil_calls: Cell<u32>,
}

impl Fake {
    fn new(plist: Option<Value>) -> Self {
        let mut files: BTreeSet<String> = [APP, OTHER_APP, OTHER_PLIST]
            .into_iter()
            .map(String::from)
            .collect();
        files.insert(sibling(APP));
        files.insert(sibling(OTHER_APP));
        if plist.is_some() {
            files.insert(PLIST.into());
        }
        Self {
            files,
            links: BTreeMap::new(),
            plist,
            disabled: Some("disabled services = {\n}".into()),
            disabled_after: None,
            loaded: Err(RunError::Failed),
            touch: false,
            disabled_reads: Cell::new(0),
            plutil_calls: Cell::new(0),
        }
    }

    fn known(&self, path: &Path) -> Option<String> {
        // The fixture models macOS paths, but Path::join uses the test host's separator.
        let path = path.to_str()?.replace(std::path::MAIN_SEPARATOR, "/");
        (self.files.contains(&path) || self.links.contains_key(&path)).then_some(path)
    }
}

fn not_found() -> io::Error {
    io::Error::from(io::ErrorKind::NotFound)
}

impl Probe for Fake {
    fn identity(&self, path: &Path) -> io::Result<String> {
        let path = self.known(path).ok_or_else(not_found)?;
        let generation = if self.touch && path == PLIST {
            self.plutil_calls.get()
        } else {
            0
        };
        Ok(format!("{path}#{generation}"))
    }

    fn realpath(&self, path: &Path) -> io::Result<PathBuf> {
        let path = self.known(path).ok_or_else(not_found)?;
        Ok(PathBuf::from(
            self.links.get(&path).cloned().unwrap_or(path),
        ))
    }

    fn executable(&self, path: &Path) -> io::Result<()> {
        self.known(path).map(|_| ()).ok_or_else(not_found)
    }

    fn run(&self, program: &str, args: &[&str]) -> Result<String, RunError> {
        match (program, args.first().copied()) {
            ("/usr/bin/plutil", _) => {
                self.plutil_calls.set(self.plutil_calls.get() + 1);
                self.plist
                    .as_ref()
                    .map(Value::to_string)
                    .ok_or(RunError::Failed)
            }
            ("/bin/launchctl", Some("print-disabled")) => {
                let reads = self.disabled_reads.get() + 1;
                self.disabled_reads.set(reads);
                let after = self.disabled_after.as_ref().filter(|_| reads > 1);
                after
                    .or(self.disabled.as_ref())
                    .cloned()
                    .ok_or(RunError::Failed)
            }
            ("/bin/launchctl", Some("print")) => self.loaded.clone(),
            other => panic!("unexpected command {other:?}"),
        }
    }
}

fn fill(text: &str) -> String {
    text.replace("{APP}", APP)
        .replace("{OTHER_APP}", OTHER_APP)
        .replace("{MISSING_APP}", MISSING_APP)
        .replace("{PLIST}", PLIST)
        .replace("{OTHER_PLIST}", OTHER_PLIST)
        .replace("{UID}", "501")
}

fn fake_for(case: &Value) -> Fake {
    let case: Value = serde_json::from_str(&fill(&case.to_string())).unwrap();
    let plist = case.get("plist").filter(|plist| !plist.is_null()).cloned();
    let present = plist.is_some();
    let mut fake = Fake::new(plist);
    if case.get("plutilFails") == Some(&Value::Bool(true)) {
        fake.plist = None;
    }
    if case.get("proxy") == Some(&Value::Bool(false)) {
        fake.files.remove(&sibling(APP));
    }
    if present && case.get("plistLink") == Some(&Value::Bool(true)) {
        fake.files.remove(PLIST);
        fake.files.insert(REAL_PLIST.into());
        fake.links.insert(PLIST.into(), REAL_PLIST.into());
    }
    fake.touch = case.get("touchPlistOnRead") == Some(&Value::Bool(true));
    fake.disabled = case["disabled"].as_str().map(String::from);
    fake.disabled_after = case
        .get("disabledAfterFirstRead")
        .and_then(Value::as_str)
        .map(String::from);
    let loaded = &case["loaded"];
    fake.loaded = if let Some(stdout) = loaded.get("stdout").and_then(Value::as_str) {
        Ok(stdout.into())
    } else if let (Some(status), None) = (loaded.get("status"), loaded.get("signal")) {
        Err(RunError::Exit {
            status: status.as_i64().unwrap() as i32,
            stderr: loaded["stderr"].as_str().unwrap().into(),
        })
    } else {
        Err(RunError::Failed)
    };
    fake
}

fn name(state: LoginState) -> &'static str {
    match state {
        LoginState::On => "on",
        LoginState::Off => "off",
        LoginState::DisabledBySystem => "disabled-by-system",
        LoginState::OtherCopy => "other-copy",
        LoginState::MissingCopy => "missing-copy",
        LoginState::Unknown => "unknown",
    }
}

#[test]
fn shared_fixture_matches_startup_safety() {
    let fixture: Value = serde_json::from_str(CASES).unwrap();
    let cases = fixture["cases"].as_array().unwrap();
    assert!(cases.len() > 40);
    for case in cases {
        let label = case["name"].as_str().unwrap();
        let fake = fake_for(case);
        let state = classify(&fake, Path::new(HOME), 501, Path::new(APP));
        assert_eq!(name(state), case["expect"]["tray"], "{label}");
        assert_eq!(
            Some(state.checked()),
            case["expect"]["loginEnabled"].as_bool(),
            "{label}"
        );
    }
}

#[test]
fn only_a_verified_registration_is_checked_or_rewritable() {
    let table = [
        (LoginState::On, true, ClickAction::Disable, "Start at Login"),
        (
            LoginState::Off,
            false,
            ClickAction::Enable,
            "Start at Login",
        ),
        (
            LoginState::DisabledBySystem,
            false,
            ClickAction::OpenLoginItems,
            "Start at Login (disabled by macOS)",
        ),
        (
            LoginState::OtherCopy,
            false,
            ClickAction::Nothing,
            "Start at Login (another OpenCodex copy)",
        ),
        (
            LoginState::MissingCopy,
            false,
            ClickAction::Nothing,
            "Start at Login (registered app is missing)",
        ),
        (
            LoginState::Unknown,
            false,
            ClickAction::Nothing,
            "Start at Login (status unknown)",
        ),
    ];
    for (state, checked, action, label) in table {
        assert_eq!(state.checked(), checked, "{state:?}");
        assert_eq!(state.click_action(), action, "{state:?}");
        assert_eq!(
            state.clickable(),
            action != ClickAction::Nothing,
            "{state:?}"
        );
        assert_eq!(state.label(), label, "{state:?}");
    }
}

#[test]
fn migration_rewrites_only_this_copys_own_enabled_entry() {
    let entry = |extra: Value| {
        let mut plist = serde_json::json!({
            "Label": "OpenCodex",
            "RunAtLoad": true,
            "ProgramArguments": [APP],
        });
        for (key, value) in extra.as_object().unwrap() {
            plist[key] = value.clone();
        }
        Some(plist)
    };
    let cases = [
        ("absent", None, Migration::Absent),
        (
            "legacy entry",
            entry(serde_json::json!({})),
            Migration::Rewrite,
        ),
        (
            "current arguments",
            entry(serde_json::json!({ "ProgramArguments": [APP, "--autostart"] })),
            Migration::Rewrite,
        ),
        (
            "Program equal",
            entry(serde_json::json!({ "Program": APP })),
            Migration::Leave,
        ),
        (
            "Disabled false",
            entry(serde_json::json!({ "Disabled": false })),
            Migration::Leave,
        ),
        (
            "a key the rewrite would drop",
            entry(serde_json::json!({ "KeepAlive": true })),
            Migration::Leave,
        ),
        (
            "another copy",
            entry(serde_json::json!({ "ProgramArguments": [OTHER_APP] })),
            Migration::Leave,
        ),
        (
            "missing copy",
            entry(serde_json::json!({ "ProgramArguments": [MISSING_APP, "--autostart"] })),
            Migration::Leave,
        ),
        (
            "Program names another copy",
            entry(serde_json::json!({ "Program": OTHER_APP })),
            Migration::Leave,
        ),
        (
            "Program names a missing copy",
            entry(serde_json::json!({ "Program": MISSING_APP })),
            Migration::Leave,
        ),
        (
            "disabled by its own definition",
            entry(serde_json::json!({ "Disabled": true })),
            Migration::Leave,
        ),
        (
            "Disabled is not a boolean",
            entry(serde_json::json!({ "Disabled": "yes" })),
            Migration::Leave,
        ),
        (
            "unknown argument",
            entry(serde_json::json!({ "ProgramArguments": [APP, "--hidden"] })),
            Migration::Leave,
        ),
        (
            "extra argument",
            entry(serde_json::json!({ "ProgramArguments": [APP, "--autostart", "x"] })),
            Migration::Leave,
        ),
        (
            "another label",
            entry(serde_json::json!({ "Label": "com.example.OpenCodex" })),
            Migration::Leave,
        ),
        (
            "RunAtLoad false",
            entry(serde_json::json!({ "RunAtLoad": false })),
            Migration::Leave,
        ),
    ];
    for (label, plist, expected) in cases {
        let fake = Fake::new(plist);
        assert_eq!(
            migration(&fake, Path::new(HOME), Path::new(APP)),
            expected,
            "{label}"
        );
    }
    let mut unreadable = Fake::new(entry(serde_json::json!({})));
    unreadable.plist = None;
    assert_eq!(
        migration(&unreadable, Path::new(HOME), Path::new(APP)),
        Migration::Leave
    );
    // Another copy replacing the plist while it is read leaves it alone.
    let mut replaced = Fake::new(entry(serde_json::json!({})));
    replaced.touch = true;
    assert_eq!(
        migration(&replaced, Path::new(HOME), Path::new(APP)),
        Migration::Leave
    );
}

#[test]
fn javascript_whitespace_and_line_terminators() {
    assert_eq!(js_trim("\u{feff}\u{a0} x \u{3000}"), "x");
    assert_eq!(js_trim("\u{85}x"), "\u{85}x");
    assert_eq!(
        line_value("a\u{2028}program = /x\u{2029}y", "program = "),
        Some("/x")
    );
    assert_eq!(
        line_value("program = \rprogram = /y", "program = "),
        Some("/y")
    );
}
