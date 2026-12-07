use std::path::Path;

/// The panel is built by `npm --prefix web run build:panel` into tray/dist (not committed). A fresh checkout has no
/// build yet; tauri-build needs frontendDist to exist, so write a placeholder page that says how to build the panel.
const PLACEHOLDER: &str = r#"<!doctype html>
<html lang="en">
  <head><meta charset="UTF-8" /><title>AgentsDotSync</title></head>
  <body style="margin:0;font:13px -apple-system,system-ui,sans-serif">
    <div style="width:360px;box-sizing:border-box;padding:16px;border-radius:12px;background:#fff;color:#222">
      Build the panel: <code>npm --prefix web run build:panel</code>
    </div>
  </body>
</html>
"#;

fn main() {
    let dist = Path::new("../dist");
    let index = dist.join("index.html");
    println!("cargo:rerun-if-changed={}", index.display());
    if !index.exists() {
        std::fs::create_dir_all(dist).expect("cannot create tray/dist");
        std::fs::write(&index, PLACEHOLDER).expect("cannot write the placeholder tray/dist/index.html");
        println!("cargo:warning=tray/dist/index.html was missing; wrote a placeholder (build the panel: npm --prefix web run build:panel)");
    }

    // Declaring the app's commands makes them permission-gated: only windows whose capability grants them
    // (capabilities/panel.json) can call them.
    let commands = tauri_build::AppManifest::new().commands(&["glance_snapshot", "glance_request", "panel_hide", "panel_resize"]);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(commands)).expect("tauri build script failed");
}
