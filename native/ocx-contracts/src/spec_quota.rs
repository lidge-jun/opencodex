use crate::quota::UNIFIED_QUOTA_SCHEMA;
use crate::spec::{ConstSpec, ConstValue, EnumSpec, FieldSpec, ModuleSpec, ObjectSpec, TypeRef};

const QUOTA_BUCKET_TYPE: TypeRef = TypeRef::Named("QuotaBucket");
const QUOTA_GROUP_TYPE: TypeRef = TypeRef::Named("QuotaGroup");
const UNIFIED_QUOTA_WINDOW_TYPE: TypeRef = TypeRef::Named("UnifiedQuotaWindow");
const UNIFIED_PASSIVE_KEY_WINDOW_TYPE: TypeRef = TypeRef::Named("UnifiedPassiveKeyWindow");
const UNIFIED_PASSIVE_KEY_LIMIT_TYPE: TypeRef = TypeRef::Named("UnifiedPassiveKeyLimit");
const UNIFIED_PROJECTION_ACCOUNT_TYPE: TypeRef = TypeRef::Named("UnifiedProjectionAccountQuota");
const UNIFIED_PROVIDER_QUOTA_TYPE: TypeRef = TypeRef::Named("UnifiedProviderQuota");

pub const QUOTA_MODULE: ModuleSpec = ModuleSpec {
    name: "quota",
    title: "OpenCodex Unified Quota Contracts",
    imports: &[],
    constants: &[ConstSpec {
        name: "UNIFIED_QUOTA_SCHEMA",
        value: ConstValue::Str(UNIFIED_QUOTA_SCHEMA),
    }],
    enums: &[
        EnumSpec {
            name: "QuotaSource",
            variants: &[
                "agy-cli",
                "claude-agent-sdk",
                "codex-app-server",
                "grok-acp",
                "muse",
                "oauth",
            ],
        },
        EnumSpec {
            name: "QuotaStatus",
            variants: &["ok", "needs_login", "not_eligible", "unavailable", "error"],
        },
        EnumSpec {
            name: "QuotaDetail",
            variants: &[
                "cli_missing",
                "cli_outdated",
                "polling_off",
                "checking",
                "probe_failed",
                "invalid_output",
            ],
        },
        EnumSpec {
            name: "QuotaWindowKind",
            variants: &["5h", "daily", "weekly", "monthly"],
        },
        EnumSpec {
            name: "UnifiedQuotaWindowKind",
            variants: &[
                "five_hour",
                "weekly",
                "monthly",
                "credits",
                "model_family",
                "custom",
            ],
        },
        EnumSpec {
            name: "AntigravityModelFamilyId",
            variants: &["gemini", "claude_gpt", "other"],
        },
        EnumSpec {
            name: "AccountQuotaMode",
            variants: &["probe", "passive", "unsupported"],
        },
        EnumSpec {
            name: "ClaudeExtraUsageStatus",
            variants: &["enabled", "disabled", "exhausted"],
        },
        EnumSpec {
            name: "QuotaWindowScope",
            variants: &["model"],
        },
        EnumSpec {
            name: "PassiveKeyLimitDimension",
            variants: &["requests", "tokens", "input-tokens", "output-tokens"],
        },
        EnumSpec {
            name: "PassiveKeyLimitWindow",
            variants: &["minute", "day", "month"],
        },
    ],
    objects: &[
        ObjectSpec {
            name: "QuotaBucket",
            additional_properties: false,
            fields: &[
                FieldSpec {
                    name: "id",
                    ty: TypeRef::String,
                    required: true,
                },
                FieldSpec {
                    name: "window",
                    ty: TypeRef::Named("QuotaWindowKind"),
                    required: true,
                },
                FieldSpec {
                    name: "remainingFraction",
                    ty: TypeRef::Number,
                    required: true,
                },
                FieldSpec {
                    name: "resetAt",
                    ty: TypeRef::Number,
                    required: false,
                },
            ],
        },
        ObjectSpec {
            name: "QuotaGroup",
            additional_properties: false,
            fields: &[
                FieldSpec {
                    name: "id",
                    ty: TypeRef::String,
                    required: true,
                },
                FieldSpec {
                    name: "name",
                    ty: TypeRef::String,
                    required: true,
                },
                FieldSpec {
                    name: "buckets",
                    ty: TypeRef::Array(&QUOTA_BUCKET_TYPE),
                    required: true,
                },
            ],
        },
        ObjectSpec {
            name: "UnifiedAccountQuota",
            additional_properties: false,
            fields: &[
                FieldSpec {
                    name: "provider",
                    ty: TypeRef::String,
                    required: true,
                },
                FieldSpec {
                    name: "accountId",
                    ty: TypeRef::String,
                    required: true,
                },
                FieldSpec {
                    name: "accountLabel",
                    ty: TypeRef::String,
                    required: false,
                },
                FieldSpec {
                    name: "planLabel",
                    ty: TypeRef::String,
                    required: false,
                },
                FieldSpec {
                    name: "source",
                    ty: TypeRef::Named("QuotaSource"),
                    required: true,
                },
                FieldSpec {
                    name: "status",
                    ty: TypeRef::Named("QuotaStatus"),
                    required: true,
                },
                FieldSpec {
                    name: "detail",
                    ty: TypeRef::Named("QuotaDetail"),
                    required: false,
                },
                FieldSpec {
                    name: "groups",
                    ty: TypeRef::Array(&QUOTA_GROUP_TYPE),
                    required: true,
                },
                FieldSpec {
                    name: "updatedAt",
                    ty: TypeRef::NullableNumber,
                    required: true,
                },
                FieldSpec {
                    name: "checkedAt",
                    ty: TypeRef::NullableNumber,
                    required: true,
                },
                FieldSpec {
                    name: "stale",
                    ty: TypeRef::Bool,
                    required: true,
                },
            ],
        },
        ObjectSpec {
            name: "CodexCredits",
            additional_properties: false,
            fields: &[
                FieldSpec {
                    name: "hasCredits",
                    ty: TypeRef::Bool,
                    required: false,
                },
                FieldSpec {
                    name: "unlimited",
                    ty: TypeRef::Bool,
                    required: false,
                },
                FieldSpec {
                    name: "overageLimitReached",
                    ty: TypeRef::Bool,
                    required: false,
                },
                FieldSpec {
                    name: "balance",
                    ty: TypeRef::String,
                    required: false,
                },
                FieldSpec {
                    name: "approxLocalMessages",
                    ty: TypeRef::NumberPair,
                    required: false,
                },
                FieldSpec {
                    name: "approxCloudMessages",
                    ty: TypeRef::NumberPair,
                    required: false,
                },
            ],
        },
        ObjectSpec {
            name: "QuotaCreditPair",
            additional_properties: false,
            fields: &[
                FieldSpec {
                    name: "used",
                    ty: TypeRef::Number,
                    required: true,
                },
                FieldSpec {
                    name: "limit",
                    ty: TypeRef::Number,
                    required: true,
                },
            ],
        },
        ObjectSpec {
            name: "UnifiedQuotaCreditsUsd",
            additional_properties: false,
            fields: &[
                FieldSpec {
                    name: "used",
                    ty: TypeRef::Number,
                    required: true,
                },
                FieldSpec {
                    name: "limit",
                    ty: TypeRef::Number,
                    required: true,
                },
                FieldSpec {
                    name: "remaining",
                    ty: TypeRef::Number,
                    required: true,
                },
                FieldSpec {
                    name: "percent",
                    ty: TypeRef::Number,
                    required: true,
                },
                FieldSpec {
                    name: "expiresAt",
                    ty: TypeRef::Number,
                    required: false,
                },
                FieldSpec {
                    name: "unlimited",
                    ty: TypeRef::Bool,
                    required: false,
                },
            ],
        },
        ObjectSpec {
            name: "UnifiedQuotaWindow",
            additional_properties: false,
            fields: &[
                FieldSpec {
                    name: "id",
                    ty: TypeRef::String,
                    required: true,
                },
                FieldSpec {
                    name: "kind",
                    ty: TypeRef::Named("UnifiedQuotaWindowKind"),
                    required: true,
                },
                FieldSpec {
                    name: "label",
                    ty: TypeRef::String,
                    required: true,
                },
                FieldSpec {
                    name: "displayLabel",
                    ty: TypeRef::String,
                    required: false,
                },
                FieldSpec {
                    name: "usedPercent",
                    ty: TypeRef::Number,
                    required: false,
                },
                FieldSpec {
                    name: "remainingPercent",
                    ty: TypeRef::Number,
                    required: false,
                },
                FieldSpec {
                    name: "resetAt",
                    ty: TypeRef::Number,
                    required: false,
                },
                FieldSpec {
                    name: "scope",
                    ty: TypeRef::Named("QuotaWindowScope"),
                    required: false,
                },
                FieldSpec {
                    name: "modelId",
                    ty: TypeRef::String,
                    required: false,
                },
                FieldSpec {
                    name: "weeklyAllowancePercent",
                    ty: TypeRef::Number,
                    required: false,
                },
                FieldSpec {
                    name: "notInEffect",
                    ty: TypeRef::Bool,
                    required: false,
                },
                FieldSpec {
                    name: "unknownBudget",
                    ty: TypeRef::Bool,
                    required: false,
                },
                FieldSpec {
                    name: "rejected",
                    ty: TypeRef::Bool,
                    required: false,
                },
                FieldSpec {
                    name: "group",
                    ty: TypeRef::Named("AntigravityModelFamilyId"),
                    required: false,
                },
                FieldSpec {
                    name: "creditPair",
                    ty: TypeRef::Named("QuotaCreditPair"),
                    required: false,
                },
            ],
        },
        ObjectSpec {
            name: "UnifiedAntigravityGroup",
            additional_properties: false,
            fields: &[
                FieldSpec {
                    name: "id",
                    ty: TypeRef::Named("AntigravityModelFamilyId"),
                    required: true,
                },
                FieldSpec {
                    name: "label",
                    ty: TypeRef::String,
                    required: true,
                },
                FieldSpec {
                    name: "windows",
                    ty: TypeRef::Array(&UNIFIED_QUOTA_WINDOW_TYPE),
                    required: true,
                },
            ],
        },
        ObjectSpec {
            name: "UnifiedPassiveKeyWindow",
            additional_properties: false,
            fields: &[
                FieldSpec {
                    name: "dimension",
                    ty: TypeRef::Named("PassiveKeyLimitDimension"),
                    required: true,
                },
                FieldSpec {
                    name: "window",
                    ty: TypeRef::Named("PassiveKeyLimitWindow"),
                    required: false,
                },
                FieldSpec {
                    name: "observedAt",
                    ty: TypeRef::Number,
                    required: true,
                },
                FieldSpec {
                    name: "limit",
                    ty: TypeRef::Number,
                    required: false,
                },
                FieldSpec {
                    name: "remaining",
                    ty: TypeRef::Number,
                    required: false,
                },
                FieldSpec {
                    name: "resetAt",
                    ty: TypeRef::Number,
                    required: false,
                },
                FieldSpec {
                    name: "stale",
                    ty: TypeRef::Bool,
                    required: true,
                },
            ],
        },
        ObjectSpec {
            name: "UnifiedPassiveKeyLimit",
            additional_properties: false,
            fields: &[
                FieldSpec {
                    name: "provider",
                    ty: TypeRef::String,
                    required: true,
                },
                FieldSpec {
                    name: "keyId",
                    ty: TypeRef::String,
                    required: true,
                },
                FieldSpec {
                    name: "model",
                    ty: TypeRef::String,
                    required: true,
                },
                FieldSpec {
                    name: "windows",
                    ty: TypeRef::Array(&UNIFIED_PASSIVE_KEY_WINDOW_TYPE),
                    required: true,
                },
            ],
        },
        ObjectSpec {
            name: "UnifiedProjectionAccountQuota",
            additional_properties: true,
            fields: &[
                FieldSpec {
                    name: "accountId",
                    ty: TypeRef::String,
                    required: true,
                },
                FieldSpec {
                    name: "label",
                    ty: TypeRef::String,
                    required: true,
                },
                FieldSpec {
                    name: "plan",
                    ty: TypeRef::String,
                    required: false,
                },
                FieldSpec {
                    name: "active",
                    ty: TypeRef::Bool,
                    required: true,
                },
                FieldSpec {
                    name: "paused",
                    ty: TypeRef::Bool,
                    required: true,
                },
                FieldSpec {
                    name: "needsReauth",
                    ty: TypeRef::Bool,
                    required: true,
                },
                FieldSpec {
                    name: "quotaMode",
                    ty: TypeRef::Named("AccountQuotaMode"),
                    required: true,
                },
                FieldSpec {
                    name: "quotaUnavailable",
                    ty: TypeRef::Bool,
                    required: false,
                },
                FieldSpec {
                    name: "quotaFailure",
                    ty: TypeRef::String,
                    required: false,
                },
                FieldSpec {
                    name: "quotaUnknownReason",
                    ty: TypeRef::String,
                    required: false,
                },
                FieldSpec {
                    name: "quotaReadAt",
                    ty: TypeRef::Number,
                    required: false,
                },
                FieldSpec {
                    name: "updatedAt",
                    ty: TypeRef::Number,
                    required: false,
                },
                FieldSpec {
                    name: "windows",
                    ty: TypeRef::Array(&UNIFIED_QUOTA_WINDOW_TYPE),
                    required: true,
                },
            ],
        },
        ObjectSpec {
            name: "UnifiedProviderQuota",
            additional_properties: true,
            fields: &[
                FieldSpec {
                    name: "provider",
                    ty: TypeRef::String,
                    required: true,
                },
                FieldSpec {
                    name: "label",
                    ty: TypeRef::String,
                    required: true,
                },
                FieldSpec {
                    name: "adapter",
                    ty: TypeRef::String,
                    required: true,
                },
                FieldSpec {
                    name: "authMode",
                    ty: TypeRef::String,
                    required: false,
                },
                FieldSpec {
                    name: "source",
                    ty: TypeRef::String,
                    required: false,
                },
                FieldSpec {
                    name: "observed",
                    ty: TypeRef::Bool,
                    required: true,
                },
                FieldSpec {
                    name: "updatedAt",
                    ty: TypeRef::Number,
                    required: false,
                },
                FieldSpec {
                    name: "windows",
                    ty: TypeRef::Array(&UNIFIED_QUOTA_WINDOW_TYPE),
                    required: true,
                },
                FieldSpec {
                    name: "accounts",
                    ty: TypeRef::Array(&UNIFIED_PROJECTION_ACCOUNT_TYPE),
                    required: true,
                },
                FieldSpec {
                    name: "passiveKeyLimits",
                    ty: TypeRef::Array(&UNIFIED_PASSIVE_KEY_LIMIT_TYPE),
                    required: true,
                },
                FieldSpec {
                    name: "creditsUsd",
                    ty: TypeRef::Named("UnifiedQuotaCreditsUsd"),
                    required: false,
                },
                FieldSpec {
                    name: "claudeExtraUsage",
                    ty: TypeRef::Named("ClaudeExtraUsageStatus"),
                    required: false,
                },
            ],
        },
        ObjectSpec {
            name: "UnifiedQuotaSnapshot",
            additional_properties: true,
            fields: &[
                FieldSpec {
                    name: "schema",
                    ty: TypeRef::String,
                    required: true,
                },
                FieldSpec {
                    name: "generatedAt",
                    ty: TypeRef::Number,
                    required: true,
                },
                FieldSpec {
                    name: "providers",
                    ty: TypeRef::Array(&UNIFIED_PROVIDER_QUOTA_TYPE),
                    required: true,
                },
                FieldSpec {
                    name: "passiveKeyLimits",
                    ty: TypeRef::Array(&UNIFIED_PASSIVE_KEY_LIMIT_TYPE),
                    required: true,
                },
            ],
        },
    ],
};
