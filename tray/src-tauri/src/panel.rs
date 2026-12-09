//! The menu bar panel (tray/BRIDGE.md): a borderless, transparent webview window shown under the tray icon on left
//! click and hidden when it loses focus. On macOS the window carries the native menu material (the same blur as the
//! right-click menu) behind the see-through web card. Created on first show; afterwards kept hidden, never destroyed (a hidden
//! window costs about nothing extra, measured; keeping it makes re-opening instant and keeps the panel's state).

use crate::placement::{self, Edge, Rect as R};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, Rect, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};

pub const LABEL: &str = "panel";
pub const SNAPSHOT_EVENT: &str = "glance://snapshot";
pub const SHOWN_EVENT: &str = "panel://shown";
pub const HIDDEN_EVENT: &str = "panel://hidden";
const WIDTH: f64 = 320.0;
/// Height until the panel reports its content height (panel_resize).
const INITIAL_HEIGHT: f64 = 560.0;
/// A focus loss this soon after showing is the show itself settling, not the user clicking away; a click on the
/// icon this soon after a blur-hide is the click that caused that blur (so it closes, not re-opens).
const DEBOUNCE: Duration = Duration::from_millis(200);
/// Support/testing aid: set to 1 to show the panel once at startup (top right of the main screen), without a click.
pub const OPEN_AT_START_ENV: &str = "ADS_PANEL_OPEN_AT_START";
/// The card's corner radius (--r-panel in web/src/panel/panel.css), for the native material's rounded corners.
#[cfg(target_os = "macos")]
const RADIUS: f64 = 12.0;

#[derive(Default)]
pub struct Panel(Mutex<PanelState>);

/// Runs `f` with the panel state locked (never held across window calls).
fn with<T>(app: &AppHandle, f: impl FnOnce(&mut PanelState) -> T) -> T {
    let panel = app.state::<Panel>();
    let mut st = panel.0.lock().unwrap();
    f(&mut st)
}

struct PanelState {
    visible: bool,
    /// Current height (logical px) and the side of the screen the icon's bar is on (from the last placement).
    height: f64,
    edge: Edge,
    shown_at: Option<Instant>,
    blur_hidden_at: Option<Instant>,
    /// The current left click started while the panel was open (or had just closed because of that click).
    down_while_open: bool,
}

impl Default for PanelState {
    fn default() -> Self {
        PanelState {
            visible: false,
            height: INITIAL_HEIGHT,
            edge: Edge::Top,
            shown_at: None,
            blur_hidden_at: None,
            down_while_open: false,
        }
    }
}

fn within(t: Option<Instant>, d: Duration) -> bool {
    t.is_some_and(|t| t.elapsed() < d)
}

/// Tray icon events: left click toggles the panel; right click is the native menu (handled by the tray itself).
pub fn on_tray_event(app: &AppHandle, event: TrayIconEvent) {
    let TrayIconEvent::Click { button: MouseButton::Left, button_state, rect, position, .. } = event else { return };
    match button_state {
        MouseButtonState::Down => with(app, |st| {
            st.down_while_open = st.visible || within(st.blur_hidden_at, DEBOUNCE);
        }),
        MouseButtonState::Up => {
            let open = with(app, |st| {
                let open = std::mem::take(&mut st.down_while_open) || st.visible || within(st.blur_hidden_at, DEBOUNCE);
                st.blur_hidden_at = None;
                open
            });
            if open {
                hide(app, false);
            } else {
                show(app, rect, position);
            }
        }
    }
}

fn show(app: &AppHandle, icon: Rect, cursor: PhysicalPosition<f64>) {
    let pos = position(app, icon, cursor);
    show_at(app, pos);
}

/// `ADS_PANEL_OPEN_AT_START=1`: shows the panel once, at the top right of the main screen's work area.
pub fn open_at_start(app: &AppHandle) {
    if std::env::var(OPEN_AT_START_ENV).as_deref() != Ok("1") {
        return;
    }
    let Some(m) = app.primary_monitor().ok().flatten().or_else(|| app.available_monitors().ok()?.into_iter().next()) else { return };
    let s = m.scale_factor();
    let wa = m.work_area();
    let (x, y) = ((wa.position.x as f64 + wa.size.width as f64) / s - WIDTH - 8.0, wa.position.y as f64 / s + 6.0);
    let pos: tauri::Position = if cfg!(target_os = "macos") {
        tauri::LogicalPosition::new(x, y).into()
    } else {
        tauri::PhysicalPosition::new((x * s).round() as i32, (y * s).round() as i32).into()
    };
    show_at(app, Some(pos));
}

fn show_at(app: &AppHandle, pos: Option<tauri::Position>) {
    let win = match app.get_webview_window(LABEL) {
        Some(w) => w,
        None => match create(app) {
            Ok(w) => w,
            Err(e) => {
                eprintln!("agentsdotsync-tray: cannot create the panel: {e}");
                return;
            }
        },
    };
    if let Some(pos) = pos {
        let _ = win.set_position(pos);
    }
    with(app, |st| {
        st.visible = true;
        st.shown_at = Some(Instant::now());
    });
    let _ = win.show();
    // Focus only after the show has been processed: on macOS, focusing (which also activates this menu bar app) is
    // ignored while the window isn't visible yet, and an inactive window gets no hover or cursor updates.
    let focus = win.clone();
    if app.run_on_main_thread(move || { let _ = focus.set_focus(); }).is_err() {
        let _ = win.set_focus();
    }
    let _ = app.emit_to(LABEL, SHOWN_EVENT, ());
}

/// Hides the panel. `by_blur`: another app/window took focus, so focus is already elsewhere.
pub fn hide(app: &AppHandle, by_blur: bool) {
    with(app, |st| {
        st.visible = false;
        if by_blur {
            st.blur_hidden_at = Some(Instant::now());
        }
    });
    let Some(win) = app.get_webview_window(LABEL) else { return };
    let _ = win.hide();
    let _ = app.emit_to(LABEL, HIDDEN_EVENT, ());
    // Hand focus back to the app that had it (we're an accessory app with no other windows).
    #[cfg(target_os = "macos")]
    if !by_blur {
        let _ = app.hide();
    }
}

fn on_blur(app: &AppHandle) {
    let ignore = with(app, |st| !st.visible || within(st.shown_at, DEBOUNCE));
    if !ignore {
        hide(app, true);
    }
}

fn create(app: &AppHandle) -> tauri::Result<WebviewWindow> {
    let builder = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::App("index.html".into()))
        .title("AgentsDotSync")
        .inner_size(WIDTH, with(app, |st| st.height))
        .decorations(false)
        .transparent(true)
        .shadow(false) // the web card draws its own rounded shape and shadow
        .always_on_top(true)
        .visible_on_all_workspaces(true)
        .skip_taskbar(true)
        .resizable(false)
        .maximizable(false)
        .minimizable(false)
        .accept_first_mouse(true)
        .visible(false)
        .focused(true);
    // The native menu material behind the web card (which is see-through in the app on macOS: panel.css .vibrancy),
    // always drawn active (not dimmed when another window has focus) and rounded like the card. Windows keeps the CSS
    // background.
    #[cfg(target_os = "macos")]
    let builder = {
        use tauri::window::{Effect, EffectState, EffectsBuilder};
        builder.effects(EffectsBuilder::new().effect(Effect::Menu).state(EffectState::Active).radius(RADIUS).build())
    };
    let win = builder.build()?;
    let handle = app.clone();
    win.on_window_event(move |event| match event {
        WindowEvent::Focused(false) => on_blur(&handle),
        _ => {}
    });
    Ok(win)
}

/// Where to put the panel for a click on the icon at `icon` (physical px). Computed in the chosen monitor's logical
/// units; returned as logical on macOS (AppKit works in points; physical would be converted with the window's
/// current, possibly different, scale) and physical elsewhere (Windows' virtual screen is in physical px).
fn position(app: &AppHandle, icon: Rect, cursor: PhysicalPosition<f64>) -> Option<tauri::Position> {
    let ip = icon.position.to_physical::<f64>(1.0);
    let is = icon.size.to_physical::<f64>(1.0);
    let icon_px = if is.width > 0.0 && is.height > 0.0 {
        R::new(ip.x, ip.y, is.width, is.height)
    } else {
        R::new(cursor.x, cursor.y, 0.0, 0.0) // no icon rect (some Linux trays): anchor at the cursor
    };
    let monitors = app.available_monitors().ok()?;
    let scaled = |r: R, s: f64| R::new(r.x / s, r.y / s, r.w / s, r.h / s);
    let center = (icon_px.x + icon_px.w / 2.0, icon_px.y + icon_px.h / 2.0);
    let candidates: Vec<(R, f64, f64)> = monitors
        .iter()
        .map(|m| {
            let s = m.scale_factor();
            let b = R::new(m.position().x as f64, m.position().y as f64, m.size().width as f64, m.size().height as f64);
            (scaled(b, s), center.0 / s, center.1 / s)
        })
        .collect();
    let m = &monitors[placement::pick_monitor(&candidates)?];
    let s = m.scale_factor();
    let wa = m.work_area();
    let work = R::new(wa.position.x as f64, wa.position.y as f64, wa.size.width as f64, wa.size.height as f64);
    let (icon_l, work_l) = (scaled(icon_px, s), scaled(work, s));
    let height = with(app, |st| {
        st.edge = placement::edge(icon_l, work_l);
        st.height
    });
    let (x, y) = placement::place(icon_l, work_l, WIDTH, height);
    if cfg!(target_os = "macos") {
        Some(tauri::LogicalPosition::new(x, y).into())
    } else {
        Some(tauri::PhysicalPosition::new((x * s).round() as i32, (y * s).round() as i32).into())
    }
}

/// `panel_resize`: new content height (logical px). Keeps the edge facing the icon in place.
pub fn resize(app: &AppHandle, height: f64) {
    let new_h = placement::clamp_height(height);
    let (old_h, edge) = with(app, |st| {
        let old = (st.height, st.edge);
        st.height = new_h;
        old
    });
    if (new_h - old_h).abs() < 0.5 {
        return;
    }
    let Some(win) = app.get_webview_window(LABEL) else { return };
    let (Ok(pos), Ok(sf)) = (win.outer_position(), win.scale_factor()) else { return };
    let top = pos.to_logical::<f64>(sf);
    let _ = win.set_size(tauri::LogicalSize::new(WIDTH, new_h));
    // Set the position explicitly after resizing: AppKit keeps the bottom-left corner on a size change.
    let _ = win.set_position(tauri::LogicalPosition::new(top.x, placement::resized_top(edge, top.y, old_h, new_h)));
}

/// Sends the new snapshot (raw JSON or null) to the panel while it is visible. A hidden panel gets nothing: it
/// fetches the current snapshot (`glance_snapshot`) when it is shown again.
pub fn emit_snapshot(app: &AppHandle, raw: &Option<serde_json::Value>) {
    if with(app, |st| st.visible) {
        let _ = app.emit_to(LABEL, SNAPSHOT_EVENT, raw);
    }
}
