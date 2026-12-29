/** OCX-11 fallback policy (`fallback` in config.json). */

/** A fallback kind this policy governs. Intra-pool account or key rotation is not one of them. */
export type OcxFallbackKind = "model" | "provider";

export interface OcxFallbackSwitches {
  /** false refuses a hop to another model of the same provider. */
  model?: boolean;
  /** false refuses a hop to another provider. */
  provider?: boolean;
}

export interface OcxFallbackDeviceConfig extends OcxFallbackSwitches {
  /**
   * Permission only: true tells GOAT it may move this device's work to the device's own providers
   * while the Home is unreachable.
   */
  localFallback?: boolean;
}

export interface OcxFallbackConfig extends OcxFallbackSwitches {
  /** Keyed by the provider a hop leaves: the resolved provider of the target that just failed or is known unavailable. */
  providers?: Record<string, OcxFallbackSwitches>;
  /** Keyed by an exact public selector: combo/<id>, policy/<id>, provider/model or an alias. */
  routes?: Record<string, OcxFallbackSwitches>;
  /** Keyed by a Remote Link id (lnk_…) or a Hub-client data key id. Read on the Home. */
  devices?: Record<string, OcxFallbackDeviceConfig>;
}
