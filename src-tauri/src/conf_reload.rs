use crate::prefs::{Prefs, parse_prefs};
use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{RecvTimeoutError, sync_channel};
use std::time::Duration;

const SAVE_QUIET_PERIOD: Duration = Duration::from_millis(200);

#[derive(Debug)]
pub enum ConfigRead {
    Unchanged,
    Missing,
    Loaded(Box<Prefs>),
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct ConfigDiagnostic {
    pub path: PathBuf,
    pub message: String,
}

#[derive(Default)]
pub struct ConfigFile {
    last_source: Option<String>,
}

impl ConfigFile {
    pub fn record_save(&mut self, source: String) {
        self.last_source = Some(source);
    }

    pub fn reload(&mut self, path: &Path) -> Result<ConfigRead, ConfigDiagnostic> {
        let diagnostic = |message: String| {
            eprintln!("{}", message.trim_end());
            ConfigDiagnostic {
                path: path.to_owned(),
                message,
            }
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
        let result = parse_prefs(&source)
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
        assert!(active.always_on_top);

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
            matches!(config.reload(&path), Ok(ConfigRead::Loaded(prefs)) if !prefs.always_on_top)
        );
        assert!(matches!(config.reload(&path), Ok(ConfigRead::Unchanged)));
        drop(watcher);
        fs::remove_dir_all(dir).unwrap();
    }
}
