use std::fmt;
use std::io::Read;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use super::explicit_route::ExplicitRoute;
use super::route_select::ssh_line_classifies;

pub const SSH_OUTPUT_CAP_BYTES: usize = 64 * 1024;
const TUNNEL_OUTPUT_EXIT_GRACE_MS: u64 = 250;
const TAP_LINE_MAX_BYTES: usize = 16 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum LinkDirection {
    #[serde(rename = "hub-initiated")]
    HubInitiated,
    #[serde(rename = "client-initiated")]
    ClientInitiated,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkRecord {
    pub id: String,
    pub alias: String,
    pub direction: LinkDirection,
    pub host_key_fingerprint: Option<String>,
    pub tunnel_port: u16,
    pub api_key_id: String,
    pub created_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub routes: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub explicit_route: Option<ExplicitRoute>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exclusive: Option<bool>,
}

impl LinkRecord {
    pub fn effective_routes(&self) -> Vec<String> {
        match &self.routes {
            Some(routes) if !routes.is_empty() => routes.clone(),
            _ => vec![self.alias.clone()],
        }
    }

    pub fn is_multi_route(&self) -> bool {
        self.direction == LinkDirection::HubInitiated && self.effective_routes().len() > 1
    }

    pub(crate) fn instance_key(&self, listener_port: Option<u16>) -> String {
        serde_json::json!([
            self.id,
            self.alias,
            self.direction,
            self.host_key_fingerprint,
            self.tunnel_port,
            self.api_key_id,
            self.created_at,
            listener_port,
            self.explicit_route,
        ])
        .to_string()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkStore {
    pub version: u32,
    pub listener_port: Option<u16>,
    pub links: Vec<LinkRecord>,
}

impl Default for LinkStore {
    fn default() -> Self {
        Self {
            version: 1,
            listener_port: None,
            links: Vec::new(),
        }
    }
}

pub fn load_link_store(path: &Path) -> Result<LinkStore, String> {
    let text = match std::fs::read_to_string(path) {
        Ok(t) => t,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(LinkStore::default()),
        Err(err) => return Err(format!("could not read links.json: {err}")),
    };
    let store: LinkStore =
        serde_json::from_str(&text).map_err(|err| format!("links.json is invalid: {err}"))?;
    if store.version != 1 {
        return Err("links.json has an unsupported version".to_owned());
    }
    Ok(store)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SshRunnerError(pub String);

impl fmt::Display for SshRunnerError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for SshRunnerError {}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChildExit {
    pub code: i32,
    pub stderr: String,
}

pub trait SshChild: Send {
    fn pid(&self) -> u32;
    fn argv(&self) -> &[String];
    fn try_exit(&mut self) -> Option<ChildExit>;
    fn kill(&mut self);
}

pub trait SshRunner: Send + Sync {
    fn spawn_tunnel(&self, argv: Vec<String>) -> Result<Box<dyn SshChild>, SshRunnerError>;
}

pub struct SystemSshChild {
    pid: u32,
    argv: Vec<String>,
    child: Child,
    exited: bool,
    stderr_buf: Arc<Mutex<Vec<u8>>>,
    stderr_done: Arc<(Mutex<bool>, Condvar)>,
    stderr_reader: Option<JoinHandle<()>>,
}

impl SystemSshChild {
    fn drain_stderr_bounded(&mut self) {
        let (lock, cvar) = &*self.stderr_done;
        let deadline = Instant::now() + Duration::from_millis(TUNNEL_OUTPUT_EXIT_GRACE_MS);
        let mut done = lock.lock().unwrap_or_else(|e| e.into_inner());
        while !*done {
            let now = Instant::now();
            if now >= deadline {
                break;
            }
            let (guard, timeout) = cvar
                .wait_timeout(done, deadline.saturating_duration_since(now))
                .unwrap_or_else(|e| e.into_inner());
            done = guard;
            if timeout.timed_out() {
                break;
            }
        }
        let finished = *done;
        drop(done);
        if finished && let Some(handle) = self.stderr_reader.take() {
            let _ = handle.join();
        }
    }
}

impl Drop for SystemSshChild {
    fn drop(&mut self) {
        if !self.exited {
            let _ = self.child.kill();
            let _ = self.child.wait();
            self.exited = true;
        }
        self.drain_stderr_bounded();
    }
}

impl SshChild for SystemSshChild {
    fn pid(&self) -> u32 {
        self.pid
    }

    fn argv(&self) -> &[String] {
        &self.argv
    }

    fn try_exit(&mut self) -> Option<ChildExit> {
        let status = self.child.try_wait().ok().flatten()?;
        self.exited = true;
        self.drain_stderr_bounded();
        let raw = self
            .stderr_buf
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        Some(ChildExit {
            code: status.code().unwrap_or(-1),
            stderr: String::from_utf8_lossy(&raw).into_owned(),
        })
    }

    fn kill(&mut self) {
        if !self.exited {
            let _ = self.child.kill();
            let _ = self.child.wait();
            self.exited = true;
        }
        self.drain_stderr_bounded();
    }
}

pub struct SystemSshRunner;

impl SystemSshRunner {
    #[expect(
        clippy::disallowed_methods,
        reason = "Designated SSH process launcher boundary for Link tunnels"
    )]
    fn command_for(program: &str) -> Command {
        Command::new(program)
    }
}

fn argv_requests_debug1(argv: &[String]) -> bool {
    argv.windows(2)
        .any(|w| w[0] == "-o" && w[1] == "LogLevel=DEBUG1")
}

fn append_capped(buf: &Arc<Mutex<Vec<u8>>>, data: &[u8]) {
    let mut guard = buf.lock().unwrap_or_else(|e| e.into_inner());
    let remaining = SSH_OUTPUT_CAP_BYTES.saturating_sub(guard.len());
    if remaining > 0 {
        guard.extend_from_slice(&data[..data.len().min(remaining)]);
    }
}

fn drain_filtered_stderr<R: Read>(mut reader: R, buf: &Arc<Mutex<Vec<u8>>>) {
    let mut pending = Vec::new();
    let mut inherited: Option<bool> = None;
    let mut chunk = [0u8; 4096];
    let mut offer = |piece: &[u8], complete: bool| {
        let trimmed = piece.strip_suffix(b"\r").unwrap_or(piece);
        let text = String::from_utf8_lossy(trimmed);
        let keep = inherited.unwrap_or_else(|| ssh_line_classifies(&text));
        inherited = if complete { None } else { Some(keep) };
        if keep {
            let mut out = Vec::with_capacity(trimmed.len() + 1);
            out.extend_from_slice(trimmed);
            out.push(b'\n');
            append_capped(buf, &out);
        }
    };
    loop {
        match reader.read(&mut chunk) {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                pending.extend_from_slice(&chunk[..n]);
                while let Some(pos) = pending.iter().position(|&b| b == b'\n') {
                    let line: Vec<u8> = pending.drain(..=pos).collect();
                    offer(&line[..line.len() - 1], true);
                }
                while pending.len() > TAP_LINE_MAX_BYTES {
                    let piece: Vec<u8> = pending.drain(..TAP_LINE_MAX_BYTES).collect();
                    offer(&piece, false);
                }
            }
        }
    }
    if !pending.is_empty() {
        offer(&pending, true);
    }
}

fn drain_raw_stderr<R: Read>(mut reader: R, buf: &Arc<Mutex<Vec<u8>>>) {
    let mut chunk = [0u8; 4096];
    loop {
        match reader.read(&mut chunk) {
            Ok(0) | Err(_) => break,
            Ok(n) => append_capped(buf, &chunk[..n]),
        }
    }
}

impl SshRunner for SystemSshRunner {
    fn spawn_tunnel(&self, argv: Vec<String>) -> Result<Box<dyn SshChild>, SshRunnerError> {
        let Some(program) = argv.first() else {
            return Err(SshRunnerError("ssh argv must not be empty".to_owned()));
        };
        let filter_debug1 = argv_requests_debug1(&argv);
        let mut cmd = Self::command_for(program);
        cmd.args(&argv[1..])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped());
        let mut child = cmd
            .spawn()
            .map_err(|err| SshRunnerError(format!("could not spawn {program}: {err}")))?;
        let pid = child.id();
        let stderr_buf = Arc::new(Mutex::new(Vec::new()));
        let stderr_done = Arc::new((Mutex::new(false), Condvar::new()));
        let stderr_reader = if let Some(stderr) = child.stderr.take() {
            let buf = Arc::clone(&stderr_buf);
            let done = Arc::clone(&stderr_done);
            std::thread::Builder::new()
                .name("ocx-ssh-stderr".to_owned())
                .spawn(move || {
                    if filter_debug1 {
                        drain_filtered_stderr(stderr, &buf);
                    } else {
                        drain_raw_stderr(stderr, &buf);
                    }
                    let (lock, cvar) = &*done;
                    let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
                    *guard = true;
                    cvar.notify_all();
                })
                .ok()
        } else {
            let (lock, cvar) = &*stderr_done;
            *lock.lock().unwrap_or_else(|e| e.into_inner()) = true;
            cvar.notify_all();
            None
        };
        Ok(Box::new(SystemSshChild {
            pid,
            argv,
            child,
            exited: false,
            stderr_buf,
            stderr_done,
            stderr_reader,
        }))
    }
}
