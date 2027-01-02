//! Contract-driven management route table (`contracts/management-routes.json`)
//! and sibling mutation conflict guard (`src/server/management/sibling-guard.ts`).

use std::collections::HashMap;
use std::sync::{Arc, OnceLock};

use bytes::Bytes;
use hyper::body::Incoming;
use hyper::{Method, Request, Response};
use serde::Deserialize;
use tokio::sync::Semaphore;

use crate::errors::RequestBodyError;
use crate::management::RespBody;
use crate::state::HostState;

pub use crate::http::{REQUEST_BODY_READ_TIMEOUT, read_request_body};

const CONTRACT_JSON: &str = include_str!("../../../contracts/management-routes.json");

#[derive(Debug, Clone, Deserialize)]
struct ContractDocument {
    #[serde(rename = "schemaVersion")]
    pub schema_version: u32,
    pub routes: Vec<ContractRouteRaw>,
}

#[derive(Debug, Clone, Deserialize)]
struct ContractRouteRaw {
    pub method: String,
    pub path: String,
    pub module: String,
    pub mutates: bool,
    pub auth: String,
    #[serde(default)]
    pub phase: String,
    #[serde(default)]
    pub engine: String,
}

#[derive(Debug, Clone)]
pub struct ContractRoute {
    pub method: String,
    pub path: String,
    pub module: String,
    pub mutates: bool,
    pub auth: String,
    pub phase: String,
    pub engine: String,
}

#[derive(Debug, Clone)]
enum Segment {
    Literal(String),
    Param,
}

#[derive(Debug, Clone)]
struct ParameterizedRoute {
    route: ContractRoute,
    segments: Vec<Segment>,
}

pub struct ManagementRouteTable {
    schema_version: u32,
    total_routes: usize,
    exact: HashMap<(String, String), ContractRoute>,
    parameterized: Vec<ParameterizedRoute>,
}

impl ManagementRouteTable {
    pub fn global() -> &'static Self {
        static TABLE: OnceLock<ManagementRouteTable> = OnceLock::new();
        TABLE.get_or_init(|| {
            Self::from_json(CONTRACT_JSON).expect("embedded contracts/management-routes.json valid")
        })
    }

    pub fn from_json(raw: &str) -> Result<Self, String> {
        let doc: ContractDocument =
            serde_json::from_str(raw).map_err(|e| format!("invalid route contract JSON: {e}"))?;
        if doc.schema_version != 1 {
            return Err(format!(
                "unsupported route contract schemaVersion {}",
                doc.schema_version
            ));
        }
        let mut exact = HashMap::new();
        let mut parameterized = Vec::new();
        let total_routes = doc.routes.len();
        for item in doc.routes {
            let method = item.method.to_ascii_uppercase();
            let route = ContractRoute {
                method: method.clone(),
                path: item.path.clone(),
                module: item.module,
                mutates: item.mutates,
                auth: item.auth,
                phase: item.phase,
                engine: item.engine,
            };
            if route.path.contains('{') {
                let segments = parse_template_segments(&route.path)?;
                parameterized.push(ParameterizedRoute { route, segments });
            } else {
                exact.insert((method, route.path.clone()), route);
            }
        }
        Ok(Self {
            schema_version: doc.schema_version,
            total_routes,
            exact,
            parameterized,
        })
    }

    pub fn schema_version(&self) -> u32 {
        self.schema_version
    }

    pub fn len(&self) -> usize {
        self.total_routes
    }

    pub fn is_empty(&self) -> bool {
        self.total_routes == 0
    }

    /// Look up `(method, path)` against the contract table.
    /// Exact literal routes take precedence over `{param}` segment templates.
    pub fn match_route(&self, method: &Method, path: &str) -> Option<&ContractRoute> {
        let m = method.as_str();
        if let Some(hit) = self.exact.get(&(m.to_owned(), path.to_owned())) {
            return Some(hit);
        }
        let req_segments: Vec<&str> = split_path_segments(path);
        for candidate in &self.parameterized {
            if candidate.route.method != m || candidate.segments.len() != req_segments.len() {
                continue;
            }
            let matched =
                candidate
                    .segments
                    .iter()
                    .zip(req_segments.iter())
                    .all(|(pat, actual)| match pat {
                        Segment::Literal(lit) => lit == actual,
                        Segment::Param => !actual.is_empty(),
                    });
            if matched {
                return Some(&candidate.route);
            }
        }
        None
    }

    pub fn all_routes(&self) -> Vec<&ContractRoute> {
        let mut out: Vec<&ContractRoute> = self.exact.values().collect();
        out.extend(self.parameterized.iter().map(|p| &p.route));
        out
    }
}

fn split_path_segments(path: &str) -> Vec<&str> {
    path.trim_start_matches('/').split('/').collect()
}

fn parse_template_segments(path: &str) -> Result<Vec<Segment>, String> {
    let mut out = Vec::new();
    for seg in split_path_segments(path) {
        if seg.starts_with('{') && seg.ends_with('}') && seg.len() > 2 {
            out.push(Segment::Param);
        } else if seg.contains('{') || seg.contains('}') {
            return Err(format!(
                "malformed route template segment '{seg}' in {path}"
            ));
        } else {
            out.push(Segment::Literal(seg.to_owned()));
        }
    }
    Ok(out)
}

/// Management mutations refused when running as a sibling instance
/// (`src/server/management/sibling-guard.ts`).
const SIBLING_REFUSED_MANAGEMENT_PATHS: [(&str, bool); 24] = [
    ("/api/sync", false),
    ("/api/client-integrations", true),
    ("/api/native-integrations", true),
    ("/api/gateway-clients", true),
    ("/api/claude-desktop", true),
    ("/api/codex/desktop-compatibility", true),
    ("/api/claude-code", true),
    ("/api/grok/apply", false),
    ("/api/grok/selection", false),
    ("/api/codex-prompt", true),
    ("/api/codex-agent-roles", true),
    ("/api/system/codex-restart", false),
    ("/api/link/join", false),
    ("/api/native-main-profiles", true),
    ("/api/codex-auth/main", true),
    ("/api/startup-action", false),
    ("/api/windows-tray", false),
    ("/api/update/run", false),
    ("/api/v2", false),
    ("/api/codex-auth/features", true),
    ("/api/storage/codex-logs", true),
    ("/api/storage/cleanup", false),
    ("/api/storage/cleanup-policy/run", false),
    ("/api/storage/trash/restore", false),
];

pub const SIBLING_SKIP_MESSAGE: &str =
    "This proxy is running as a sibling instance and refuses mutations to shared client state.";

pub fn sibling_refuses_management_request(
    is_sibling: bool,
    method: &Method,
    pathname: &str,
) -> bool {
    if !is_sibling || *method == Method::GET || *method == Method::HEAD {
        return false;
    }
    SIBLING_REFUSED_MANAGEMENT_PATHS
        .iter()
        .any(|(path, children)| {
            pathname == *path
                || (*children
                    && pathname.starts_with(path)
                    && pathname.as_bytes().get(path.len()) == Some(&b'/'))
        })
}

/// Entry point kept in `router` for callers and tests; dispatches through `crate::http`.
pub async fn route_request(state: Arc<HostState>, req: Request<Incoming>) -> Response<RespBody> {
    crate::http::handle_http_request(state, req).await
}

#[allow(dead_code)]
async fn _read_body_typecheck(
    body: Incoming,
    budget: &Semaphore,
) -> Result<(Bytes, tokio::sync::SemaphorePermit<'_>), RequestBodyError> {
    read_request_body(body, budget).await
}

#[cfg(test)]
mod tests {
    use hyper::Method;

    use super::{ManagementRouteTable, sibling_refuses_management_request};

    #[test]
    fn loads_all_embedded_contract_routes_and_matches_exact_and_param_templates() {
        let table = ManagementRouteTable::global();
        assert_eq!(table.schema_version(), 1);
        assert!(
            table.len() >= 400,
            "expected >=400 routes, got {}",
            table.len()
        );

        let exact = table
            .match_route(&Method::GET, "/api/config")
            .expect("GET /api/config");
        assert_eq!(exact.auth, "management-or-local-read");

        let consent = table
            .match_route(&Method::POST, "/api/codex-auth/reset-credits/consume")
            .expect("consent route");
        assert_eq!(consent.auth, "human-gui-session");

        let param = table
            .match_route(&Method::PUT, "/api/providers/openai/price-multiplier")
            .expect("param route");
        assert_eq!(param.path, "/api/providers/{provider}/price-multiplier");

        let nested = table
            .match_route(
                &Method::GET,
                "/api/session-inspector/sessions/s123/turns/t456",
            )
            .expect("nested param route");
        assert_eq!(
            nested.path,
            "/api/session-inspector/sessions/{id}/turns/{turnId}"
        );

        assert!(
            table
                .match_route(&Method::GET, "/api/__unregistered__")
                .is_none()
        );
        assert!(table.match_route(&Method::DELETE, "/api/config").is_none());
    }

    #[test]
    fn sibling_guard_blocks_only_mutating_shared_state_paths() {
        assert!(!sibling_refuses_management_request(
            false,
            &Method::POST,
            "/api/sync"
        ));
        assert!(!sibling_refuses_management_request(
            true,
            &Method::GET,
            "/api/sync"
        ));
        assert!(sibling_refuses_management_request(
            true,
            &Method::POST,
            "/api/sync"
        ));
        assert!(sibling_refuses_management_request(
            true,
            &Method::PUT,
            "/api/client-integrations/cursor"
        ));
        assert!(!sibling_refuses_management_request(
            true,
            &Method::POST,
            "/api/client-integrations-other"
        ));
        assert!(!sibling_refuses_management_request(
            true,
            &Method::POST,
            "/api/config"
        ));
    }
}
