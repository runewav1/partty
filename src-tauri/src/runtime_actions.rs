use crate::prefs::{ConfigToml, CursorTrailThreshold};
use std::collections::BTreeMap;
use std::sync::LazyLock;
use toml::Value;

const CONFIG_APPLY: &str = "apply";

pub enum Action {
    Set(Preference),
    ApplyConfig,
}

pub struct Preference {
    path: &'static str,
    value: Value,
    theme_variant: Option<String>,
}

impl Preference {
    pub fn theme(active: String, variant: String) -> Self {
        Self {
            path: "theme.active",
            value: Value::from(active),
            theme_variant: Some(variant),
        }
    }
}

#[derive(serde::Serialize)]
pub struct ActionCompletion {
    name: String,
    path: &'static str,
    values: Vec<String>,
}

struct Field {
    name: String,
    examples: Vec<String>,
}

/// JSON serialization retains absent optional fields. TOML serialization of
/// the same schema supplies default value examples wherever one exists.
static FIELDS: LazyLock<BTreeMap<String, Field>> = LazyLock::new(|| {
    fn collect(path: String, value: &serde_json::Value, leaves: &mut Vec<String>) {
        if let Some(table) = value.as_object().filter(|table| !table.is_empty()) {
            for (key, child) in table {
                let path = if path.is_empty() {
                    key.clone()
                } else {
                    format!("{path}.{key}")
                };
                collect(path, child, leaves);
            }
        } else {
            leaves.push(path);
        }
    }

    let defaults = ConfigToml::default();
    let schema = serde_json::to_value(&defaults).expect("config schema is serializable");
    let defaults = Value::try_from(&defaults).expect("config defaults are serializable");
    let mut paths = Vec::new();
    collect(String::new(), &schema, &mut paths);

    let key = |path: &str| path.rsplit('.').next().unwrap_or_default().to_owned();
    let mut counts = BTreeMap::new();
    for path in &paths {
        *counts.entry(key(path)).or_insert(0) += 1;
    }
    paths
        .into_iter()
        .map(|path| {
            let short = key(&path);
            let name = if short != "config" && counts[&short] == 1 {
                short
            } else {
                path.clone()
            };
            let default = path
                .split('.')
                .try_fold(&defaults, |value, key| value.get(key));
            let examples = examples(&path, default);
            (path, Field { name, examples })
        })
        .collect()
});

/// Closed string domains are shared by suggestions and validation. Other
/// fields use the same types, defaults, and normalization as config.toml.
fn choices(path: &str) -> Option<&'static [&'static str]> {
    Some(match path {
        "animation.easing" => &["smooth", "snappy", "gentle", "bouncy"],
        "animation.speed" => &["off", "fast", "normal", "slow"],
        "cursor.inactive_style" => &["outline", "block", "bar", "underline", "none"],
        "cursor.style" => &["block", "underline", "bar"],
        "editor.split_type" => &["v", "h", "vertical", "horizontal"],
        "session.shed_on_exit" => &["keep", "shed", "ask"],
        "split.layout" => &["balanced", "dwindle", "master"],
        "window.effect" => &["off", "transparent", "acrylic"],
        "workspaces.open_mode" => &["new-tab", "replace"],
        _ => return None,
    })
}

fn examples(path: &str, default: Option<&Value>) -> Vec<String> {
    if let Some(choices) = choices(path) {
        return choices
            .iter()
            .map(|&value| Value::from(value).to_string())
            .collect();
    }
    let literals: &[&str] = match (path, default) {
        ("cursor.trail", _) => &["0"],
        ("cursor.trail_decay", _) => &["[0.1, 0.4]"],
        ("cursor.trail_start_threshold", _) => &["0", "[0, 0]"],
        ("cursor.trail_color", _) => &["\"none\""],
        (_, Some(Value::Boolean(_))) => &["true", "false"],
        (_, Some(Value::Table(_))) => &["{}"],
        (_, Some(value)) => return vec![value.to_string()],
        // Future optional fields may have any TOML type. Offer only examples
        // the typed schema accepts, without needing to list the field twice.
        (_, None) => {
            return ["\"\"", "0", "false", "[]", "{}"]
                .into_iter()
                .filter(|example| {
                    let value = example.parse().expect("valid TOML example");
                    validate(path, &value).is_ok()
                })
                .map(str::to_owned)
                .collect();
        }
    };
    literals.iter().map(|&literal| literal.to_owned()).collect()
}

#[tauri::command]
pub fn palette_action_completions() -> Vec<ActionCompletion> {
    let mut completions: Vec<_> = FIELDS
        .iter()
        .map(|(path, field)| ActionCompletion {
            name: field.name.clone(),
            path,
            values: field.examples.clone(),
        })
        .collect();
    completions.push(ActionCompletion {
        name: "config".into(),
        path: "config",
        values: vec![CONFIG_APPLY.into()],
    });
    completions.sort_by(|a, b| a.name.cmp(&b.name));
    completions
}

pub fn parse(input: &str) -> Result<Action, String> {
    let input = input.trim();
    let end = input.find(char::is_whitespace).unwrap_or(input.len());
    let (name, argument) = input.split_at(end);
    let argument = argument.trim_start();
    if name == "config" {
        return if argument == CONFIG_APPLY {
            Ok(Action::ApplyConfig)
        } else {
            Err("Usage: :config apply".into())
        };
    }
    let path = FIELDS
        .get_key_value(name)
        .or_else(|| FIELDS.iter().find(|(_, field)| field.name == name))
        .map(|(path, _)| path.as_str())
        .ok_or_else(|| format!("Unknown action: :{name}"))?;
    let value = argument
        .parse::<Value>()
        .map_err(|error| format!("Expected a TOML value: {}", error.message()))?;
    validate(path, &value)?;
    let preference = if path == "theme.active" {
        let (active, variant) =
            crate::theme::resolve_action_selection(value.as_str().expect("validated theme name"))?;
        Preference::theme(active, variant)
    } else {
        Preference {
            path,
            value,
            theme_variant: None,
        }
    };
    Ok(Action::Set(preference))
}

fn validate(path: &str, value: &Value) -> Result<(), String> {
    fn finite(value: &Value) -> bool {
        match value {
            Value::Float(value) => value.is_finite(),
            Value::Array(values) => values.iter().all(finite),
            Value::Table(values) => values.values().all(finite),
            _ => true,
        }
    }
    if !finite(value) {
        return Err(format!("{path} requires finite numbers"));
    }
    if let Some(choices) = choices(path)
        && !value.as_str().is_some_and(|value| choices.contains(&value))
    {
        return Err(format!(
            "{path} expects one of: {}",
            choices
                .iter()
                .map(|&choice| Value::from(choice).to_string())
                .collect::<Vec<_>>()
                .join(", ")
        ));
    }
    let mut config = Value::Table(Default::default());
    insert(&mut config, path, value.clone());
    let config: ConfigToml = config
        .try_into()
        .map_err(|error: toml::de::Error| error.to_string())?;
    if let Some(threshold) = config.cursor.trail_start_threshold {
        let valid = match threshold {
            CursorTrailThreshold::Single(value) => value >= 0.0,
            CursorTrailThreshold::Pair([x, y]) => x >= 0.0 && y >= 0.0,
        };
        if !valid {
            return Err(
                "trail_start_threshold expects a non-negative number or pair [x, y]".into(),
            );
        }
    }
    Ok(())
}

fn insert(table: &mut Value, path: &str, value: Value) {
    let entries = table.as_table_mut().expect("config paths contain tables");
    if let Some((section, key)) = path.split_once('.') {
        let section = entries
            .entry(section.to_owned())
            .or_insert_with(|| Value::Table(Default::default()));
        insert(section, key, value);
    } else {
        entries.insert(path.to_owned(), value);
    }
}

#[derive(Default)]
pub struct Overrides(BTreeMap<&'static str, Value>);

impl Overrides {
    pub fn has_theme_selection(&self) -> bool {
        self.0.contains_key("theme.active") || self.0.contains_key("theme.variant")
    }

    pub fn set(&mut self, preference: Preference) {
        self.0.insert(preference.path, preference.value);
        if let Some(variant) = preference.theme_variant {
            self.0.insert("theme.variant", Value::from(variant));
        }
    }

    pub fn apply(&self, config: ConfigToml) -> ConfigToml {
        if self.0.is_empty() {
            return config;
        }
        let mut table = Value::try_from(config).expect("typed config is serializable");
        for (&path, value) in &self.0 {
            insert(&mut table, path, value.clone());
        }
        table
            .try_into()
            .expect("validated overrides match the config schema")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::prefs::Prefs;

    #[test]
    fn actions_validate_toml_values_before_changing_preferences() {
        for action in palette_action_completions() {
            assert!(!action.values.is_empty(), "{}", action.path);
            for value in action.values {
                let input = format!("{} {value}", action.name);
                assert!(parse(&input).is_ok(), "{input}: {:?}", parse(&input).err());
            }
        }

        let mut overrides = Overrides::default();
        for input in [
            "effect 'off'",
            "blink false",
            "trail_start_threshold [0, 2.9,]",
            "font_terminal.family 'Consolas'",
            "terminal.experimental.sideload_openconsole true",
            "initial_dir 'C:\\work'",
            "selection_aliases { a = 'local-default' }",
            "search_depth 100",
        ] {
            let Action::Set(preference) = parse(input).unwrap() else {
                panic!("expected a preference");
            };
            overrides.set(preference);
        }
        for input in [
            "no_such_action true",
            "usewebgl true",
            "family 'Consolas'",
            "config reset",
            r#"effect "blur""#,
            "effect acrylic",
            "blink 'false'",
            "blink False",
            "blink false true",
            "trail_start_threshold [0]",
            "trail_start_threshold [0, 1, 2]",
            "trail_start_threshold [-1, 0]",
            "trail_start_threshold inf",
            "backlog -1",
            "omit [1]",
            "selection_aliases { a = false }",
        ] {
            assert!(parse(input).is_err(), "{input}");
        }
        assert!(matches!(parse("config apply"), Ok(Action::ApplyConfig)));
        let mut base = ConfigToml::default();
        base.profiles
            .selection_aliases
            .insert("b".into(), "local-default".into());
        base.scroll.backlog = 25;
        let prefs = Prefs::from(overrides.apply(base));
        assert_eq!(prefs.window_effect_mode, "off");
        assert!(!prefs.terminal_cursor_blink);
        assert_eq!(
            prefs.terminal_cursor_trail_start_threshold,
            CursorTrailThreshold::Pair([0.0, 2.0])
        );
        assert_eq!(prefs.font_terminal, "Consolas");
        assert!(prefs.terminal_sideload_openconsole);
        assert_eq!(prefs.initial_cwd.as_deref(), Some("C:\\work"));
        assert_eq!(prefs.profile_selection_aliases.len(), 1);
        assert!(prefs.profile_selection_aliases.contains_key("a"));
        assert_eq!(prefs.scrollback_search_lines, 25);
    }
}
