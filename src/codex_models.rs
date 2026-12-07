//! One reloadable catalog shared by discovery, routing and request translation.
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
    time::SystemTime,
};

use anyhow::{Result, ensure};
use serde::Deserialize;

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct ModelEntry {
    id: String,
    #[serde(rename = "responsesLite")]
    responses_lite: bool,
    /// The model offers Codex's Daybreak access program (`daybreak_blue`).
    #[serde(default)]
    daybreak: bool,
}

#[derive(Default, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct CatalogFile {
    models: Vec<ModelEntry>,
    #[serde(rename = "codexCachePath")]
    codex_cache_path: Option<PathBuf>,
}

#[derive(Deserialize)]
struct CodexCache {
    models: Vec<CodexCacheEntry>,
}

#[derive(Deserialize)]
struct CodexCacheEntry {
    slug: String,
    visibility: Option<String>,
    use_responses_lite: Option<bool>,
    #[serde(default)]
    available_access_programs: Option<CodexAccessPrograms>,
}

#[derive(Deserialize)]
struct CodexAccessPrograms {
    #[serde(default)]
    cyber: Vec<String>,
}

/// The Codex access program Daybreak sends for a model that offers it.
pub const DAYBREAK_ACCESS_PROGRAM: &str = "daybreak_blue";

fn valid_id(id: &str) -> bool {
    id.starts_with("gpt-")
        && id.len() > 4
        && !id.ends_with("-fast")
        && !id.ends_with("-ultrafast")
        && !id.ends_with("-daybreak")
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"-_.".contains(&c))
}

fn parse_catalog(raw: &str) -> Result<CatalogFile> {
    let catalog: CatalogFile = serde_json::from_str(raw)?;
    let mut ids = std::collections::HashSet::new();
    for entry in &catalog.models {
        ensure!(valid_id(&entry.id), "invalid base GPT model ID");
        ensure!(ids.insert(&entry.id), "duplicate model ID");
    }
    Ok(catalog)
}

fn parse_codex_cache(raw: &str) -> Result<Vec<ModelEntry>> {
    let cache: CodexCache = serde_json::from_str(raw)?;
    Ok(cache
        .models
        .into_iter()
        .filter_map(|entry| {
            if entry.visibility.as_deref() != Some("list") || !valid_id(&entry.slug) {
                return None;
            }
            // A model that is Daybreak itself (gpt-daybreak-*) gets no -daybreak form.
            let daybreak = !entry.slug.contains("daybreak")
                && entry.available_access_programs.is_some_and(|programs| {
                    programs.cyber.iter().any(|p| p == DAYBREAK_ACCESS_PROGRAM)
                });
            Some(ModelEntry {
                id: entry.slug,
                responses_lite: entry.use_responses_lite?,
                daybreak,
            })
        })
        .collect())
}

// Both source files retain their last successfully parsed data on invalid edits.
struct CachedFile<T> {
    path: Option<PathBuf>,
    stamp: Option<(Option<SystemTime>, u64)>,
    value: T,
}

impl<T: Default> Default for CachedFile<T> {
    fn default() -> Self {
        Self {
            path: None,
            stamp: None,
            value: T::default(),
        }
    }
}

impl<T: Default> CachedFile<T> {
    fn load(&mut self, path: &Path, parse: fn(&str) -> Result<T>) -> &T {
        if self.path.as_deref() != Some(path) {
            *self = Self {
                path: Some(path.to_path_buf()),
                ..Self::default()
            };
        }
        let stamp = fs::metadata(path)
            .ok()
            .map(|meta| (meta.modified().ok(), meta.len()));
        if stamp != self.stamp {
            self.stamp = stamp;
            // Deletion retains last-good data; omission of the cache path disables discovery.
            if stamp.is_some() {
                match fs::read_to_string(path)
                    .map_err(anyhow::Error::from)
                    .and_then(|raw| parse(&raw))
                {
                    Ok(value) => self.value = value,
                    Err(_) => {
                        tracing::warn!(source = %path.display(), "invalid Codex model catalog update; retaining last valid data")
                    }
                }
            }
        }
        &self.value
    }
}

#[derive(Default)]
pub struct CatalogReader {
    local: CachedFile<CatalogFile>,
    discovered: CachedFile<Vec<ModelEntry>>,
}

impl CatalogReader {
    pub fn load(&mut self, path: &Path) -> BTreeMap<String, bool> {
        self.load_entries(path)
            .into_iter()
            .map(|(id, entry)| (id, entry.responses_lite))
            .collect()
    }

    fn load_entries(&mut self, path: &Path) -> BTreeMap<String, ModelEntry> {
        static DEFAULTS: OnceLock<CatalogFile> = OnceLock::new();
        let defaults = DEFAULTS.get_or_init(|| {
            parse_catalog(include_str!("codex-models.json")).expect("valid bundled Codex catalog")
        });
        let local = self.local.load(path, parse_catalog);
        let mut models: BTreeMap<String, ModelEntry> = defaults
            .models
            .iter()
            .map(|entry| (entry.id.clone(), entry.clone()))
            .collect();
        if let Some(cache_path) = &local.codex_cache_path {
            let cache_path = if cache_path.is_absolute() {
                cache_path.clone()
            } else {
                path.parent().unwrap_or(Path::new(".")).join(cache_path)
            };
            for entry in self.discovered.load(&cache_path, parse_codex_cache) {
                models.insert(entry.id.clone(), entry.clone());
            }
        }
        for entry in &local.models {
            models.insert(entry.id.clone(), entry.clone());
        }
        models
    }
}

fn entries() -> BTreeMap<String, ModelEntry> {
    static READER: OnceLock<Mutex<CatalogReader>> = OnceLock::new();
    READER
        .get_or_init(|| Mutex::new(CatalogReader::default()))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .load_entries(&crate::paths::config_dir().join("codex-models.json"))
}

pub fn catalog() -> BTreeMap<String, bool> {
    entries()
        .into_iter()
        .map(|(id, entry)| (id, entry.responses_lite))
        .collect()
}

/// Registered models that offer Daybreak ([`DAYBREAK_ACCESS_PROGRAM`]).
pub fn daybreak_models() -> BTreeSet<String> {
    entries()
        .into_iter()
        .filter(|(_, entry)| entry.daybreak)
        .map(|(id, _)| id)
        .collect()
}

pub fn base_models() -> Vec<String> {
    catalog().into_keys().collect()
}

pub fn supported_models() -> Vec<String> {
    let mut models = Vec::new();
    for id in base_models() {
        models
            .extend(crate::providers::codex::translate::model_allowlist::tier_model_variants(&id));
        models.push(id);
    }
    models.sort_unstable();
    models
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codex_cache_marks_models_that_offer_daybreak() {
        let raw = r#"{"models":[
            {"slug":"gpt-6-sol","visibility":"list","use_responses_lite":true,
             "available_access_programs":{"cyber":["standard","daybreak_blue"]}},
            {"slug":"gpt-6.2-sol","visibility":"list","use_responses_lite":true,
             "available_access_programs":{"cyber":["standard"]}},
            {"slug":"gpt-daybreak-blue-latest","visibility":"list","use_responses_lite":true,
             "available_access_programs":{"cyber":["daybreak_blue"]}},
            {"slug":"gpt-6-luna","visibility":"list","use_responses_lite":true}
        ]}"#;
        let daybreak: BTreeMap<String, bool> = parse_codex_cache(raw)
            .unwrap()
            .into_iter()
            .map(|entry| (entry.id, entry.daybreak))
            .collect();
        assert!(daybreak["gpt-6-sol"]);
        assert!(!daybreak["gpt-6.2-sol"]);
        assert!(!daybreak["gpt-daybreak-blue-latest"]);
        assert!(!daybreak["gpt-6-luna"]);
    }

    #[test]
    fn local_catalog_rejects_daybreak_suffixed_ids_but_accepts_the_flag() {
        assert!(
            parse_catalog(r#"{"models":[{"id":"gpt-6-sol-daybreak","responsesLite":true}]}"#)
                .is_err()
        );
        let catalog = parse_catalog(
            r#"{"models":[{"id":"gpt-6-sol","responsesLite":true,"daybreak":true}]}"#,
        )
        .unwrap();
        assert!(catalog.models[0].daybreak);
    }
}
