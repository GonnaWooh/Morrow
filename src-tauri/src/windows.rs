// secondary window lifecycle, snapshot handoff, and binary blob relay for same-vault multi-window
#![cfg_attr(mobile, allow(dead_code, unused_imports, unused_variables))]

use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, Runtime, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder,
};
use tauri_plugin_opener::OpenerExt;
use tokio::sync::oneshot;

const MAX_BLOBS: usize = 64;
const MAX_BLOB_BYTES: usize = 100 * 1024 * 1024;
const ALLOWED_EVENTS: &[&str] = &[
    "window:delta",
    "window:command",
    "window:command-error",
    "window:rpc",
    "window:rpc-reply",
    "window:meta-changed",
    "window:switch-vault",
    "window:import",
    "window:notifications",
    "window:presence",
];

static NEXT_WINDOW_ID: AtomicU64 = AtomicU64::new(1);
static NEXT_BLOB_ID: AtomicU64 = AtomicU64::new(1);
static NEXT_SNAPSHOT_ID: AtomicU64 = AtomicU64::new(1);
static MAIN_HIDDEN: AtomicBool = AtomicBool::new(false);

#[derive(Default)]
struct WindowRegistry {
    secondary: HashSet<String>,
    closing: HashSet<String>,
    ready_to_close: HashSet<String>,
}

fn registry() -> &'static Mutex<WindowRegistry> {
    static REGISTRY: OnceLock<Mutex<WindowRegistry>> = OnceLock::new();
    REGISTRY.get_or_init(|| Mutex::new(WindowRegistry::default()))
}

fn pending_snapshots() -> &'static Mutex<HashMap<String, oneshot::Sender<Vec<u8>>>> {
    static PENDING: OnceLock<Mutex<HashMap<String, oneshot::Sender<Vec<u8>>>>> = OnceLock::new();
    PENDING.get_or_init(|| Mutex::new(HashMap::new()))
}

#[derive(Default)]
struct BlobStore {
    order: VecDeque<String>,
    items: HashMap<String, Vec<u8>>,
}

impl BlobStore {
    fn insert(&mut self, id: String, bytes: Vec<u8>) {
        while self.order.len() >= MAX_BLOBS {
            if let Some(oldest) = self.order.pop_front() {
                self.items.remove(&oldest);
            }
        }
        self.order.push_back(id.clone());
        self.items.insert(id, bytes);
    }

    fn take(&mut self, id: &str) -> Option<Vec<u8>> {
        let bytes = self.items.remove(id)?;
        self.order.retain(|item| item != id);
        Some(bytes)
    }

    fn clear(&mut self) {
        self.order.clear();
        self.items.clear();
    }
}

fn blobs() -> &'static Mutex<BlobStore> {
    static STORE: OnceLock<Mutex<BlobStore>> = OnceLock::new();
    STORE.get_or_init(|| Mutex::new(BlobStore::default()))
}

pub fn sanitize_hash(hash: Option<&str>) -> String {
    let Some(untrimmed) = hash else {
        return "#/".to_string();
    };
    if untrimmed.chars().any(char::is_control) {
        return "#/".to_string();
    }
    let raw = untrimmed.trim();
    if raw.is_empty() || !raw.starts_with("#/") || raw.len() > 2048 {
        return "#/".to_string();
    }
    raw.to_string()
}

pub fn is_allowed_event(event: &str) -> bool {
    ALLOWED_EVENTS.contains(&event)
}

pub fn is_secondary_label(label: &str) -> bool {
    label.starts_with("window-")
}

pub fn should_restore_main(main_hidden: bool, main_visible: bool, main_minimized: bool) -> bool {
    main_hidden || !main_visible || main_minimized
}

pub fn secondary_labels() -> Vec<String> {
    let guard = registry()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    let mut labels: Vec<String> = guard.secondary.iter().cloned().collect();
    labels.sort();
    labels
}

pub fn has_secondary() -> bool {
    let guard = registry()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    !guard.secondary.is_empty()
}

pub fn is_main_hidden() -> bool {
    MAIN_HIDDEN.load(Ordering::SeqCst)
}

pub fn set_main_hidden(hidden: bool) {
    MAIN_HIDDEN.store(hidden, Ordering::SeqCst);
}

pub fn register_secondary(label: &str) -> usize {
    let mut guard = registry()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    guard.secondary.insert(label.to_string());
    guard.closing.remove(label);
    guard.ready_to_close.remove(label);
    guard.secondary.len()
}

pub fn begin_close(label: &str) -> bool {
    let mut guard = registry()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    guard.closing.insert(label.to_string())
}

pub fn is_closing(label: &str) -> bool {
    let guard = registry()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    guard.closing.contains(label)
}

pub fn clear_closing(label: &str) {
    let mut guard = registry()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    guard.closing.remove(label);
}

pub fn mark_close_ready(label: &str) {
    let mut guard = registry()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    guard.closing.remove(label);
    guard.ready_to_close.insert(label.to_string());
}

pub fn is_close_ready(label: &str) -> bool {
    let guard = registry()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    guard.ready_to_close.contains(label)
}

// returns (should_close_hidden_main, remaining_secondary_count)
pub fn finish_destroyed(label: &str) -> (bool, usize) {
    let mut guard = registry()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    guard.secondary.remove(label);
    guard.closing.remove(label);
    guard.ready_to_close.remove(label);
    let remaining = guard.secondary.len();
    (is_main_hidden() && remaining == 0, remaining)
}

fn notify_presence<R: Runtime>(app: &AppHandle<R>, count: usize) {
    let _ = app.emit_to("main", "window:presence", json!({ "count": count }));
}

pub fn is_outside_rect(
    cursor_x: f64,
    cursor_y: f64,
    win_x: f64,
    win_y: f64,
    win_w: f64,
    win_h: f64,
    margin: f64,
) -> bool {
    cursor_x < win_x - margin
        || cursor_y < win_y - margin
        || cursor_x > win_x + win_w + margin
        || cursor_y > win_y + win_h + margin
}

fn clamp_to_bounds(
    x: i32,
    y: i32,
    win_w: i32,
    bounds_x: i32,
    bounds_y: i32,
    bounds_w: i32,
    bounds_h: i32,
) -> (i32, i32) {
    let max_x = bounds_x + (bounds_w - win_w).max(0);
    let max_y = bounds_y + (bounds_h - 60).max(0);
    (x.clamp(bounds_x, max_x), y.clamp(bounds_y, max_y))
}

pub fn register_snapshot_request() -> (String, oneshot::Receiver<Vec<u8>>) {
    let id = format!("snap-{}", NEXT_SNAPSHOT_ID.fetch_add(1, Ordering::SeqCst));
    let (send, recv) = oneshot::channel();
    let mut pending = pending_snapshots()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    pending.insert(id.clone(), send);
    (id, recv)
}

pub fn cancel_snapshot_request(id: &str) {
    let mut pending = pending_snapshots()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    pending.remove(id);
}

pub fn provide_snapshot(id: &str, bytes: Vec<u8>) -> Result<(), String> {
    let sender = {
        let mut pending = pending_snapshots()
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        pending.remove(id)
    };
    let Some(sender) = sender else {
        return Err("Snapshot request is no longer waiting.".into());
    };
    sender
        .send(bytes)
        .map_err(|_| "Snapshot requester closed before receiving data.".into())
}

pub fn stash_blob(bytes: Vec<u8>) -> Result<String, String> {
    if bytes.len() > MAX_BLOB_BYTES {
        return Err("File is too large to transfer between windows.".into());
    }
    let id = format!("blob-{}", NEXT_BLOB_ID.fetch_add(1, Ordering::SeqCst));
    let mut store = blobs().lock().unwrap_or_else(|poison| poison.into_inner());
    store.insert(id.clone(), bytes);
    Ok(id)
}

pub fn take_blob(id: &str) -> Result<Vec<u8>, String> {
    let mut store = blobs().lock().unwrap_or_else(|poison| poison.into_inner());
    store
        .take(id)
        .ok_or_else(|| "Transferred file not found.".into())
}

pub fn clear_ephemeral() {
    pending_snapshots()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
        .clear();
    blobs()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
        .clear();
}

pub fn window_script(
    info_script: &str,
    label: &str,
    role: &str,
    initial_hash: Option<&str>,
) -> String {
    let meta = json!({
        "label": label,
        "role": role,
        "initialHash": initial_hash,
    });
    format!(
        "{info_script} Object.defineProperty(window, '__MORROW_WINDOW__', {{ value: Object.freeze({meta}) }});"
    )
}

pub fn emit_to_target<R: Runtime>(
    app: &AppHandle<R>,
    target: &str,
    event: &str,
    payload: Value,
) -> Result<(), String> {
    if !is_allowed_event(event) {
        return Err("Event is not allowed.".into());
    }
    if target == "all-secondary" {
        for label in secondary_labels() {
            let _ = app.emit_to(&label, event, payload.clone());
        }
        return Ok(());
    }
    if target != "main" && !secondary_labels().iter().any(|label| label == target) {
        return Err("Unknown target window.".into());
    }
    app.emit_to(target, event, payload)
        .map_err(|error| error.to_string())
}

pub fn any_window_focused<R: Runtime>(app: &AppHandle<R>) -> bool {
    app.webview_windows().iter().any(|(label, window)| {
        (label == "main" || is_secondary_label(label)) && window.is_focused().unwrap_or(false)
    })
}

pub fn reset_secondary_windows<R: Runtime>(app: &AppHandle<R>) {
    for label in secondary_labels() {
        mark_close_ready(&label);
        if let Some(window) = app.get_webview_window(&label) {
            let _ = window.close();
        } else {
            let (_, count) = finish_destroyed(&label);
            notify_presence(app, count);
        }
    }
}

pub fn complete_main_close<R: Runtime>(app: &AppHandle<R>) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    if has_secondary() {
        set_main_hidden(true);
        clear_closing("main");
        let _ = window.hide();
    } else {
        set_main_hidden(false);
        mark_close_ready("main");
        let _ = window.close();
    }
}

#[cfg(desktop)]
fn spawn_position<R: Runtime>(
    app: &AppHandle<R>,
    invoking: &WebviewWindow<R>,
    drop_at: Option<(f64, f64)>,
) -> Option<PhysicalPosition<i32>> {
    let scale = invoking.scale_factor().unwrap_or(1.0);
    let win_w = (1280.0 * scale).round() as i32;
    let (raw_x, raw_y) = if let Some((cx, cy)) = drop_at {
        (
            (cx - 100.0 * scale).round() as i32,
            (cy - 24.0 * scale).round() as i32,
        )
    } else {
        let pos = invoking.outer_position().ok()?;
        let offset = (32.0 * scale).round() as i32;
        (pos.x + offset, pos.y + offset)
    };
    if let Ok(monitors) = app.available_monitors() {
        if let Some(monitor) = monitors.iter().find(|monitor| {
            let p = monitor.position();
            let s = monitor.size();
            raw_x >= p.x
                && raw_y >= p.y
                && raw_x < p.x + s.width as i32
                && raw_y < p.y + s.height as i32
        }) {
            let p = monitor.position();
            let s = monitor.size();
            let (cx, cy) = clamp_to_bounds(
                raw_x,
                raw_y,
                win_w,
                p.x,
                p.y,
                s.width as i32,
                s.height as i32,
            );
            return Some(PhysicalPosition::new(cx, cy));
        }
    }
    Some(PhysicalPosition::new(raw_x, raw_y))
}

#[cfg(desktop)]
pub fn create_secondary_window<R: Runtime>(
    app: &AppHandle<R>,
    invoking: &WebviewWindow<R>,
    hash: Option<&str>,
    drop_at: Option<(f64, f64)>,
    info_script: &str,
) -> Result<String, String> {
    let label = format!("window-{}", NEXT_WINDOW_ID.fetch_add(1, Ordering::SeqCst));
    let safe_hash = sanitize_hash(hash);
    let script = window_script(info_script, &label, "secondary", Some(&safe_hash));
    let handle = app.clone();
    let builder = WebviewWindowBuilder::new(app, &label, WebviewUrl::App("index.html".into()))
        .title("Morrow")
        .inner_size(1280.0, 820.0)
        .min_inner_size(520.0, 420.0)
        .visible(false)
        .initialization_script(script)
        .disable_drag_drop_handler()
        .on_navigation(move |url| {
            let internal = matches!(url.scheme(), "tauri" | "morrow-file")
                || url
                    .host_str()
                    .is_some_and(|host| host.ends_with(".localhost") || host == "localhost");
            if !internal && crate::framed(url.as_str()) {
                return true;
            }
            if !internal && crate::is_external_url(url.as_str()) {
                let _ = handle.opener().open_url(url.as_str(), None::<&str>);
            }
            internal
        });
    let builder = builder.decorations(cfg!(target_os = "macos"));
    #[cfg(windows)]
    let builder = builder.additional_browser_args(&crate::native::browser_args());
    #[cfg(target_os = "macos")]
    let builder = builder
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true)
        .traffic_light_position(tauri::LogicalPosition::new(16.0, 21.0));
    let window = builder.build().map_err(|error| error.to_string())?;
    if let Some(pos) = spawn_position(app, invoking, drop_at) {
        let _ = window.set_position(pos);
    }
    let dark = matches!(window.theme(), Ok(tauri::Theme::Dark));
    let _ = window.set_background_color(Some(if dark { crate::DARK } else { crate::LIGHT }));
    crate::native::setup_webview(&window);
    let count = register_secondary(&label);
    notify_presence(app, count);
    let _ = window.show();
    let _ = window.set_focus();

    let app_for_event = app.clone();
    let event_label = label.clone();
    window.on_window_event(move |event| match event {
        tauri::WindowEvent::CloseRequested { api, .. } => {
            if is_close_ready(&event_label) {
                return;
            }
            api.prevent_close();
            if !begin_close(&event_label) {
                return;
            }
            let _ = app_for_event.emit_to(
                &event_label,
                "morrow:command",
                "app.prepareToClose".to_string(),
            );
            let later_app = app_for_event.clone();
            let later_label = event_label.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_secs(5)).await;
                if is_closing(&later_label) {
                    mark_close_ready(&later_label);
                    if let Some(win) = later_app.get_webview_window(&later_label) {
                        let _ = win.close();
                    }
                }
            });
        }
        tauri::WindowEvent::Destroyed => {
            let (close_main, count) = finish_destroyed(&event_label);
            notify_presence(&app_for_event, count);
            if close_main {
                if let Some(main) = app_for_event.get_webview_window("main") {
                    set_main_hidden(false);
                    let _ = main.close();
                }
            }
        }
        _ => {}
    });
    Ok(label)
}

#[cfg(desktop)]
pub fn detach_tab_if_outside<R: Runtime>(
    app: &AppHandle<R>,
    invoking: &WebviewWindow<R>,
    hash: Option<&str>,
    info_script: &str,
) -> Result<Option<String>, String> {
    let cursor = app.cursor_position().map_err(|error| error.to_string())?;
    let pos = invoking
        .outer_position()
        .map_err(|error| error.to_string())?;
    let size = invoking.outer_size().map_err(|error| error.to_string())?;
    let scale = invoking.scale_factor().unwrap_or(1.0);
    let margin = 16.0 * scale;
    if !is_outside_rect(
        cursor.x,
        cursor.y,
        pos.x as f64,
        pos.y as f64,
        size.width as f64,
        size.height as f64,
        margin,
    ) {
        return Ok(None);
    }
    let label =
        create_secondary_window(app, invoking, hash, Some((cursor.x, cursor.y)), info_script)?;
    Ok(Some(label))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitizes_window_hashes() {
        assert_eq!(sanitize_hash(None), "#/");
        assert_eq!(sanitize_hash(Some("")), "#/");
        assert_eq!(sanitize_hash(Some("https://evil.com")), "#/");
        assert_eq!(sanitize_hash(Some("#/page/abc\n")), "#/");
        assert_eq!(
            sanitize_hash(Some("#/page/abc?anchor=top")),
            "#/page/abc?anchor=top"
        );
        assert_eq!(sanitize_hash(Some("#/journal")), "#/journal");
    }

    #[test]
    fn detects_drop_outside_window_rect() {
        assert!(!is_outside_rect(100.0, 100.0, 0.0, 0.0, 800.0, 600.0, 16.0));
        assert!(!is_outside_rect(-10.0, 100.0, 0.0, 0.0, 800.0, 600.0, 16.0));
        assert!(is_outside_rect(-20.0, 100.0, 0.0, 0.0, 800.0, 600.0, 16.0));
        assert!(is_outside_rect(820.0, 100.0, 0.0, 0.0, 800.0, 600.0, 16.0));
        assert!(is_outside_rect(100.0, 620.0, 0.0, 0.0, 800.0, 600.0, 16.0));
    }

    #[test]
    fn clamps_spawn_position_into_monitor() {
        assert_eq!(clamp_to_bounds(-50, -30, 800, 0, 0, 1920, 1080), (0, 0));
        assert_eq!(
            clamp_to_bounds(1800, 1070, 800, 0, 0, 1920, 1080),
            (1120, 1020)
        );
    }

    #[test]
    fn blob_stash_is_single_use_and_bounded() {
        let mut store = BlobStore::default();
        store.insert("b1".into(), vec![1, 2, 3]);
        assert_eq!(store.take("b1"), Some(vec![1, 2, 3]));
        assert_eq!(store.take("b1"), None);
        for i in 0..=MAX_BLOBS {
            store.insert(format!("k{i}"), vec![i as u8]);
        }
        assert_eq!(store.take("k0"), None);
        assert_eq!(
            store.take(&format!("k{MAX_BLOBS}")),
            Some(vec![MAX_BLOBS as u8])
        );
    }

    #[test]
    fn tracks_allowed_events() {
        assert!(is_allowed_event("window:delta"));
        assert!(is_allowed_event("window:rpc"));
        assert!(!is_allowed_event("morrow:capture-text"));
        assert!(!is_allowed_event("vault:changes"));
    }

    #[test]
    fn relaunch_restores_hidden_or_minimized_main_else_opens_secondary() {
        assert!(should_restore_main(true, false, false));
        assert!(should_restore_main(true, true, false));
        assert!(should_restore_main(false, false, false));
        assert!(should_restore_main(false, true, true));
        assert!(!should_restore_main(false, true, false));
    }
}
