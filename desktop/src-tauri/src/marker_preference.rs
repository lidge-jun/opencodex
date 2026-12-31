//! An on/off choice of this installation, kept as a marker file in the desktop configuration directory.

use std::{
    fs, io,
    path::PathBuf,
    sync::atomic::{AtomicBool, Ordering},
};

pub struct MarkerPreference {
    marker: Option<PathBuf>,
    enabled: AtomicBool,
}

impl MarkerPreference {
    pub fn load(directory: Option<PathBuf>, name: &str) -> Self {
        let marker = directory.map(|dir| dir.join(name));
        let enabled = marker.as_ref().is_some_and(|path| path.is_file());
        Self {
            marker,
            enabled: AtomicBool::new(enabled),
        }
    }

    pub fn enabled(&self) -> bool {
        self.enabled.load(Ordering::Acquire)
    }

    pub fn set(&self, enabled: bool) -> io::Result<()> {
        let marker = self.marker.as_ref().ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::NotFound,
                "desktop configuration directory unavailable",
            )
        })?;
        if enabled {
            if let Some(directory) = marker.parent() {
                fs::create_dir_all(directory)?;
            }
            match fs::File::create_new(marker) {
                Ok(_) => {}
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists && marker.is_file() => {}
                Err(error) => return Err(error),
            }
        } else if let Err(error) = fs::remove_file(marker) {
            if error.kind() != io::ErrorKind::NotFound {
                return Err(error);
            }
        }
        self.enabled.store(enabled, Ordering::Release);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preference_survives_reloads_and_restores_the_default_when_disabled() {
        let directory = std::env::temp_dir().join(format!("ocx-marker-{}", uuid::Uuid::new_v4()));
        let load = || MarkerPreference::load(Some(directory.clone()), "choice");
        let preference = load();
        assert!(!preference.enabled());
        preference.set(true).unwrap();
        assert!(load().enabled());
        preference.set(false).unwrap();
        assert!(!load().enabled());
        fs::remove_dir(directory).unwrap();
    }

    #[test]
    fn failed_save_keeps_the_current_preference() {
        let preference = MarkerPreference::load(None, "choice");
        assert!(preference.set(true).is_err());
        assert!(!preference.enabled());
    }
}
