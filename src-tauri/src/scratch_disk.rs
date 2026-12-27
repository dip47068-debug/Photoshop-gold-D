use serde::Serialize;
use std::collections::{HashMap, VecDeque};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use crate::system_info::disk_space_for_path;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeScratchDiskInfo {
    pub path: String,
    pub tile_count: usize,
    pub used_bytes: u64,
    pub disk_available_bytes: u64,
    pub disk_total_bytes: u64,
}

#[derive(Debug)]
struct ScratchEntry {
    file_path: PathBuf,
    size_bytes: u64,
}

pub struct ScratchDiskManager {
    dir: PathBuf,
    max_bytes: u64,
    used_bytes: u64,
    entries: HashMap<String, ScratchEntry>,
    lru_order: VecDeque<String>,
}

impl ScratchDiskManager {
    pub fn new(dir: PathBuf) -> io::Result<Self> {
        fs::create_dir_all(&dir)?;
        Ok(Self {
            dir,
            max_bytes: 32 * 1024 * 1024 * 1024, // 32 GB default scratch disk cap
            used_bytes: 0,
            entries: HashMap::new(),
            lru_order: VecDeque::new(),
        })
    }

    pub fn set_directory(&mut self, next_dir: &Path) -> io::Result<()> {
        fs::create_dir_all(next_dir)?;
        let _ = self.clear_all();
        self.dir = next_dir.to_path_buf();
        Ok(())
    }

    pub fn put_tile(&mut self, key: &str, bytes: &[u8]) -> io::Result<()> {
        let safe_name = sanitize_key(key);
        let file_path = self.dir.join(format!("{safe_name}.tile"));
        fs::write(&file_path, bytes)?;
        let size = bytes.len() as u64;

        if let Some(prev) = self.entries.remove(key) {
            self.used_bytes = self.used_bytes.saturating_sub(prev.size_bytes);
            self.lru_order.retain(|k| k != key);
        }

        self.used_bytes = self.used_bytes.saturating_add(size);
        self.entries.insert(
            key.to_string(),
            ScratchEntry {
                file_path,
                size_bytes: size,
            },
        );
        self.lru_order.push_back(key.to_string());
        self.evict_if_needed();
        Ok(())
    }

    pub fn get_tile(&mut self, key: &str) -> io::Result<Option<Vec<u8>>> {
        let path = match self.entries.get(key) {
            Some(entry) => entry.file_path.clone(),
            None => return Ok(None),
        };
        self.lru_order.retain(|k| k != key);
        self.lru_order.push_back(key.to_string());
        Ok(Some(fs::read(path)?))
    }

    pub fn clear_all(&mut self) -> u64 {
        let freed = self.used_bytes;
        for entry in self.entries.values() {
            let _ = fs::remove_file(&entry.file_path);
        }
        self.entries.clear();
        self.lru_order.clear();
        self.used_bytes = 0;

        if let Ok(read_dir) = fs::read_dir(&self.dir) {
            for item in read_dir.flatten() {
                let p = item.path();
                if p.extension().and_then(|e| e.to_str()) == Some("tile") {
                    let _ = fs::remove_file(p);
                }
            }
        }
        freed
    }

    pub fn info(&self) -> NativeScratchDiskInfo {
        let path = self.dir.to_string_lossy().to_string();
        let (disk_total_bytes, disk_available_bytes) = disk_space_for_path(&path);
        NativeScratchDiskInfo {
            path,
            tile_count: self.entries.len(),
            used_bytes: self.used_bytes,
            disk_available_bytes,
            disk_total_bytes,
        }
    }

    fn evict_if_needed(&mut self) {
        while self.used_bytes > self.max_bytes {
            let Some(oldest_key) = self.lru_order.pop_front() else {
                break;
            };
            if let Some(entry) = self.entries.remove(&oldest_key) {
                let _ = fs::remove_file(&entry.file_path);
                self.used_bytes = self.used_bytes.saturating_sub(entry.size_bytes);
            }
        }
    }
}

impl Drop for ScratchDiskManager {
    fn drop(&mut self) {
        let _ = self.clear_all();
    }
}

fn sanitize_key(key: &str) -> String {
    key.chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
        .collect()
}
