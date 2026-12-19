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

/// Windows schedules processes by priority class. Round a nice value to
/// the class boundary and always query the actual class on reads.
pub(in crate::native) fn priority(pid: i32, set: Option<i32>) -> Result<i32, &'static str> {
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use windows_sys::Win32::System::Threading::*;
    let access = if set.is_some() {
        PROCESS_SET_INFORMATION
    } else {
        PROCESS_QUERY_LIMITED_INFORMATION
    };
    let fail = || {
        let error = std::io::Error::last_os_error();
        if error.raw_os_error() == Some(87) {
            "ESRCH"
        } else {
            super::errno::code(&error).unwrap_or("EIO")
        }
    };
    if pid < 0 {
        return Err("ESRCH");
    }
    let pid = if pid == 0 {
        std::process::id()
    } else {
        pid as u32
    };
    // SAFETY: OpenProcess yields an owned handle or NULL. The handle
    // remains live for exactly one priority operation.
    unsafe {
        let handle = OpenProcess(access, 0, pid);
        if handle.is_null() {
            return Err(fail());
        }
        let handle = OwnedHandle::from_raw_handle(handle);
        if let Some(nice) = set {
            let class = match nice {
                -20..=-15 => REALTIME_PRIORITY_CLASS,
                -14..=-8 => HIGH_PRIORITY_CLASS,
                -7..=-1 => ABOVE_NORMAL_PRIORITY_CLASS,
                0..=9 => NORMAL_PRIORITY_CLASS,
                10..=18 => BELOW_NORMAL_PRIORITY_CLASS,
                19 => IDLE_PRIORITY_CLASS,
                _ => return Err("EINVAL"),
            };
            if SetPriorityClass(handle.as_raw_handle(), class) == 0 {
                return Err(fail());
            }
            return Ok(nice);
        }
        match GetPriorityClass(handle.as_raw_handle()) {
            0 => Err(fail()),
            REALTIME_PRIORITY_CLASS => Ok(-20),
            HIGH_PRIORITY_CLASS => Ok(-14),
            ABOVE_NORMAL_PRIORITY_CLASS => Ok(-7),
            NORMAL_PRIORITY_CLASS => Ok(0),
            BELOW_NORMAL_PRIORITY_CLASS => Ok(10),
            IDLE_PRIORITY_CLASS => Ok(19),
            _ => Err("EIO"),
        }
    }
}

pub(in crate::native) fn supported_signal(signal: i32) -> bool {
    matches!(signal, 0 | 1 | 2 | 3 | 9 | 15 | 21 | 22)
}

pub(in crate::native) fn signal(pid: u32, signal: i32) -> Result<(), &'static str> {
    use std::os::windows::io::{FromRawHandle, OwnedHandle};
    use windows_sys::Win32::System::Threading::*;
    if !supported_signal(signal) {
        return Err("ENOSYS");
    }
    let access = PROCESS_SYNCHRONIZE | if signal == 0 { 0 } else { PROCESS_TERMINATE };
    // SAFETY: a successful OpenProcess returns a new owned reference.
    let raw = unsafe { OpenProcess(access, 0, pid) };
    if raw.is_null() {
        return Err(
            if std::io::Error::last_os_error().raw_os_error() == Some(87) {
                "ESRCH"
            } else {
                "EPERM"
            },
        );
    }
    let handle = unsafe { OwnedHandle::from_raw_handle(raw) };
    signal_process(&handle, signal)
}

pub(in crate::native) fn signal_process(
    process: &std::os::windows::io::OwnedHandle,
    signal: i32,
) -> std::result::Result<(), &'static str> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::{
        Foundation::{STILL_ACTIVE, WAIT_OBJECT_0, WAIT_TIMEOUT},
        System::Threading::{GetExitCodeProcess, TerminateProcess, WaitForSingleObject},
    };
    let raw = process.as_raw_handle();
    // SAFETY: the borrowed process handle has SYNCHRONIZE and, for nonzero signals, PROCESS_TERMINATE
    // rights. A zero-duration wait distinguishes exit code 259 from STILL_ACTIVE.
    let live = || match unsafe { WaitForSingleObject(raw, 0) } {
        WAIT_OBJECT_0 => Err("ESRCH"),
        WAIT_TIMEOUT => Ok(()),
        _ => Err("EPERM"),
    };
    live()?;
    // SAFETY: raw remains valid even if the child exits concurrently.
    if signal != 0 && unsafe { TerminateProcess(raw, 1) } == 0 {
        let error = std::io::Error::last_os_error();
        // A terminating child can already have an exit code while its
        // process object is not yet signaled. A handle opened by PID may
        // lack query rights, so retain the wait check (also covers 259).
        if error.kind() == std::io::ErrorKind::PermissionDenied {
            let mut status = 0;
            // SAFETY: raw is borrowed from process and status is writable.
            if unsafe { GetExitCodeProcess(raw, &mut status) } != 0 && status != STILL_ACTIVE as u32
            {
                return Err("ESRCH");
            }
        }
        live()?;
        return Err(if error.kind() == std::io::ErrorKind::PermissionDenied {
            "EPERM"
        } else {
            super::errno::code(&error).unwrap_or("EIO")
        });
    }
    Ok(())
}

// SystemProcessorPerformanceInformation reports cumulative times in 100 ns units.
// KernelTime includes IdleTime. Windows has no separate nice-time counter.
pub(in crate::native) fn cpu_info() -> (Vec<(String, f64)>, Vec<[u64; 6]>) {
    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct ProcessorTimes {
        idle: u64,
        kernel: u64,
        user: u64,
        dpc: u64,
        interrupt: u64,
        interrupts: u32,
    }
    #[link(name = "ntdll")]
    extern "system" {
        fn NtQuerySystemInformation(
            class: u32,
            data: *mut ProcessorTimes,
            size: u32,
            written: *mut u32,
        ) -> i32;
    }
    const PROCESSOR_PERFORMANCE: u32 = 8;
    let mut size = 0;
    // SAFETY: query the byte count first, then supply an aligned slice of that size.
    unsafe { NtQuerySystemInformation(PROCESSOR_PERFORMANCE, std::ptr::null_mut(), 0, &mut size) };
    let stride = std::mem::size_of::<ProcessorTimes>();
    let mut data = vec![ProcessorTimes::default(); size as usize / stride];
    let bytes = std::mem::size_of_val(data.as_slice()) as u32;
    if bytes == 0
        || unsafe {
            NtQuerySystemInformation(PROCESSOR_PERFORMANCE, data.as_mut_ptr(), bytes, &mut size)
        } < 0
    {
        return (Vec::new(), Vec::new());
    }
    let mut models = Vec::new();
    let mut times = Vec::new();
    for (i, cpu) in data.iter().take(size as usize / stride).enumerate() {
        let Ok(key) = windows_registry::LOCAL_MACHINE
            .open(format!(r"HARDWARE\DESCRIPTION\System\CentralProcessor\{i}"))
        else {
            break;
        };
        let model = key
            .get_string("ProcessorNameString")
            .or_else(|_| key.get_string("Identifier"))
            .unwrap_or_default();
        models.push((
            model.trim().to_owned(),
            f64::from(key.get_u32("~MHz").unwrap_or_default()),
        ));
        times.push([
            cpu.user,
            0,
            cpu.kernel.saturating_sub(cpu.idle),
            cpu.idle,
            0,
            cpu.interrupt,
        ]);
    }
    (models, times)
}
