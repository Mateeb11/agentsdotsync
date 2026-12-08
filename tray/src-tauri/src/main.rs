//! AgentsDotSync menu bar app (Phase 4): left click on the icon opens a web panel (tray/BRIDGE.md), right click the
//! native menu, both built from the glance snapshot that the Node glance service writes; actions go to the
//! service's control socket. No logic duplicated from Node.

mod bridge;
mod control;
mod icon;
mod model;
mod panel;
mod placement;
mod snapshot;

use model::{Action, MenuEntry};
use snapshot::GlanceSnapshot;
use serde::Deserialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::image::Image;
use tauri::menu::{IsMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::tray::{TrayIcon, TrayIconBuilder};
use tauri::{AppHandle, Manager, Wry};

const GLANCE_FILE: &str = "glance.json";
const CONTROL_SOCKET: &str = "ctl.sock";
const LOCK_FILE: &str = "tray.lock";
const POLL: Duration = Duration::from_secs(2);

struct Args {
    status: PathBuf,
    socket: Option<PathBuf>,
}

#[derive(Default)]
struct State {
    snapshot: Option<GlanceSnapshot>,
    /// The latest glance.json as raw JSON (for the panel; unknown fields pass through): None until the watcher has
    /// read it once, then Some(None) while there is no (valid) file.
    raw: Option<Option<serde_json::Value>>,
    last_error: Option<String>,
    actions: HashMap<String, Action>,
    next_request: u64,
}

struct App {
    args: Args,
    state: Mutex<State>,
}

/// Same rule as `cacheDir()` in src/core/index-cache.ts.
fn cache_dir() -> PathBuf {
    if let Some(dir) = std::env::var_os("ADS_CACHE_DIR") {
        return dir.into();
    }
    if let Some(xdg) = std::env::var_os("XDG_CACHE_HOME") {
        return PathBuf::from(xdg).join("agentsdotsync");
    }
    home_dir().join(".cache").join("agentsdotsync")
}

fn home_dir() -> PathBuf {
    std::env::var_os("HOME").map(PathBuf::from).unwrap_or_else(|| "/".into())
}

fn parse_args() -> Args {
    let mut status = None;
    let mut socket = None;
    let mut it = std::env::args().skip(1);
    while let Some(arg) = it.next() {
        let (key, inline) = match arg.split_once('=') {
            Some((k, v)) => (k.to_string(), Some(v.to_string())),
            None => (arg.clone(), None),
        };
        let mut value = || inline.clone().or_else(|| it.next()).map(PathBuf::from);
        match key.as_str() {
            "--status" => status = value(),
            "--socket" => socket = value(),
            "--dump-menu" => {}
            "-h" | "--help" => {
                println!("agentsdotsync-tray [--status <glance.json>] [--socket <ctl.sock>]");
                std::process::exit(0);
            }
            _ => eprintln!("agentsdotsync-tray: ignoring unknown argument {arg}"),
        }
    }
    Args { status: status.unwrap_or_else(|| cache_dir().join(GLANCE_FILE)), socket }
}

/// Holds an exclusive lock on `<cacheDir>/tray.lock` for the life of the process; None if another instance has it.
fn single_instance() -> Option<std::fs::File> {
    let dir = cache_dir();
    let _ = std::fs::create_dir_all(&dir);
    let file = std::fs::OpenOptions::new().create(true).truncate(false).write(true).open(dir.join(LOCK_FILE)).ok()?;
    match file.try_lock() {
        Ok(()) => Some(file),
        Err(std::fs::TryLockError::WouldBlock) => None,
        Err(_) => Some(file), // locking unsupported here: don't block startup
    }
}

fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

impl App {
    /// Next request id plus the socket to send it to.
    fn next_request(&self) -> (u64, PathBuf) {
        let mut st = self.state.lock().unwrap();
        st.next_request += 1;
        (st.next_request, self.socket_path(st.snapshot.as_ref()))
    }

    fn socket_path(&self, snapshot: Option<&GlanceSnapshot>) -> PathBuf {
        if let Some(s) = &self.args.socket {
            return s.clone();
        }
        match snapshot {
            Some(s) if !s.socket.is_empty() => PathBuf::from(&s.socket),
            _ => cache_dir().join(CONTROL_SOCKET),
        }
    }
}

/// Rebuilds the tray menu and title from the current state. The state lock is never held while talking to the
/// native menu (that work is dispatched to the main thread, which also takes the lock in `on_menu`).
fn refresh(app: &AppHandle) {
    let me = app.state::<App>();
    let Some(tray) = app.tray_by_id("main") else { return };
    let (entries, title) = {
        let st = me.state.lock().unwrap();
        let home = home_dir().to_string_lossy().into_owned();
        let ctx = model::Context { now_ms: now_ms(), home: &home, last_error: st.last_error.as_deref() };
        (model::build(st.snapshot.as_ref(), &ctx), model::tray_title(st.snapshot.as_ref()))
    };
    let mut actions = HashMap::new();
    match to_menu(app, &entries, &mut actions) {
        Ok(menu) => {
            me.state.lock().unwrap().actions = actions;
            let _ = tray.set_menu(Some(menu));
            let _ = tray.set_title(Some(title));
        }
        Err(e) => eprintln!("agentsdotsync-tray: menu build failed: {e}"),
    }
}

fn to_menu(app: &AppHandle, entries: &[MenuEntry], actions: &mut HashMap<String, Action>) -> tauri::Result<Menu<Wry>> {
    let menu = Menu::new(app)?;
    for e in entries {
        append(app, e, actions, &|item| menu.append(item))?;
    }
    Ok(menu)
}

fn append(
    app: &AppHandle,
    entry: &MenuEntry,
    actions: &mut HashMap<String, Action>,
    add: &dyn Fn(&dyn IsMenuItem<Wry>) -> tauri::Result<()>,
) -> tauri::Result<()> {
    match entry {
        MenuEntry::Separator => add(&PredefinedMenuItem::separator(app)?),
        MenuEntry::Item { label, action } => {
            let id = format!("a{}", actions.len());
            if let Some(a) = action {
                actions.insert(id.clone(), a.clone());
            }
            add(&MenuItem::with_id(app, id, label, action.is_some(), None::<&str>)?)
        }
        MenuEntry::Submenu { label, children } => {
            let sub = Submenu::new(app, label, true)?;
            for c in children {
                append(app, c, actions, &|item| sub.append(item))?;
            }
            add(&sub)
        }
    }
}

fn on_menu(app: &AppHandle, id: &str) {
    let me = app.state::<App>();
    let (action, request_id, socket) = {
        let mut st = me.state.lock().unwrap();
        let Some(action) = st.actions.get(id).cloned() else { return };
        st.next_request += 1;
        (action, st.next_request, me.socket_path(st.snapshot.as_ref()))
    };
    match action {
        Action::Quit => app.exit(0),
        Action::Send(op) => {
            let app = app.clone();
            std::thread::spawn(move || {
                let result = control::send(&socket, request_id, &op);
                let me = app.state::<App>();
                let changed = {
                    let mut st = me.state.lock().unwrap();
                    let next = result.err();
                    let changed = st.last_error != next;
                    st.last_error = next;
                    changed
                };
                if changed {
                    refresh(&app);
                }
            });
        }
    }
}

fn mtime(path: &Path) -> Option<SystemTime> {
    std::fs::metadata(path).and_then(|m| m.modified()).ok()
}

/// Polls the snapshot's mtime (cheap) and, when it changes or disappears, rebuilds the menu and sends the new
/// snapshot to the panel (if visible). The menu is also rebuilt once a minute so "last x min ago" stays current.
fn watch(app: AppHandle) {
    let mut seen: Option<Option<SystemTime>> = None;
    let mut ticks = 0u32;
    loop {
        let current = mtime(&app.state::<App>().args.status);
        let changed = seen != Some(current);
        if changed {
            seen = Some(current);
            let raw = snapshot::read_raw(&app.state::<App>().args.status);
            let snap = raw.as_ref().and_then(|v| GlanceSnapshot::deserialize(v).ok());
            {
                let me = app.state::<App>();
                let mut st = me.state.lock().unwrap();
                st.snapshot = snap;
                st.raw = Some(raw.clone());
            }
            panel::emit_snapshot(&app, &raw);
        }
        if changed || ticks % 30 == 0 {
            refresh(&app);
        }
        ticks = ticks.wrapping_add(1);
        std::thread::sleep(POLL);
    }
}

/// `--dump-menu`: print the menu built from the status file and exit (for tests and support; no GUI, no lock).
fn dump_menu(args: &Args) {
    let snap = snapshot::read(&args.status).ok();
    let home = home_dir().to_string_lossy().into_owned();
    let ctx = model::Context { now_ms: now_ms(), home: &home, last_error: None };
    fn print(entries: &[model::MenuEntry], depth: usize) {
        for e in entries {
            let pad = "  ".repeat(depth);
            match e {
                model::MenuEntry::Item { label, action } => println!("{pad}{}{label}", if action.is_some() { "• " } else { "  " }),
                model::MenuEntry::Separator => println!("{pad}  ────"),
                model::MenuEntry::Submenu { label, children } => {
                    println!("{pad}▸ {label}");
                    print(children, depth + 1);
                }
            }
        }
    }
    println!("[menu bar title: {:?}]", model::tray_title(snap.as_ref()));
    print(&model::build(snap.as_ref(), &ctx), 0);
}

/// Panel bridge: the current glance.json as raw JSON (unknown fields pass through), or null if there is none. Served
/// from the watcher's copy; the file is read only before the watcher's first pass.
#[tauri::command]
async fn glance_snapshot(app: AppHandle) -> Option<serde_json::Value> {
    let me = app.state::<App>();
    if let Some(raw) = me.state.lock().unwrap().raw.clone() {
        return raw;
    }
    let path = me.args.status.clone();
    tauri::async_runtime::spawn_blocking(move || snapshot::read_raw(&path)).await.ok().flatten()
}

/// Panel bridge: an allow-listed ControlRequest (without id) → `{ok, result|error}`. Never fails.
#[tauri::command]
async fn glance_request(app: AppHandle, req: serde_json::Value) -> serde_json::Value {
    let (id, socket) = app.state::<App>().next_request();
    tauri::async_runtime::spawn_blocking(move || bridge::request(&socket, req, id))
        .await
        .unwrap_or_else(|e| bridge::failure(&e.to_string()))
}

#[tauri::command]
fn panel_hide(app: AppHandle) {
    panel::hide(&app, false);
}

/// Panel bridge: fit the window to the content height (logical px, clamped to 120..640).
#[tauri::command]
fn panel_resize(app: AppHandle, height: f64) {
    panel::resize(&app, height);
}

fn main() {
    let args = parse_args();
    if std::env::args().any(|a| a == "--dump-menu") {
        dump_menu(&args);
        return;
    }
    let Some(_lock) = single_instance() else {
        eprintln!("agentsdotsync-tray: already running");
        return;
    };

    let app = tauri::Builder::default()
        .manage(App { args, state: Mutex::new(State::default()) })
        .manage(panel::Panel::default())
        .invoke_handler(tauri::generate_handler![glance_snapshot, glance_request, panel_hide, panel_resize])
        .setup(|app| {
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);

            app.on_menu_event(|app, event| on_menu(app, event.id().as_ref()));
            let handle = app.handle().clone();
            let menu = to_menu(&handle, &model::build(None, &model::Context { now_ms: 0, home: "", last_error: None }), &mut HashMap::new())?;
            let _tray: TrayIcon = TrayIconBuilder::with_id("main")
                .icon_templated(Image::new_owned(icon::rgba(), icon::SIZE, icon::SIZE))
                .tooltip("AgentsDotSync")
                .menu(&menu)
                // Left click: the panel. Right click (or Control-click on macOS): the native menu. On Linux the tray
                // delivers no clicks and always shows the menu, so the menu stays the only UI there.
                .show_menu_on_left_click(false)
                .show_menu_on_right_click(true)
                .on_tray_icon_event(|tray, event| panel::on_tray_event(tray.app_handle(), event))
                .build(app)?;
            panel::open_at_start(&handle);
            std::thread::spawn(move || watch(handle));
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("failed to start the AgentsDotSync menu bar app");

    // Keep running when the panel is closed/destroyed: only "Quit" (app.exit) ends the app.
    app.run(|_, event| {
        if let tauri::RunEvent::ExitRequested { code: None, api, .. } = event {
            api.prevent_exit();
        }
    });
}
