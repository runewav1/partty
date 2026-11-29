use crate::prefs::{ConfigToml, Prefs, parse_config};
use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{RecvTimeoutError, sync_channel};
use std::time::Duration;

const SAVE_QUIET_PERIOD: Duration = Duration::from_millis(200);

#[derive(Debug)]
pub enum ConfigRead {
    Unchanged,
    Missing,
    Loaded(Box<ConfigToml>),
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct ConfigDiagnostic {
    pub path: PathBuf,
    pub message: String,
}

#[derive(Default)]
pub struct ConfigFile {
    last_source: Option<String>,
    base: ConfigToml,
    overrides: crate::runtime_actions::Overrides,
}

impl ConfigFile {
    fn effective_prefs(&self) -> Prefs {
        let selected = self.overrides.apply(self.base.clone());
        // Runtime theme selection determines the overlay; runtime values
        // still take precedence over the selected theme's preferences.
        match crate::theme::app_theme_override(&selected) {
            Some(themed) => self.overrides.apply(themed).into(),
            None => selected.into(),
        }
    }

    pub fn set_base(&mut self, config: ConfigToml) -> Prefs {
        self.base = config;
        self.effective_prefs()
    }

    pub fn set_override(&mut self, preference: crate::runtime_actions::Preference) -> Prefs {
        self.overrides.set(preference);
        self.effective_prefs()
    }

    pub fn update_theme_override(&mut self, active: &str, variant: &str) -> Option<Prefs> {
        if !self.overrides.has_theme_selection() {
            return None;
        }
        Some(self.set_override(crate::runtime_actions::Preference::theme(
            active.to_owned(),
            variant.to_owned(),
        )))
    }

    /// Bypass the watcher cache and only replace the session state on a valid read.
    pub fn apply_from_disk(&mut self, path: &Path) -> Result<Prefs, ConfigDiagnostic> {
        let mut next = Self::default();
        let prefs = match next.reload(path)? {
            ConfigRead::Loaded(prefs) => next.set_base(*prefs),
            _ => next.effective_prefs(),
        };
        *self = next;
        Ok(prefs)
    }

    pub fn reload(&mut self, path: &Path) -> Result<ConfigRead, ConfigDiagnostic> {
        let diagnostic = |message| ConfigDiagnostic {
            path: path.to_owned(),
            message,
        };
        let source = match std::fs::read_to_string(path) {
            Ok(source) => source,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                self.last_source = None;
                return Ok(ConfigRead::Missing);
            }
            Err(error) => {
                self.last_source = None;
                return Err(diagnostic(error.to_string()));
            }
        };
        if self.last_source.as_ref() == Some(&source) {
            return Ok(ConfigRead::Unchanged);
        }
        // Remember rejected contents too, so repeated events don't reparse the
        // same invalid save or report its error more than once.
        let result = parse_config(&source)
            .map(|prefs| ConfigRead::Loaded(Box::new(prefs)))
            .map_err(|error| diagnostic(error.to_string()));
        self.last_source = Some(source);
        result
    }
}

fn affects_config(event: &Event, path: &Path) -> bool {
    event.need_rescan()
        || (!matches!(event.kind, EventKind::Access(_))
            && event
                .paths
                .iter()
                .any(|changed| changed.as_os_str().eq_ignore_ascii_case(path.as_os_str())))
}

/// Watch the parent so an editor can replace the file with a rename. The
/// worker blocks until an event arrives; the timeout runs only during a save.
pub fn watch(
    path: PathBuf,
    on_save: impl Fn() + Send + 'static,
) -> notify::Result<RecommendedWatcher> {
    let directory = path.parent().expect("config file has a parent").to_owned();
    let (signal, events) = sync_channel(1);
    let mut watcher =
        notify::recommended_watcher(move |event: notify::Result<Event>| match event {
            Ok(event) if affects_config(&event, &path) => {
                let _ = signal.try_send(());
            }
            Ok(_) => {}
            Err(error) => eprintln!("ParTTY config watcher: {error}"),
        })?;
    watcher.watch(&directory, RecursiveMode::NonRecursive)?;
    std::thread::Builder::new()
        .name("partty-config-reload".into())
        .spawn(move || {
            while events.recv().is_ok() {
                loop {
                    match events.recv_timeout(SAVE_QUIET_PERIOD) {
                        Ok(()) => {}
                        Err(RecvTimeoutError::Timeout) => break,
                        Err(RecvTimeoutError::Disconnected) => return,
                    }
                }
                on_save();
            }
        })
        .map_err(notify::Error::io)?;
    Ok(watcher)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn explicit_apply_clears_overrides_only_after_a_valid_read() {
        use crate::runtime_actions::{Action, parse};

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.toml");
        let mut config = ConfigFile::default();
        let Action::Set(effect) = parse("effect 'off'").unwrap() else {
            panic!("expected an effect override");
        };
        config.set_override(effect);
        assert!(config.update_theme_override("partty", "default").is_none());
        let Action::Set(theme) = parse("theme.active 'partty'").unwrap() else {
            panic!("expected a theme override");
        };
        config.set_override(theme);
        let themed = config.update_theme_override("partty", "warm").unwrap();
        assert_eq!(themed.ui_theme_variant, "warm");
        assert_eq!(themed.window_effect_mode, "off");
        fs::write(
            &path,
            "[window]\neffect = \"acrylic\"\nalways_on_top = true\n",
        )
        .unwrap();
        let ConfigRead::Loaded(base) = config.reload(&path).unwrap() else {
            panic!("expected loaded config");
        };
        config.set_base(*base);
        assert_eq!(config.effective_prefs().window_effect_mode, "off");
        assert!(config.effective_prefs().always_on_top);

        fs::write(&path, "[window]\nalways_on_top = \"true\"\n").unwrap();
        assert!(config.apply_from_disk(&path).is_err());
        assert_eq!(config.effective_prefs().window_effect_mode, "off");

        let source = "[window]\neffect = \"acrylic\"\n";
        fs::write(&path, source).unwrap();
        assert_eq!(
            config.apply_from_disk(&path).unwrap().window_effect_mode,
            "acrylic"
        );
        assert!(!config.effective_prefs().always_on_top);
        assert!(config.update_theme_override("partty", "warm").is_none());
        assert_eq!(fs::read_to_string(&path).unwrap(), source);
    }

    #[test]
    fn reloads_replaced_config_and_keeps_last_good_prefs_on_type_error() {
        let dir = std::env::temp_dir().join(format!(
            "partty-config-reload-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir(&dir).unwrap();
        let path = dir.join("config.toml");
        let mut config = ConfigFile::default();
        assert!(matches!(config.reload(&path), Ok(ConfigRead::Missing)));

        let (tx, rx) = std::sync::mpsc::channel();
        let watcher = watch(path.clone(), move || {
            let _ = tx.send(());
        })
        .unwrap();
        let saved = "[window]\nalways_on_top = true\n";
        fs::write(&path, saved).unwrap();
        rx.recv_timeout(Duration::from_secs(5)).unwrap();
        let ConfigRead::Loaded(active) = config.reload(&path).unwrap() else {
            panic!("expected loaded config");
        };
        assert!(active.window.always_on_top);

        let staged = dir.join("editor.tmp");
        fs::write(&staged, "[window]\nalways_on_top = \"false\"\n").unwrap();
        fs::rename(&staged, &path).unwrap();
        rx.recv_timeout(Duration::from_secs(5)).unwrap();
        let error = config.reload(&path).unwrap_err().message;
        assert!(error.contains("boolean"), "{error}");
        assert!(error.contains("line 2"), "{error}");
        assert!(matches!(config.reload(&path), Ok(ConfigRead::Unchanged)));

        fs::write(&path, "[window]\nalways_on_top = false\n").unwrap();
        rx.recv_timeout(Duration::from_secs(5)).unwrap();
        assert!(
            matches!(config.reload(&path), Ok(ConfigRead::Loaded(config)) if !config.window.always_on_top)
        );
        assert!(matches!(config.reload(&path), Ok(ConfigRead::Unchanged)));
        drop(watcher);
        fs::remove_dir_all(dir).unwrap();
    }
}
