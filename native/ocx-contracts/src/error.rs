use serde::{Deserialize, Serialize};

pub const ENGINE_ROUTE_UNPORTED_CODE: &str = "engine_route_unported";
pub const ENGINE_ROUTE_UNPORTED_STATUS: u16 = 501;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ApiErrorDetail {
    #[serde(rename = "type")]
    pub error_type: String,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub param: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ApiErrorEnvelope {
    pub error: ApiErrorDetail,
}

impl ApiErrorEnvelope {
    pub fn new(error_type: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            error: ApiErrorDetail {
                error_type: error_type.into(),
                message: message.into(),
                code: None,
                param: None,
            },
        }
    }

    pub fn with_code(
        error_type: impl Into<String>,
        code: impl Into<String>,
        message: impl Into<String>,
    ) -> Self {
        Self {
            error: ApiErrorDetail {
                error_type: error_type.into(),
                message: message.into(),
                code: Some(code.into()),
                param: None,
            },
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ManagementErrorEnvelope {
    pub error: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
}

impl ManagementErrorEnvelope {
    pub fn new(error: impl Into<String>) -> Self {
        Self {
            error: error.into(),
            code: None,
        }
    }

    pub fn with_code(error: impl Into<String>, code: impl Into<String>) -> Self {
        Self {
            error: error.into(),
            code: Some(code.into()),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EngineRouteUnportedDetail {
    #[serde(rename = "type")]
    pub error_type: String,
    pub code: String,
    pub message: String,
    pub engine: String,
    pub method: String,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fallback_engine: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EngineRouteUnportedEnvelope {
    pub error: EngineRouteUnportedDetail,
}

impl EngineRouteUnportedEnvelope {
    pub fn new(
        engine: impl Into<String>,
        method: impl Into<String>,
        path: impl Into<String>,
        message: impl Into<String>,
    ) -> Self {
        Self {
            error: EngineRouteUnportedDetail {
                error_type: "not_implemented".to_owned(),
                code: ENGINE_ROUTE_UNPORTED_CODE.to_owned(),
                message: message.into(),
                engine: engine.into(),
                method: method.into(),
                path: path.into(),
                fallback_engine: Some("ts".to_owned()),
            },
        }
    }
}
