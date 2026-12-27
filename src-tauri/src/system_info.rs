use serde::Serialize;
use sysinfo::{Disks, System};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeSystemTelemetry {
    pub os_name: String,
    pub os_version: String,
    pub arch: String,
    pub cpu_brand: String,
    pub cpu_cores: usize,
    pub cpu_usage_pct: f32,
    pub total_ram_bytes: u64,
    pub available_ram_bytes: u64,
    pub used_ram_bytes: u64,
    pub process_ram_bytes: u64,
    pub recommended_ram_budget_bytes: u64,
    pub scratch_dir: String,
    pub scratch_used_bytes: u64,
    pub scratch_tile_count: usize,
    pub disk_total_bytes: u64,
    pub disk_available_bytes: u64,
}

pub fn collect_telemetry(
    scratch_dir: &str,
    scratch_used_bytes: u64,
    scratch_tile_count: usize,
) -> NativeSystemTelemetry {
    let mut sys = System::new_all();
    sys.refresh_memory();
    sys.refresh_cpu_usage();

    let total_ram_bytes = sys.total_memory();
    let available_ram_bytes = sys.available_memory();
    let used_ram_bytes = sys.used_memory();

    let current_pid = sysinfo::get_current_pid().ok();
    let process_ram_bytes = current_pid
        .and_then(|pid| sys.process(pid))
        .map(|p| p.memory())
        .unwrap_or(0);

    // Budget up to 50% of available RAM (clamped between 256 MB and 64 GB) for tiled cache
    let recommended_ram_budget_bytes = (available_ram_bytes / 2)
        .max(256 * 1024 * 1024)
        .min(64 * 1024 * 1024 * 1024);

    let cpu_brand = sys
        .cpus()
        .first()
        .map(|c| c.brand().trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "x86_64 CPU".to_string());

    let cpu_usage_pct = if sys.cpus().is_empty() {
        0.0
    } else {
        sys.cpus().iter().map(|c| c.cpu_usage()).sum::<f32>() / sys.cpus().len() as f32
    };

    let (disk_total_bytes, disk_available_bytes) = disk_space_for_path(scratch_dir);

    NativeSystemTelemetry {
        os_name: System::name().unwrap_or_else(|| std::env::consts::OS.to_string()),
        os_version: System::os_version().unwrap_or_default(),
        arch: std::env::consts::ARCH.to_string(),
        cpu_brand,
        cpu_cores: sys.cpus().len().max(1),
        cpu_usage_pct,
        total_ram_bytes,
        available_ram_bytes,
        used_ram_bytes,
        process_ram_bytes,
        recommended_ram_budget_bytes,
        scratch_dir: scratch_dir.to_string(),
        scratch_used_bytes,
        scratch_tile_count,
        disk_total_bytes,
        disk_available_bytes,
    }
}

pub fn disk_space_for_path(target_path: &str) -> (u64, u64) {
    let disks = Disks::new_with_refreshed_list();
    let target = std::path::Path::new(target_path);
    let mut best_match_len = 0usize;
    let mut result = (0u64, 0u64);
    for disk in disks.list() {
        let mp = disk.mount_point();
        if target.starts_with(mp) {
            let len = mp.as_os_str().len();
            if len >= best_match_len {
                best_match_len = len;
                result = (disk.total_space(), disk.available_space());
            }
        }
    }
    result
}
