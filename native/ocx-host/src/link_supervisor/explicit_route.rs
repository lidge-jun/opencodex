use std::fmt;

use serde::{Deserialize, Serialize};
use serde_json::Value;

const EXPLICIT_ROUTE_MAX_COMMAND: usize = 1024;
const EXPLICIT_ROUTE_MAX_WORDS: usize = 32;
const EXPLICIT_ROUTE_MAX_IDENTITY_FILE: usize = 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExplicitRoute {
    pub proxy_command: String,
    pub user: String,
    pub port: u16,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub identity_file: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExplicitRouteRefusal {
    Shape,
    ProxyCommandForm,
    UserForm,
    PortForm,
    IdentityFileForm,
}

impl ExplicitRouteRefusal {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Shape => "shape",
            Self::ProxyCommandForm => "proxy_command_form",
            Self::UserForm => "user_form",
            Self::PortForm => "port_form",
            Self::IdentityFileForm => "identity_file_form",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExplicitRouteError {
    pub reason: ExplicitRouteRefusal,
}

impl fmt::Display for ExplicitRouteError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "invalid explicit route: {}", self.reason.as_str())
    }
}

impl std::error::Error for ExplicitRouteError {}

fn is_program_token(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.first() == Some(&b'/')
        && bytes[1..]
            .iter()
            .all(|&b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'+' | b'/' | b'-'))
}

fn is_proxy_word(value: &str) -> bool {
    let bytes = value.as_bytes();
    let Some(&first) = bytes.first() else {
        return false;
    };
    let valid_first = first.is_ascii_alphanumeric()
        || matches!(first, b'.' | b'_' | b'/' | b':' | b'@' | b'+' | b',' | b'-');
    if !valid_first {
        return false;
    }
    bytes[1..].iter().all(|&b| {
        b.is_ascii_alphanumeric()
            || matches!(
                b,
                b'.' | b'_' | b'/' | b':' | b'@' | b'+' | b',' | b'=' | b'-'
            )
    })
}

fn is_proxy_command(value: &str) -> bool {
    if value.is_empty() || value.len() > EXPLICIT_ROUTE_MAX_COMMAND {
        return false;
    }
    let mut words = value.split(' ');
    let Some(program) = words.next() else {
        return false;
    };
    if !is_program_token(program) {
        return false;
    }
    let mut count = 1usize;
    for word in words {
        count += 1;
        if count > EXPLICIT_ROUTE_MAX_WORDS || !is_proxy_word(word) {
            return false;
        }
    }
    true
}

fn is_explicit_user(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.is_empty() || bytes.len() > 32 {
        return false;
    }
    if !(bytes[0].is_ascii_alphabetic() || bytes[0] == b'_') {
        return false;
    }
    bytes[1..]
        .iter()
        .all(|&b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
}

fn is_identity_file(value: &str) -> bool {
    if value.len() < 2 || value.len() > EXPLICIT_ROUTE_MAX_IDENTITY_FILE || !is_program_token(value)
    {
        return false;
    }
    value[1..]
        .split('/')
        .all(|seg| !seg.is_empty() && seg != "." && seg != "..")
}

pub fn check_explicit_route(route: &ExplicitRoute) -> Result<ExplicitRoute, ExplicitRouteError> {
    if !is_proxy_command(&route.proxy_command) {
        return Err(ExplicitRouteError {
            reason: ExplicitRouteRefusal::ProxyCommandForm,
        });
    }
    if !is_explicit_user(&route.user) {
        return Err(ExplicitRouteError {
            reason: ExplicitRouteRefusal::UserForm,
        });
    }
    if route.port == 0 {
        return Err(ExplicitRouteError {
            reason: ExplicitRouteRefusal::PortForm,
        });
    }
    if let Some(id_file) = route.identity_file.as_deref()
        && !is_identity_file(id_file)
    {
        return Err(ExplicitRouteError {
            reason: ExplicitRouteRefusal::IdentityFileForm,
        });
    }
    Ok(route.clone())
}

pub fn check_explicit_route_value(value: &Value) -> Result<ExplicitRoute, ExplicitRouteRefusal> {
    let Some(obj) = value.as_object() else {
        return Err(ExplicitRouteRefusal::Shape);
    };
    let expected_len = if obj.contains_key("identityFile") {
        4
    } else {
        3
    };
    if obj.len() != expected_len {
        return Err(ExplicitRouteRefusal::Shape);
    }
    let Some(proxy_command) = obj.get("proxyCommand").and_then(Value::as_str) else {
        return Err(ExplicitRouteRefusal::Shape);
    };
    let Some(user) = obj.get("user").and_then(Value::as_str) else {
        return Err(ExplicitRouteRefusal::Shape);
    };
    let Some(port_val) = obj.get("port") else {
        return Err(ExplicitRouteRefusal::Shape);
    };
    if !is_proxy_command(proxy_command) {
        return Err(ExplicitRouteRefusal::ProxyCommandForm);
    }
    if !is_explicit_user(user) {
        return Err(ExplicitRouteRefusal::UserForm);
    }
    let port_u64 = port_val
        .as_u64()
        .filter(|&p| (1..=65535).contains(&p))
        .ok_or(ExplicitRouteRefusal::PortForm)?;
    let identity_file = match obj.get("identityFile") {
        None => None,
        Some(v) => {
            let s = v
                .as_str()
                .filter(|s| is_identity_file(s))
                .ok_or(ExplicitRouteRefusal::IdentityFileForm)?;
            Some(s.to_owned())
        }
    };
    Ok(ExplicitRoute {
        proxy_command: proxy_command.to_owned(),
        user: user.to_owned(),
        port: port_u64 as u16,
        identity_file,
    })
}

pub fn parse_explicit_route(value: &Value) -> Option<ExplicitRoute> {
    check_explicit_route_value(value).ok()
}

pub fn same_explicit_route(left: Option<&ExplicitRoute>, right: Option<&ExplicitRoute>) -> bool {
    left == right
}

pub fn explicit_route_ssh_options(
    route: &ExplicitRoute,
) -> Result<Vec<String>, ExplicitRouteError> {
    let checked = check_explicit_route(route)?;
    let mut out = vec![
        "-o".to_owned(),
        format!("ProxyCommand={}", checked.proxy_command),
        "-o".to_owned(),
        "ProxyUseFdpass=no".to_owned(),
        "-o".to_owned(),
        format!("User={}", checked.user),
        "-o".to_owned(),
        format!("Port={}", checked.port),
    ];
    if let Some(id_file) = checked.identity_file {
        out.extend([
            "-o".to_owned(),
            "IdentitiesOnly=yes".to_owned(),
            "-o".to_owned(),
            "IdentityAgent=none".to_owned(),
            "-o".to_owned(),
            format!("IdentityFile={id_file}"),
        ]);
    }
    Ok(out)
}
