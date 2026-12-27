use base64::Engine;
use serde::Serialize;
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{BufWriter, Seek, SeekFrom, Write};
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeImageInspection {
    pub path: String,
    pub width: u32,
    pub height: u32,
    pub file_size_bytes: u64,
    pub format: String,
    pub color_type: String,
    pub estimated_rgba_bytes: u64,
    pub requires_tiled_streaming: bool,
}

struct ActiveExportSession {
    path: String,
    writer: BufWriter<File>,
    bytes_written: u64,
    _width: u32,
    _height: u32,
    _dpi: u32,
    _format: String,
}

#[derive(Default)]
pub struct ExportSessionRegistry {
    sessions: HashMap<String, ActiveExportSession>,
    seq: u64,
}

impl ExportSessionRegistry {
    pub fn start_session(
        &mut self,
        path: &str,
        width: u32,
        height: u32,
        dpi: u32,
        format: &str,
    ) -> Result<String, String> {
        if let Some(parent) = Path::new(path).parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent).map_err(|e| format!("Cannot create export dir: {e}"))?;
            }
        }
        let file = File::create(path).map_err(|e| format!("Cannot open export file: {e}"))?;
        let writer = BufWriter::with_capacity(4 * 1024 * 1024, file);
        self.seq = self.seq.wrapping_add(1);
        let ts = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        let id = format!("exp_{ts}_{}", self.seq);
        self.sessions.insert(
            id.clone(),
            ActiveExportSession {
                path: path.to_string(),
                writer,
                bytes_written: 0,
                _width: width,
                _height: height,
                _dpi: dpi,
                _format: format.to_string(),
            },
        );
        Ok(id)
    }

    pub fn write_chunk_base64(
        &mut self,
        session_id: &str,
        chunk_base64: &str,
        offset: Option<u64>,
    ) -> Result<u64, String> {
        let session = self
            .sessions
            .get_mut(session_id)
            .ok_or_else(|| format!("Unknown export session: {session_id}"))?;
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(chunk_base64)
            .map_err(|e| format!("Invalid chunk base64: {e}"))?;
        if let Some(off) = offset {
            session
                .writer
                .flush()
                .map_err(|e| format!("Failed flushing before seek: {e}"))?;
            session
                .writer
                .seek(SeekFrom::Start(off))
                .map_err(|e| format!("Seek failed: {e}"))?;
        }
        session
            .writer
            .write_all(&bytes)
            .map_err(|e| format!("Write failed: {e}"))?;
        session.bytes_written = session.bytes_written.saturating_add(bytes.len() as u64);
        Ok(session.bytes_written)
    }

    pub fn finish_session(&mut self, session_id: &str) -> Result<(String, u64), String> {
        let mut session = self
            .sessions
            .remove(session_id)
            .ok_or_else(|| format!("Unknown export session: {session_id}"))?;
        session
            .writer
            .flush()
            .map_err(|e| format!("Failed finalizing export file: {e}"))?;
        Ok((session.path, session.bytes_written))
    }
}

/// Inspects image header metadata without decoding the full raster into RAM.
pub fn inspect_image(path: &Path) -> Result<NativeImageInspection, String> {
    let meta = fs::metadata(path).map_err(|e| format!("Cannot stat image: {e}"))?;
    let file_size_bytes = meta.len();
    let reader = image::ImageReader::open(path)
        .map_err(|e| format!("Cannot open image: {e}"))?
        .with_guessed_format()
        .map_err(|e| format!("Cannot detect image format: {e}"))?;
    let fmt_name = reader
        .format()
        .map(|f| format!("{f:?}"))
        .unwrap_or_else(|| "Unknown".to_string());
    let (width, height) = reader
        .into_dimensions()
        .map_err(|e| format!("Cannot read image dimensions: {e}"))?;
    let estimated_rgba_bytes = (width as u64)
        .saturating_mul(height as u64)
        .saturating_mul(4);
    let requires_tiled_streaming =
        width > 16_384 || height > 16_384 || estimated_rgba_bytes > 256 * 1024 * 1024;

    Ok(NativeImageInspection {
        path: path.to_string_lossy().to_string(),
        width,
        height,
        file_size_bytes,
        format: fmt_name,
        color_type: "RGBA/Auto".to_string(),
        estimated_rgba_bytes,
        requires_tiled_streaming,
    })
}
