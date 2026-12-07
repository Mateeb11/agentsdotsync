//! Mirror of `src/core/glance/types.ts` (GlanceSnapshot). Tolerant: unknown fields are ignored and every field has a
//! default, so an older/newer Node side never makes the tray fail to parse.

use serde::Deserialize;
use std::path::Path;

#[derive(Debug, Clone, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct GlanceTokens {
    pub input: u64,
    pub output: u64,
    pub cache_read: u64,
    pub cache_write: u64,
}

#[derive(Debug, Clone, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct GlanceUsageSpan {
    pub tokens: GlanceTokens,
    pub total: u64,
    #[serde(rename = "costUSD")]
    pub cost_usd: Option<f64>,
}

#[derive(Debug, Clone, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct GlanceProject {
    pub path: String,
    pub name: String,
    pub last_used: Option<f64>,
}

#[derive(Debug, Clone, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct GlanceAccount {
    #[serde(rename = "type")]
    pub kind: String,
    pub project: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct GlanceProfile {
    pub name: String,
    pub command: String,
    pub primary: bool,
    pub managed: bool,
    pub start_command: String,
    pub config_dir: String,
    pub account: GlanceAccount,
    pub open_sessions: u32,
    pub open_projects: Vec<String>,
    pub last_used: Option<f64>,
    pub login_found: Option<bool>,
    pub health: String,
    pub recent_projects: Vec<GlanceProject>,
    pub today: GlanceUsageSpan,
    pub week: GlanceUsageSpan,
}

#[derive(Debug, Clone, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct GlanceSync {
    pub configured: bool,
    pub state: String,
    pub daemon_running: bool,
    pub last_run_at: Option<String>,
    pub last_outcome: Option<String>,
    pub last_applied_at: Option<String>,
    pub next_run_at: Option<String>,
    pub conflicts: u32,
    pub errors: Vec<String>,
}

#[derive(Debug, Clone, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct GlanceAttention {
    pub level: String,
    pub kind: String,
    pub message: String,
    pub profile: Option<String>,
    pub page: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct GlanceUsage {
    pub today: GlanceUsageSpan,
    pub week: GlanceUsageSpan,
    pub show_cost: bool,
}

#[derive(Debug, Clone, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct GlanceSnapshot {
    pub version: u32,
    pub generated_at: String,
    pub pid: u32,
    pub socket: String,
    pub device: String,
    pub profiles: Vec<GlanceProfile>,
    pub sync: GlanceSync,
    pub usage: GlanceUsage,
    pub attention: Vec<GlanceAttention>,
    pub terminals: GlanceTerminals,
}

#[derive(Debug, Clone, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct GlanceTerminals {
    pub available: Vec<String>,
    pub chosen: Option<String>,
}

pub fn parse(text: &str) -> Result<GlanceSnapshot, serde_json::Error> {
    serde_json::from_str(text)
}

pub fn read(path: &Path) -> Result<GlanceSnapshot, String> {
    let text = std::fs::read_to_string(path).map_err(|e| e.to_string())?;
    parse(&text).map_err(|e| e.to_string())
}

/// The file as raw JSON (for the panel, so fields this mirror doesn't know still pass through). None if the file is
/// missing or isn't valid JSON.
pub fn read_raw(path: &Path) -> Option<serde_json::Value> {
    let text = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&text).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = include_str!("../../fixtures/glance-sample.json");

    #[test]
    fn parses_sample_fixture() {
        let s = parse(SAMPLE).unwrap();
        assert_eq!(s.version, 2);
        assert_eq!(s.device, "my-mac");
        assert_eq!(s.profiles.len(), 2);
        let p = &s.profiles[0];
        assert_eq!(p.name, "personal");
        assert!(p.primary);
        assert_eq!(p.open_sessions, 2);
        assert_eq!(p.account.kind, "claude-ai");
        assert_eq!(p.recent_projects[0].name, "agentsdotsync");
        assert_eq!(p.today.tokens.cache_read, 1_200_000);
        assert_eq!(p.today.cost_usd, Some(3.217));
        let w = &s.profiles[1];
        assert_eq!(w.account.project.as_deref(), Some("my-gcp-project"));
        assert_eq!(w.last_used, None);
        assert_eq!(w.login_found, None);
        assert!(s.sync.configured);
        assert_eq!(s.sync.last_run_at.as_deref(), Some("2026-12-05T09:55:00.000Z"));
        assert_eq!(s.attention.len(), 3);
        assert_eq!(s.attention[2].page, None);
        assert_eq!(s.attention[0].page.as_deref(), Some("/sync"));
        assert!(s.usage.show_cost);
    }

    #[test]
    fn tolerates_missing_and_null_fields() {
        let s = parse(r#"{"device":"x","profiles":[{"name":"a"}],"usage":{"today":{"costUSD":null}}}"#).unwrap();
        assert_eq!(s.profiles[0].name, "a");
        assert_eq!(s.profiles[0].open_sessions, 0);
        assert_eq!(s.usage.today.cost_usd, None);
        assert!(!s.sync.configured);
        assert!(s.attention.is_empty());
    }

    #[test]
    fn rejects_garbage() {
        assert!(parse("not json").is_err());
    }
}
