use std::io;

pub(crate) const PROCESS_SCOPE_ENV: &str = "FACTORY_DESKTOP_PROCESS_SCOPE";

#[cfg(target_os = "linux")]
use std::{collections::HashSet, fs};

#[cfg(target_os = "linux")]
pub(crate) fn process_scope_members(
    session: libc::pid_t,
    owner: libc::pid_t,
) -> io::Result<Vec<libc::pid_t>> {
    let mut processes = Vec::new();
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
        let Some((parent, process_session)) = stat_process_scope(&stat) else {
            continue;
        };
        processes.push((process, parent, process_session));
    }

    let owner_session = unsafe { libc::getsid(owner) };
    if owner_session == -1 {
        return Err(io::Error::last_os_error());
    }
    let mut members = HashSet::new();
    loop {
        let previous = members.len();
        let mut added = Vec::new();
        for (process, parent, process_session) in &processes {
            let adopted = *parent == owner
                && *process_session != owner_session
                && process_scope_matches(*process, session)?;
            if *process_session == session || adopted || members.contains(parent) {
                added.push(*process);
            }
        }
        members.extend(added);
        if members.len() == previous {
            break;
        }
    }
    members.remove(&owner);
    Ok(members.into_iter().collect())
}

#[cfg(target_os = "linux")]
fn stat_process_scope(stat: &str) -> Option<(libc::pid_t, libc::pid_t)> {
    let mut fields = stat.get(stat.rfind(')')? + 1..)?.split_whitespace();
    let state = fields.next()?;
    if matches!(state, "Z" | "X") {
        return None;
    }
    let parent = fields.next()?.parse().ok()?;
    let _group = fields.next()?;
    let session = fields.next()?.parse().ok()?;
    Some((parent, session))
}

#[cfg(target_os = "linux")]
fn process_scope_matches(process: libc::pid_t, session: libc::pid_t) -> io::Result<bool> {
    let environment = match fs::read(format!("/proc/{process}/environ")) {
        Ok(environment) => environment,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            return Ok(false);
        }
        Err(error) if error.kind() == io::ErrorKind::PermissionDenied => {
            let stat = match fs::read_to_string(format!("/proc/{process}/stat")) {
                Ok(stat) => stat,
                Err(stat_error) if stat_error.kind() == io::ErrorKind::NotFound => {
                    return Ok(false);
                }
                Err(stat_error) => return Err(stat_error),
            };
            if stat_process_scope(&stat).is_none() {
                return Ok(false);
            }
            return Err(error);
        }
        Err(error) => return Err(error),
    };
    let expected = format!("{PROCESS_SCOPE_ENV}={session}");
    Ok(environment
        .split(|byte| *byte == 0)
        .any(|entry| entry == expected.as_bytes()))
}

#[cfg(target_os = "macos")]
pub(crate) fn process_scope_members(
    session: libc::pid_t,
    owner: libc::pid_t,
) -> io::Result<Vec<libc::pid_t>> {
    const PROC_ALL_PIDS: u32 = 1;
    const MAX_GROUP_SNAPSHOT_MEMBERS: usize = 65_536;

    let required = unsafe { libc::proc_listpids(PROC_ALL_PIDS, 0, std::ptr::null_mut(), 0) };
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
        let written =
            unsafe { libc::proc_listpids(PROC_ALL_PIDS, 0, members.as_mut_ptr().cast(), size) };
        if written < 0 {
            return Err(io::Error::last_os_error());
        }
        let written = written as usize;
        if written < size as usize {
            members.truncate(written / entry_size);
            let mut live = Vec::with_capacity(members.len());
            for process in members {
                if process == owner {
                    continue;
                }
                let process_session = unsafe { libc::getsid(process) };
                if process_session == -1 {
                    let error = io::Error::last_os_error();
                    if matches!(error.raw_os_error(), Some(libc::ESRCH | libc::EPERM)) {
                        continue;
                    }
                    return Err(error);
                }
                if process_session != session {
                    continue;
                }
                let Some(info) = process_info(process)? else {
                    continue;
                };
                if info.pbi_status != libc::SZOMB {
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
