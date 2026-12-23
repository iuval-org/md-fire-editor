//! Minimal compiled-in i18n layer for FireMD Sync (Desktop).
//!
//! Uses `include_str!` to embed JSON catalogues directly into the binary with
//! zero extra crate dependencies (`serde_json` is already in `Cargo.toml`).
//! English (`en`) is the source of truth and the enforced default: an unset or
//! unknown `FIREMD_LANG` always resolves to `en`.
//!
//! Adding a language later:
//!   1. Copy `desktop/locales/en.json` to `desktop/locales/xx.json` and translate.
//!   2. Add `("xx", include_str!("../locales/xx.json"))` to `CATALOGUES`.
//!   3. `cargo test` automatically enforces key and placeholder parity.

use std::collections::{BTreeMap, HashMap};
use std::sync::OnceLock;

use serde::Serialize;

pub const DEFAULT_LOCALE: &str = "en";

/// Keys with this prefix belong to the window (`desktop/ui/`).
const UI_PREFIX: &str = "ui.";

const CATALOGUES: &[(&str, &str)] = &[("en", include_str!("../locales/en.json"))];

/// Resolves a requested locale string onto a supported catalogue.
/// Unset, empty, or unknown values always fall back to `DEFAULT_LOCALE` (`"en"`).
pub fn resolve_locale(requested: Option<&str>) -> &'static str {
    let Some(raw) = requested else {
        return DEFAULT_LOCALE;
    };
    let normalized = raw.trim().to_ascii_lowercase();
    if normalized.is_empty() {
        return DEFAULT_LOCALE;
    }
    for &(code, _) in CATALOGUES {
        if normalized == code {
            return code;
        }
    }
    let base = normalized.split(&['-', '_'][..]).next().unwrap_or("");
    for &(code, _) in CATALOGUES {
        if base == code {
            return code;
        }
    }
    DEFAULT_LOCALE
}

pub fn current_locale() -> &'static str {
    let env = std::env::var("FIREMD_LANG").ok();
    resolve_locale(env.as_deref())
}

fn load_map(raw: &str) -> HashMap<String, String> {
    serde_json::from_str(raw).expect("desktop i18n catalogue must be valid JSON")
}

/// Every registered catalogue, parsed once.
fn catalogues() -> &'static HashMap<&'static str, HashMap<String, String>> {
    static ALL: OnceLock<HashMap<&'static str, HashMap<String, String>>> = OnceLock::new();
    ALL.get_or_init(|| {
        CATALOGUES
            .iter()
            .map(|&(code, raw)| (code, load_map(raw)))
            .collect()
    })
}

fn en_catalogue() -> &'static HashMap<String, String> {
    &catalogues()[DEFAULT_LOCALE]
}

fn catalogue_for(locale: &str) -> &'static HashMap<String, String> {
    catalogues().get(locale).unwrap_or_else(|| en_catalogue())
}

pub fn t(key: &str) -> String {
    let map = catalogue_for(current_locale());
    map.get(key)
        .or_else(|| en_catalogue().get(key))
        .cloned()
        .unwrap_or_else(|| key.to_string())
}

pub fn tf(key: &str, args: &[(&str, &str)]) -> String {
    let mut out = t(key);
    for (name, value) in args {
        out = out.replace(&format!("{{{name}}}"), value);
    }
    out
}

/// What the window needs to paint itself: the active locale (for `lang`, dates
/// and plural rules) and every `ui.*` string.
#[derive(Debug, Clone, Serialize)]
pub struct UiStrings {
    pub locale: &'static str,
    pub strings: BTreeMap<String, String>,
}

pub fn ui_strings() -> UiStrings {
    UiStrings {
        locale: current_locale(),
        strings: en_catalogue()
            .keys()
            .filter(|key| key.starts_with(UI_PREFIX))
            .map(|key| (key.clone(), t(key)))
            .collect(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;

    fn placeholders(value: &str) -> BTreeSet<String> {
        let mut found = BTreeSet::new();
        let mut chars = value.char_indices().peekable();
        while let Some((_, ch)) = chars.next() {
            if ch == '{' {
                let mut name = String::new();
                for (_, inner) in chars.by_ref() {
                    if inner == '}' {
                        if !name.is_empty() {
                            found.insert(name);
                        }
                        break;
                    }
                    name.push(inner);
                }
            }
        }
        found
    }

    #[test]
    fn defaults_to_english_for_missing_or_unknown_locale() {
        assert_eq!(resolve_locale(None), "en");
        assert_eq!(resolve_locale(Some("")), "en");
        assert_eq!(resolve_locale(Some("  ")), "en");
        assert_eq!(resolve_locale(Some("de")), "en");
        assert_eq!(resolve_locale(Some("es-AR")), "en");
        assert_eq!(resolve_locale(Some("en-US")), "en");
        assert_eq!(resolve_locale(Some("EN")), "en");
    }

    #[test]
    fn translates_and_substitutes_placeholders() {
        assert_eq!(t("tray.syncNow"), "Sync now");
        assert_eq!(
            tf("tray.tooltipPending", &[("pending", "3")]),
            "FireMD Sync - 3 pending upload"
        );
    }

    #[test]
    fn the_window_gets_every_ui_string_and_nothing_else() {
        let payload = ui_strings();
        assert_eq!(payload.locale, "en");
        assert_eq!(payload.strings["ui.sync.now"], "Sync now");
        assert!(payload.strings.keys().all(|key| key.starts_with(UI_PREFIX)));
        let expected = en_catalogue().keys().filter(|key| key.starts_with(UI_PREFIX));
        assert_eq!(payload.strings.len(), expected.count());
    }

    #[test]
    fn all_catalogues_have_key_and_placeholder_parity_and_non_empty_values() {
        let en = load_map(CATALOGUES[0].1);
        assert!(!en.is_empty(), "en.json must not be empty");
        for (key, value) in &en {
            assert!(!value.trim().is_empty(), "en.json has empty value for {key}");
        }
        let en_keys: BTreeSet<&String> = en.keys().collect();

        for &(code, raw) in CATALOGUES {
            let map = load_map(raw);
            let keys: BTreeSet<&String> = map.keys().collect();
            assert_eq!(keys, en_keys, "locale {code} keys diverge from en.json");
            for (key, value) in &map {
                assert!(!value.trim().is_empty(), "locale {code} has empty value for {key}");
                assert_eq!(
                    placeholders(value),
                    placeholders(&en[key]),
                    "locale {code} placeholders diverge from en.json for {key}"
                );
            }
        }
    }
}
