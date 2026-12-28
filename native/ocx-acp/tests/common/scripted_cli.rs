#![allow(dead_code)]
//! Shell CLIs that answer JSON lines, for the probes that talk to a CLI over stdio.

use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;
use std::time::Duration;

use ocx_acp::{CliProbeSettings, current_host_env};

use crate::common::{TestEnv, shell_literal};

/// Answers every input line that contains a pattern with a line of shell. Arguments and
/// environment of the launch are logged.
pub struct ScriptedCli {
    pub env: TestEnv,
    pub binary: PathBuf,
}

impl ScriptedCli {
    /// `replies` pairs a shell pattern for the input line with the commands to run.
    pub fn new(label: &str, replies: &[(&str, &str)]) -> Self {
        let env = TestEnv::new(label);
        let binary = env.root.join("scripted-cli");
        let root = shell_literal(&env.root.to_string_lossy());
        let cases: String = replies
            .iter()
            .map(|(pattern, commands)| format!("    {pattern}) {commands};;\n"))
            .collect();
        env.write_executable(
            &binary,
            &format!(
                "#!/bin/sh\nroot={root}\n\
                 for arg in \"$@\"; do printf '%s\\n' \"$arg\"; done > \"$root/args.log\"\n\
                 env > \"$root/env.log\"\npwd > \"$root/cwd.log\"\n\
                 say() {{ printf '%s\\n' \"$1\"; }}\n\
                 while IFS= read -r line; do\n\
                 printf '%s\\n' \"$line\" >> \"$root/input.log\"\n\
                 case \"$line\" in\n{cases}  esac\ndone\n\
                 echo ended > \"$root/ended.log\"\n"
            ),
        );
        Self { env, binary }
    }

    /// Settings whose host environment holds only `PATH`, `HOME` and `extra`.
    pub fn settings(&self, extra: &[(&str, &str)]) -> CliProbeSettings {
        let mut settings = CliProbeSettings::new(&self.binary, &self.env.opencodex_home);
        settings.temp_root = Some(self.env.temp_root.clone());
        settings.budget = Duration::from_secs(20);
        let mut host: BTreeMap<String, String> = current_host_env();
        host.retain(|key, _| key == "PATH");
        host.insert("HOME".to_string(), "/host/home".to_string());
        for (key, value) in extra {
            host.insert((*key).to_string(), (*value).to_string());
        }
        settings.host_env_override = Some(host);
        settings
    }

    pub fn log(&self, name: &str) -> String {
        fs::read_to_string(self.env.root.join(format!("{name}.log"))).unwrap_or_default()
    }

    /// The value of a variable the CLI was started with.
    pub fn env_value(&self, key: &str) -> Option<String> {
        let prefix = format!("{key}=");
        self.log("env")
            .lines()
            .find_map(|line| line.strip_prefix(&prefix).map(str::to_string))
    }

    pub fn workspaces_left(&self) -> usize {
        fs::read_dir(&self.env.temp_root).unwrap().count()
    }
}

/// One line of compact JSON as a shell command that prints it.
pub fn say(json: &serde_json::Value) -> String {
    format!("say {}", shell_literal(&json.to_string()))
}
