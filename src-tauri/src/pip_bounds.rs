use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Monitor, PhysicalPosition, PhysicalSize, WebviewWindow};

const FILE_NAME: &str = "pip-bounds.json";
const SCALE_EPSILON: f64 = 0.01;

static FILE_LOCK: Mutex<()> = Mutex::new(());

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PipKind {
    Resize,
    Detached,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PipBounds {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub scale_factor: f64,
}

impl PipBounds {
    pub fn is_valid(&self) -> bool {
        self.width > 0 && self.height > 0 && self.scale_factor.is_finite() && self.scale_factor > 0.0
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct StoredPipBounds {
    resize: Option<PipBounds>,
    detached: Option<PipBounds>,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct MonitorWorkArea {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub scale_factor: f64,
}

fn bounds_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join(FILE_NAME))
}

fn load_from_path(path: &Path, kind: PipKind) -> Option<PipBounds> {
    let text = std::fs::read_to_string(path).ok()?;
    let stored = serde_json::from_str::<StoredPipBounds>(&text).ok()?;
    let bounds = match kind {
        PipKind::Resize => stored.resize,
        PipKind::Detached => stored.detached,
    }?;
    bounds.is_valid().then_some(bounds)
}

fn save_to_path(path: &Path, kind: PipKind, bounds: PipBounds) -> Result<(), String> {
    if !bounds.is_valid() {
        return Ok(());
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let mut stored = std::fs::read_to_string(path)
        .ok()
        .and_then(|text| serde_json::from_str::<StoredPipBounds>(&text).ok())
        .unwrap_or_default();
    match kind {
        PipKind::Resize => stored.resize = Some(bounds),
        PipKind::Detached => stored.detached = Some(bounds),
    }
    let json = serde_json::to_string_pretty(&stored).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, json.as_bytes()).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, path).map_err(|e| e.to_string())
}

pub fn load(app: &AppHandle, kind: PipKind) -> Option<PipBounds> {
    let _guard = FILE_LOCK.lock().ok()?;
    let path = bounds_path(app).ok()?;
    load_from_path(&path, kind)
}

pub fn save(app: &AppHandle, kind: PipKind, bounds: PipBounds) {
    if !bounds.is_valid() {
        return;
    }
    let Ok(_guard) = FILE_LOCK.lock() else {
        return;
    };
    let path = match bounds_path(app) {
        Ok(p) => p,
        Err(e) => {
            eprintln!("[harbor::pip_bounds] failed to resolve path: {e}");
            return;
        }
    };
    if let Err(e) = save_to_path(&path, kind, bounds) {
        eprintln!("[harbor::pip_bounds] failed to save {kind:?} bounds: {e}");
    }
}

pub fn capture_window_bounds(window: &WebviewWindow) -> Option<PipBounds> {
    if window.is_fullscreen().unwrap_or(false)
        || window.is_minimized().unwrap_or(false)
        || window.is_maximized().unwrap_or(false)
    {
        return None;
    }
    let pos = window.outer_position().ok()?;
    let size = window.inner_size().ok()?;
    let scale_factor = window.scale_factor().ok()?;
    let bounds = PipBounds {
        x: pos.x,
        y: pos.y,
        width: size.width,
        height: size.height,
        scale_factor,
    };
    bounds.is_valid().then_some(bounds)
}

pub fn monitor_work_area(monitor: &Monitor) -> Option<MonitorWorkArea> {
    let area = monitor.work_area();
    let scale_factor = monitor.scale_factor();
    if !scale_factor.is_finite()
        || scale_factor <= 0.0
        || area.size.width == 0
        || area.size.height == 0
    {
        return None;
    }
    Some(MonitorWorkArea {
        x: area.position.x,
        y: area.position.y,
        width: area.size.width,
        height: area.size.height,
        scale_factor,
    })
}

pub fn available_work_areas(window: &WebviewWindow) -> Vec<MonitorWorkArea> {
    window
        .available_monitors()
        .unwrap_or_default()
        .iter()
        .filter_map(monitor_work_area)
        .collect()
}

pub fn fallback_work_area(
    anchor: Option<&WebviewWindow>,
    window: &WebviewWindow,
) -> Option<MonitorWorkArea> {
    anchor
        .and_then(|w| w.current_monitor().ok().flatten())
        .or_else(|| window.current_monitor().ok().flatten())
        .or_else(|| window.primary_monitor().ok().flatten())
        .and_then(|m| monitor_work_area(&m))
}

fn overlap_area(saved: PipBounds, mon: MonitorWorkArea) -> i64 {
    let left = (saved.x as i64).max(mon.x as i64);
    let top = (saved.y as i64).max(mon.y as i64);
    let right = (saved.x as i64 + saved.width as i64).min(mon.x as i64 + mon.width as i64);
    let bottom = (saved.y as i64 + saved.height as i64).min(mon.y as i64 + mon.height as i64);
    let w = (right - left).max(0);
    let h = (bottom - top).max(0);
    w * h
}

/// Resolves saved physical bounds against current monitor work areas.
/// Returns physical `(x, y, width, height)` clamped to the chosen monitor's work area.
pub fn resolve_bounds(
    monitors: &[MonitorWorkArea],
    fallback: Option<MonitorWorkArea>,
    saved: PipBounds,
    min_logical_w: f64,
    min_logical_h: f64,
) -> Option<(i32, i32, u32, u32)> {
    if !saved.is_valid() {
        return None;
    }

    let best_match = monitors
        .iter()
        .copied()
        .map(|m| (m, overlap_area(saved, m)))
        .filter(|(_, area)| *area > 0)
        .max_by_key(|(_, area)| *area)
        .map(|(m, _)| m);

    let (target, fell_back) = match best_match {
        Some(m) => (m, false),
        None => (fallback.or_else(|| monitors.first().copied())?, true),
    };

    let dpi_changed = (target.scale_factor - saved.scale_factor).abs() > SCALE_EPSILON;
    let (raw_w, raw_h) = if fell_back || dpi_changed {
        let ratio = target.scale_factor / saved.scale_factor;
        (
            (saved.width as f64 * ratio).round().max(1.0) as u32,
            (saved.height as f64 * ratio).round().max(1.0) as u32,
        )
    } else {
        (saved.width, saved.height)
    };

    let min_phys_w = (min_logical_w * target.scale_factor).round().max(1.0) as u32;
    let min_phys_h = (min_logical_h * target.scale_factor).round().max(1.0) as u32;
    let max_w = target.width.max(1);
    let max_h = target.height.max(1);
    let w = raw_w.clamp(min_phys_w.min(max_w).max(1), max_w);
    let h = raw_h.clamp(min_phys_h.min(max_h).max(1), max_h);

    let max_x = target.x + (target.width.saturating_sub(w) as i32);
    let max_y = target.y + (target.height.saturating_sub(h) as i32);
    let x = saved.x.clamp(target.x, max_x.max(target.x));
    let y = saved.y.clamp(target.y, max_y.max(target.y));

    Some((x, y, w, h))
}

/// Applies position, then size, then position again so cross-monitor mixed-DPI
/// transitions (WM_DPICHANGED on Windows) settle on the exact physical rect.
pub fn apply_physical_bounds(
    window: &WebviewWindow,
    x: i32,
    y: i32,
    width: u32,
    height: u32,
) -> Result<(), String> {
    window
        .set_position(PhysicalPosition::new(x, y))
        .map_err(|e| format!("set_position: {e}"))?;
    window
        .set_size(PhysicalSize::new(width, height))
        .map_err(|e| format!("set_size: {e}"))?;
    window
        .set_position(PhysicalPosition::new(x, y))
        .map_err(|e| format!("set_position: {e}"))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{
        load_from_path, resolve_bounds, save_to_path, MonitorWorkArea, PipBounds, PipKind,
    };

    fn mon(x: i32, y: i32, width: u32, height: u32, scale_factor: f64) -> MonitorWorkArea {
        MonitorWorkArea {
            x,
            y,
            width,
            height,
            scale_factor,
        }
    }

    #[test]
    fn same_monitor_restore_preserves_exact_physical_bounds() {
        let m = mon(0, 0, 1920, 1040, 1.0);
        let saved = PipBounds {
            x: 100,
            y: 120,
            width: 640,
            height: 360,
            scale_factor: 1.0,
        };
        assert_eq!(
            resolve_bounds(&[m], Some(m), saved, 240.0, 135.0),
            Some((100, 120, 640, 360))
        );
    }

    #[test]
    fn multi_monitor_picks_largest_overlap() {
        let left = mon(0, 0, 1920, 1040, 1.0);
        let right = mon(1920, 0, 2560, 1400, 1.0);
        let saved = PipBounds {
            x: 1850,
            y: 100,
            width: 600,
            height: 340,
            scale_factor: 1.0,
        };
        assert_eq!(
            resolve_bounds(&[left, right], Some(left), saved, 240.0, 135.0),
            Some((1920, 100, 600, 340))
        );
    }

    #[test]
    fn dpi_change_scales_logical_size_proportionally() {
        let m = mon(0, 0, 3840, 2100, 2.0);
        let saved = PipBounds {
            x: 200,
            y: 200,
            width: 500,
            height: 300,
            scale_factor: 1.0,
        };
        assert_eq!(
            resolve_bounds(&[m], Some(m), saved, 240.0, 135.0),
            Some((200, 200, 1000, 600))
        );
    }

    #[test]
    fn disconnected_monitor_falls_back_and_clamps_to_anchor_work_area() {
        let primary = mon(0, 0, 1280, 720, 1.0);
        let saved = PipBounds {
            x: 3000,
            y: 1000,
            width: 1500,
            height: 900,
            scale_factor: 1.0,
        };
        assert_eq!(
            resolve_bounds(&[primary], Some(primary), saved, 360.0, 240.0),
            Some((0, 0, 1280, 720))
        );
    }

    #[test]
    fn invalid_bounds_are_rejected() {
        let m = mon(0, 0, 1920, 1080, 1.0);
        let zero_w = PipBounds {
            x: 0,
            y: 0,
            width: 0,
            height: 300,
            scale_factor: 1.0,
        };
        let nan_scale = PipBounds {
            x: 0,
            y: 0,
            width: 480,
            height: 270,
            scale_factor: f64::NAN,
        };
        let neg_scale = PipBounds {
            x: 0,
            y: 0,
            width: 480,
            height: 270,
            scale_factor: -1.0,
        };
        assert_eq!(resolve_bounds(&[m], Some(m), zero_w, 240.0, 135.0), None);
        assert_eq!(resolve_bounds(&[m], Some(m), nan_scale, 240.0, 135.0), None);
        assert_eq!(resolve_bounds(&[m], Some(m), neg_scale, 240.0, 135.0), None);
    }

    #[test]
    fn json_round_trip_preserves_resize_and_detached_independently() {
        let dir = std::env::temp_dir().join(format!(
            "harbor-pip-bounds-test-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let path = dir.join("pip-bounds.json");
        let resize = PipBounds {
            x: 50,
            y: 60,
            width: 520,
            height: 340,
            scale_factor: 1.25,
        };
        let detached = PipBounds {
            x: 1200,
            y: 700,
            width: 640,
            height: 360,
            scale_factor: 1.0,
        };

        save_to_path(&path, PipKind::Resize, resize).unwrap();
        assert_eq!(load_from_path(&path, PipKind::Resize), Some(resize));
        assert_eq!(load_from_path(&path, PipKind::Detached), None);

        save_to_path(&path, PipKind::Detached, detached).unwrap();
        assert_eq!(load_from_path(&path, PipKind::Resize), Some(resize));
        assert_eq!(load_from_path(&path, PipKind::Detached), Some(detached));

        let _ = std::fs::remove_dir_all(&dir);
    }
}
