use crate::spec::{EnumSpec, ModuleSpec};

pub const MANAGEMENT_MODULE: ModuleSpec = ModuleSpec {
    name: "management",
    title: "OpenCodex Management Configuration Contracts",
    imports: &[],
    constants: &[],
    enums: &[
        EnumSpec {
            name: "ComboStrategy",
            variants: &[
                "failover",
                "round-robin",
                "random",
                "least-used",
                "reset-window",
                "jev",
            ],
        },
        EnumSpec {
            name: "ComboEffort",
            variants: &["low", "medium", "high", "xhigh", "max", "ultra"],
        },
    ],
    objects: &[],
};
