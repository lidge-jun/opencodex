//! Phase 14g media, video handles, audio/dictation, realtime live voice bindings,
//! search/memories/context-history relay guards, and multi-turn sidecar loops
//! (`P14-45`, `P14-46`, `P14-47`, `P14-48`, `P14-49`, `P14-58`, `P14-61`).

pub mod aes_gcm;
pub mod audio;
pub mod audio_dictation;
pub mod context_owner;
pub mod context_toml;
pub mod images_artifacts;
pub mod live;
pub mod search_history;
pub mod sidecar_media;
pub mod sidecar_search;
pub mod sidecar_vision;
pub mod ssrf;
pub mod video_handle;
pub mod videos;
