use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex};

use serde::{Deserialize, Serialize};
use tauri::{
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, PhysicalPosition, PhysicalSize,
    State, WebviewUrl, WebviewWindowBuilder,
};
use tokio::sync::Mutex;

const PIP_LABEL: &str = "harbor-pip";

#[derive(Debug, Clone)]
struct WindowSnapshot {
    width: u32,
    height: u32,
    x: i32,
    y: i32,
    always_on_top: bool,
    maximized: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PipSubtitle {
    pub url: String,
    pub lang: Option<String>,
    pub label: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PipSession {
    pub url: String,
    pub start_at_sec: f64,
    pub playing: bool,
    pub volume: f64,
    pub muted: bool,
    pub title: Option<String>,
    pub subtitle: Option<String>,
    pub subtitles: Vec<PipSubtitle>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PipExitState {
    pub position_sec: f64,
    pub playing: bool,
}

pub struct PipState {
    session: Arc<StdMutex<Option<PipSession>>>,
    snapshot: Arc<Mutex<Option<WindowSnapshot>>>,
    pip_bounds: Arc<StdMutex<Option<crate::pip_bounds::PipBounds>>>,
    transition: Arc<Mutex<()>>,
    window_pip_active: Arc<AtomicBool>,
}

impl PipState {
    pub fn new() -> Self {
        Self {
            session: Arc::new(StdMutex::new(None)),
            snapshot: Arc::new(Mutex::new(None)),
            pip_bounds: Arc::new(StdMutex::new(None)),
            transition: Arc::new(Mutex::new(())),
            window_pip_active: Arc::new(AtomicBool::new(false)),
        }
    }
}

pub fn record_resize_pip_bounds(app: &AppHandle) {
    let Some(state) = app.try_state::<PipState>() else {
        return;
    };
    if !state.window_pip_active.load(Ordering::SeqCst) {
        return;
    }
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    if let Some(bounds) = crate::pip_bounds::capture_window_bounds(&window) {
        if let Ok(mut g) = state.pip_bounds.lock() {
            *g = Some(bounds);
        }
    }
}

pub fn persist_resize_pip_bounds(app: &AppHandle) {
    let Some(state) = app.try_state::<PipState>() else {
        return;
    };
    if !state.window_pip_active.load(Ordering::SeqCst) {
        return;
    }
    let bounds = app
        .get_webview_window("main")
        .and_then(|w| crate::pip_bounds::capture_window_bounds(&w))
        .or_else(|| state.pip_bounds.lock().ok().and_then(|g| *g));
    if let Some(bounds) = bounds {
        if let Ok(mut g) = state.pip_bounds.lock() {
            *g = Some(bounds);
        }
        crate::pip_bounds::save(app, crate::pip_bounds::PipKind::Resize, bounds);
    }
}

pub fn window_pip_is_active(app: &AppHandle) -> bool {
    app.try_state::<PipState>()
        .map(|s| s.window_pip_active.load(Ordering::SeqCst))
        .unwrap_or(false)
}

#[tauri::command]
pub fn window_pip_active(state: State<'_, PipState>) -> bool {
    state.window_pip_active.load(Ordering::SeqCst)
}

#[tauri::command]
pub async fn pip_open(
    app: AppHandle,
    state: State<'_, PipState>,
    session: PipSession,
) -> Result<(), String> {
    {
        let mut g = state.session.lock().map_err(|e| e.to_string())?;
        *g = Some(session);
    }

    if let Some(existing) = app.get_webview_window(PIP_LABEL) {
        let _ = existing.set_focus();
        let _ = app.emit_to(PIP_LABEL, "pip://session-replaced", ());
        return Ok(());
    }

    let app_for_window = app.clone();
    // WebView2 creation must run outside the UI event loop, as for the mpv PiP window.
    let result = tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        let url = WebviewUrl::App("index.html?pip=1".into());
        let builder = WebviewWindowBuilder::new(&app_for_window, PIP_LABEL, url)
            .title("Harbor PiP")
            .inner_size(560.0, 360.0)
            .position(200.0, 200.0)
            .resizable(true)
            .always_on_top(true)
            .decorations(false)
            .skip_taskbar(false)
            .visible(true)
            .focused(true);
        let window = crate::browser_args::match_main(&app_for_window, builder)
            .build()
            .map_err(|e| format!("build: {e}"))?;
        window.on_window_event(move |event| {
            if matches!(event, tauri::WindowEvent::Destroyed) {
                let state = app_for_window.state::<PipState>();
                let had_session = state
                    .session
                    .lock()
                    .map(|mut session| session.take().is_some())
                    .unwrap_or(false);
                // pip_close takes the session first; OS close also releases it exactly once.
                if had_session {
                    let _ = app_for_window.emit_to(
                        "main",
                        "pip://closed",
                        PipExitState {
                            position_sec: 0.0,
                            playing: false,
                        },
                    );
                }
            }
        });
        Ok(())
    })
    .await
    .map_err(|e| format!("pip window worker: {e}"))
    .and_then(|result| result);
    if result.is_err() {
        state.session.lock().map_err(|e| e.to_string())?.take();
    }
    result
}

#[tauri::command]
pub async fn pip_get_session(state: State<'_, PipState>) -> Result<Option<PipSession>, String> {
    let g = state.session.lock().map_err(|e| e.to_string())?;
    Ok(g.clone())
}

#[tauri::command]
pub async fn pip_close(
    app: AppHandle,
    state: State<'_, PipState>,
    exit: Option<PipExitState>,
) -> Result<(), String> {
    {
        let mut g = state.session.lock().map_err(|e| e.to_string())?;
        *g = None;
    }
    if let Some(w) = app.get_webview_window(PIP_LABEL) {
        w.close().map_err(|e| e.to_string())?;
    }
    if let Some(e) = exit {
        let _ = app.emit_to("main", "pip://closed", e);
    } else {
        let _ = app.emit_to(
            "main",
            "pip://closed",
            PipExitState {
                position_sec: 0.0,
                playing: false,
            },
        );
    }
    Ok(())
}

#[tauri::command]
pub async fn pip_publish_state(app: AppHandle, exit: PipExitState) -> Result<(), String> {
    let _ = app.emit_to("main", "pip://state", exit);
    Ok(())
}

#[tauri::command]
pub async fn window_pip_enter(app: AppHandle, state: State<'_, PipState>) -> Result<(), String> {
    let _transition = state.transition.lock().await;
    if state.window_pip_active.load(Ordering::SeqCst) {
        let _ = app.emit_to("main", "pip://entered", ());
        return Ok(());
    }

    let main = app
        .get_webview_window("main")
        .ok_or_else(|| "main window missing".to_string())?;

    let scale = main.scale_factor().unwrap_or(1.0);
    let size = main
        .inner_size()
        .map_err(|e| format!("inner_size: {}", e))?;
    let pos = main
        .outer_position()
        .map_err(|e| format!("outer_position: {}", e))?;
    let on_top = main.is_always_on_top().unwrap_or(false);
    let maximized = main.is_maximized().unwrap_or(false);

    let saved_snapshot = WindowSnapshot {
        width: size.width,
        height: size.height,
        x: pos.x,
        y: pos.y,
        always_on_top: on_top,
        maximized,
    };

    if maximized {
        let _ = main.unmaximize();
    }

    let saved_pip_bounds = state
        .pip_bounds
        .lock()
        .ok()
        .and_then(|g| *g)
        .or_else(|| crate::pip_bounds::load(&app, crate::pip_bounds::PipKind::Resize));
    let resolved_bounds = saved_pip_bounds.and_then(|saved| {
        let monitors = crate::pip_bounds::available_work_areas(&main);
        let fallback = crate::pip_bounds::fallback_work_area(Some(&main), &main);
        crate::pip_bounds::resolve_bounds(&monitors, fallback, saved, 360.0, 240.0)
    });

    let pip_w = 480.0_f64;
    let pip_h = 320.0_f64;
    let monitor = main.current_monitor().ok().flatten();
    let (mon_x, mon_y, mon_w, mon_h) = if let Some(m) = monitor {
        let mp = m.position().to_logical::<f64>(scale);
        let ms = m.size().to_logical::<f64>(scale);
        (mp.x, mp.y, ms.width, ms.height)
    } else {
        (0.0, 0.0, 1920.0, 1080.0)
    };
    let mut target_x = mon_x + mon_w - pip_w - 24.0;
    let mut target_y = mon_y + mon_h - pip_h - 56.0;
    if !target_x.is_finite() {
        target_x = mon_x;
    }
    if !target_y.is_finite() {
        target_y = mon_y;
    }
    target_x = target_x.clamp(mon_x, (mon_x + mon_w - pip_w).max(mon_x));
    target_y = target_y.clamp(mon_y, (mon_y + mon_h - pip_h).max(mon_y));

    {
        let mut g = state.snapshot.lock().await;
        *g = Some(saved_snapshot);
    }

    let apply_result = (|| -> Result<(), String> {
        main.set_min_size(Some(LogicalSize::new(360.0, 240.0)))
            .map_err(|e| format!("set_min_size: {}", e))?;
        main.set_always_on_top(true)
            .map_err(|e| format!("set_always_on_top: {}", e))?;
        if let Some((x, y, w, h)) = resolved_bounds {
            crate::pip_bounds::apply_physical_bounds(&main, x, y, w, h)?;
        } else {
            main.set_size(LogicalSize::new(pip_w, pip_h))
                .map_err(|e| format!("set_size: {}", e))?;
            main.set_position(LogicalPosition::new(target_x, target_y))
                .map_err(|e| format!("set_position: {}", e))?;
        }
        Ok(())
    })();
    if let Err(err) = apply_result {
        let mut g = state.snapshot.lock().await;
        g.take();
        return Err(err);
    }

    state.window_pip_active.store(true, Ordering::SeqCst);
    if let Some(bounds) = crate::pip_bounds::capture_window_bounds(&main) {
        if let Ok(mut g) = state.pip_bounds.lock() {
            *g = Some(bounds);
        }
    }
    let _ = main.set_focus();

    #[cfg(target_os = "macos")]
    {
        if let Ok(ns) = main.ns_window() {
            let ptr = ns as i64;
            let _ = app.run_on_main_thread(move || crate::pip_mac::enter_pip_window(ptr));
            // tauri #5566: in RELEASE builds macOS resets the window level + collection
            // behavior shortly after the resize, so a single set doesn't make the window
            // float over other apps. Re-assert it for ~1.5s, stopping early if PiP exits.
            let app2 = app.clone();
            let active = state.window_pip_active.clone();
            std::thread::spawn(move || {
                for _ in 0..8 {
                    std::thread::sleep(std::time::Duration::from_millis(180));
                    if !active.load(Ordering::SeqCst) {
                        break;
                    }
                    let p = ptr;
                    let _ = app2.run_on_main_thread(move || crate::pip_mac::enter_pip_window(p));
                }
            });
        }
    }

    let _ = app.emit_to("main", "pip://entered", ());

    Ok(())
}

#[tauri::command]
pub async fn window_pip_exit(app: AppHandle, state: State<'_, PipState>) -> Result<(), String> {
    let _transition = state.transition.lock().await;
    if !state.window_pip_active.swap(false, Ordering::SeqCst) {
        return Ok(());
    }

    let main = app
        .get_webview_window("main")
        .ok_or_else(|| "main window missing".to_string())?;

    let current_pip_bounds = crate::pip_bounds::capture_window_bounds(&main)
        .or_else(|| state.pip_bounds.lock().ok().and_then(|g| *g));
    if let Some(bounds) = current_pip_bounds {
        if let Ok(mut g) = state.pip_bounds.lock() {
            *g = Some(bounds);
        }
        crate::pip_bounds::save(&app, crate::pip_bounds::PipKind::Resize, bounds);
    }

    let saved = {
        let mut g = state.snapshot.lock().await;
        g.take()
    };

    if let Some(s) = saved {
        let _ = main.set_always_on_top(s.always_on_top || crate::tray::always_on_top_pref());
        if s.maximized {
            let _ = main.set_min_size(Some(LogicalSize::new(960.0, 600.0)));
            let _ = main.maximize();
        } else {
            let scale = main.scale_factor().unwrap_or(1.0);
            let min_w = (960.0 * scale).round() as u32;
            let min_h = (600.0 * scale).round() as u32;
            let _ = main.set_size(PhysicalSize::new(
                s.width.max(min_w),
                s.height.max(min_h),
            ));
            let _ = main.set_position(PhysicalPosition::new(s.x, s.y));
            let _ = main.set_min_size(Some(LogicalSize::new(960.0, 600.0)));
        }
    } else {
        let _ = main.set_always_on_top(crate::tray::always_on_top_pref());
        let _ = main.set_size(LogicalSize::new(1280.0, 800.0));
        let _ = main.set_min_size(Some(LogicalSize::new(960.0, 600.0)));
        let _ = main.center();
    }
    let _ = main.set_focus();

    #[cfg(target_os = "macos")]
    {
        if let Ok(ns) = main.ns_window() {
            let ptr = ns as i64;
            let _ = app.run_on_main_thread(move || crate::pip_mac::exit_pip_window(ptr));
            // Mirror the enter re-assert so the restored normal level sticks too; stop if
            // the user re-enters PiP.
            let app2 = app.clone();
            let active = state.window_pip_active.clone();
            std::thread::spawn(move || {
                for _ in 0..3 {
                    std::thread::sleep(std::time::Duration::from_millis(160));
                    if active.load(Ordering::SeqCst) {
                        break;
                    }
                    let p = ptr;
                    let _ = app2.run_on_main_thread(move || crate::pip_mac::exit_pip_window(p));
                }
            });
        }
    }

    let _ = app.emit_to("main", "pip://exited", ());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::PipState;
    use std::sync::atomic::Ordering;

    #[test]
    fn pip_state_initializes_inactive_with_empty_snapshot() {
        let state = PipState::new();
        assert!(!state.window_pip_active.load(Ordering::SeqCst));
        assert!(state.snapshot.try_lock().unwrap().is_none());
        assert!(state.transition.try_lock().is_ok());
    }
}
