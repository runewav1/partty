use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use tauri::AppHandle;
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KeybindsFile {
    #[serde(default = "default_version")]
    pub version: u32,
    #[serde(default)]
    pub unbind: Vec<String>,
    #[serde(default)]
    pub bind: HashMap<String, String>,
}

const fn default_version() -> u32 {
    1
}

fn default_binds_map() -> HashMap<String, String> {
    DEFAULTS
        .iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect()
}

const DEFAULTS: &[(&str, &str)] = &[
    ("pane_split_down", "Alt+H"),
    ("pane_split_right", "Alt+V"),
    ("pane_toggle_split_orientation", "Alt+-"),
    ("profile_split_down", "Alt+Shift+H"),
    ("profile_split_right", "Alt+Shift+V"),
    ("pane_close", "Ctrl+Shift+W"),
    ("pane_float_toggle", "Ctrl+Shift+O"),
    ("pane_float_new", "Alt+O"),
    ("profile_float_new", "Alt+Shift+O"),
    ("pane_float_follow", "Alt+F"),
    ("pane_focus_left", "Alt+ArrowLeft"),
    ("pane_focus_right", "Alt+ArrowRight"),
    ("pane_focus_up", "Alt+ArrowUp"),
    ("pane_focus_down", "Alt+ArrowDown"),
    ("pane_swap_left", "Ctrl+Shift+ArrowLeft"),
    ("pane_swap_right", "Ctrl+Shift+ArrowRight"),
    ("pane_swap_up", "Ctrl+Shift+ArrowUp"),
    ("pane_swap_down", "Ctrl+Shift+ArrowDown"),
    ("pane_move_to_tab", "Ctrl+Shift+{n}"),
    ("tab_switch", "Alt+{n}"),
    ("window_toggle", "Alt+Shift+T"),
    ("window_move_next_monitor", "Alt+Shift+ArrowRight"),
    ("window_move_prev_monitor", "Alt+Shift+ArrowLeft"),
    ("window_maximize", "Alt+Shift+ArrowUp"),
    ("window_restore", "Alt+Shift+ArrowDown"),
    ("settings_open", "Ctrl+,"),
    ("palette_open", "Ctrl+Shift+P"),
    ("palette_chord", "Ctrl+Shift+P"),
    ("help_toggle", "Ctrl+Shift+/"),
    ("theme_family_cycle", "Alt+T"),
    ("terminal_find", "Ctrl+Shift+F"),
    ("notification_focus", "Ctrl+Shift+N"),
    ("notification_dismiss", "Ctrl+N"),
    ("notification_clear", "Ctrl+Alt+N"),
    ("terminal_newline", "Shift+Enter"),
    ("terminal_copy", "Ctrl+C"),
    ("terminal_paste", "Ctrl+V"),
    // Split wheel font zoom: Ctrl+wheel scales the hovered terminal while
    // Ctrl+Shift+wheel scales every visible terminal synchronously.
    ("terminal_zoom_in", "Ctrl+WheelUp"),
    ("terminal_zoom_out", "Ctrl+WheelDown"),
    ("terminal_zoom_all_in", "Ctrl+Shift+WheelUp"),
    ("terminal_zoom_all_out", "Ctrl+Shift+WheelDown"),
];

pub fn keybinds_path() -> Option<std::path::PathBuf> {
    let dir = super::prefs::ensure_config_dir()?;
    Some(dir.join("keybinds.toml"))
}

pub fn load_keybinds() -> KeybindsFile {
    let Some(path) = keybinds_path() else {
        return KeybindsFile::default();
    };
    let Ok(s) = fs::read_to_string(&path) else {
        return KeybindsFile::default();
    };
    let mut kb: KeybindsFile = toml::from_str::<KeybindsFile>(&s).unwrap_or_default();
    merge_defaults(&mut kb);
    kb
}

/// Apply default bindings for any action the file omits, then drop unbound
/// actions. Pure (no fs) so the load/serde path is unit-testable.
fn merge_defaults(kb: &mut KeybindsFile) {
    for (action, binding) in default_binds_map() {
        kb.bind.entry(action).or_insert(binding);
    }
    for action in &kb.unbind {
        kb.bind.remove(action);
    }
}

pub fn save_keybinds(kb: &KeybindsFile) {
    let Some(path) = keybinds_path() else {
        return;
    };
    let defaults = default_binds_map();
    let mut overrides: HashMap<String, String> = HashMap::new();
    for (action, binding) in &kb.bind {
        if defaults.get(action) != Some(binding) {
            overrides.insert(action.clone(), binding.clone());
        }
    }
    let has_overrides = !overrides.is_empty() || !kb.unbind.is_empty();
    if !has_overrides {
        let _ = fs::remove_file(&path);
        return;
    }
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let delta = KeybindsFile {
        version: kb.version,
        unbind: kb.unbind.clone(),
        bind: overrides,
    };
    if let Ok(bytes) = toml::to_string_pretty(&delta) {
        let _ = fs::write(path, bytes);
    }
}

impl Default for KeybindsFile {
    fn default() -> Self {
        Self {
            version: 1,
            unbind: Vec::new(),
            bind: default_binds_map(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KeybindsSnapshot {
    pub bind: HashMap<String, String>,
}

impl From<&KeybindsFile> for KeybindsSnapshot {
    fn from(kb: &KeybindsFile) -> Self {
        let mut bind = kb.bind.clone();
        for action in &kb.unbind {
            bind.remove(action);
        }
        Self { bind }
    }
}

/// If `key` is a character that requires Shift on a US keyboard (uppercase
/// letters and symbols like > ? !), returns (true, base_key). Otherwise
/// returns (false, key).
fn resolve_shifted_char(key: &str) -> (bool, String) {
    if key.len() == 1 {
        let c = key.chars().next().unwrap();
        match c {
            '>' => return (true, ".".into()),
            '<' => return (true, ",".into()),
            '?' => return (true, "/".into()),
            ':' => return (true, ";".into()),
            '"' => return (true, "'".into()),
            '{' => return (true, "[".into()),
            '}' => return (true, "]".into()),
            '|' => return (true, "\\".into()),
            '~' => return (true, "`".into()),
            '!' => return (true, "1".into()),
            '@' => return (true, "2".into()),
            '#' => return (true, "3".into()),
            '$' => return (true, "4".into()),
            '%' => return (true, "5".into()),
            '^' => return (true, "6".into()),
            '&' => return (true, "7".into()),
            '*' => return (true, "8".into()),
            '(' => return (true, "9".into()),
            ')' => return (true, "0".into()),
            '_' => return (true, "-".into()),
            '+' => return (true, "=".into()),
            _ => {}
        }
    }
    (false, key.to_string())
}

/// Effective `window_toggle` binding: the keybinds-config binding, overridden
/// by the dev-only pref in dev builds (lets a dev instance coexist with a
/// running release binary holding the standard binding). Release builds always
/// use the keybinds binding.
#[cfg_attr(not(debug_assertions), allow(unused_variables))]
pub fn window_toggle_binding(prefs: &crate::prefs::Prefs) -> String {
    #[cfg(debug_assertions)]
    if let Some(binding) = &prefs.dev_window_toggle_override
        && !binding.trim().is_empty()
    {
        return binding.clone();
    }
    load_keybinds()
        .bind
        .get("window_toggle")
        .cloned()
        .unwrap_or_else(|| "Alt+Shift+T".to_string())
}

/// Parse a keybind string ("Ctrl+Shift+T") into a Tauri global-shortcut (Modifiers, Code).
/// Returns the default Alt+Shift+T if the binding is empty or unsupported.
pub fn parse_global_shortcut(binding: &str) -> (Modifiers, Code) {
    let trimmed = binding.trim();
    if trimmed.is_empty() {
        return (Modifiers::ALT | Modifiers::SHIFT, Code::KeyT);
    }

    let mut mods = Modifiers::empty();
    let lower = trimmed.to_lowercase();
    let mut rem: &str = &lower;
    let mut consumed = 0usize;

    loop {
        if let Some(r) = rem.strip_prefix("ctrl+") {
            mods |= Modifiers::CONTROL;
            consumed += 5;
            rem = r;
        } else if let Some(r) = rem.strip_prefix("alt+") {
            mods |= Modifiers::ALT;
            consumed += 4;
            rem = r;
        } else if let Some(r) = rem.strip_prefix("shift+") {
            mods |= Modifiers::SHIFT;
            consumed += 6;
            rem = r;
        } else if let Some(r) = rem.strip_prefix("meta+") {
            mods |= Modifiers::SUPER;
            consumed += 5;
            rem = r;
        } else {
            break;
        }
    }

    let key_original = trimmed[consumed..].trim();
    let key_lower = key_original.to_lowercase();

    let (shifted, base_key) = resolve_shifted_char(&key_lower);
    let lookup: &str = if shifted {
        mods |= Modifiers::SHIFT;
        &base_key
    } else {
        &key_lower
    };
    let code = match lookup {
        "a" => Code::KeyA,
        "b" => Code::KeyB,
        "c" => Code::KeyC,
        "d" => Code::KeyD,
        "e" => Code::KeyE,
        "f" => Code::KeyF,
        "g" => Code::KeyG,
        "h" => Code::KeyH,
        "i" => Code::KeyI,
        "j" => Code::KeyJ,
        "k" => Code::KeyK,
        "l" => Code::KeyL,
        "m" => Code::KeyM,
        "n" => Code::KeyN,
        "o" => Code::KeyO,
        "p" => Code::KeyP,
        "q" => Code::KeyQ,
        "r" => Code::KeyR,
        "s" => Code::KeyS,
        "t" => Code::KeyT,
        "u" => Code::KeyU,
        "v" => Code::KeyV,
        "w" => Code::KeyW,
        "x" => Code::KeyX,
        "y" => Code::KeyY,
        "z" => Code::KeyZ,
        "0" => Code::Digit0,
        "1" => Code::Digit1,
        "2" => Code::Digit2,
        "3" => Code::Digit3,
        "4" => Code::Digit4,
        "5" => Code::Digit5,
        "6" => Code::Digit6,
        "7" => Code::Digit7,
        "8" => Code::Digit8,
        "9" => Code::Digit9,
        "arrowleft" => Code::ArrowLeft,
        "arrowright" => Code::ArrowRight,
        "arrowup" => Code::ArrowUp,
        "arrowdown" => Code::ArrowDown,
        "enter" => Code::Enter,
        "space" => Code::Space,
        "tab" => Code::Tab,
        "backspace" => Code::Backspace,
        "delete" => Code::Delete,
        "escape" => Code::Escape,
        "f1" => Code::F1,
        "f2" => Code::F2,
        "f3" => Code::F3,
        "f4" => Code::F4,
        "f5" => Code::F5,
        "f6" => Code::F6,
        "f7" => Code::F7,
        "f8" => Code::F8,
        "f9" => Code::F9,
        "f10" => Code::F10,
        "f11" => Code::F11,
        "f12" => Code::F12,
        "," | "comma" => Code::Comma,
        "." | "period" => Code::Period,
        "/" | "slash" => Code::Slash,
        "\\" | "backslash" => Code::Backslash,
        "[" | "bracketleft" => Code::BracketLeft,
        "]" | "bracketright" => Code::BracketRight,
        "-" | "minus" => Code::Minus,
        "=" | "equal" => Code::Equal,
        ";" | "semicolon" => Code::Semicolon,
        "'" | "quote" => Code::Quote,
        "`" | "backquote" => Code::Backquote,
        _ => {
            eprintln!(
                "keybinds: unsupported key '{key_lower}' in global shortcut \"{trimmed}\", using Alt+Shift+T"
            );
            return (Modifiers::ALT | Modifiers::SHIFT, Code::KeyT);
        }
    };

    (mods, code)
}

// ---------------------------------------------------------------------------
// Tauri commands
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn get_keybinds() -> KeybindsSnapshot {
    let kb = load_keybinds();
    KeybindsSnapshot::from(&kb)
}

#[tauri::command]
pub fn set_keybind(app: AppHandle, action: String, binding: String) -> Result<(), String> {
    if action.is_empty() {
        return Err("action is required".into());
    }
    if !DEFAULTS.iter().any(|(a, _)| *a == action) {
        return Err(format!("unknown action: {action}"));
    }
    let binding = binding.trim().to_string();
    let mut kb = load_keybinds();
    if binding.is_empty() {
        kb.bind.remove(&action);
        kb.unbind.push(action.clone());
    } else {
        kb.unbind.retain(|a| a != &action);
        kb.bind.insert(action.clone(), binding.clone());
    }
    save_keybinds(&kb);

    if action == "window_toggle" && !binding.is_empty() {
        // Register the effective binding so a dev-only override (when set)
        // stays in force even if the keybinds file changes underneath it.
        use tauri::Manager;
        let prefs = app
            .state::<crate::AppState>()
            .persisted
            .lock()
            .prefs
            .clone();
        let effective = window_toggle_binding(&prefs);
        let (mods, code) = parse_global_shortcut(&effective);
        let sc = Shortcut::new(Some(mods), code);
        if let Err(e) = app.global_shortcut().register(sc) {
            eprintln!("[partty] global shortcut re-register failed for \"{effective}\": {e}");
        }
    }

    Ok(())
}

#[tauri::command]
pub fn reset_keybinds() -> Result<(), String> {
    if let Some(path) = keybinds_path() {
        let _ = fs::remove_file(&path);
    }
    Ok(())
}

#[cfg(test)]
mod keybinds_tests {
    use super::*;

    /// Parse the frontend `DEFAULT_BINDS` object literal straight from the
    /// shared TypeScript source so the native `DEFAULTS` table can never drift
    /// from it again. The snapshot from `get_keybinds` is authoritative on the
    /// frontend, so any action present only in TS silently disappears on load.
    fn frontend_default_binds() -> HashMap<String, String> {
        let src = include_str!("../../src/terminal/keybindCore.ts");
        let decl = src
            .find("export const DEFAULT_BINDS")
            .expect("DEFAULT_BINDS declaration present");
        let open = decl + src[decl..].find('{').expect("DEFAULT_BINDS opens") + 1;
        let close = open + src[open..].find("};").expect("DEFAULT_BINDS terminated");
        let mut map = HashMap::new();
        for line in src[open..close].lines() {
            let line = line.trim();
            if line.is_empty() || line.starts_with("//") {
                continue;
            }
            let (key, value) = line
                .split_once(':')
                .expect("DEFAULT_BINDS entries have an action and binding");
            let value = value.trim().trim_end_matches(',').trim();
            let value = value
                .strip_prefix('"')
                .and_then(|v| v.strip_suffix('"'))
                .expect("DEFAULT_BINDS entries are string literals");
            map.insert(key.trim().to_string(), value.to_string());
        }
        map
    }

    #[test]
    fn native_defaults_match_frontend_default_binds_exactly() {
        assert_eq!(
            default_binds_map(),
            frontend_default_binds(),
            "native DEFAULTS must stay in lockstep with frontend DEFAULT_BINDS"
        );
    }

    #[test]
    fn terminal_find_default_override_and_unbind_are_preserved() {
        assert_eq!(
            default_binds_map().get("terminal_find").map(String::as_str),
            Some("Ctrl+Shift+F")
        );

        // An explicit override still wins over the newly added native default.
        let mut overridden: KeybindsFile =
            toml::from_str("[bind]\nterminal_find = \"Ctrl+F\"\n").unwrap();
        merge_defaults(&mut overridden);
        assert_eq!(
            overridden.bind.get("terminal_find").map(String::as_str),
            Some("Ctrl+F")
        );

        // An explicit unbind still removes it from the merged file + snapshot.
        let mut unbound: KeybindsFile = toml::from_str("unbind = [\"terminal_find\"]\n").unwrap();
        merge_defaults(&mut unbound);
        assert!(!unbound.bind.contains_key("terminal_find"));
        assert!(
            !KeybindsSnapshot::from(&unbound)
                .bind
                .contains_key("terminal_find")
        );
    }

    #[test]
    fn split_orientation_default_override_and_unbind() {
        let action = "pane_toggle_split_orientation";
        for (source, expected) in [
            ("", Some("Alt+-")),
            (
                "[bind]\npane_toggle_split_orientation = \"Ctrl+R\"\n",
                Some("Ctrl+R"),
            ),
            ("unbind = [\"pane_toggle_split_orientation\"]\n", None),
        ] {
            let mut kb: KeybindsFile = toml::from_str(source).unwrap();
            merge_defaults(&mut kb);
            let snapshot = KeybindsSnapshot::from(&kb);
            assert_eq!(snapshot.bind.get(action).map(String::as_str), expected);
        }
    }

    #[test]
    fn defaults_include_split_wheel_zoom_bindings() {
        let defaults = default_binds_map();
        assert_eq!(
            defaults.get("terminal_zoom_in").map(String::as_str),
            Some("Ctrl+WheelUp")
        );
        assert_eq!(
            defaults.get("terminal_zoom_out").map(String::as_str),
            Some("Ctrl+WheelDown")
        );
        assert_eq!(
            defaults.get("terminal_zoom_all_in").map(String::as_str),
            Some("Ctrl+Shift+WheelUp")
        );
        assert_eq!(
            defaults.get("terminal_zoom_all_out").map(String::as_str),
            Some("Ctrl+Shift+WheelDown")
        );
    }

    #[test]
    fn default_file_contains_wheel_zoom_actions() {
        let kb = KeybindsFile::default();
        assert_eq!(
            kb.bind.get("terminal_zoom_all_in").map(String::as_str),
            Some("Ctrl+Shift+WheelUp")
        );
        assert_eq!(
            kb.bind.get("terminal_zoom_all_out").map(String::as_str),
            Some("Ctrl+Shift+WheelDown")
        );
    }

    #[test]
    fn partial_toml_merges_defaults_and_honors_unbind() {
        let mut kb: KeybindsFile = toml::from_str(
            "unbind = [\"help_toggle\"]\n\n[bind]\nterminal_zoom_in = \"Ctrl+WheelDown\"\n",
        )
        .unwrap();
        merge_defaults(&mut kb);
        // Custom override wins…
        assert_eq!(
            kb.bind.get("terminal_zoom_in").map(String::as_str),
            Some("Ctrl+WheelDown")
        );
        // …while untouched defaults (including the other zoom actions) fill in.
        assert_eq!(
            kb.bind.get("terminal_zoom_out").map(String::as_str),
            Some("Ctrl+WheelDown")
        );
        assert_eq!(
            kb.bind.get("terminal_zoom_all_in").map(String::as_str),
            Some("Ctrl+Shift+WheelUp")
        );
        assert_eq!(
            kb.bind.get("terminal_zoom_all_out").map(String::as_str),
            Some("Ctrl+Shift+WheelDown")
        );
        assert!(!kb.bind.contains_key("help_toggle"));
    }

    #[test]
    fn snapshot_exposes_merged_wheel_zoom_bindings() {
        let mut kb: KeybindsFile =
            toml::from_str("[bind]\nterminal_zoom_all_in = \"Ctrl+Alt+WheelUp\"\n").unwrap();
        merge_defaults(&mut kb);
        let snap = KeybindsSnapshot::from(&kb);
        assert_eq!(
            snap.bind.get("terminal_zoom_all_in").map(String::as_str),
            Some("Ctrl+Alt+WheelUp")
        );
        assert_eq!(
            snap.bind.get("terminal_zoom_all_out").map(String::as_str),
            Some("Ctrl+Shift+WheelDown")
        );
    }
}
