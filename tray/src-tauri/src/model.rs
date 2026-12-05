//! The menu as plain data, built from the snapshot. `menu.rs` turns it into native menus; everything here is
//! unit-tested without a UI.

use crate::control::Op;
use crate::snapshot::{GlanceProfile, GlanceSnapshot, GlanceUsageSpan};

#[derive(Debug, Clone, PartialEq)]
pub enum Action {
    Send(Op),
    Quit,
}

#[derive(Debug, Clone, PartialEq)]
pub enum MenuEntry {
    /// `action: None` → disabled info line.
    Item { label: String, action: Option<Action> },
    Separator,
    Submenu { label: String, children: Vec<MenuEntry> },
}

fn info(label: impl Into<String>) -> MenuEntry {
    MenuEntry::Item { label: label.into(), action: None }
}

fn item(label: impl Into<String>, action: Action) -> MenuEntry {
    MenuEntry::Item { label: label.into(), action: Some(action) }
}

/// Everything the menu shows besides the snapshot itself.
pub struct Context<'a> {
    pub now_ms: i64,
    pub home: &'a str,
    pub last_error: Option<&'a str>,
}

pub fn build(snapshot: Option<&GlanceSnapshot>, ctx: &Context) -> Vec<MenuEntry> {
    let mut out = Vec::new();
    let Some(s) = snapshot else {
        out.push(info("AgentsDotSync service not running"));
        push_error(&mut out, ctx);
        out.push(MenuEntry::Separator);
        out.push(item("Quit", Action::Quit));
        return out;
    };

    let device = if s.device.is_empty() { "this Mac" } else { &s.device };
    out.push(info(format!("AgentsDotSync · {device}")));
    out.push(info(sync_line(s, ctx.now_ms)));
    out.push(info(format!("Today: {}", usage_text(&s.usage.today, "tokens"))));
    out.push(MenuEntry::Separator);

    for p in &s.profiles {
        out.push(profile_submenu(p, ctx));
    }

    if !s.attention.is_empty() {
        let children = s
            .attention
            .iter()
            .map(|a| {
                let marker = if a.level == "error" { "⚠︎ " } else { "" };
                item(format!("{marker}{}", a.message), Action::Send(Op::OpenUi { page: a.page.clone() }))
            })
            .collect();
        out.push(MenuEntry::Separator);
        out.push(MenuEntry::Submenu { label: format!("Needs attention ({})", s.attention.len()), children });
    }

    out.push(MenuEntry::Separator);
    push_error(&mut out, ctx);
    out.push(MenuEntry::Item {
        label: "Sync now".into(),
        action: s.sync.configured.then_some(Action::Send(Op::SyncNow)),
    });
    out.push(item("Open AgentsDotSync", Action::Send(Op::OpenUi { page: None })));
    if !s.terminals.available.is_empty() {
        out.push(MenuEntry::Submenu { label: "Start Claude in".into(), children: terminal_choices(s) });
    }
    out.push(MenuEntry::Separator);
    out.push(item("Quit", Action::Quit));
    out
}

/// "Start Claude in ▸ ✓ cmux / Ghostty / iTerm / Terminal": the terminal every Start uses.
fn terminal_choices(s: &GlanceSnapshot) -> Vec<MenuEntry> {
    s.terminals
        .available
        .iter()
        .map(|id| {
            let mark = if s.terminals.chosen.as_deref() == Some(id.as_str()) { "✓ " } else { "    " };
            item(format!("{mark}{}", terminal_label(id)), Action::Send(Op::SetTerminal { terminal: id.clone() }))
        })
        .collect()
}

pub fn terminal_label(id: &str) -> &str {
    match id {
        "cmux" => "cmux",
        "ghostty" => "Ghostty",
        "iterm" => "iTerm",
        "terminal" => "Terminal",
        other => other,
    }
}

fn push_error(out: &mut Vec<MenuEntry>, ctx: &Context) {
    if let Some(e) = ctx.last_error {
        out.push(info(format!("Last error: {e}")));
    }
}

fn profile_submenu(p: &GlanceProfile, ctx: &Context) -> MenuEntry {
    let start = |cwd: &str| Action::Send(Op::StartClaude { profile: p.name.clone(), cwd: cwd.to_string() });
    let mut start_in: Vec<MenuEntry> = p.recent_projects.iter().map(|r| item(r.name.clone(), start(&r.path))).collect();
    if !start_in.is_empty() {
        start_in.push(MenuEntry::Separator);
    }
    start_in.push(item("Home folder", start(ctx.home)));

    let mut children = vec![MenuEntry::Submenu { label: "Start in".into(), children: start_in }, MenuEntry::Separator];
    if !p.command.is_empty() {
        children.push(info(format!("Command: {}", p.command)));
    }
    if !p.account.kind.is_empty() {
        let account = match &p.account.project {
            Some(project) => format!("Account: {} ({project})", p.account.kind),
            None => format!("Account: {}", p.account.kind),
        };
        children.push(info(account));
    }
    children.push(info(format!("This week: {}", usage_text(&p.week, "tokens"))));

    let marker = if p.open_sessions > 0 { "● " } else { "" };
    MenuEntry::Submenu { label: format!("{marker}{}  ({} open)", p.name, p.open_sessions), children }
}

fn sync_line(s: &GlanceSnapshot, now_ms: i64) -> String {
    if !s.sync.configured || s.sync.state == "off" {
        return "Sync: off".into();
    }
    let last = match s.sync.last_run_at.as_deref().and_then(parse_iso_ms) {
        Some(t) => relative_time(now_ms, t),
        None => "never".into(),
    };
    format!("Sync: {} · last {last}", s.sync.state)
}

fn usage_text(span: &GlanceUsageSpan, unit: &str) -> String {
    match span.cost_usd {
        Some(c) => format!("{} {unit} · ${c:.2}", format_tokens(span.total)),
        None => format!("{} {unit}", format_tokens(span.total)),
    }
}

/// 950 → "950", 12_345 → "12.3k", 1_260_400 → "1.3M".
pub fn format_tokens(n: u64) -> String {
    if n < 1_000 {
        return n.to_string();
    }
    let mut value = n as f64;
    for unit in ["k", "M", "B"] {
        value /= 1e3;
        let rounded = (value * 10.0).round() / 10.0;
        if rounded < 1e3 || unit == "B" {
            return format!("{rounded:.1}{unit}").replace(".0", "");
        }
    }
    unreachable!()
}

/// "just now", "5 min ago", "3 h ago", "2 d ago". Future times count as "just now".
pub fn relative_time(now_ms: i64, then_ms: i64) -> String {
    let secs = (now_ms - then_ms) / 1000;
    match secs {
        ..=59 => "just now".into(),
        60..=3599 => format!("{} min ago", secs / 60),
        3600..=86_399 => format!("{} h ago", secs / 3600),
        _ => format!("{} d ago", secs / 86_400),
    }
}

/// Parses ISO 8601 as written by `Date.prototype.toISOString` ("2026-12-05T10:00:00.000Z"); also accepts no
/// fraction and "+hh:mm"/"-hh:mm" offsets. Returns ms since the Unix epoch.
pub fn parse_iso_ms(s: &str) -> Option<i64> {
    let s = s.trim();
    if !s.is_ascii() {
        return None;
    }
    let num = |a: usize, b: usize| s.get(a..b)?.parse::<i64>().ok();
    if s.len() < 19 || &s[4..5] != "-" || &s[7..8] != "-" || !matches!(&s[10..11], "T" | " ") {
        return None;
    }
    let (y, mo, d, h, mi, sec) = (num(0, 4)?, num(5, 7)?, num(8, 10)?, num(11, 13)?, num(14, 16)?, num(17, 19)?);
    let mut rest = &s[19..];
    let mut ms = 0i64;
    if let Some(frac) = rest.strip_prefix('.') {
        let digits = frac.bytes().take_while(u8::is_ascii_digit).count();
        let padded = format!("{:0<3}", &frac[..digits.min(3)]);
        ms = padded.parse().ok()?;
        rest = &frac[digits..];
    }
    let offset_min = match rest {
        "" | "Z" | "z" => 0,
        _ => {
            let sign = match &rest[..1] {
                "+" => 1,
                "-" => -1,
                _ => return None,
            };
            let hh: i64 = rest.get(1..3)?.parse().ok()?;
            let mm: i64 = rest.get(rest.len() - 2..)?.parse().ok()?;
            sign * (hh * 60 + mm)
        }
    };
    let days = days_from_civil(y, mo, d);
    Some((((days * 24 + h) * 60 + mi - offset_min) * 60 + sec) * 1000 + ms)
}

/// Days since 1970-01-01 (Howard Hinnant's algorithm).
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// Tray title next to the icon: "!" when something needs attention at error level.
pub fn tray_title(snapshot: Option<&GlanceSnapshot>) -> &'static str {
    match snapshot {
        Some(s) if s.attention.iter().any(|a| a.level == "error") => "!",
        _ => "",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::snapshot::parse;

    const SAMPLE: &str = include_str!("../../fixtures/glance-sample.json");
    // 2026-12-05T10:00:00Z, five minutes after the sample's lastRunAt.
    const NOW: i64 = 1_796_464_800_000;

    fn ctx() -> Context<'static> {
        Context { now_ms: NOW, home: "/Users/me", last_error: None }
    }

    fn labels(entries: &[MenuEntry]) -> Vec<String> {
        entries
            .iter()
            .map(|e| match e {
                MenuEntry::Item { label, action: Some(_) } => label.clone(),
                MenuEntry::Item { label, action: None } => format!("[{label}]"),
                MenuEntry::Separator => "---".into(),
                MenuEntry::Submenu { label, .. } => format!("{label} ▸"),
            })
            .collect()
    }

    fn submenu<'a>(entries: &'a [MenuEntry], prefix: &str) -> &'a [MenuEntry] {
        entries
            .iter()
            .find_map(|e| match e {
                MenuEntry::Submenu { label, children } if label.starts_with(prefix) => Some(children.as_slice()),
                _ => None,
            })
            .unwrap_or_else(|| panic!("no submenu {prefix}"))
    }

    #[test]
    fn iso_parsing() {
        assert_eq!(parse_iso_ms("1970-01-01T00:00:00.000Z"), Some(0));
        assert_eq!(parse_iso_ms("2026-12-05T10:00:00.000Z"), Some(NOW));
        assert_eq!(parse_iso_ms("2026-12-05T10:00:00Z"), Some(NOW));
        assert_eq!(parse_iso_ms("2026-12-05T13:00:00+03:00"), Some(NOW));
        assert_eq!(parse_iso_ms("2026-12-05T10:00:00.5Z"), Some(NOW + 500));
        assert_eq!(parse_iso_ms("2024-02-29T00:00:00Z"), Some(1_709_164_800_000));
        assert_eq!(parse_iso_ms("yesterday"), None);
        assert_eq!(parse_iso_ms(""), None);
    }

    #[test]
    fn relative_times() {
        assert_eq!(relative_time(NOW, NOW), "just now");
        assert_eq!(relative_time(NOW, NOW + 10_000), "just now");
        assert_eq!(relative_time(NOW, NOW - 59_000), "just now");
        assert_eq!(relative_time(NOW, NOW - 60_000), "1 min ago");
        assert_eq!(relative_time(NOW, NOW - 5 * 60_000), "5 min ago");
        assert_eq!(relative_time(NOW, NOW - 3 * 3_600_000), "3 h ago");
        assert_eq!(relative_time(NOW, NOW - 50 * 3_600_000), "2 d ago");
    }

    #[test]
    fn token_formatting() {
        assert_eq!(format_tokens(0), "0");
        assert_eq!(format_tokens(950), "950");
        assert_eq!(format_tokens(1_000), "1k");
        assert_eq!(format_tokens(12_345), "12.3k");
        assert_eq!(format_tokens(1_260_400), "1.3M");
        assert_eq!(format_tokens(8_511_750), "8.5M");
        assert_eq!(format_tokens(999_999), "1M");
        assert_eq!(format_tokens(2_000_000_000), "2B");
    }

    #[test]
    fn full_menu_from_sample() {
        let s = parse(SAMPLE).unwrap();
        let m = build(Some(&s), &ctx());
        assert_eq!(
            labels(&m),
            vec![
                "[AgentsDotSync · my-mac]",
                "[Sync: idle · last 5 min ago]",
                "[Today: 1.3M tokens · $3.22]",
                "---",
                "● personal  (2 open) ▸",
                "work  (0 open) ▸",
                "---",
                "Needs attention (2) ▸",
                "---",
                "Sync now",
                "Open AgentsDotSync",
                "Start Claude in ▸",
                "---",
                "Quit",
            ]
        );

        let personal = submenu(&m, "● personal");
        assert_eq!(labels(personal), vec!["Start in ▸", "---", "[Command: claude]", "[Account: claude-ai]", "[This week: 8.5M tokens · $21.50]"]);
        let start_in = submenu(personal, "Start in");
        assert_eq!(labels(start_in), vec!["agentsdotsync", "notes", "---", "Home folder"]);
        assert_eq!(
            start_in[0],
            item("agentsdotsync", Action::Send(Op::StartClaude { profile: "personal".into(), cwd: "/Users/me/Projects/agentsdotsync".into() }))
        );
        assert_eq!(start_in[3], item("Home folder", Action::Send(Op::StartClaude { profile: "personal".into(), cwd: "/Users/me".into() })));

        let work = submenu(&m, "work");
        assert_eq!(labels(work), vec!["Start in ▸", "---", "[Command: claude-work]", "[Account: vertex (my-gcp-project)]", "[This week: 750 tokens · $0.01]"]);
        assert_eq!(labels(submenu(work, "Start in")), vec!["Home folder"]);

        let attention = submenu(&m, "Needs attention");
        assert_eq!(attention[0], item("⚠︎ 1 sync conflict needs a decision.", Action::Send(Op::OpenUi { page: Some("/sync".into()) })));
        assert_eq!(attention[1], item("Profile work has no login yet.", Action::Send(Op::OpenUi { page: Some("/profiles".into()) })));
        assert_eq!(tray_title(Some(&s)), "!");
    }

    #[test]
    fn sync_off_cost_hidden_no_attention() {
        let mut s = parse(SAMPLE).unwrap();
        s.sync.configured = false;
        s.usage.today.cost_usd = None;
        s.attention.clear();
        let m = build(Some(&s), &Context { last_error: Some("service not reachable"), ..ctx() });
        let l = labels(&m);
        assert_eq!(l[1], "[Sync: off]");
        assert_eq!(l[2], "[Today: 1.3M tokens]");
        assert!(!l.iter().any(|x| x.starts_with("Needs attention")));
        assert!(l.contains(&"[Last error: service not reachable]".to_string()));
        assert!(l.contains(&"[Sync now]".to_string()), "Sync now disabled when sync is not configured");
        assert_eq!(tray_title(Some(&s)), "");
    }

    #[test]
    fn sync_never_ran() {
        let mut s = parse(SAMPLE).unwrap();
        s.sync.last_run_at = None;
        s.sync.state = "syncing".into();
        assert_eq!(labels(&build(Some(&s), &ctx()))[1], "[Sync: syncing · last never]");
    }

    #[test]
    fn service_not_running() {
        let m = build(None, &ctx());
        assert_eq!(labels(&m), vec!["[AgentsDotSync service not running]", "---", "Quit"]);
        assert_eq!(tray_title(None), "");
    }

    #[test]
    fn terminal_choice_submenu() {
        let s = parse(SAMPLE).unwrap();
        let menu = build(Some(&s), &ctx());
        let Some(MenuEntry::Submenu { children, .. }) = menu.iter().find(|e| matches!(e, MenuEntry::Submenu { label, .. } if label == "Start Claude in")) else {
            panic!("no terminal submenu");
        };
        assert_eq!(labels(children), vec!["✓ cmux", "    Ghostty", "    Terminal"]);
        assert!(children.iter().all(|c| matches!(c, MenuEntry::Item { action: Some(Action::Send(Op::SetTerminal { .. })), .. })));
    }
}
