use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::io::{self, Write};
use std::path::Path;

use super::prefs::{self, ConfigToml};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ThemeToml {
    #[serde(default = "default_version")]
    pub version: u32,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub colors: HashMap<String, String>,
    #[serde(default)]
    pub prefs: Option<toml::Value>,
    #[serde(default)]
    pub family: String,
    #[serde(default)]
    pub variants: Vec<ThemeVariant>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ThemeVariant {
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub colors: HashMap<String, String>,
    #[serde(default)]
    pub prefs: Option<toml::Value>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ThemeVariantInfo {
    pub id: String,
    pub name: String,
    pub colors: HashMap<String, String>,
}

const fn default_version() -> u32 {
    1
}

#[derive(Debug, Clone, Serialize)]
pub struct ThemeInfo {
    pub name: String,
    pub family: String,
    pub colors: HashMap<String, String>,
    pub variants: Vec<ThemeVariantInfo>,
}

fn themes_dir() -> Result<std::path::PathBuf, String> {
    prefs::custom_themes_dir()
}

pub fn list_theme_names() -> Result<Vec<String>, String> {
    let dir = themes_dir()?;
    let mut out = Vec::new();
    for e in fs::read_dir(&dir).map_err(|e| e.to_string())? {
        let e = e.map_err(|e| e.to_string())?;
        let name = e.file_name().to_string_lossy().into_owned();
        if let Some(stem) = name.strip_suffix(".toml") {
            out.push(stem.to_string());
        }
    }
    out.sort();
    Ok(out)
}

pub fn load_theme(name: &str) -> Result<ThemeToml, String> {
    prefs::validate_custom_theme_name(name)?;
    let path = themes_dir()?.join(format!("{name}.toml"));
    let s = fs::read_to_string(&path).map_err(|e| e.to_string())?;
    let mut t: ThemeToml = toml::from_str(&s).map_err(|e| e.to_string())?;
    if t.name.is_empty() {
        t.name = name.to_string();
    }
    Ok(t)
}

fn merge_toml_values(base: toml::Value, overlay: toml::Value) -> toml::Value {
    match (base, overlay) {
        (toml::Value::Table(mut base_table), toml::Value::Table(overlay_table)) => {
            for (key, value) in overlay_table {
                match base_table.get_mut(&key) {
                    Some(existing) => {
                        *existing = merge_toml_values(existing.clone(), value);
                    }
                    None => {
                        base_table.insert(key, value);
                    }
                }
            }
            toml::Value::Table(base_table)
        }
        (_, overlay) => overlay,
    }
}

fn resolve_theme_prefs(base: &ConfigToml, overlay_val: toml::Value) -> Result<ConfigToml, String> {
    let base_val = toml::Value::try_from(base).map_err(|e| e.to_string())?;
    let merged_val = merge_toml_values(base_val, overlay_val);
    merged_val.try_into().map_err(|e| e.to_string())
}

pub fn app_theme_override(base: &ConfigToml) -> Option<ConfigToml> {
    let name = base.theme.active.strip_prefix("custom:")?;
    load_theme(name)
        .and_then(|theme| resolve_app_theme(base, theme))
        .unwrap_or_else(|error| {
            eprintln!("Could not apply theme {name}: {error}");
            None
        })
}

fn resolve_app_theme(base: &ConfigToml, theme: ThemeToml) -> Result<Option<ConfigToml>, String> {
    let mut variants = theme.variants.into_iter();
    let variant = if base.theme.variant == "default" {
        variants.next()
    } else {
        variants.find(|v| v.id == base.theme.variant)
    };
    if variant.is_none() && base.theme.variant != "default" {
        return Ok(None);
    }
    let Some(overlay) = merge_theme_overrides(theme.prefs, variant.and_then(|v| v.prefs)) else {
        return Ok(None);
    };
    let mut active = resolve_theme_prefs(base, overlay)?;
    active.theme.clone_from(&base.theme);
    Ok(Some(active))
}

fn merge_theme_overrides(
    base: Option<toml::Value>,
    variant: Option<toml::Value>,
) -> Option<toml::Value> {
    match (base, variant) {
        (Some(base), Some(variant)) => Some(merge_toml_values(base, variant)),
        (base, variant) => variant.or(base),
    }
}

pub fn save_selection(path: &Path, active: &str, variant: &str) -> Result<ConfigToml, String> {
    fn read_config(path: &Path) -> io::Result<Option<String>> {
        match fs::read_to_string(path) {
            Ok(source) => Ok(Some(source)),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error),
        }
    }

    let original = read_config(path).map_err(|error| error.to_string())?;
    let source = original.as_deref().unwrap_or_default();
    let mut doc = source
        .parse::<toml_edit::DocumentMut>()
        .map_err(|error| error.to_string())?;
    let theme = doc
        .entry("theme")
        .or_insert_with(|| toml_edit::Item::Table(toml_edit::Table::new()))
        .as_table_like_mut()
        .ok_or("Expected [theme] to be a table")?;
    for (key, selection) in [("active", active), ("variant", variant)] {
        let mut value = toml_edit::Value::from(selection);
        if let Some(previous) = theme.get(key).and_then(toml_edit::Item::as_value) {
            if previous.as_str() == Some(selection) {
                continue;
            }
            *value.decor_mut() = previous.decor().clone();
        }
        theme.insert(key, toml_edit::Item::Value(value));
    }
    let updated = doc.to_string();
    let prefs = prefs::parse_config(&updated).map_err(|error| error.to_string())?;
    if updated != source {
        let mut staged =
            tempfile::NamedTempFile::new_in(path.parent().expect("config file has a parent"))
                .map_err(|error| error.to_string())?;
        staged
            .write_all(updated.as_bytes())
            .map_err(|error| error.to_string())?;
        if read_config(path).map_err(|error| error.to_string())? != original {
            return Err("config.toml changed while saving the theme; try again".into());
        }
        staged.persist(path).map_err(|error| error.to_string())?;
    }
    Ok(prefs)
}

// ---------------------------------------------------------------------------
// Tauri commands
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn list_themes() -> Result<Vec<String>, String> {
    list_theme_names()
}

#[tauri::command]
pub fn read_theme(name: String) -> Result<ThemeInfo, String> {
    let theme = load_theme(&name)?;
    resolve_theme_info(&name, theme)
}

/// Action mode can pick a theme and variant together without changing the
/// separate `active` and `variant` keys used by config.toml.
pub fn resolve_action_selection(selection: &str) -> Result<(String, String), String> {
    if selection == ConfigToml::default().theme.active {
        return Ok((selection.to_owned(), "default".into()));
    }
    let slug = selection.strip_prefix("custom:").unwrap_or(selection);
    let (name, variant) = slug.split_once('/').unwrap_or((slug, "default"));
    let theme = read_theme(name.to_owned())
        .map_err(|error| format!("Could not load theme {name:?}: {error}"))?;
    if variant != "default" && !theme.variants.iter().any(|option| option.id == variant) {
        return Err(format!("Unknown variant {variant:?} for theme {name:?}"));
    }
    Ok((format!("custom:{name}"), variant.to_owned()))
}

fn resolve_theme_info(slug: &str, theme: ThemeToml) -> Result<ThemeInfo, String> {
    let mut ids = std::collections::HashSet::new();
    let mut variants = Vec::with_capacity(theme.variants.len());
    for variant in theme.variants {
        prefs::validate_custom_theme_name(&variant.id)?;
        if !ids.insert(variant.id.clone()) {
            return Err(format!("duplicate theme variant: {}", variant.id));
        }
        let mut colors = theme.colors.clone();
        colors.extend(variant.colors);
        variants.push(ThemeVariantInfo {
            id: variant.id.clone(),
            name: if variant.name.is_empty() {
                variant.id
            } else {
                variant.name
            },
            colors,
        });
    }
    Ok(ThemeInfo {
        name: theme.name,
        family: if theme.family.trim().is_empty() {
            slug.to_string()
        } else {
            theme.family
        },
        colors: theme.colors,
        variants,
    })
}

#[cfg(test)]
mod tests {
    use super::merge_toml_values;
    use toml::Value;

    #[test]
    fn saving_a_theme_preserves_the_rest_of_the_config() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.toml");
        let source = "# keep this\n[theme]\nactive = 'partty' # current\n\n[future]\nvalue = 42\n";
        std::fs::write(&path, source).unwrap();
        let prefs = super::save_selection(&path, "custom:example", "warm").unwrap();
        let updated = std::fs::read_to_string(&path).unwrap();
        assert_eq!(prefs.theme.active, "custom:example");
        assert_eq!(prefs.theme.variant, "warm");
        assert!(updated.starts_with("# keep this\n[theme]\n"));
        assert!(updated.contains("active = \"custom:example\" # current\n"));
        assert!(updated.ends_with("\n[future]\nvalue = 42\n"));

        let invalid = "[pane]\nno_border = \"not a boolean\"\n";
        std::fs::write(&path, invalid).unwrap();
        assert!(super::save_selection(&path, "partty", "default").is_err());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), invalid);
    }

    #[test]
    fn resource_presets_are_valid_colors_only_themes() {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../resources/themes");
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.extension().and_then(|s| s.to_str()) != Some("toml") {
                continue;
            }
            let text = std::fs::read_to_string(&path).unwrap();
            let theme: super::ThemeToml = toml::from_str(&text).unwrap();
            let value: Value = toml::from_str(&text).unwrap();
            assert!(
                value.as_table().unwrap().keys().all(|k| matches!(
                    k.as_str(),
                    "version" | "name" | "colors" | "family" | "variants"
                )),
                "{}",
                path.display()
            );
            assert_eq!(theme.version, 1);
            assert!(theme.prefs.is_none());
            assert!(theme.variants.iter().all(|v| v.prefs.is_none()));
            let info = super::resolve_theme_info("fixture", theme).unwrap();
            let palettes: Vec<_> = if info.variants.is_empty() {
                vec![&info.colors]
            } else {
                info.variants.iter().map(|v| &v.colors).collect()
            };
            for colors in palettes {
                assert!(colors.contains_key("--term-bg"));
                assert_eq!(
                    colors
                        .keys()
                        .filter(|k| k.starts_with("--term-ansi-"))
                        .count(),
                    16
                );
            }
        }
        assert_eq!(super::ConfigToml::default().theme.active, "partty");
    }

    fn parse(text: &str) -> Value {
        toml::from_str::<Value>(text).unwrap()
    }

    #[test]
    fn family_variants_keep_order_and_inherit_colors_and_prefs() {
        let theme = toml::from_str::<super::ThemeToml>(
            r##"
name = "Favorites"
family = "favorites"
[colors]
"--term-bg" = "#161616"
[prefs.font]
size = 17.0
[[variants]]
id = "warm"
name = "Warm"
[variants.colors]
"--term-fg" = "#ffffff"
[[variants]]
id = "cool"
[variants.colors]
"--term-bg" = "#000000"
[variants.prefs.font]
size = 19.0
"##,
        )
        .unwrap();
        let info = super::resolve_theme_info("test", theme.clone()).unwrap();
        assert_eq!(info.family, "favorites");
        assert_eq!(info.variants[0].id, "warm");
        assert_eq!(info.variants[1].id, "cool");
        assert_eq!(info.variants[0].colors["--term-bg"], "#161616");
        assert_eq!(info.variants[1].colors["--term-bg"], "#000000");
        for (variant, size) in [("default", 17.0), ("warm", 17.0), ("cool", 19.0)] {
            let mut base = super::ConfigToml::default();
            base.theme.variant = variant.into();
            let resolved = super::resolve_app_theme(&base, theme.clone())
                .unwrap()
                .unwrap();
            assert_eq!(resolved.font.size, size);
            assert_eq!(resolved.theme.variant, variant);
        }
        let mut duplicate = theme;
        duplicate.variants[1].id = "warm".into();
        assert!(super::resolve_theme_info("test", duplicate).is_err());
    }

    #[test]
    fn merge_recurses_and_overlay_wins_per_key() {
        let base = parse("[a]\nx = 1\n[a.b]\ny = 2\nz = 3\n[c]\nk = 1\n");
        let overlay = parse("[a]\nx = 9\n[a.b]\ny = 8\nnew = 7\n[c]\nk = \"s\"\n");
        let merged = merge_toml_values(base, overlay);
        // Overlay scalars win while untouched base keys survive.
        assert_eq!(merged["a"]["x"].as_integer(), Some(9));
        assert_eq!(merged["a"]["b"]["y"].as_integer(), Some(8));
        assert_eq!(merged["a"]["b"]["z"].as_integer(), Some(3));
        assert_eq!(merged["a"]["b"]["new"].as_integer(), Some(7));
        // A type change is a replacement, not a merge.
        assert_eq!(merged["c"]["k"].as_str(), Some("s"));
    }

    #[test]
    fn non_table_overlay_replaces_the_base_value() {
        let merged = merge_toml_values(parse("a = 1\nb = 2\n"), parse("a = [1, 2, 3]\n"));
        assert_eq!(merged["a"].as_array().map(Vec::len), Some(3));
        assert_eq!(merged["b"].as_integer(), Some(2));
    }
}
