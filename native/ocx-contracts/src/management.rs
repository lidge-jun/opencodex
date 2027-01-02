use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ComboStrategy {
    Failover,
    RoundRobin,
    Random,
    LeastUsed,
    ResetWindow,
    Jev,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ComboEffort {
    Low,
    Medium,
    High,
    Xhigh,
    Max,
    Ultra,
}
