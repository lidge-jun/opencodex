use crate::error::{ENGINE_ROUTE_UNPORTED_CODE, ENGINE_ROUTE_UNPORTED_STATUS};
use crate::spec_management::MANAGEMENT_MODULE;
use crate::spec_quota::QUOTA_MODULE;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TypeRef {
    String,
    Bool,
    Number,
    U16,
    U32,
    NullableString,
    NullableNumber,
    NumberPair,
    Array(&'static TypeRef),
    Named(&'static str),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FieldSpec {
    pub name: &'static str,
    pub ty: TypeRef,
    pub required: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ObjectSpec {
    pub name: &'static str,
    pub additional_properties: bool,
    pub fields: &'static [FieldSpec],
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EnumSpec {
    pub name: &'static str,
    pub variants: &'static [&'static str],
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConstValue {
    Str(&'static str),
    U16(u16),
    U32(u32),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ConstSpec {
    pub name: &'static str,
    pub value: ConstValue,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ImportSpec {
    pub from_module: &'static str,
    pub names: &'static [&'static str],
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ModuleSpec {
    pub name: &'static str,
    pub title: &'static str,
    pub imports: &'static [ImportSpec],
    pub constants: &'static [ConstSpec],
    pub enums: &'static [EnumSpec],
    pub objects: &'static [ObjectSpec],
}

const STRING_TYPE: TypeRef = TypeRef::String;
const ENGINE_BLOCKER_TYPE: TypeRef = TypeRef::Named("EngineBlocker");

pub const ENGINE_MODULE: ModuleSpec = ModuleSpec {
    name: "engine",
    title: "OpenCodex Engine Contracts",
    imports: &[],
    constants: &[],
    enums: &[
        EnumSpec {
            name: "EngineKind",
            variants: &["ts", "rust", "rust-m1"],
        },
        EnumSpec {
            name: "EngineBlockerKind",
            variants: &["version", "home", "provider"],
        },
    ],
    objects: &[
        ObjectSpec {
            name: "EngineBlocker",
            additional_properties: false,
            fields: &[
                FieldSpec {
                    name: "kind",
                    ty: TypeRef::Named("EngineBlockerKind"),
                    required: true,
                },
                FieldSpec {
                    name: "id",
                    ty: TypeRef::String,
                    required: true,
                },
                FieldSpec {
                    name: "message",
                    ty: TypeRef::String,
                    required: true,
                },
            ],
        },
        ObjectSpec {
            name: "EngineIdentity",
            additional_properties: false,
            fields: &[
                FieldSpec {
                    name: "engine",
                    ty: TypeRef::String,
                    required: true,
                },
                FieldSpec {
                    name: "version",
                    ty: TypeRef::String,
                    required: true,
                },
                FieldSpec {
                    name: "buildSha",
                    ty: TypeRef::NullableString,
                    required: true,
                },
                FieldSpec {
                    name: "buildShaSource",
                    ty: TypeRef::String,
                    required: false,
                },
                FieldSpec {
                    name: "buildDirty",
                    ty: TypeRef::Bool,
                    required: false,
                },
                FieldSpec {
                    name: "pid",
                    ty: TypeRef::U32,
                    required: false,
                },
                FieldSpec {
                    name: "port",
                    ty: TypeRef::U16,
                    required: false,
                },
            ],
        },
        ObjectSpec {
            name: "EngineSelection",
            additional_properties: false,
            fields: &[
                FieldSpec {
                    name: "requested",
                    ty: TypeRef::String,
                    required: true,
                },
                FieldSpec {
                    name: "engine",
                    ty: TypeRef::String,
                    required: true,
                },
                FieldSpec {
                    name: "blockers",
                    ty: TypeRef::Array(&ENGINE_BLOCKER_TYPE),
                    required: true,
                },
                FieldSpec {
                    name: "requestedTruncated",
                    ty: TypeRef::Bool,
                    required: false,
                },
            ],
        },
        ObjectSpec {
            name: "EngineSelectionResponse",
            additional_properties: false,
            fields: &[
                FieldSpec {
                    name: "ok",
                    ty: TypeRef::Bool,
                    required: true,
                },
                FieldSpec {
                    name: "engineSelection",
                    ty: TypeRef::Named("EngineSelection"),
                    required: true,
                },
                FieldSpec {
                    name: "code",
                    ty: TypeRef::String,
                    required: false,
                },
                FieldSpec {
                    name: "error",
                    ty: TypeRef::String,
                    required: false,
                },
            ],
        },
    ],
};

pub const HEALTH_MODULE: ModuleSpec = ModuleSpec {
    name: "health",
    title: "OpenCodex Health and Readiness Contracts",
    imports: &[ImportSpec {
        from_module: "engine",
        names: &["EngineSelection"],
    }],
    constants: &[],
    enums: &[
        EnumSpec {
            name: "HealthStatus",
            variants: &["ok", "restart_required"],
        },
        EnumSpec {
            name: "ReadyzStatus",
            variants: &["ready", "pending", "failed"],
        },
    ],
    objects: &[
        ObjectSpec {
            name: "HealthzResponse",
            additional_properties: true,
            fields: &[
                FieldSpec {
                    name: "status",
                    ty: TypeRef::Named("HealthStatus"),
                    required: true,
                },
                FieldSpec {
                    name: "service",
                    ty: TypeRef::String,
                    required: true,
                },
                FieldSpec {
                    name: "version",
                    ty: TypeRef::String,
                    required: true,
                },
                FieldSpec {
                    name: "uptime",
                    ty: TypeRef::Number,
                    required: true,
                },
                FieldSpec {
                    name: "pid",
                    ty: TypeRef::U32,
                    required: true,
                },
                FieldSpec {
                    name: "port",
                    ty: TypeRef::U16,
                    required: true,
                },
                FieldSpec {
                    name: "engine",
                    ty: TypeRef::String,
                    required: false,
                },
                FieldSpec {
                    name: "buildSha",
                    ty: TypeRef::NullableString,
                    required: true,
                },
                FieldSpec {
                    name: "buildShaSource",
                    ty: TypeRef::String,
                    required: false,
                },
                FieldSpec {
                    name: "buildDirty",
                    ty: TypeRef::Bool,
                    required: false,
                },
                FieldSpec {
                    name: "instanceId",
                    ty: TypeRef::String,
                    required: false,
                },
                FieldSpec {
                    name: "bootId",
                    ty: TypeRef::String,
                    required: false,
                },
                FieldSpec {
                    name: "stateSchema",
                    ty: TypeRef::U32,
                    required: false,
                },
            ],
        },
        ObjectSpec {
            name: "ReadyzResponse",
            additional_properties: true,
            fields: &[
                FieldSpec {
                    name: "service",
                    ty: TypeRef::String,
                    required: true,
                },
                FieldSpec {
                    name: "version",
                    ty: TypeRef::String,
                    required: true,
                },
                FieldSpec {
                    name: "uptime",
                    ty: TypeRef::Number,
                    required: true,
                },
                FieldSpec {
                    name: "pid",
                    ty: TypeRef::U32,
                    required: true,
                },
                FieldSpec {
                    name: "port",
                    ty: TypeRef::U16,
                    required: true,
                },
                FieldSpec {
                    name: "status",
                    ty: TypeRef::Named("ReadyzStatus"),
                    required: true,
                },
                FieldSpec {
                    name: "protocol",
                    ty: TypeRef::U32,
                    required: true,
                },
                FieldSpec {
                    name: "minimumClientProtocol",
                    ty: TypeRef::U32,
                    required: true,
                },
                FieldSpec {
                    name: "managementUrl",
                    ty: TypeRef::NullableString,
                    required: true,
                },
                FieldSpec {
                    name: "features",
                    ty: TypeRef::Array(&STRING_TYPE),
                    required: true,
                },
            ],
        },
        ObjectSpec {
            name: "SystemHealthResponse",
            additional_properties: true,
            fields: &[
                FieldSpec {
                    name: "status",
                    ty: TypeRef::Named("HealthStatus"),
                    required: true,
                },
                FieldSpec {
                    name: "service",
                    ty: TypeRef::String,
                    required: true,
                },
                FieldSpec {
                    name: "version",
                    ty: TypeRef::String,
                    required: true,
                },
                FieldSpec {
                    name: "uptime",
                    ty: TypeRef::Number,
                    required: true,
                },
                FieldSpec {
                    name: "pid",
                    ty: TypeRef::U32,
                    required: true,
                },
                FieldSpec {
                    name: "engineSelection",
                    ty: TypeRef::Named("EngineSelection"),
                    required: false,
                },
                FieldSpec {
                    name: "engineSelectionUnavailable",
                    ty: TypeRef::Bool,
                    required: false,
                },
            ],
        },
    ],
};

pub const ERROR_MODULE: ModuleSpec = ModuleSpec {
    name: "error",
    title: "OpenCodex API and Unported Engine Route Error Contracts",
    imports: &[],
    constants: &[
        ConstSpec {
            name: "ENGINE_ROUTE_UNPORTED_CODE",
            value: ConstValue::Str(ENGINE_ROUTE_UNPORTED_CODE),
        },
        ConstSpec {
            name: "ENGINE_ROUTE_UNPORTED_STATUS",
            value: ConstValue::U16(ENGINE_ROUTE_UNPORTED_STATUS),
        },
    ],
    enums: &[],
    objects: &[
        ObjectSpec {
            name: "ApiErrorDetail",
            additional_properties: false,
            fields: &[
                FieldSpec {
                    name: "type",
                    ty: TypeRef::String,
                    required: true,
                },
                FieldSpec {
                    name: "message",
                    ty: TypeRef::String,
                    required: true,
                },
                FieldSpec {
                    name: "code",
                    ty: TypeRef::String,
                    required: false,
                },
                FieldSpec {
                    name: "param",
                    ty: TypeRef::String,
                    required: false,
                },
            ],
        },
        ObjectSpec {
            name: "ApiErrorEnvelope",
            additional_properties: false,
            fields: &[FieldSpec {
                name: "error",
                ty: TypeRef::Named("ApiErrorDetail"),
                required: true,
            }],
        },
        ObjectSpec {
            name: "ManagementErrorEnvelope",
            additional_properties: false,
            fields: &[
                FieldSpec {
                    name: "error",
                    ty: TypeRef::String,
                    required: true,
                },
                FieldSpec {
                    name: "code",
                    ty: TypeRef::String,
                    required: false,
                },
            ],
        },
        ObjectSpec {
            name: "EngineRouteUnportedDetail",
            additional_properties: false,
            fields: &[
                FieldSpec {
                    name: "type",
                    ty: TypeRef::String,
                    required: true,
                },
                FieldSpec {
                    name: "code",
                    ty: TypeRef::String,
                    required: true,
                },
                FieldSpec {
                    name: "message",
                    ty: TypeRef::String,
                    required: true,
                },
                FieldSpec {
                    name: "engine",
                    ty: TypeRef::String,
                    required: true,
                },
                FieldSpec {
                    name: "method",
                    ty: TypeRef::String,
                    required: true,
                },
                FieldSpec {
                    name: "path",
                    ty: TypeRef::String,
                    required: true,
                },
                FieldSpec {
                    name: "fallbackEngine",
                    ty: TypeRef::String,
                    required: false,
                },
            ],
        },
        ObjectSpec {
            name: "EngineRouteUnportedEnvelope",
            additional_properties: false,
            fields: &[FieldSpec {
                name: "error",
                ty: TypeRef::Named("EngineRouteUnportedDetail"),
                required: true,
            }],
        },
    ],
};

pub const ALL_MODULES: &[ModuleSpec] = &[
    ENGINE_MODULE,
    ERROR_MODULE,
    HEALTH_MODULE,
    MANAGEMENT_MODULE,
    QUOTA_MODULE,
];
