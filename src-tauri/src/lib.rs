mod large_image_io;
mod scratch_disk;
mod system_info;
mod tile_engine;

use std::sync::Mutex;
use tauri::{Manager, State, Window};

use large_image_io::{ExportSessionRegistry, NativeImageInspection};
use scratch_disk::{NativeScratchDiskInfo, ScratchDiskManager};
use system_info::NativeSystemTelemetry;
use tile_engine::{ResampleAlgorithm, TileEngine};

pub struct AppState {
    pub scratch: Mutex<ScratchDiskManager>,
    pub exports: Mutex<ExportSessionRegistry>,
}

#[tauri::command]
fn get_system_telemetry(state: State<'_, AppState>) -> NativeSystemTelemetry {
    let scratch = state.scratch.lock().unwrap();
    let scratch_info = scratch.info();
    system_info::collect_telemetry(&scratch_info.path, scratch_info.used_bytes, scratch_info.tile_count)
}

#[tauri::command]
fn get_scratch_disk_info(state: State<'_, AppState>) -> NativeScratchDiskInfo {
    state.scratch.lock().unwrap().info()
}

#[tauri::command]
fn pick_scratch_disk_folder(state: State<'_, AppState>) -> Option<String> {
    let folder = rfd::FileDialog::new()
        .set_title("Select Photoshop D Scratch Disk Folder")
        .pick_folder()?;
    let path_str = folder.to_string_lossy().to_string();
    let mut scratch = state.scratch.lock().unwrap();
    if scratch.set_directory(&folder).is_ok() {
        Some(path_str)
    } else {
        None
    }
}

#[tauri::command]
fn set_scratch_disk_folder(path: String, state: State<'_, AppState>) -> Result<NativeScratchDiskInfo, String> {
    let mut scratch = state.scratch.lock().unwrap();
    scratch
        .set_directory(std::path::Path::new(&path))
        .map_err(|e| format!("Failed to set scratch disk folder: {e}"))?;
    Ok(scratch.info())
}

#[tauri::command]
fn clear_native_tile_cache(state: State<'_, AppState>) -> u64 {
    state.scratch.lock().unwrap().clear_all()
}

#[tauri::command]
fn native_export_start(
    path: String,
    width: u32,
    height: u32,
    dpi: u32,
    format: String,
    state: State<'_, AppState>,
) -> Result<String, String> {
    state
        .exports
        .lock()
        .unwrap()
        .start_session(&path, width, height, dpi, &format)
}

#[tauri::command]
fn native_export_write_chunk(
    session_id: String,
    chunk_base64: String,
    offset: Option<u64>,
    state: State<'_, AppState>,
) -> Result<u64, String> {
    state
        .exports
        .lock()
        .unwrap()
        .write_chunk_base64(&session_id, &chunk_base64, offset)
}

#[tauri::command]
fn native_export_finish(session_id: String, state: State<'_, AppState>) -> Result<serde_json::Value, String> {
    let (path, bytes_written) = state.exports.lock().unwrap().finish_session(&session_id)?;
    Ok(serde_json::json!({
        "path": path,
        "bytesWritten": bytes_written
    }))
}

#[tauri::command]
fn inspect_image_file(path: String) -> Result<NativeImageInspection, String> {
    large_image_io::inspect_image(std::path::Path::new(&path))
}

#[tauri::command]
fn resample_tile_rgba(
    rgba_base64: String,
    src_w: u32,
    src_h: u32,
    dst_w: u32,
    dst_h: u32,
    algorithm: String,
) -> Result<String, String> {
    use base64::Engine;
    let raw = base64::engine::general_purpose::STANDARD
        .decode(&rgba_base64)
        .map_err(|e| format!("Invalid base64 tile buffer: {e}"))?;
    let algo = ResampleAlgorithm::from_str(&algorithm);
    let out = TileEngine::resample_rgba(&raw, src_w, src_h, dst_w, dst_h, algo)?;
    Ok(base64::engine::general_purpose::STANDARD.encode(out))
}

#[tauri::command]
fn toggle_window_fullscreen(window: Window) -> Result<bool, String> {
    let current = window.is_fullscreen().map_err(|e| e.to_string())?;
    let next = !current;
    window.set_fullscreen(next).map_err(|e| e.to_string())?;
    Ok(next)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let default_scratch = std::env::temp_dir().join("PhotoshopD_Scratch");
    let scratch_manager =
        ScratchDiskManager::new(default_scratch).expect("Failed to initialize scratch disk manager");

    tauri::Builder::default()
        .manage(AppState {
            scratch: Mutex::new(scratch_manager),
            exports: Mutex::new(ExportSessionRegistry::default()),
        })
        .setup(|app| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.set_title("Photoshop D");
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_system_telemetry,
            get_scratch_disk_info,
            pick_scratch_disk_folder,
            set_scratch_disk_folder,
            clear_native_tile_cache,
            native_export_start,
            native_export_write_chunk,
            native_export_finish,
            inspect_image_file,
            resample_tile_rgba,
            toggle_window_fullscreen,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Photoshop D desktop application");
}
