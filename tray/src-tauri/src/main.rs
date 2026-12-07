//! AgentsDotSync menu bar app (Phase 4, bare minimum): a native tray menu built from the glance snapshot that the
//! Node glance service writes; actions go to the service's control socket. No logic duplicated from Node.

mod control;
mod icon;
mod model;
mod snapshot;

use model::{Action, MenuEntry};
use snapshot::GlanceSnapshot;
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

/// Polls the snapshot's mtime (cheap) and rebuilds the menu when it changes or disappears. The menu is also rebuilt
/// once a minute so "last x min ago" stays current.
fn watch(app: AppHandle) {
    let mut seen: Option<Option<SystemTime>> = None;
    let mut ticks = 0u32;
    loop {
        let current = mtime(&app.state::<App>().args.status);
        let changed = seen != Some(current);
        if changed {
            seen = Some(current);
            let snap = snapshot::read(&app.state::<App>().args.status).ok();
            app.state::<App>().state.lock().unwrap().snapshot = snap;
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
                .show_menu_on_left_click(true)
                .build(app)?;
            std::thread::spawn(move || watch(handle));
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("failed to start the AgentsDotSync menu bar app");

    // No windows: keep running until "Quit" calls app.exit().
    app.run(|_, event| {
        if let tauri::RunEvent::ExitRequested { code: None, api, .. } = event {
            api.prevent_exit();
        }
    });
}
