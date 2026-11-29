use std::fs::OpenOptions;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::Manager;

pub const CURRENT_LOG_NAME: &str = "harbor-app.log";
pub const PREV_LOG_NAME: &str = "harbor-app.prev.log";
const MAX_LOG_BYTES: u64 = 2 * 1024 * 1024;

struct AppLogState {
    log_dir: PathBuf,
}

static STATE: OnceLock<Mutex<AppLogState>> = OnceLock::new();

pub fn current_log_path(data_dir: &Path) -> PathBuf {
    data_dir.join(CURRENT_LOG_NAME)
}

pub fn prev_log_path(data_dir: &Path) -> PathBuf {
    data_dir.join(PREV_LOG_NAME)
}

pub fn initialize(app: &tauri::AppHandle) -> Result<(), String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("resolve app log directory: {e}"))?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("create app log directory: {e}"))?;
    let _ = STATE.set(Mutex::new(AppLogState { log_dir: dir }));

    let version = app.package_info().version.to_string();
    info(
        "app",
        format!(
            "=== Harbor session start v{} ({}/{}, pid={}) ===",
            version,
            std::env::consts::OS,
            std::env::consts::ARCH,
            std::process::id()
        ),
    );
    Ok(())
}

pub fn info(target: &str, msg: impl AsRef<str>) {
    write("INFO", target, msg.as_ref());
}

pub fn warn(target: &str, msg: impl AsRef<str>) {
    write("WARN", target, msg.as_ref());
}

pub fn error(target: &str, msg: impl AsRef<str>) {
    write("ERROR", target, msg.as_ref());
}

pub fn write(level: &str, target: &str, message: &str) {
    let Some(lock) = STATE.get() else {
        return;
    };
    let Ok(state) = lock.lock() else {
        return;
    };
    write_to_dir(&state.log_dir, level, target, message, MAX_LOG_BYTES);
}

fn write_to_dir(dir: &Path, level: &str, target: &str, message: &str, max_bytes: u64) {
    let current = current_log_path(dir);
    let prev = prev_log_path(dir);

    if let Ok(meta) = std::fs::metadata(&current) {
        if meta.len() >= max_bytes {
            let _ = std::fs::remove_file(&prev);
            let _ = std::fs::rename(&current, &prev);
        }
    }

    let ts = format_utc_timestamp(SystemTime::now());
    let single_line = message.replace(['\r', '\n'], " ");
    let line = format!("[{ts}] [{level}] [{target}] {single_line}\n");

    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(&current) {
        let _ = file.write_all(line.as_bytes());
    }
}

pub(crate) fn utc_components(now: SystemTime) -> (i64, u32, u32, i64, i64, i64, u32) {
    let dur = now.duration_since(UNIX_EPOCH).unwrap_or_default();
    let total_secs = dur.as_secs() as i64;
    let millis = dur.subsec_millis();

    let days = total_secs.div_euclid(86_400);
    let secs_of_day = total_secs.rem_euclid(86_400);
    let hour = secs_of_day / 3_600;
    let minute = (secs_of_day % 3_600) / 60;
    let second = secs_of_day % 60;

    let (year, month, day) = civil_from_days(days);
    (year, month, day, hour, minute, second, millis)
}

fn format_utc_timestamp(now: SystemTime) -> String {
    let (year, month, day, hour, minute, second, millis) = utc_components(now);
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

// Howard Hinnant's civil-from-days conversion (days since 1970-01-01).
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if m <= 2 { 1 } else { 0 };
    (year, m as u32, d as u32)
}

#[cfg(test)]
mod tests {
    use super::{current_log_path, format_utc_timestamp, prev_log_path, write_to_dir};
    use std::time::{Duration, UNIX_EPOCH};

    fn temp_dir() -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "harbor-app-log-test-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn appends_across_writes_and_preserves_prior_lines() {
        let dir = temp_dir();
        write_to_dir(&dir, "INFO", "app", "first entry", 1024 * 1024);
        write_to_dir(&dir, "WARN", "mpv", "second\nentry", 1024 * 1024);

        let content = std::fs::read_to_string(current_log_path(&dir)).unwrap();
        assert!(content.contains("[INFO] [app] first entry"));
        assert!(content.contains("[WARN] [mpv] second entry"));
        assert!(!prev_log_path(&dir).exists());

        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn rotates_current_to_prev_when_size_exceeds_limit() {
        let dir = temp_dir();
        write_to_dir(&dir, "INFO", "app", &"a".repeat(80), 100);
        assert!(current_log_path(&dir).exists());
        assert!(!prev_log_path(&dir).exists());

        write_to_dir(&dir, "ERROR", "app", "after rotation", 100);

        let prev = std::fs::read_to_string(prev_log_path(&dir)).unwrap();
        let current = std::fs::read_to_string(current_log_path(&dir)).unwrap();
        assert!(prev.contains(&"a".repeat(80)));
        assert!(current.contains("[ERROR] [app] after rotation"));
        assert!(!current.contains(&"a".repeat(80)));

        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn formats_utc_epoch_timestamp() {
        let ts = format_utc_timestamp(UNIX_EPOCH + Duration::from_millis(1_700_000_000_123));
        assert_eq!(ts, "2023-11-14T22:13:20.123Z");
    }
}
