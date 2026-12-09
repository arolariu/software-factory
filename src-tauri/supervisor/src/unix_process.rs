use std::io;

#[cfg(target_os = "linux")]
use std::fs;

#[cfg(target_os = "linux")]
pub(crate) fn process_group_members(group: libc::pid_t) -> io::Result<Vec<libc::pid_t>> {
    let mut members = Vec::new();
    for entry in fs::read_dir("/proc")? {
        let entry = entry?;
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        let Ok(process) = name.parse::<libc::pid_t>() else {
            continue;
        };
        let stat = match fs::read_to_string(entry.path().join("stat")) {
            Ok(stat) => stat,
            Err(error)
                if matches!(
                    error.kind(),
                    io::ErrorKind::NotFound | io::ErrorKind::PermissionDenied
                ) =>
            {
                continue;
            }
            Err(error) => return Err(error),
        };
        let Some(process_group) = stat_process_group(&stat) else {
            continue;
        };
        if process_group == group {
            members.push(process);
        }
    }
    Ok(members)
}

#[cfg(target_os = "linux")]
fn stat_process_group(stat: &str) -> Option<libc::pid_t> {
    let mut fields = stat.get(stat.rfind(')')? + 1..)?.split_whitespace();
    let state = fields.next()?;
    if matches!(state, "Z" | "X") {
        return None;
    }
    let _parent = fields.next()?;
    fields.next()?.parse().ok()
}

#[cfg(target_os = "macos")]
pub(crate) fn process_group_members(group: libc::pid_t) -> io::Result<Vec<libc::pid_t>> {
    const PROC_PGRP_ONLY: u32 = 2;
    const MAX_GROUP_SNAPSHOT_MEMBERS: usize = 65_536;

    let group_id = u32::try_from(group).map_err(io::Error::other)?;
    let required =
        unsafe { libc::proc_listpids(PROC_PGRP_ONLY, group_id, std::ptr::null_mut(), 0) };
    if required < 0 {
        return Err(io::Error::last_os_error());
    }
    if required == 0 {
        return Ok(Vec::new());
    }

    let entry_size = std::mem::size_of::<libc::pid_t>();
    let mut capacity = (required as usize / entry_size).max(1) + 8;
    while capacity <= MAX_GROUP_SNAPSHOT_MEMBERS {
        let size = libc::c_int::try_from(capacity * entry_size).map_err(io::Error::other)?;
        let mut members = vec![0; capacity];
        let written = unsafe {
            libc::proc_listpids(PROC_PGRP_ONLY, group_id, members.as_mut_ptr().cast(), size)
        };
        if written < 0 {
            return Err(io::Error::last_os_error());
        }
        let written = written as usize;
        if written < size as usize {
            members.truncate(written / entry_size);
            let mut live = Vec::with_capacity(members.len());
            for process in members {
                let Some(info) = process_info(process)? else {
                    continue;
                };
                if info.pbi_pgid == group_id && info.pbi_status != libc::SZOMB {
                    live.push(process);
                }
            }
            return Ok(live);
        }
        capacity = capacity.saturating_mul(2);
    }
    Err(io::Error::other(
        "The owned desktop guardian process group snapshot was too large.",
    ))
}

#[cfg(target_os = "macos")]
fn process_info(process: libc::pid_t) -> io::Result<Option<libc::proc_bsdinfo>> {
    let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
    let size = libc::c_int::try_from(std::mem::size_of_val(&info)).map_err(io::Error::other)?;
    let read = unsafe {
        libc::proc_pidinfo(
            process,
            libc::PROC_PIDTBSDINFO,
            1,
            (&raw mut info).cast(),
            size,
        )
    };
    if read <= 0 {
        let error = io::Error::last_os_error();
        return if error.raw_os_error() == Some(libc::ESRCH) {
            Ok(None)
        } else {
            Err(error)
        };
    }
    if read != size {
        return Err(io::Error::other(
            "The desktop guardian process group member information was incomplete.",
        ));
    }
    Ok(Some(info))
}
