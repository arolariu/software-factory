//! How many sessions this computer can run at once.

use std::{path::Path, thread};

use sysinfo::{DiskRefreshKind, Disks, MemoryRefreshKind, RefreshKind, System};

use crate::settings::Settings;

pub const GIB: u64 = 1 << 30;
/// Memory left for the host and the engine.
const HOST_MEMORY_BYTES: u64 = 4 * GIB;
const DISK_BYTES_PER_SESSION: u64 = 10 * GIB;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Resources {
    pub cores: u32,
    pub memory_bytes: u64,
    pub free_disk_bytes: u64,
}

/// Reads this computer's resources. A value it can't read is 0, which keeps the capacity at 1.
pub fn probe(data: &Path) -> Resources {
    let cores = thread::available_parallelism()
        .map_or(0, |cores| u32::try_from(cores.get()).unwrap_or(u32::MAX));
    let memory_bytes = System::new_with_specifics(
        RefreshKind::nothing().with_memory(MemoryRefreshKind::nothing().with_ram()),
    )
    .map_or(0, |system| system.total_memory());
    let free_disk_bytes = Disks::new_with_refreshed_list_specifics(
        DiskRefreshKind::nothing().with_storage(),
    )
    .map_or(0, |disks| {
        free_space(
            data,
            disks
                .iter()
                .map(|disk| (disk.mount_point(), disk.available_space())),
        )
    });
    Resources {
        cores,
        memory_bytes,
        free_disk_bytes,
    }
}

/// The free space of the disk whose mount point is the longest prefix of `data`, or 0.
fn free_space<'a>(data: &Path, disks: impl IntoIterator<Item = (&'a Path, u64)>) -> u64 {
    disks
        .into_iter()
        .filter(|(mount_point, _)| data.starts_with(mount_point))
        .max_by_key(|(mount_point, _)| mount_point.components().count())
        .map_or(0, |(_, free)| free)
}

/// `settings.capacity` when it's set. Otherwise the smallest of the sessions that fit in the
/// cores, in the memory beyond 4 GiB, and in the free disk at 10 GiB each. Never below 1.
pub fn capacity(settings: &Settings, resources: &Resources) -> u32 {
    settings
        .capacity
        .unwrap_or_else(|| {
            // Float-to-integer casts saturate, so a zero divisor means "no limit" here.
            let by_cores = (f64::from(resources.cores) / settings.cpus()).floor() as u64;
            let by_memory = resources
                .memory_bytes
                .saturating_sub(HOST_MEMORY_BYTES)
                .checked_div(u64::from(settings.memory_gib()) * GIB)
                .unwrap_or(u64::MAX);
            let by_disk = resources.free_disk_bytes / DISK_BYTES_PER_SESSION;
            u32::try_from(by_cores.min(by_memory).min(by_disk)).unwrap_or(u32::MAX)
        })
        .max(1)
}

#[cfg(test)]
mod tests;
