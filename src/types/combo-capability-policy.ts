/** How a combo turns its members' capabilities into one catalog row (`capabilityPolicy`). */
export type OcxComboCapabilityPolicy = "intersection" | "union";

/** How a `union` combo derives its advertised catalog context window (`contextWindowPolicy`). */
export type OcxComboContextWindowPolicy = "min" | "max";

/** What a `union` combo does when no enabled member can serve the request (`onUnservable`). */
export type OcxComboOnUnservable = "degrade" | "reject";
