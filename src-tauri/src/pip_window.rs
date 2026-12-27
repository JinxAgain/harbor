use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};
use tokio::sync::Mutex;

/// Distinct from pip.rs's `harbor-pip`, which is an HTML5 element that re-opens the
/// URL. This one hosts the live mpv surface instead.
pub const PIP_LABEL: &str = "harbor-video-pip";

#[derive(Default)]
pub struct PipWindowState {
    pub active: AtomicBool,
    pub transition: Mutex<()>,
    pub last_bounds: std::sync::Mutex<Option<crate::pip_bounds::PipBounds>>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PipTransitionPayload {
    pub active: bool,
    pub title: Option<String>,
    pub subtitle: Option<String>,
}

#[cfg(windows)]
mod win {
    use windows::core::BOOL;
    use windows::Win32::Foundation::{HWND, LPARAM, RECT};
    use windows::Win32::UI::WindowsAndMessaging::{
        EnumChildWindows, GetClassNameW, GetClientRect, GetWindowTextW, IsWindowVisible, SetParent,
        SetWindowPos, HWND_BOTTOM, SWP_HIDEWINDOW, SWP_NOACTIVATE, SWP_SHOWWINDOW,
    };

    unsafe extern "system" fn collect(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let mut class_buf = [0u16; 256];
        let class_len = GetClassNameW(hwnd, &mut class_buf);
        let class_name = String::from_utf16_lossy(&class_buf[..class_len as usize]);
        let mut title_buf = [0u16; 256];
        let title_len = GetWindowTextW(hwnd, &mut title_buf);
        let title = String::from_utf16_lossy(&title_buf[..title_len as usize]);
        let is_mpv = class_name == "mpv"
            || class_name.starts_with("mpv ")
            || (class_name.is_empty() && title.starts_with("Harbor"));
        if is_mpv {
            (*(lparam.0 as *mut Vec<isize>)).push(hwnd.0 as isize);
        }
        BOOL(1)
    }

    /// mpv can recreate its surface on a vo reinit, so it is looked up each time.
    pub fn mpv_children(parent: HWND) -> Vec<isize> {
        let mut found: Vec<isize> = Vec::new();
        let ptr = &mut found as *mut Vec<isize>;
        unsafe {
            let _ = EnumChildWindows(Some(parent), Some(collect), LPARAM(ptr as isize));
        }
        found
    }

    fn client_size(hwnd: HWND) -> (i32, i32) {
        let mut rc = RECT::default();
        let ok = unsafe { GetClientRect(hwnd, &mut rc).is_ok() };
        if ok && rc.right > 0 && rc.bottom > 0 {
            (rc.right, rc.bottom)
        } else {
            (1, 1)
        }
    }

    pub fn fill(children: &[isize], host: HWND, apply_passthrough: bool) {
        let (w, h) = client_size(host);
        for child in children {
            let target = HWND(*child as *mut _);
            if apply_passthrough {
                crate::mpv::ensure_embedded_mpv_child_passthrough(target);
            }
            unsafe {
                let _ = SetWindowPos(
                    target,
                    Some(HWND_BOTTOM),
                    0,
                    0,
                    w,
                    h,
                    SWP_NOACTIVATE | SWP_SHOWWINDOW,
                );
            }
        }
    }

    /// Moves the surface to another host. mpv keeps decoding throughout, which is the
    /// whole point: a second instance would re-open the stream and seek.
    /// When `force_hide` is false, each child's existing visibility is preserved so a
    /// stopped retained mpv child stays hidden on exit.
    pub fn reparent(
        children: &[isize],
        host: HWND,
        force_hide: bool,
        apply_passthrough: bool,
    ) -> Result<(), String> {
        let (w, h) = client_size(host);
        for child in children {
            let target = HWND(*child as *mut _);
            let was_visible = unsafe { IsWindowVisible(target).as_bool() };
            unsafe {
                SetParent(target, Some(host)).map_err(|e| format!("SetParent: {e}"))?;
            }
            if apply_passthrough {
                crate::mpv::ensure_embedded_mpv_child_passthrough(target);
            }
            let show_flag = if !force_hide && was_visible {
                SWP_SHOWWINDOW
            } else {
                SWP_HIDEWINDOW
            };
            unsafe {
                let _ = SetWindowPos(
                    target,
                    Some(HWND_BOTTOM),
                    0,
                    0,
                    w,
                    h,
                    SWP_NOACTIVATE | show_flag,
                );
            }
        }
        Ok(())
    }
}

/// Reparents any mpv child windows left inside `harbor-video-pip` after detached PiP
/// already exited (for example if mpv finished creating its HWND during exit).
#[cfg(windows)]
pub(crate) fn rescue_orphaned_windows_children(app: &AppHandle) -> bool {
    use windows::Win32::Foundation::HWND;
    if app
        .try_state::<PipWindowState>()
        .is_some_and(|s| s.active.load(Ordering::SeqCst))
    {
        return false;
    }
    let Some(pip) = app.get_webview_window(PIP_LABEL) else {
        return false;
    };
    let Some(main) = app.get_webview_window("main") else {
        return false;
    };
    let (Ok(pip_hwnd), Ok(main_hwnd)) = (pip.hwnd(), main.hwnd()) else {
        return false;
    };
    let children = win::mpv_children(HWND(pip_hwnd.0 as *mut _));
    if children.is_empty() {
        return false;
    }
    let ok = win::reparent(&children, HWND(main_hwnd.0 as *mut _), false, false).is_ok();
    if ok {
        eprintln!(
            "[harbor::pip_window] rescued {} orphaned mpv child window(s) back to main",
            children.len()
        );
    }
    ok
}

/// Moves the render target to `label`'s window without touching the mpv core, so the
/// decoder, the buffers and the position all survive the move.
#[cfg(any(target_os = "macos", target_os = "linux"))]
async fn retarget_render_with_ctx(
    app: &AppHandle,
    label: &str,
    ctx_addr: usize,
) -> Result<(), String> {
    let window = app
        .get_webview_window(label)
        .ok_or_else(|| format!("{label} window missing"))?;

    #[cfg(target_os = "macos")]
    {
        let ns_window_ptr = window
            .ns_window()
            .map_err(|e| format!("ns_window: {e:?}"))? as i64;
        let edr = crate::mpv::mac_edr_active();
        let (tx, rx) = std::sync::mpsc::sync_channel::<Result<(), String>>(1);
        let _ = app.run_on_main_thread(move || {
            let res = match std::ptr::NonNull::new(ctx_addr as *mut libmpv2_sys::mpv_handle) {
                // install replaces any stale embed itself, so the old host is released here.
                Some(p) => crate::mpv_render_mac::install(p, ns_window_ptr, edr),
                None => Err("null mpv ctx".into()),
            };
            let _ = tx.send(res);
        });
        return match rx.recv_timeout(std::time::Duration::from_millis(3000)) {
            Ok(result) => result,
            Err(e) => Err(format!("mac render retarget timeout: {e:?}")),
        };
    }

    #[cfg(target_os = "linux")]
    {
        let (tx, rx) = std::sync::mpsc::sync_channel::<Result<(), String>>(1);
        let _ = app.run_on_main_thread(move || {
            let res = (|| {
                let p = std::ptr::NonNull::new(ctx_addr as *mut libmpv2_sys::mpv_handle)
                    .ok_or_else(|| "null mpv ctx".to_string())?;
                // The GL area lives where the webview was, so the old host is restored
                // before the new one takes it over.
                crate::mpv_render_linux::uninstall()?;
                crate::mpv_render_linux::prepare(p)?;
                let gtk_window = window
                    .gtk_window()
                    .map_err(|e| format!("gtk_window: {e:?}"))?;
                let vbox = window
                    .default_vbox()
                    .map_err(|e| format!("default_vbox: {e:?}"))?;
                crate::mpv_render_linux::install(&gtk_window, &vbox)
            })();
            let _ = tx.send(res);
        });
        return match rx.recv_timeout(std::time::Duration::from_millis(3000)) {
            Ok(result) => result,
            Err(e) => Err(format!("linux render retarget timeout: {e:?}")),
        };
    }
}

async fn ensure_pip_window(app: &AppHandle) -> Result<(), String> {
    if app.get_webview_window(PIP_LABEL).is_some() {
        return Ok(());
    }
    let app_clone = app.clone();
    // WebView2 creation must not run inside the UI event loop: it can deadlock that loop,
    // including the tray and every other Harbor window.
    tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        let url = WebviewUrl::App("index.html?harbor-video-pip=1".into());
        let builder = WebviewWindowBuilder::new(&app_clone, PIP_LABEL, url)
            .title("Harbor")
            .inner_size(480.0, 270.0)
            .min_inner_size(240.0, 135.0)
            .resizable(true)
            .decorations(false)
            .skip_taskbar(true)
            .shadow(false)
            .visible(false)
            // Deliberately unowned. An owned window only floats above Harbor, and this
            // has to stay above whatever the viewer switches to.
            .always_on_top(true);
        // transparent() needs macos-private-api, so only Windows sets it here. The mac
        // and GTK render paths make their own webview see-through.
        #[cfg(windows)]
        let builder = builder.transparent(true);
        let builder = crate::browser_args::match_main(&app_clone, builder);
        let window = builder.build().map_err(|e| e.to_string())?;
        let app_for_event = app_clone.clone();
        let win_for_event = window.clone();
        window.on_window_event(move |event| match event {
            tauri::WindowEvent::Moved(_) | tauri::WindowEvent::Resized(_) => {
                let state = app_for_event.state::<PipWindowState>();
                if state.active.load(Ordering::SeqCst) {
                    if let Some(bounds) = crate::pip_bounds::capture_window_bounds(&win_for_event) {
                        if let Ok(mut g) = state.last_bounds.lock() {
                            *g = Some(bounds);
                        }
                    }
                }
            }
            tauri::WindowEvent::CloseRequested { api, .. } => {
                api.prevent_close();
                let app_h = app_for_event.clone();
                tauri::async_runtime::spawn(async move {
                    let _ = exit_detached_pip_inner(&app_h, true).await;
                });
            }
            tauri::WindowEvent::Destroyed => {
                let state = app_for_event.state::<PipWindowState>();
                if state.active.swap(false, Ordering::SeqCst) {
                    if let Some(bounds) = state.last_bounds.lock().ok().and_then(|g| *g) {
                        crate::pip_bounds::save(
                            &app_for_event,
                            crate::pip_bounds::PipKind::Detached,
                            bounds,
                        );
                    }
                    let _ = app_for_event.emit_to("main", "pip://detached-stop", ());
                    let _ = app_for_event.emit_to("main", "pip://detached-exited", ());
                    let app_h = app_for_event.clone();
                    tauri::async_runtime::spawn(async move {
                        crate::mpv::stop_retained_for_pip_close(&app_h).await;
                    });
                }
            }
            _ => {}
        });
        Ok(())
    })
    .await
    .map_err(|e| format!("pip window worker: {e}"))??;
    #[cfg(windows)]
    crate::webview_helpers::apply_transparency(app, PIP_LABEL);
    Ok(())
}

fn place_bottom_right(app: &AppHandle, pip: &tauri::WebviewWindow) -> Result<(), String> {
    use tauri::{LogicalPosition, LogicalSize};

    let monitor = app
        .get_webview_window("main")
        .and_then(|main| main.current_monitor().ok().flatten())
        .or_else(|| pip.current_monitor().ok().flatten());
    let scale = monitor
        .as_ref()
        .map(|m| m.scale_factor())
        .unwrap_or_else(|| pip.scale_factor().unwrap_or(1.0));
    let size = LogicalSize::new(480.0_f64, 270.0_f64);
    let (mon_x, mon_y, mon_w, mon_h) = match monitor {
        Some(m) => {
            let p = m.position().to_logical::<f64>(scale);
            let s = m.size().to_logical::<f64>(scale);
            (p.x, p.y, s.width, s.height)
        }
        None => (0.0, 0.0, 1920.0, 1080.0),
    };
    let x = (mon_x + mon_w - size.width - 24.0).clamp(mon_x, mon_x + mon_w);
    let y = (mon_y + mon_h - size.height - 56.0).clamp(mon_y, mon_y + mon_h);
    pip.set_size(size).map_err(|e| format!("set_size: {e}"))?;
    pip.set_position(LogicalPosition::new(x, y))
        .map_err(|e| format!("set_position: {e}"))?;
    Ok(())
}

fn apply_pip_placement(
    app: &AppHandle,
    pip: &tauri::WebviewWindow,
    state: &PipWindowState,
) -> Result<(), String> {
    let saved = state
        .last_bounds
        .lock()
        .ok()
        .and_then(|g| *g)
        .or_else(|| crate::pip_bounds::load(app, crate::pip_bounds::PipKind::Detached));
    if let Some(saved) = saved {
        let monitors = crate::pip_bounds::available_work_areas(pip);
        let main = app.get_webview_window("main");
        let fallback = crate::pip_bounds::fallback_work_area(main.as_ref(), pip);
        if let Some((x, y, w, h)) =
            crate::pip_bounds::resolve_bounds(&monitors, fallback, saved, 240.0, 135.0)
        {
            crate::pip_bounds::apply_physical_bounds(pip, x, y, w, h)?;
            if let Ok(mut g) = state.last_bounds.lock() {
                if g.is_none() {
                    *g = Some(saved);
                }
            }
            return Ok(());
        }
    }
    place_bottom_right(app, pip)
}

#[tauri::command]
pub async fn pip_window_enter(
    app: AppHandle,
    state: tauri::State<'_, PipWindowState>,
) -> Result<(), String> {
    let _transition = state.transition.lock().await;
    #[cfg(windows)]
    let mpv_state = app.state::<crate::mpv::MpvState>();
    #[cfg(windows)]
    let _mpv_lifecycle = mpv_state.lock_lifecycle().await;
    if state.active.load(Ordering::SeqCst) {
        return Ok(());
    }

    #[cfg(windows)]
    let children = {
        use windows::Win32::Foundation::HWND;
        let main = app
            .get_webview_window("main")
            .ok_or_else(|| "main window missing".to_string())?;
        let main_hwnd = main.hwnd().map_err(|e| format!("hwnd: {e}"))?;
        let found = win::mpv_children(HWND(main_hwnd.0 as *mut _));
        if found.is_empty() {
            return Err("no video surface to detach".to_string());
        }
        found
    };

    ensure_pip_window(&app).await?;
    let pip = app
        .get_webview_window(PIP_LABEL)
        .ok_or_else(|| "pip window missing".to_string())?;
    apply_pip_placement(&app, &pip, &state)?;
    pip.show().map_err(|e| format!("show: {e}"))?;

    #[cfg(windows)]
    {
        use windows::Win32::Foundation::HWND;
        let pip_hwnd = pip.hwnd().map_err(|e| format!("pip hwnd: {e}"))?;
        if let Err(error) = win::reparent(&children, HWND(pip_hwnd.0 as *mut _), false, true) {
            let _ = pip.hide();
            return Err(error);
        }
    }
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    {
        let ctx_addr = app
            .state::<crate::mpv::MpvState>()
            .ctx_addr()
            .await
            .ok_or_else(|| {
                let _ = pip.hide();
                "no running mpv session".to_string()
            })?;
        if let Err(error) = retarget_render_with_ctx(&app, PIP_LABEL, ctx_addr).await {
            let _ = pip.hide();
            return Err(error);
        }
    }

    state.active.store(true, Ordering::SeqCst);
    let _ = app.emit_to("main", "pip://detached-entered", ());
    let _ = app.emit_to(PIP_LABEL, "pip://detached-entered", ());
    Ok(())
}

async fn exit_detached_pip_inner(app: &AppHandle, stopping: bool) -> Result<(), String> {
    let state = app.state::<PipWindowState>();
    let _transition = state.transition.lock().await;
    if !state.active.swap(false, Ordering::SeqCst) {
        return Ok(());
    }

    // Always clear any Connecting overlay before hiding so reused windows never open stale.
    let _ = app.emit_to(
        PIP_LABEL,
        "pip://detached-transition",
        PipTransitionPayload {
            active: false,
            title: None,
            subtitle: None,
        },
    );

    {
        #[cfg(windows)]
        let mpv_state = app.state::<crate::mpv::MpvState>();
        #[cfg(windows)]
        let _mpv_lifecycle = mpv_state.lock_lifecycle().await;

        #[cfg(windows)]
        {
            use windows::Win32::Foundation::HWND;
            if let (Some(main), Some(pip)) = (
                app.get_webview_window("main"),
                app.get_webview_window(PIP_LABEL),
            ) {
                if let (Ok(main_hwnd), Ok(pip_hwnd)) = (main.hwnd(), pip.hwnd()) {
                    let children = win::mpv_children(HWND(pip_hwnd.0 as *mut _));
                    if let Err(e) =
                        win::reparent(&children, HWND(main_hwnd.0 as *mut _), stopping, false)
                    {
                        eprintln!("[harbor::pip_window] reparent on exit failed: {e}");
                    }
                }
            }
        }
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        {
            if let Some(ctx_addr) = app.state::<crate::mpv::MpvState>().ctx_addr().await {
                if let Err(e) = retarget_render_with_ctx(app, "main", ctx_addr).await {
                    eprintln!("[harbor::pip_window] retarget on exit failed: {e}");
                }
            }
        }

        if stopping {
            crate::mpv::stop_retained_for_pip_close(app).await;
        }
    }

    if let Some(pip) = app.get_webview_window(PIP_LABEL) {
        let bounds = crate::pip_bounds::capture_window_bounds(&pip)
            .or_else(|| state.last_bounds.lock().ok().and_then(|g| *g));
        if let Some(bounds) = bounds {
            if let Ok(mut g) = state.last_bounds.lock() {
                *g = Some(bounds);
            }
            crate::pip_bounds::save(app, crate::pip_bounds::PipKind::Detached, bounds);
        }
        if pip.is_fullscreen().unwrap_or(false) {
            let _ = pip.set_fullscreen(false);
        }
        let _ = pip.hide();
    }
    if stopping {
        let _ = app.emit_to("main", "pip://detached-stop", ());
    } else {
        let _ = app.emit_to("main", "pip://detached-exited", ());
        // The player owns the video rect, so it re-asserts the geometry it wants.
        let _ = app.emit_to("main", "harbor:mpv-refresh-geom", ());
    }
    Ok(())
}

#[tauri::command]
pub async fn pip_window_exit(
    app: AppHandle,
    _state: tauri::State<'_, PipWindowState>,
) -> Result<(), String> {
    exit_detached_pip_inner(&app, false).await
}

/// Notifies the detached PiP window when a background next-episode transition starts or ends.
#[tauri::command]
pub async fn pip_window_set_transition(
    app: AppHandle,
    state: tauri::State<'_, PipWindowState>,
    payload: PipTransitionPayload,
) -> Result<(), String> {
    // Always allow clearing an overlay even if active already flipped to false.
    if !payload.active || state.active.load(Ordering::SeqCst) {
        let _ = app.emit_to(PIP_LABEL, "pip://detached-transition", payload);
    }
    Ok(())
}

/// Exits detached PiP and notifies the main window to stop playback and cancel any
/// background picker transition.
#[tauri::command]
pub async fn pip_window_stop(
    app: AppHandle,
    _state: tauri::State<'_, PipWindowState>,
) -> Result<(), String> {
    exit_detached_pip_inner(&app, true).await
}

/// Fits any embedded mpv child surfaces inside the detached PiP window on Windows.
pub(crate) fn fit_windows_pip(app: &AppHandle) {
    #[cfg(windows)]
    {
        use windows::Win32::Foundation::HWND;
        if !app
            .try_state::<PipWindowState>()
            .is_some_and(|s| s.active.load(Ordering::SeqCst))
        {
            return;
        }
        let Some(pip) = app.get_webview_window(PIP_LABEL) else {
            return;
        };
        let Ok(pip_hwnd) = pip.hwnd() else {
            return;
        };
        let host = HWND(pip_hwnd.0 as *mut _);
        win::fill(&win::mpv_children(host), host, true);
    }
    #[cfg(not(windows))]
    {
        let _ = app;
    }
}

/// Restore floating playback to Harbor and reveal its existing main window.
#[tauri::command]
pub async fn pip_window_restore(
    app: AppHandle,
    _state: tauri::State<'_, PipWindowState>,
) -> Result<(), String> {
    exit_detached_pip_inner(&app, false).await?;
    if let Some(main) = app.get_webview_window("main") {
        main.show().map_err(|e| format!("show: {e}"))?;
        main.unminimize().map_err(|e| format!("unminimize: {e}"))?;
        main.set_focus().map_err(|e| format!("focus: {e}"))?;
    }
    Ok(())
}

/// Keeps the surface filling the frame while the viewer drags or resizes it.
#[tauri::command]
pub async fn pip_window_fit(
    app: AppHandle,
    state: tauri::State<'_, PipWindowState>,
) -> Result<(), String> {
    if !state.active.load(Ordering::SeqCst) {
        return Ok(());
    }
    #[cfg(windows)]
    {
        use windows::Win32::Foundation::HWND;
        let Some(pip) = app.get_webview_window(PIP_LABEL) else {
            return Ok(());
        };
        let pip_hwnd = pip.hwnd().map_err(|e| format!("pip hwnd: {e}"))?;
        let host = HWND(pip_hwnd.0 as *mut _);
        win::fill(&win::mpv_children(host), host, true);
    }
    #[cfg(not(windows))]
    {
        // The GL area and the mac view both follow their window's own resize.
        let _ = &app;
    }
    Ok(())
}

#[tauri::command]
pub fn pip_window_active(state: tauri::State<'_, PipWindowState>) -> bool {
    state.active.load(Ordering::SeqCst)
}

#[cfg(test)]
mod tests {
    use super::{PipTransitionPayload, PipWindowState};
    use std::sync::atomic::Ordering;

    #[test]
    fn pip_window_state_defaults_inactive_with_unlocked_transition() {
        let state = PipWindowState::default();
        assert!(!state.active.load(Ordering::SeqCst));
        assert!(state.transition.try_lock().is_ok());
    }

    #[test]
    fn pip_transition_payload_serializes_camel_case() {
        let payload = PipTransitionPayload {
            active: true,
            title: Some("Friends".into()),
            subtitle: Some("S5 · E14".into()),
        };
        let json = serde_json::to_value(payload).unwrap();
        assert_eq!(json["active"], true);
        assert_eq!(json["title"], "Friends");
        assert_eq!(json["subtitle"], "S5 · E14");
    }
}
