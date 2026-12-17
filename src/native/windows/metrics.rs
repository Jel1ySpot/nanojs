//! Native process counters and system memory.
use windows_sys::Win32::System::SystemInformation::{
    GetTickCount64, GlobalMemoryStatusEx, MEMORYSTATUSEX,
};
pub(in crate::native) fn physical_memory() -> MEMORYSTATUSEX {
    let mut info = MEMORYSTATUSEX {
        dwLength: std::mem::size_of::<MEMORYSTATUSEX>() as u32,
        ..Default::default()
    };
    // SAFETY: dwLength describes the initialized output buffer.
    unsafe { GlobalMemoryStatusEx(&mut info) };
    info
}

pub(in crate::native) fn uptime() -> f64 {
    // SAFETY: the system clock takes no arguments.
    unsafe { GetTickCount64() as f64 / 1000.0 }
}

pub(in crate::native) fn rss_bytes() -> u64 {
    use windows_sys::Win32::System::{
        ProcessStatus::{K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS},
        Threading::GetCurrentProcess,
    };
    let mut counters = PROCESS_MEMORY_COUNTERS::default();
    let size = std::mem::size_of_val(&counters) as u32;
    // SAFETY: the pseudo-handle is valid for this process and the buffer matches size.
    unsafe { K32GetProcessMemoryInfo(GetCurrentProcess(), &mut counters, size) };
    counters.WorkingSetSize as u64
}

pub(in crate::native) fn cpu_micros() -> (u64, u64) {
    use windows_sys::Win32::{
        Foundation::FILETIME,
        System::Threading::{GetCurrentProcess, GetProcessTimes},
    };
    let [mut created, mut exited, mut kernel, mut user] = [FILETIME::default(); 4];
    // SAFETY: all four output pointers are valid and distinct.
    unsafe {
        GetProcessTimes(
            GetCurrentProcess(),
            &mut created,
            &mut exited,
            &mut kernel,
            &mut user,
        )
    };
    let micros =
        |t: FILETIME| ((u64::from(t.dwHighDateTime) << 32) | u64::from(t.dwLowDateTime)) / 10;
    (micros(user), micros(kernel))
}

pub(in crate::native) fn parent_pid() -> u32 {
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use windows_sys::Win32::{Foundation::INVALID_HANDLE_VALUE, System::Diagnostics::ToolHelp::*};
    // SAFETY: the snapshot is owned until enumeration ends. ToolHelp writes
    // at most dwSize bytes to the initialized entry.
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snapshot == INVALID_HANDLE_VALUE {
            return 0;
        }
        let snapshot = OwnedHandle::from_raw_handle(snapshot);
        let mut entry = PROCESSENTRY32W {
            dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        let mut valid = Process32FirstW(snapshot.as_raw_handle(), &mut entry);
        while valid != 0 {
            if entry.th32ProcessID == std::process::id() {
                return entry.th32ParentProcessID;
            }
            valid = Process32NextW(snapshot.as_raw_handle(), &mut entry);
        }
    }
    0
}

pub(in crate::native) fn signal(pid: u32, signal: i32) -> Result<(), &'static str> {
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use windows_sys::Win32::System::Threading::*;
    if !matches!(signal, 0 | 1 | 2 | 9 | 15) {
        return Err("ENOSYS");
    }
    let access = if signal == 0 {
        PROCESS_QUERY_LIMITED_INFORMATION
    } else {
        PROCESS_TERMINATE
    };
    // SAFETY: OpenProcess returns an owned handle or NULL. Querying an exit
    // status writes one DWORD. A zero signal never terminates the process.
    unsafe {
        let raw = OpenProcess(access, 0, pid);
        if raw.is_null() {
            return Err(
                if std::io::Error::last_os_error().raw_os_error() == Some(87) {
                    "ESRCH"
                } else {
                    "EPERM"
                },
            );
        }
        let handle = OwnedHandle::from_raw_handle(raw);
        if signal == 0 {
            let mut status = 0;
            if GetExitCodeProcess(handle.as_raw_handle(), &mut status) == 0 {
                return Err("EPERM");
            }
            if status != windows_sys::Win32::Foundation::STILL_ACTIVE as u32 {
                return Err("ESRCH");
            }
        } else if TerminateProcess(handle.as_raw_handle(), 1) == 0 {
            return Err("EPERM");
        }
    }
    Ok(())
}
