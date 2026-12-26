/**
 * One-time default moves already applied to a config. A new config starts at the current versions,
 * and an existing one records them on its first start, whether or not it stores a value that moves:
 * otherwise the first old model a user picks after the upgrade would look like an old default.
 */
export const PROVIDER_DEFAULT_MODELS_VERSION = 1;
export const HELPER_MODEL_DEFAULTS_VERSION = 1;
