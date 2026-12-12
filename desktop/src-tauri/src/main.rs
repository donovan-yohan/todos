// Todos desktop shell: the dashboard in a window, a menu bar count, and a global Quick Add panel.
use serde::Deserialize;
use serde_json::Value;
use std::{
    path::PathBuf,
    sync::{LazyLock, Mutex},
    thread,
    time::{Duration, Instant},
};
use tauri::{
    image::Image,
    menu::{Menu, MenuItem},
    tray::TrayIconBuilder,
    AppHandle, Manager, RunEvent, WindowEvent,
};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};
use tauri_plugin_window_state::{AppHandleExt, StateFlags};

/// WKWebView drops target=_blank clicks, so external links go to the default browser instead.
fn external_links<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::new("external-links")
        .js_init_script(
            r#"document.addEventListener("click", (e) => {
  const a = e.target instanceof Element && e.target.closest("a[href]");
  if (!a) return;
  let u; try { u = new URL(a.href, location.href); } catch { return; }
  if (u.origin === location.origin || !/^(https?|mailto|slack|linear):$/.test(u.protocol)) return;
  e.preventDefault();
  location.href = u.href;
}, true);"#
                .to_string(),
        )
        .on_navigation(|_webview, url| {
            let local = matches!(url.host_str(), Some("127.0.0.1") | Some("localhost")) || url.scheme() == "tauri";
            if local || !matches!(url.scheme(), "http" | "https" | "mailto" | "slack" | "linear") {
                return true;
            }
            let _ = std::process::Command::new("open").arg(url.as_str()).spawn();
            false
        })
        .build()
}

/// Server URL; TODOS_URL points the app at a test server.
static BASE: LazyLock<String> =
    LazyLock::new(|| std::env::var("TODOS_URL").unwrap_or_else(|_| "http://127.0.0.1:4747".into()).trim_end_matches('/').into());

/// Data home: TODOS_HOME, else $XDG_DATA_HOME/todos, else ~/.local/share/todos.
fn todos_home() -> PathBuf {
    let env = |k: &str| std::env::var(k).ok().filter(|v| !v.is_empty());
    if let Some(h) = env("TODOS_HOME") {
        return PathBuf::from(h);
    }
    let data = env("XDG_DATA_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(env("HOME").unwrap_or_default()).join(".local/share"));
    data.join("todos")
}

/// <data home>/desktop.json. A missing file or key keeps the default.
#[derive(Deserialize, Default)]
struct Config {
    hotkey: Option<String>,
    /// true adds a login item, false removes it, absent leaves login items alone.
    autostart: Option<bool>,
}

fn config() -> Config {
    let path = todos_home().join("desktop.json");
    match std::fs::read_to_string(&path) {
        Ok(s) => serde_json::from_str(&s).unwrap_or_else(|e| {
            eprintln!("ignoring {}: {e}", path.display());
            Config::default()
        }),
        Err(_) => Config::default(),
    }
}

/// Open todos that are overdue or whose reminder time has passed.
fn attention_count() -> Result<usize, String> {
    let todos: Vec<Value> = ureq::get(&format!("{}/api/todos", *BASE))
        .timeout(Duration::from_secs(5))
        .call()
        .map_err(|e| e.to_string())?
        .into_json()
        .map_err(|e| e.to_string())?;
    let now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let past = |t: &Value, k: &str| t[k].as_str().is_some_and(|v| v <= now.as_str());
    Ok(todos
        .iter()
        .filter(|t| matches!(t["status"].as_str(), Some("open" | "in_progress")))
        .filter(|t| past(t, "due_at") || past(t, "remind_at"))
        .count())
}

fn refresh_tray(app: &AppHandle) {
    let Some(tray) = app.tray_by_id("main") else { return };
    let (title, tip) = match attention_count() {
        Ok(0) => (String::new(), "Todos: nothing needs attention".to_string()),
        Ok(n) => (n.to_string(), format!("Todos: {n} overdue or needing attention")),
        Err(e) => ("!".to_string(), format!("Todos server unreachable: {e}")),
    };
    let _ = tray.set_title(Some(title));
    let _ = tray.set_tooltip(Some(tip));
}

fn show_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

/// Size and position only; whether the dashboard shows at launch is up to main().
const STATE: StateFlags = StateFlags::SIZE.union(StateFlags::POSITION).union(StateFlags::MAXIMIZED);

/// When Quick Add last appeared. Activating the app can hand key focus to the dashboard right after.
static SHOWN_AT: Mutex<Option<Instant>> = Mutex::new(None);

fn toggle_quickadd(app: &AppHandle) {
    let Some(w) = app.get_webview_window("quickadd") else { return };
    if w.is_visible().unwrap_or(false) {
        hide_panel(app.clone());
        return;
    }
    *SHOWN_AT.lock().unwrap() = Some(Instant::now());
    let _ = w.center();
    let _ = w.show();
    let _ = w.set_focus();
}

/// Hide Quick Add; with no dashboard on screen, hand focus back to the previous app.
#[tauri::command]
fn hide_panel(app: AppHandle) {
    if let Some(w) = app.get_webview_window("quickadd") {
        let _ = w.hide();
    }
    let main_visible = app.get_webview_window("main").is_some_and(|w| w.is_visible().unwrap_or(false));
    #[cfg(target_os = "macos")]
    if !main_visible {
        let _ = app.hide();
    }
}

/// POST the raw line to /api/capture; the server parses it (regex tokens plus the on-device model) and creates the todo.
#[tauri::command]
fn add_todo(app: AppHandle, text: String) -> Result<Value, String> {
    let res = ureq::post(&format!("{}/api/capture", *BASE))
        .timeout(Duration::from_secs(8))
        .send_json(serde_json::json!({ "text": text }));
    let todo: Value = match res {
        Ok(r) => r.into_json().map_err(|e| e.to_string())?,
        Err(ureq::Error::Status(_, r)) => {
            let body: Value = r.into_json().unwrap_or_default();
            return Err(body["error"].as_str().unwrap_or("request failed").to_string());
        }
        Err(e) => return Err(format!("server unreachable: {e}")),
    };
    thread::spawn(move || refresh_tray(&app));
    Ok(todo)
}

fn main() {
    let cfg = config();
    let hotkey = cfg.hotkey.clone().unwrap_or_else(|| "Ctrl+Alt+T".into());
    let app = tauri::Builder::default()
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_state_flags(STATE)
                .with_denylist(&["quickadd"])
                .build(),
        )
        .plugin(external_links())
        .plugin(tauri_plugin_autostart::init(MacosLauncher::AppleScript, None))
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, _, event| {
                    if event.state() == ShortcutState::Pressed {
                        toggle_quickadd(app);
                    }
                })
                .build(),
        )
        .invoke_handler(tauri::generate_handler![add_todo, hide_panel])
        .setup(move |app| {
            let handle = app.handle().clone();
            if let Some(w) = app.get_webview_window("quickadd") { let _ = w.set_shadow(false); }
            if let (Ok(url), Some(w)) = (std::env::var("TODOS_URL"), app.get_webview_window("main")) {
                let _ = w.navigate(url.parse()?);
            }
            match hotkey.parse::<Shortcut>() {
                Ok(sc) => {
                    if let Err(e) = app.global_shortcut().register(sc) {
                        eprintln!("hotkey {hotkey} not registered: {e}");
                    }
                }
                Err(e) => eprintln!("bad hotkey {hotkey:?}: {e}"),
            }
            match cfg.autostart {
                Some(true) => { let _ = app.autolaunch().enable(); }
                Some(false) => { let _ = app.autolaunch().disable(); }
                None => {}
            }

            let open = MenuItem::with_id(app, "open", "Open Todos", true, None::<&str>)?;
            let quick = MenuItem::with_id(app, "quick", "Quick Add", true, Some(hotkey.as_str()))?;
            let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
            TrayIconBuilder::with_id("main")
                .icon_templated(Image::from_bytes(include_bytes!("../icons/tray.png"))?)
                .menu(&Menu::with_items(app, &[&open, &quick, &quit])?)
                .show_menu_on_left_click(true)
                .on_menu_event(|app, e| match e.id.as_ref() {
                    "open" => show_main(app),
                    "quick" => toggle_quickadd(app),
                    "quit" => {
                        let _ = app.save_window_state(STATE);
                        app.exit(0);
                    }
                    _ => {}
                })
                .build(app)?;

            let h = handle.clone();
            thread::spawn(move || loop {
                refresh_tray(&h);
                thread::sleep(Duration::from_secs(30));
            });

            if std::env::args().any(|a| a == "--quick-add") {
                toggle_quickadd(&handle);
            } else {
                show_main(&handle);
            }
            Ok(())
        })
        .on_window_event(|window, event| match (window.label(), event) {
            ("main", WindowEvent::CloseRequested { api, .. }) => {
                api.prevent_close();
                let _ = window.app_handle().save_window_state(STATE);
                let _ = window.hide();
            }
            ("quickadd", WindowEvent::Focused(false)) if window.is_visible().unwrap_or(false) => {
                let just_shown = SHOWN_AT.lock().unwrap().is_some_and(|t| t.elapsed() < Duration::from_millis(600));
                if just_shown {
                    let _ = window.set_focus();
                } else {
                    hide_panel(window.app_handle().clone());
                }
            }
            _ => {}
        })
        .build(tauri::generate_context!())
        .expect("failed to build Todos");

    app.run(|app, event| {
        #[cfg(target_os = "macos")]
        if let RunEvent::Reopen { has_visible_windows: false, .. } = event {
            show_main(app);
        }
        if let RunEvent::ExitRequested { .. } = event {
            let _ = app.save_window_state(STATE);
        }
    });
}
