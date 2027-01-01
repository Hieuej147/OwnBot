use std::{
    fs::{self, OpenOptions},
    io::{self, Write},
    path::{Path, PathBuf},
    sync::Mutex,
};

use serde::{Deserialize, Serialize};
use tauri_plugin_global_shortcut::Shortcut;

use crate::origin;

pub(crate) const REPOSITORY: &str = "Hieuej147/ownbot";
const DEFAULT_SHORTCUT: &str = "Ctrl+Alt+Space";

#[derive(Clone, Copy, Deserialize, Serialize)]
pub(crate) struct Bounds {
    pub width: u32,
    pub height: u32,
    pub position: Option<(i32, i32)>,
}

impl Default for Bounds {
    fn default() -> Self {
        Self {
            width: 1100,
            height: 760,
            position: None,
        }
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct Config {
    pub server_origin: Option<String>,
    pub bounds: Bounds,
    pub shortcut: String,
    pub update_checks: bool,
    pub autostart: bool,
    /// The person allowed bots to use this computer and has not turned it off since.
    pub share_computer: bool,
    pub read_app_controls: bool,
    /// Informational notifications (bot replies, finished routines, updates). Activity on this computer always shows.
    pub show_notifications: bool,
    pub screen_restore_token: Option<String>,
    /// The connector name, such as `DP-1`, of the monitor the person last let bots use.
    pub screen_monitor: Option<String>,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            server_origin: None,
            bounds: Bounds::default(),
            shortcut: DEFAULT_SHORTCUT.into(),
            update_checks: true,
            autostart: false,
            share_computer: false,
            read_app_controls: false,
            show_notifications: true,
            screen_restore_token: None,
            screen_monitor: None,
        }
    }
}

impl Config {
    fn validated(mut self) -> Self {
        self.server_origin = self
            .server_origin
            .as_deref()
            .and_then(origin::normalize)
            .map(|url| url.origin().ascii_serialization());
        if !(320..=16384).contains(&self.bounds.width)
            || !(240..=16384).contains(&self.bounds.height)
        {
            self.bounds = Bounds::default();
        }
        self.bounds.position = self
            .bounds
            .position
            .filter(|(x, y)| (-32768..=32768).contains(x) && (-32768..=32768).contains(y));
        if self.shortcut.parse::<Shortcut>().is_err() {
            self.shortcut = DEFAULT_SHORTCUT.into();
        }
        self
    }
}

pub(crate) struct ConfigFile {
    path: PathBuf,
    value: Mutex<Config>,
}

impl ConfigFile {
    pub fn load(path: PathBuf) -> Self {
        let config: Config = fs::read(&path)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        Self {
            path,
            value: Mutex::new(config.validated()),
        }
    }

    pub fn get(&self) -> Config {
        self.value.lock().unwrap().clone()
    }

    pub fn change(&self, change: impl FnOnce(&mut Config)) -> io::Result<()> {
        let mut current = self.value.lock().unwrap();
        let mut next = current.clone();
        change(&mut next);
        next = next.validated();
        write(&self.path, &next)?;
        *current = next;
        Ok(())
    }
}

fn write(path: &Path, config: &Config) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let temporary = path.with_extension(format!("{:016x}.tmp", rand::random::<u64>()));
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&temporary)?;
    let result = (|| {
        serde_json::to_writer_pretty(&mut file, config)?;
        file.write_all(b"\n")?;
        file.sync_all()?;
        fs::rename(&temporary, path)
    })();
    if result.is_err() {
        let _ = fs::remove_file(temporary);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loads_defaults_validates_fields_and_replaces_the_config() {
        let dir =
            std::env::temp_dir().join(format!("ownbot-config-test-{:016x}", rand::random::<u64>()));
        fs::create_dir(&dir).unwrap();
        let path = dir.join("config.json");
        assert!(ConfigFile::load(path.clone()).get().server_origin.is_none());
        fs::write(&path, b"{").unwrap();
        assert_eq!(
            ConfigFile::load(path.clone()).get().shortcut,
            DEFAULT_SHORTCUT
        );
        fs::write(&path, br#"{"serverOrigin":"http://example.test","shortcut":"broken","bounds":{"width":0,"height":10},"updateChecks":false}"#).unwrap();
        let config = ConfigFile::load(path.clone());
        assert!(config.get().server_origin.is_none());
        assert_eq!(config.get().bounds.width, Bounds::default().width);
        assert_eq!(config.get().shortcut, DEFAULT_SHORTCUT);
        assert!(!config.get().update_checks);
        assert!(!config.get().read_app_controls);
        // A config saved before the notification setting existed keeps notifications on.
        assert!(config.get().show_notifications);
        config
            .change(|value| {
                value.server_origin = Some("https://EXAMPLE.test:443/".into());
                value.read_app_controls = true;
                value.show_notifications = false;
            })
            .unwrap();
        let restored = ConfigFile::load(path).get();
        assert_eq!(
            restored.server_origin.as_deref(),
            Some("https://example.test")
        );
        assert!(restored.read_app_controls);
        assert!(!restored.show_notifications);
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
        fs::remove_dir_all(dir).unwrap();
    }
}
