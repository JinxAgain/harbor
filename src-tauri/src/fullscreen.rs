use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager, State};

struct SavedGeometry {
    x: i32,
    y: i32,
    w: u32,
    h: u32,
}

struct SavedWindowState {
    // Whether the window was maximized before fullscreen. When true the window
    // is restored by re-maximizing; the normal (restored) bounds of a maximized
    // window are owned by the OS and cannot be read via the window API.
    maximized: bool,
    geometry: Option<SavedGeometry>,
    #[cfg(windows)]
    orig_normal_position: Option<(i32, i32, i32, i32)>,
}

#[cfg(windows)]
mod win_fs {
    use tauri::WebviewWindow;
    use windows::Win32::Foundation::{HWND, POINT, RECT};
    use windows::Win32::Graphics::Dwm::{DwmSetWindowAttribute, DWMWA_TRANSITIONS_FORCEDISABLED};
    use windows::Win32::Graphics::Gdi::{
        GetMonitorInfoW, MonitorFromPoint, MonitorFromRect, MonitorFromWindow, MONITORINFO,
        MONITOR_DEFAULTTONEAREST, MONITOR_DEFAULTTOPRIMARY,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        GetWindowPlacement, SetWindowPlacement, SetWindowPos, SWP_FRAMECHANGED, SWP_NOZORDER,
        SW_SHOWMAXIMIZED, WINDOWPLACEMENT,
    };

    pub fn window_hwnd(main: &WebviewWindow) -> Option<HWND> {
        main.hwnd().ok()
    }

    pub fn set_dwm_transitions_disabled(hwnd: HWND, disabled: bool) {
        let val: u32 = u32::from(disabled);
        unsafe {
            let _ = DwmSetWindowAttribute(
                hwnd,
                DWMWA_TRANSITIONS_FORCEDISABLED,
                (&raw const val).cast(),
                std::mem::size_of::<u32>() as u32,
            );
        }
    }

    pub fn monitor_rects(hwnd: HWND) -> Option<(RECT, RECT)> {
        let monitor = unsafe { MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST) };
        let mut info = MONITORINFO {
            cbSize: std::mem::size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        if !unsafe { GetMonitorInfoW(monitor, &mut info) }.as_bool() {
            return None;
        }
        Some((info.rcMonitor, info.rcWork))
    }

    pub fn primary_work_origin() -> (i32, i32) {
        let primary = unsafe { MonitorFromPoint(POINT { x: 0, y: 0 }, MONITOR_DEFAULTTOPRIMARY) };
        let mut info = MONITORINFO {
            cbSize: std::mem::size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        if unsafe { GetMonitorInfoW(primary, &mut info) }.as_bool() {
            (info.rcWork.left, info.rcWork.top)
        } else {
            (0, 0)
        }
    }

    pub fn get_window_placement(hwnd: HWND) -> Option<WINDOWPLACEMENT> {
        let mut placement = WINDOWPLACEMENT {
            length: std::mem::size_of::<WINDOWPLACEMENT>() as u32,
            ..Default::default()
        };
        unsafe { GetWindowPlacement(hwnd, &mut placement).ok()? };
        Some(placement)
    }

    pub fn set_window_placement(hwnd: HWND, placement: &WINDOWPLACEMENT) {
        unsafe {
            let _ = SetWindowPlacement(hwnd, placement);
        }
    }

    pub fn work_placement_for_rect(base: WINDOWPLACEMENT, rc_work: RECT) -> WINDOWPLACEMENT {
        let origin = primary_work_origin();
        let (left, top, right, bottom) = super::work_rect_to_normal(
            (rc_work.left, rc_work.top, rc_work.right, rc_work.bottom),
            origin,
        );
        let mut next = base;
        next.showCmd = SW_SHOWMAXIMIZED.0 as u32;
        next.rcNormalPosition = RECT {
            left,
            top,
            right,
            bottom,
        };
        next
    }

    pub fn restore_normal_placement(hwnd: HWND, normal: (i32, i32, i32, i32)) {
        // Verify the saved normal rect still maps to the window's current monitor so
        // SetWindowPlacement cannot pull a window back to another monitor after moving.
        let origin = primary_work_origin();
        let (sl, st, sr, sb) = super::normal_to_screen_rect(normal, origin);
        let screen_rect = RECT {
            left: sl,
            top: st,
            right: sr,
            bottom: sb,
        };
        let target_monitor = unsafe { MonitorFromRect(&screen_rect, MONITOR_DEFAULTTONEAREST) };
        let current_monitor = unsafe { MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST) };
        if target_monitor != current_monitor {
            return;
        }
        if let Some(mut placement) = get_window_placement(hwnd) {
            placement.showCmd = SW_SHOWMAXIMIZED.0 as u32;
            placement.rcNormalPosition = RECT {
                left: normal.0,
                top: normal.1,
                right: normal.2,
                bottom: normal.3,
            };
            set_window_placement(hwnd, &placement);
        }
    }

    pub fn snap_to_monitor(hwnd: HWND, rc_monitor: RECT) {
        unsafe {
            let _ = SetWindowPos(
                hwnd,
                None,
                rc_monitor.left,
                rc_monitor.top,
                rc_monitor.right - rc_monitor.left,
                rc_monitor.bottom - rc_monitor.top,
                SWP_NOZORDER | SWP_FRAMECHANGED,
            );
        }
    }
}

pub struct FullscreenState {
    saved: Arc<Mutex<Option<SavedWindowState>>>,
}

impl FullscreenState {
    pub fn new() -> Self {
        Self {
            saved: Arc::new(Mutex::new(None)),
        }
    }
}

#[tauri::command]
pub async fn window_fullscreen_enter(
    app: AppHandle,
    state: State<'_, FullscreenState>,
) -> Result<(), String> {
    run_window_transition(&app, Arc::clone(&state.saved), enter_fullscreen).await
}

// Tauri setters called from an async command only enqueue window messages.
// Keep the bounds reads and writes in one window-thread operation: otherwise a
// simultaneous player reassert can save fullscreen dimensions as restore bounds.
async fn run_window_transition(
    app: &AppHandle,
    saved: Arc<Mutex<Option<SavedWindowState>>>,
    transition: impl FnOnce(&tauri::WebviewWindow, &Mutex<Option<SavedWindowState>>) -> Result<(), String>
        + Send
        + 'static,
) -> Result<(), String> {
    let main = app
        .get_webview_window("main")
        .ok_or_else(|| "main window missing".to_string())?;
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let _ = tx.send(transition(&main, &saved));
    })
    .map_err(|e| format!("fullscreen transition dispatch: {}", e))?;
    rx.await
        .map_err(|e| format!("fullscreen transition result: {}", e))?
}

fn enter_fullscreen(
    main: &tauri::WebviewWindow,
    saved: &Mutex<Option<SavedWindowState>>,
) -> Result<(), String> {
    let already_fs = main.is_fullscreen().unwrap_or(false);
    if !already_fs {
        // The OS owns a maximized window's restored bounds. Save its mode before
        // unmaximizing instead of capturing the maximized dimensions.
        let maximized = main.is_maximized().unwrap_or(false);

        #[cfg(windows)]
        let mut orig_normal_position: Option<(i32, i32, i32, i32)> = None;

        #[cfg(windows)]
        if maximized {
            if let Some(hwnd) = win_fs::window_hwnd(main) {
                win_fs::set_dwm_transitions_disabled(hwnd, true);
                let orig_placement = win_fs::get_window_placement(hwnd);
                if let Some(p) = orig_placement {
                    let r = p.rcNormalPosition;
                    orig_normal_position = Some((r.left, r.top, r.right, r.bottom));
                    if let Some((_, rc_work)) = win_fs::monitor_rects(hwnd) {
                        // Set rcNormalPosition to the maximized work area before unmaximizing so
                        // ShowWindow(SW_RESTORE) clears WS_MAXIMIZE without shrinking to small bounds.
                        let work_placement = win_fs::work_placement_for_rect(p, rc_work);
                        win_fs::set_window_placement(hwnd, &work_placement);
                    }
                }
                let _ = main.unmaximize();
                let mut saved_guard = saved.lock().unwrap();
                saved_guard.get_or_insert(SavedWindowState {
                    maximized: true,
                    geometry: None,
                    orig_normal_position,
                });
                drop(saved_guard);

                let fs_res = main
                    .set_fullscreen(true)
                    .map_err(|e| format!("set_fullscreen(true): {}", e));
                if fs_res.is_ok() {
                    if let Some((rc_monitor, _)) = win_fs::monitor_rects(hwnd) {
                        win_fs::snap_to_monitor(hwnd, rc_monitor);
                    }
                    let _ = main.set_focus();
                } else {
                    let _ = main.maximize();
                    if let Some(orig_normal) = orig_normal_position {
                        win_fs::restore_normal_placement(hwnd, orig_normal);
                    }
                    saved.lock().unwrap().take();
                }
                win_fs::set_dwm_transitions_disabled(hwnd, false);
                fs_res?;
                let _ = main.app_handle().emit_to("main", "fs://entered", ());
                return Ok(());
            }
        }

        if maximized {
            let _ = main.unmaximize();
        }
        let geometry = if maximized {
            None
        } else if let (Ok(pos), Ok(sz)) = (main.outer_position(), main.inner_size()) {
            Some(SavedGeometry {
                x: pos.x,
                y: pos.y,
                w: sz.width,
                h: sz.height,
            })
        } else {
            None
        };
        let mut saved = saved.lock().unwrap();
        // Preserve the original snapshot if the OS temporarily drops fullscreen
        // and the player reasserts it before the user has actually exited.
        saved.get_or_insert(SavedWindowState {
            maximized,
            geometry,
            #[cfg(windows)]
            orig_normal_position,
        });
        main.set_fullscreen(true)
            .map_err(|e| format!("set_fullscreen(true): {}", e))?;
        let _ = main.set_focus();
    }
    let _ = main.app_handle().emit_to("main", "fs://entered", ());
    Ok(())
}

#[tauri::command]
pub async fn window_fullscreen_exit(
    app: AppHandle,
    state: State<'_, FullscreenState>,
    restore_position: Option<bool>,
) -> Result<(), String> {
    run_window_transition(&app, Arc::clone(&state.saved), move |main, saved| {
        exit_fullscreen(main, saved, restore_position.unwrap_or(true))
    })
    .await
}

fn exit_fullscreen(
    main: &tauri::WebviewWindow,
    saved: &Mutex<Option<SavedWindowState>>,
    restore_position: bool,
) -> Result<(), String> {
    let is_fs = main.is_fullscreen().unwrap_or(false);
    // Restore even when the window is already unfullscreen'd: frontend paths
    // like exitAnyFullscreen call setFullscreen(false) directly before this
    // command runs, and the saved geometry must still be applied.
    let saved_state = saved.lock().unwrap().take();

    #[cfg(windows)]
    if let Some(ref state) = saved_state {
        if state.maximized {
            if let Some(hwnd) = win_fs::window_hwnd(main) {
                win_fs::set_dwm_transitions_disabled(hwnd, true);
                let fs_res = if is_fs {
                    main.set_fullscreen(false)
                        .map_err(|e| format!("set_fullscreen(false): {}", e))
                } else {
                    Ok(())
                };
                if fs_res.is_ok() {
                    let _ = main.maximize();
                    if let Some(orig_normal) = state.orig_normal_position {
                        win_fs::restore_normal_placement(hwnd, orig_normal);
                    }
                    let _ = main.set_focus();
                }
                win_fs::set_dwm_transitions_disabled(hwnd, false);
                fs_res?;
                let _ = main.app_handle().emit_to("main", "fs://exited", ());
                return Ok(());
            }
        }
    }

    if is_fs {
        main.set_fullscreen(false)
            .map_err(|e| format!("set_fullscreen(false): {}", e))?;
    }

    if let Some(saved) = saved_state {
        if saved.maximized {
            let _ = main.maximize();
        } else if let Some(geo) = saved.geometry {
            let _ = main.set_size(tauri::PhysicalSize {
                width: geo.w,
                height: geo.h,
            });
            if restore_position {
                let _ = main.set_position(tauri::PhysicalPosition { x: geo.x, y: geo.y });
            } else {
                let _ = main.center();
            }
        } else if is_fs {
            let _ = main.set_size(tauri::LogicalSize { width: 1280.0, height: 800.0 });
            let _ = main.center();
        }
        let _ = main.set_focus();
    }
    let _ = main.app_handle().emit_to("main", "fs://exited", ());
    Ok(())
}

#[allow(dead_code)]
fn work_rect_to_normal(rc_work: (i32, i32, i32, i32), origin: (i32, i32)) -> (i32, i32, i32, i32) {
    (
        rc_work.0 - origin.0,
        rc_work.1 - origin.1,
        rc_work.2 - origin.0,
        rc_work.3 - origin.1,
    )
}

#[allow(dead_code)]
fn normal_to_screen_rect(normal: (i32, i32, i32, i32), origin: (i32, i32)) -> (i32, i32, i32, i32) {
    (
        normal.0 + origin.0,
        normal.1 + origin.1,
        normal.2 + origin.0,
        normal.3 + origin.1,
    )
}

#[cfg(test)]
mod tests {
    use super::{normal_to_screen_rect, work_rect_to_normal};

    #[test]
    fn workspace_and_screen_rect_conversion_handles_taskbar_offsets() {
        let origin = (0, 40);
        let work_rect = (1920, 40, 3840, 1080);
        let normal = work_rect_to_normal(work_rect, origin);
        assert_eq!(normal, (1920, 0, 3840, 1040));
        assert_eq!(normal_to_screen_rect(normal, origin), work_rect);
    }

    #[test]
    fn workspace_and_screen_rect_conversion_handles_negative_secondary_monitor() {
        let origin = (100, 0);
        let work_rect = (-1920, 0, 0, 1040);
        let normal = work_rect_to_normal(work_rect, origin);
        assert_eq!(normal, (-2020, 0, -100, 1040));
        assert_eq!(normal_to_screen_rect(normal, origin), work_rect);
    }
}
