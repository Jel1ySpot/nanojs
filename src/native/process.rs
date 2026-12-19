//! Process, environment, stdio, and OS primitives.

#[cfg(windows)]
use super::windows::metrics::{cpu_micros, rss_bytes};
#[cfg(unix)]
use std::ffi::CString;
use std::io::{self, Write};
use std::rc::Rc;
use std::sync::LazyLock;
use std::time::Instant;

use rquickjs::function::Rest;
use rquickjs::Persistent;
use rquickjs::{Array, Ctx, Exception, Function, Object, Result, TypedArray, Value};
use rquickjs_sys as qjs;

use crate::engine::Shared;

use super::copy_typed_bytes;
use super::fs::{throw, SysError};

static PROCESS_START: LazyLock<Instant> = LazyLock::new(Instant::now);

pub(crate) fn install<'js>(ctx: &Ctx<'js>, njs: &Object<'js>, shared: &Rc<Shared>) -> Result<()> {
    let process = Object::new(ctx.clone())?;
    process.set("cwd", js_cwd)?;
    process.set("chdir", js_chdir)?;
    process.set("envSnapshot", js_env_snapshot)?;
    #[cfg(feature = "node")]
    process.set(
        "parseEnv",
        Function::new(ctx.clone(), |text: String| {
            crate::engine::dotenv::parse(&text)
        })?,
    )?;
    process.set("setEnv", js_set_env)?;
    process.set("unsetEnv", js_unset_env)?;
    process.set("platform", js_platform)?;
    process.set("arch", js_arch)?;
    process.set("pid", js_pid)?;
    process.set("ppid", js_ppid)?;
    process.set("hostname", js_hostname)?;
    process.set("release", js_release)?;
    let _ = &*PROCESS_START;
    process.set("_hrtime", js_hrtime)?;
    process.set("_uptime", js_process_uptime)?;
    process.set("_memoryUsage", js_memory_usage)?;
    process.set("_cpuUsage", js_cpu_usage)?;
    process.set("_kill", js_kill)?;
    process.set("_execPath", js_exec_path)?;
    process.set("_availableMemory", js_available_memory)?;
    process.set("_constrainedMemory", js_constrained_memory)?;
    process.set("_resourceUsage", js_resource_usage)?;
    process.set("_threadCpuUsage", js_thread_cpu_usage)?;
    process.set("_umask", js_umask)?;
    process.set("_setUmask", js_set_umask)?;
    process.set("_abort", js_abort)?;
    #[cfg(unix)]
    {
        #[cfg(feature = "node")]
        process.set("_identity", js_identity)?;
        process.set("_uid", js_uid)?;
        process.set("_euid", js_euid)?;
        process.set("_gid", js_gid)?;
        process.set("_egid", js_egid)?;
        process.set("_getgroups", js_get_groups)?;
        process.set("_setuid", js_set_uid)?;
        process.set("_seteuid", js_set_euid)?;
        process.set("_setgid", js_set_gid)?;
        process.set("_setegid", js_set_egid)?;
        process.set("_setgroups", js_set_groups)?;
        process.set("_initgroups", js_init_groups)?;
        process.set("_execve", js_execve)?;
    }
    #[cfg(not(unix))]
    {
        process.set("_execve", js_execve)?;
    }

    let exit_shared = shared.clone();
    process.set(
        "setExitCode",
        Function::new(ctx.clone(), move |code: i32| {
            exit_shared.set_exit_code(normalize_exit(code));
        })?,
    )?;

    let exit_shared = shared.clone();
    process.set(
        "exit",
        Function::new(ctx.clone(), move |ctx: Ctx, code: i32| -> Result<()> {
            exit_shared.set_exit_code(normalize_exit(code));
            exit_shared.exiting.set(true);
            let exception = Exception::from_message(ctx.clone(), "process.exit() was called")?;
            let value = exception.into_object().into_value();
            // Mark the sentinel before handing ownership to `JS_Throw`. Without
            // this flag an application-level `catch`/`finally` can observe and
            // suppress the exit; QuickJS skips catch handlers, promise
            // rejection handlers, and async-function rejection for uncatchable
            // errors, so `Shared::exiting` governs shutdown.
            // SAFETY: `value` belongs to `ctx`, and the flag is set on the same
            // Error object that `ctx.throw` stores as the pending exception.
            unsafe { qjs::JS_SetUncatchableError(ctx.as_raw().as_ptr(), value.as_raw()) };
            Err(ctx.throw(value))
        })?,
    )?;

    process.set(
        "stdoutWrite",
        Function::new(ctx.clone(), |value: Value| write_stdout(value))?,
    )?;
    process.set(
        "stderrWrite",
        Function::new(ctx.clone(), |value: Value| write_stderr(value))?,
    )?;
    process.set("nextTick", js_next_tick)?;
    njs.set("process", process)?;

    let os = Object::new(ctx.clone())?;
    os.set("platform", js_platform)?;
    os.set("arch", js_arch)?;
    os.set("type", js_os_type)?;
    os.set("release", js_release)?;
    os.set("machine", js_machine)?;
    os.set("version", js_version)?;
    os.set("hostname", js_hostname)?;
    os.set("homedir", js_homedir)?;
    os.set("tmpdir", js_tmpdir)?;
    os.set("endianness", js_endianness)?;
    os.set("eol", js_eol)?;
    os.set("devNull", js_dev_null)?;
    os.set("availableParallelism", js_available_parallelism)?;
    os.set("totalmem", js_totalmem)?;
    os.set("freemem", js_freemem)?;
    os.set("uptime", js_os_uptime)?;
    os.set("loadavg", js_loadavg)?;
    os.set("cpus", js_cpus)?;
    os.set("userInfo", js_user_info)?;
    os.set("getPriority", js_get_priority)?;
    os.set("setPriority", js_set_priority)?;
    #[cfg(feature = "node")]
    os.set("networkInterfaces", js_network_interfaces)?;
    njs.set("os", os)?;

    Ok(())
}

#[rquickjs::function]
pub fn next_tick<'js>(
    ctx: Ctx<'js>,
    callback: Function<'js>,
    args: Rest<Value<'js>>,
) -> Result<()> {
    let shared = super::shared(&ctx)?;
    let callback = Persistent::save(&ctx, callback);
    let mut saved = Vec::with_capacity(args.0.len());
    for arg in args.0 {
        saved.push(Persistent::save(&ctx, arg));
    }
    shared
        .next_ticks
        .borrow_mut()
        .push_back(crate::engine::NextTick {
            callback,
            args: saved,
        });
    Ok(())
}

// Node stores exitCode as an int32 and lets the OS observe the low 8 bits, so
// -1 becomes 255 and 300 becomes 44 on POSIX.
fn normalize_exit(code: i32) -> i32 {
    code & 0xff
}

#[rquickjs::function]
pub fn cwd<'js>(ctx: Ctx<'js>) -> Result<String> {
    std::env::current_dir()
        .map(|path| path.to_string_lossy().into_owned())
        .map_err(|error| throw(&ctx, SysError::io("getcwd", "", error)))
}

#[rquickjs::function]
pub fn chdir<'js>(ctx: Ctx<'js>, path: String) -> Result<()> {
    std::env::set_current_dir(&path)
        .map_err(|error| throw(&ctx, SysError::io("chdir", &path, error)))?;
    #[cfg(all(feature = "node", feature = "async-io"))]
    super::shared_buffer::cwd_changed();
    Ok(())
}

#[rquickjs::function]
pub fn platform() -> String {
    std::env::consts::OS.to_string()
}

#[rquickjs::function]
pub fn arch() -> String {
    match std::env::consts::ARCH {
        "x86_64" => "x64".to_string(),
        "aarch64" => "arm64".to_string(),
        "x86" => "ia32".to_string(),
        other => other.to_string(),
    }
}

#[rquickjs::function]
pub fn pid() -> f64 {
    std::process::id() as f64
}

#[rquickjs::function]
pub fn ppid() -> f64 {
    parent_pid() as f64
}

fn parent_pid() -> u32 {
    #[cfg(target_os = "linux")]
    {
        if let Ok(stat) = std::fs::read_to_string("/proc/self/stat") {
            if let Some(end) = stat.rfind(')') {
                let rest = stat[end + 1..].trim();
                if let Some(value) = rest.split_whitespace().nth(1) {
                    if let Ok(pid) = value.parse() {
                        return pid;
                    }
                }
            }
        }
    }
    #[cfg(windows)]
    return super::windows::metrics::parent_pid();
    #[cfg(not(windows))]
    0
}

#[rquickjs::function]
pub fn os_type() -> String {
    match std::env::consts::OS {
        "linux" => "Linux".to_string(),
        "macos" => "Darwin".to_string(),
        "windows" => "Windows_NT".to_string(),
        other => other.to_string(),
    }
}

#[rquickjs::function]
pub fn release() -> String {
    #[cfg(windows)]
    if let Ok(key) =
        windows_registry::LOCAL_MACHINE.open(r"SOFTWARE\Microsoft\Windows NT\CurrentVersion")
    {
        if let (Ok(major), Ok(minor), Ok(build)) = (
            key.get_u32("CurrentMajorVersionNumber"),
            key.get_u32("CurrentMinorVersionNumber"),
            key.get_string("CurrentBuildNumber"),
        ) {
            return format!("{major}.{minor}.{build}");
        }
    }
    #[cfg(target_os = "linux")]
    if let Ok(release) = std::fs::read_to_string("/proc/sys/kernel/osrelease") {
        let release = release.trim();
        if !release.is_empty() {
            return release.to_string();
        }
    }
    "unknown".to_string()
}

#[rquickjs::function]
pub fn machine() -> String {
    match std::env::consts::OS {
        "linux" => match std::env::consts::ARCH {
            "x86" => "i686".to_string(),
            "arm" => "armv7l".to_string(),
            other => other.to_string(),
        },
        "macos" => match std::env::consts::ARCH {
            "aarch64" => "arm64".to_string(),
            other => other.to_string(),
        },
        "windows" => match std::env::consts::ARCH {
            "x86_64" => "AMD64".to_string(),
            "aarch64" => "ARM64".to_string(),
            other => other.to_string(),
        },
        _ => std::env::consts::ARCH.to_string(),
    }
}

#[rquickjs::function]
pub fn version() -> String {
    #[cfg(windows)]
    if let Ok(name) = windows_registry::LOCAL_MACHINE
        .open(r"SOFTWARE\Microsoft\Windows NT\CurrentVersion")
        .and_then(|key| key.get_string("ProductName"))
    {
        return name;
    }
    #[cfg(target_os = "linux")]
    if let Ok(version) = std::fs::read_to_string("/proc/sys/kernel/version") {
        let version = version.trim();
        if !version.is_empty() {
            return version.to_string();
        }
    }
    String::new()
}

#[rquickjs::function]
pub fn hostname() -> String {
    #[cfg(target_os = "linux")]
    if let Ok(name) = std::fs::read_to_string("/proc/sys/kernel/hostname") {
        let name = name.trim();
        if !name.is_empty() {
            return name.to_string();
        }
    }
    std::env::var("HOSTNAME")
        .or_else(|_| std::env::var("COMPUTERNAME"))
        .unwrap_or_else(|_| "localhost".to_string())
}

#[rquickjs::function]
pub fn homedir() -> String {
    #[cfg(windows)]
    if let Some(home) = std::env::home_dir() {
        return home.to_string_lossy().into_owned();
    }
    std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .unwrap_or_else(|_| ".".to_string())
}

#[rquickjs::function]
pub fn tmpdir() -> String {
    if cfg!(windows) {
        return std::env::temp_dir().to_string_lossy().into_owned();
    }
    std::env::var("TMPDIR")
        .or_else(|_| std::env::var("TEMP"))
        .or_else(|_| std::env::var("TMP"))
        .unwrap_or_else(|_| "/tmp".to_string())
}

#[rquickjs::function]
pub fn endianness() -> String {
    if cfg!(target_endian = "little") {
        "LE".to_string()
    } else {
        "BE".to_string()
    }
}

#[rquickjs::function]
pub fn eol() -> String {
    if cfg!(windows) {
        "\r\n".to_string()
    } else {
        "\n".to_string()
    }
}

#[rquickjs::function]
pub fn dev_null() -> String {
    if cfg!(windows) {
        r"\\.\nul".to_string()
    } else {
        "/dev/null".to_string()
    }
}

#[rquickjs::function]
pub fn env_snapshot<'js>(ctx: Ctx<'js>) -> Result<Object<'js>> {
    let object = Object::new(ctx.clone())?;
    for (key, value) in std::env::vars_os() {
        object.set(
            key.to_string_lossy().into_owned(),
            value.to_string_lossy().into_owned(),
        )?;
    }
    Ok(object)
}

#[rquickjs::function]
pub fn set_env<'js>(ctx: Ctx<'js>, key: String, value: String) -> Result<()> {
    if key.is_empty() {
        return Err(Exception::throw_type(
            &ctx,
            "environment variable name must not be empty",
        ));
    }
    std::env::set_var(&key, value);
    refresh_timezone(&key);
    Ok(())
}

#[rquickjs::function]
pub fn unset_env(key: String) {
    std::env::remove_var(&key);
    refresh_timezone(&key);
}

fn refresh_timezone(_key: &str) {
    #[cfg(unix)]
    if _key == "TZ" {
        extern "C" {
            fn tzset();
        }
        // localtime_r may retain the previous timezone until tzset is called.
        unsafe { tzset() };
    }
}

fn write_stdout(value: Value) -> Result<()> {
    let bytes = value_bytes(&value)?;
    let mut stdout = io::stdout().lock();
    stdout.write_all(&bytes)?;
    stdout.flush()?;
    Ok(())
}

fn write_stderr(value: Value) -> Result<()> {
    let bytes = value_bytes(&value)?;
    let mut stderr = io::stderr().lock();
    stderr.write_all(&bytes)?;
    stderr.flush()?;
    Ok(())
}

fn value_bytes(value: &Value) -> Result<Vec<u8>> {
    if let Some(string) = value.as_string() {
        return Ok(string.to_string()?.into_bytes());
    }
    if let Ok(typed) = TypedArray::<u8>::from_value(value.clone()) {
        return Ok(copy_typed_bytes(&typed));
    }
    Err(rquickjs::Error::new_from_js(
        "value",
        "string or Uint8Array",
    ))
}

// ---------------------------------------------------------------------------
// High-resolution time, process accounting, and signals
// ---------------------------------------------------------------------------

#[rquickjs::function]
pub fn hrtime<'js>(ctx: Ctx<'js>) -> Result<Array<'js>> {
    let elapsed = PROCESS_START.elapsed();
    let values = Array::new(ctx.clone())?;
    values.set(0, elapsed.as_secs() as f64)?;
    values.set(1, elapsed.subsec_nanos() as f64)?;
    Ok(values)
}

#[rquickjs::function]
pub fn process_uptime() -> f64 {
    PROCESS_START.elapsed().as_secs_f64()
}

#[cfg(not(windows))]
fn rss_bytes() -> u64 {
    if let Ok(status) = std::fs::read_to_string("/proc/self/status") {
        for line in status.lines() {
            if let Some(rest) = line.strip_prefix("VmRSS:") {
                let kilobytes = rest
                    .split_whitespace()
                    .next()
                    .and_then(|value| value.parse::<u64>().ok());
                if let Some(kilobytes) = kilobytes {
                    return kilobytes.saturating_mul(1024);
                }
            }
        }
    }
    0
}

#[rquickjs::function]
pub fn memory_usage<'js>(ctx: Ctx<'js>) -> Result<Object<'js>> {
    let object = Object::new(ctx.clone())?;
    let mut usage = std::mem::MaybeUninit::<rquickjs_sys::JSMemoryUsage>::uninit();
    unsafe {
        let runtime = rquickjs_sys::JS_GetRuntime(ctx.as_raw().as_ptr());
        rquickjs_sys::JS_ComputeMemoryUsage(runtime, usage.as_mut_ptr());
    }
    let usage = unsafe { usage.assume_init() };
    let total = usage.malloc_size.max(0) as u64;
    let used = usage.memory_used_size.max(0) as u64;
    object.set("rss", rss_bytes() as f64)?;
    object.set("heapTotal", total as f64)?;
    object.set("heapUsed", used as f64)?;
    object.set("external", total.saturating_sub(used) as f64)?;
    object.set("arrayBuffers", usage.binary_object_size.max(0) as f64)?;
    Ok(object)
}

#[cfg(not(windows))]
fn clock_ticks_per_second() -> u64 {
    #[cfg(target_os = "linux")]
    {
        let ticks = unsafe { getauxval(17) }; // AT_CLKTCK
        if ticks > 0 {
            return ticks;
        }
    }
    100
}

#[derive(Clone, Copy, Debug)]
struct ProcStat {
    utime: u64,
    stime: u64,
    nice: i64,
}

fn read_proc_stat(pid: f64) -> Option<ProcStat> {
    let path = if pid <= 0.0 {
        "/proc/self/stat".to_string()
    } else {
        format!("/proc/{}/stat", pid as u32)
    };
    let text = std::fs::read_to_string(path).ok()?;
    let end = text.rfind(')')?;
    let fields: Vec<&str> = text[end + 1..].split_whitespace().collect();
    if fields.len() < 17 {
        return None;
    }
    Some(ProcStat {
        utime: fields[11].parse().ok()?,
        stime: fields[12].parse().ok()?,
        nice: fields[16].parse().ok()?,
    })
}

#[cfg(not(windows))]
fn cpu_micros() -> (u64, u64) {
    let ticks = clock_ticks_per_second().max(1);
    match read_proc_stat(0.0) {
        Some(stat) => (
            stat.utime.saturating_mul(1_000_000) / ticks,
            stat.stime.saturating_mul(1_000_000) / ticks,
        ),
        None => (0, 0),
    }
}

#[rquickjs::function]
pub fn cpu_usage<'js>(ctx: Ctx<'js>) -> Result<Object<'js>> {
    let (user, system) = cpu_micros();
    let object = Object::new(ctx.clone())?;
    object.set("user", user as f64)?;
    object.set("system", system as f64)?;
    Ok(object)
}

#[rquickjs::function]
pub fn exec_path() -> String {
    std::env::current_exe()
        .map(|path| path.to_string_lossy().into_owned())
        .unwrap_or_default()
}

#[rquickjs::function]
pub fn available_memory() -> f64 {
    freemem()
}

fn read_cgroup_limit(path: &str) -> Option<u64> {
    let text = std::fs::read_to_string(path).ok()?;
    let value = text.trim();
    if value == "max" {
        return Some(u64::MAX);
    }
    value.parse::<u64>().ok()
}

#[rquickjs::function]
pub fn constrained_memory() -> f64 {
    let limit = read_cgroup_limit("/sys/fs/cgroup/memory.max")
        .or_else(|| read_cgroup_limit("/sys/fs/cgroup/memory/memory.limit_in_bytes"));
    match limit {
        // `max` (and comparable v1 sentinels) means "no limit"; libuv reports
        // that as the maximum representable value rather than as unknown.
        Some(bytes) if bytes == u64::MAX => u64::MAX as f64,
        Some(bytes) if bytes > 0 => bytes as f64,
        // libuv also uses the sentinel when no cgroup limit is visible.
        _ => u64::MAX as f64,
    }
}

fn status_kilobytes(name: &str) -> Option<u64> {
    let text = std::fs::read_to_string("/proc/self/status").ok()?;
    for line in text.lines() {
        if let Some(rest) = line.strip_prefix(name) {
            return rest
                .split_whitespace()
                .next()
                .and_then(|value| value.parse::<u64>().ok());
        }
    }
    None
}

fn status_count(name: &str) -> Option<u64> {
    status_kilobytes(name)
}

fn proc_stat_fields() -> Option<Vec<String>> {
    let text = std::fs::read_to_string("/proc/self/stat").ok()?;
    let end = text.rfind(')')?;
    Some(
        text[end + 1..]
            .split_whitespace()
            .map(str::to_string)
            .collect(),
    )
}

fn proc_io_bytes(name: &str) -> Option<u64> {
    let text = std::fs::read_to_string("/proc/self/io").ok()?;
    for line in text.lines() {
        if let Some(rest) = line.strip_prefix(name) {
            return rest.trim().parse::<u64>().ok();
        }
    }
    None
}

#[cfg(feature = "node")]
pub(super) fn report_usage() -> serde_json::Value {
    let (user, system) = cpu_micros();
    let elapsed = crate::engine::clock::now().max(0.001) * 1000.;
    let percent = |time: u64| time as f64 / elapsed * 100.;
    let fields = proc_stat_fields().unwrap_or_default();
    let counter = |index: usize| {
        fields
            .get(index)
            .and_then(|x| x.parse::<u64>().ok())
            .unwrap_or(0)
    };
    let rss = rss_bytes();
    serde_json::json!({
        "userCpuSeconds":user as f64/1e6,"kernelCpuSeconds":system as f64/1e6,
        "cpuConsumptionPercent":percent(user+system),"userCpuConsumptionPercent":percent(user),
        "kernelCpuConsumptionPercent":percent(system),"rss":rss.to_string(),
        "available_memory":available_memory().to_string(),"free_memory":freemem().to_string(),
        "total_memory":totalmem().to_string(),
        "maxRss":status_kilobytes("VmHWM:").map(|v|v*1024).unwrap_or(rss).to_string(),
        "pageFaults":{"IORequired":counter(9),"IONotRequired":counter(7)},
        "fsActivity":{"reads":proc_io_bytes("read_bytes:").unwrap_or(0),"writes":proc_io_bytes("write_bytes:").unwrap_or(0)}
    })
}
#[rquickjs::function]
pub fn resource_usage<'js>(ctx: Ctx<'js>) -> Result<Object<'js>> {
    let (user, system) = cpu_micros();
    let fields = proc_stat_fields().unwrap_or_default();
    let field = |index: usize| -> f64 {
        fields
            .get(index)
            .and_then(|value| value.parse::<u64>().ok())
            .unwrap_or(0) as f64
    };
    let object = Object::new(ctx.clone())?;
    object.set("userCPUTime", user as f64)?;
    object.set("systemCPUTime", system as f64)?;
    // Node reports `ru_maxrss`, which is measured in kilobytes on Linux.
    object.set("maxRSS", status_kilobytes("VmHWM:").unwrap_or(0) as f64)?;
    object.set("sharedMemorySize", 0.0)?;
    object.set("unsharedDataSize", 0.0)?;
    object.set("unsharedStackSize", 0.0)?;
    // Fields after the command name start at index 0 with `state`.
    object.set("minorPageFault", field(7))?;
    object.set("majorPageFault", field(9))?;
    object.set(
        "swappedOut",
        status_kilobytes("VmSwap:").unwrap_or(0) as f64,
    )?;
    object.set("fsRead", proc_io_bytes("read_bytes:").unwrap_or(0) as f64)?;
    object.set("fsWrite", proc_io_bytes("write_bytes:").unwrap_or(0) as f64)?;
    object.set("ipcSent", 0.0)?;
    object.set("ipcReceived", 0.0)?;
    object.set("signalsCount", 0.0)?;
    object.set(
        "voluntaryContextSwitches",
        status_count("voluntary_ctxt_switches:").unwrap_or(0) as f64,
    )?;
    object.set(
        "involuntaryContextSwitches",
        status_count("nonvoluntary_ctxt_switches:").unwrap_or(0) as f64,
    )?;
    Ok(object)
}

#[cfg(target_os = "linux")]
#[repr(C)]
struct Timespec {
    tv_sec: i64,
    tv_nsec: i64,
}

#[cfg(target_os = "linux")]
#[rquickjs::function]
pub fn thread_cpu_usage<'js>(ctx: Ctx<'js>) -> Result<Object<'js>> {
    const CLOCK_THREAD_CPUTIME_ID: i32 = 3;
    let mut value = Timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    let result = unsafe { clock_gettime(CLOCK_THREAD_CPUTIME_ID, &mut value) };
    let micros = if result == 0 {
        (value.tv_sec.max(0) as u64)
            .saturating_mul(1_000_000)
            .saturating_add((value.tv_nsec.max(0) as u64) / 1_000)
    } else {
        0
    };
    let object = Object::new(ctx.clone())?;
    object.set("user", micros as f64)?;
    object.set("system", 0.0)?;
    Ok(object)
}

#[cfg(not(target_os = "linux"))]
#[rquickjs::function]
pub fn thread_cpu_usage<'js>(ctx: Ctx<'js>) -> Result<Object<'js>> {
    cpu_usage(ctx)
}

#[cfg(unix)]
#[rquickjs::function]
pub fn umask() -> f64 {
    let current = sys_umask(0);
    sys_umask(current);
    current as f64
}

#[cfg(unix)]
#[rquickjs::function]
pub fn set_umask(mask: f64) -> f64 {
    sys_umask(mask as u32) as f64
}

#[cfg(not(unix))]
static UMASK: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);

#[cfg(not(unix))]
#[rquickjs::function]
pub fn umask() -> f64 {
    UMASK.load(std::sync::atomic::Ordering::Relaxed) as f64
}

#[cfg(not(unix))]
#[rquickjs::function]
pub fn set_umask(mask: f64) -> f64 {
    UMASK.swap(mask as u32 & 0o600, std::sync::atomic::Ordering::Relaxed) as f64
}

#[rquickjs::function]
pub fn abort() {
    #[cfg(all(windows, feature = "node"))]
    {
        // Windows has no signal field in a child exit status. The Node ABI
        // uses the conventional 128 + POSIX SIGABRT status for this operation.
        // _exit skips atexit handlers, buffered streams and JS exit hooks.
        const POSIX_SIGABRT: i32 = 6;
        unsafe { libc::_exit(128 + POSIX_SIGABRT) }
    }
    #[cfg(not(all(windows, feature = "node")))]
    std::process::abort()
}

#[cfg(all(unix, feature = "node"))]
#[rquickjs::function]
fn identity(name: String, group: bool) -> Option<u32> {
    let name = CString::new(name).ok()?;
    let mut buf = vec![0i8; 1024];
    loop {
        let (rc, id) = unsafe {
            if group {
                let mut entry = std::mem::MaybeUninit::<libc::group>::uninit();
                let mut result = std::ptr::null_mut();
                let rc = libc::getgrnam_r(
                    name.as_ptr(),
                    entry.as_mut_ptr(),
                    buf.as_mut_ptr().cast(),
                    buf.len(),
                    &mut result,
                );
                (rc, result.as_ref().map(|g| g.gr_gid))
            } else {
                let mut entry = std::mem::MaybeUninit::<libc::passwd>::uninit();
                let mut result = std::ptr::null_mut();
                let rc = libc::getpwnam_r(
                    name.as_ptr(),
                    entry.as_mut_ptr(),
                    buf.as_mut_ptr().cast(),
                    buf.len(),
                    &mut result,
                );
                (rc, result.as_ref().map(|p| p.pw_uid))
            }
        };
        if rc != libc::ERANGE {
            return id;
        }
        buf.resize(buf.len() * 2, 0);
    }
}

#[cfg(unix)]
fn require_id<'js>(ctx: &Ctx<'js>, value: f64, name: &str) -> Result<u32> {
    if !value.is_finite() || value < 0.0 || value.fract() != 0.0 {
        return Err(Exception::throw_range(
            ctx,
            &format!("{name} must be a non-negative integer"),
        ));
    }
    Ok(value as u32)
}

#[cfg(unix)]
#[rquickjs::function]
pub fn get_groups<'js>(ctx: Ctx<'js>) -> Result<Array<'js>> {
    let count = sys_getgroups(0, std::ptr::null_mut());
    if count < 0 {
        return Err(throw(&ctx, errno_sys_error("getgroups")));
    }
    let output = Array::new(ctx.clone())?;
    if count == 0 {
        return Ok(output);
    }
    let mut groups = vec![0u32; count as usize];
    let written = sys_getgroups(count, groups.as_mut_ptr());
    if written < 0 {
        return Err(throw(&ctx, errno_sys_error("getgroups")));
    }
    for (index, group) in groups.iter().take(written as usize).enumerate() {
        output.set(index, *group as f64)?;
    }
    Ok(output)
}

#[cfg(unix)]
#[rquickjs::function]
pub fn set_uid<'js>(ctx: Ctx<'js>, uid: f64) -> Result<()> {
    let uid = require_id(&ctx, uid, "uid")?;
    if sys_setuid(uid) == 0 {
        Ok(())
    } else {
        Err(throw(&ctx, errno_sys_error("setuid")))
    }
}

#[cfg(unix)]
#[rquickjs::function]
pub fn set_euid<'js>(ctx: Ctx<'js>, euid: f64) -> Result<()> {
    let euid = require_id(&ctx, euid, "euid")?;
    if sys_seteuid(euid) == 0 {
        Ok(())
    } else {
        Err(throw(&ctx, errno_sys_error("seteuid")))
    }
}

#[cfg(unix)]
#[rquickjs::function]
pub fn set_gid<'js>(ctx: Ctx<'js>, gid: f64) -> Result<()> {
    let gid = require_id(&ctx, gid, "gid")?;
    if sys_setgid(gid) == 0 {
        Ok(())
    } else {
        Err(throw(&ctx, errno_sys_error("setgid")))
    }
}

#[cfg(unix)]
#[rquickjs::function]
pub fn set_egid<'js>(ctx: Ctx<'js>, egid: f64) -> Result<()> {
    let egid = require_id(&ctx, egid, "egid")?;
    if sys_setegid(egid) == 0 {
        Ok(())
    } else {
        Err(throw(&ctx, errno_sys_error("setegid")))
    }
}

#[cfg(unix)]
#[rquickjs::function]
pub fn set_groups<'js>(ctx: Ctx<'js>, values: Array<'js>) -> Result<()> {
    let mut groups = Vec::with_capacity(values.len());
    for index in 0..values.len() {
        let value: f64 = values.get(index)?;
        groups.push(require_id(&ctx, value, "group")?);
    }
    if sys_setgroups(groups.len(), groups.as_ptr()) == 0 {
        Ok(())
    } else {
        Err(throw(&ctx, errno_sys_error("setgroups")))
    }
}

#[cfg(unix)]
#[rquickjs::function]
pub fn init_groups<'js>(ctx: Ctx<'js>, user: String, extra_group: f64) -> Result<()> {
    let group = require_id(&ctx, extra_group, "extraGroup")?;
    let user = CString::new(user)
        .map_err(|_| Exception::throw_type(&ctx, "user must not contain null bytes"))?;
    if sys_initgroups(user.as_ptr(), group) == 0 {
        Ok(())
    } else {
        Err(throw(&ctx, errno_sys_error("initgroups")))
    }
}

#[cfg(unix)]
fn string_array<'js>(ctx: &Ctx<'js>, values: &Array<'js>, label: &str) -> Result<Vec<CString>> {
    let mut output = Vec::with_capacity(values.len());
    for index in 0..values.len() {
        let value: String = values.get(index)?;
        output.push(CString::new(value).map_err(|_| {
            Exception::throw_type(ctx, &format!("{label} must not contain null bytes"))
        })?);
    }
    Ok(output)
}

#[cfg(unix)]
#[rquickjs::function]
pub fn execve<'js>(ctx: Ctx<'js>, file: String, args: Array<'js>, env: Array<'js>) -> Result<()> {
    let file = CString::new(file)
        .map_err(|_| Exception::throw_type(&ctx, "file must not contain null bytes"))?;
    let args = string_array(&ctx, &args, "argument")?;
    let env = string_array(&ctx, &env, "environment entry")?;
    let arg_ptrs: Vec<*const std::ffi::c_char> = args
        .iter()
        .map(|value| value.as_ptr())
        .chain(std::iter::once(std::ptr::null()))
        .collect();
    let env_ptrs: Vec<*const std::ffi::c_char> = env
        .iter()
        .map(|value| value.as_ptr())
        .chain(std::iter::once(std::ptr::null()))
        .collect();
    sys_execve(file.as_ptr(), arg_ptrs.as_ptr(), env_ptrs.as_ptr());
    Err(throw(&ctx, errno_sys_error("execve")))
}

#[cfg(not(unix))]
#[rquickjs::function]
pub fn execve<'js>(
    ctx: Ctx<'js>,
    _file: String,
    _args: Array<'js>,
    _env: Array<'js>,
) -> Result<()> {
    Err(Exception::throw_message(
        &ctx,
        "execve is only supported on Unix",
    ))
}

#[cfg(unix)]
fn signal_number(name: &str) -> Option<i32> {
    let upper = name.to_ascii_uppercase();
    if upper == "0" {
        return Some(0);
    }
    let name = upper.strip_prefix("SIG").unwrap_or(&upper);
    let value = match name {
        "HUP" => 1,
        "INT" => 2,
        "QUIT" => 3,
        "ILL" => 4,
        "TRAP" => 5,
        "ABRT" | "IOT" => 6,
        "BUS" => 7,
        "FPE" => 8,
        "KILL" => 9,
        "USR1" => 10,
        "SEGV" => 11,
        "USR2" => 12,
        "PIPE" => 13,
        "ALRM" => 14,
        "TERM" => 15,
        "STKFLT" => 16,
        "CHLD" | "CLD" => 17,
        "CONT" => 18,
        "STOP" => 19,
        "TSTP" => 20,
        "TTIN" => 21,
        "TTOU" => 22,
        "URG" => 23,
        "XCPU" => 24,
        "XFSZ" => 25,
        "VTALRM" => 26,
        "PROF" => 27,
        "WINCH" => 28,
        "IO" | "POLL" => 29,
        "PWR" => 30,
        "SYS" => 31,
        _ => return None,
    };
    Some(value)
}

#[cfg(unix)]
fn errno_value() -> i32 {
    #[cfg(target_os = "linux")]
    unsafe {
        *__errno_location()
    }
    #[cfg(not(target_os = "linux"))]
    {
        io::Error::last_os_error().raw_os_error().unwrap_or(0)
    }
}

#[cfg(unix)]
fn reset_errno() {
    #[cfg(target_os = "linux")]
    unsafe {
        *__errno_location() = 0;
    }
}

#[cfg(unix)]
fn errno_sys_error(syscall: &'static str) -> SysError {
    let raw = errno_value();
    SysError::io(syscall, "", io::Error::from_raw_os_error(raw))
}

#[rquickjs::function]
pub fn kill<'js>(ctx: Ctx<'js>, pid: f64, signal: Value<'js>) -> Result<bool> {
    #[cfg(unix)]
    {
        let number = if let Some(text) = signal.as_string() {
            let text = text.to_string()?;
            signal_number(&text)
                .ok_or_else(|| Exception::throw_type(&ctx, &format!("Unknown signal: {text}")))?
        } else if let Some(number) = signal.as_number() {
            number as i32
        } else {
            return Err(Exception::throw_type(
                &ctx,
                "signal must be a name or number",
            ));
        };
        reset_errno();
        let result = unsafe { sys_kill(pid as i32, number) };
        if result == 0 {
            Ok(true)
        } else {
            Err(throw(&ctx, errno_sys_error("kill")))
        }
    }
    #[cfg(windows)]
    {
        let number = if let Some(text) = signal.as_string() {
            match text.to_string()?.as_str() {
                "SIGINT" => 2,
                "SIGQUIT" => 3,
                "SIGBREAK" => 21,
                "SIGABRT" => 22,
                "SIGKILL" => 9,
                "SIGTERM" => 15,
                "SIGHUP" => 1,
                _ => -1,
            }
        } else {
            signal.as_int().unwrap_or(-1)
        };
        // A zero PID addresses the caller on Windows. Validate before
        // opening the process, including signal 0 (existence check).
        let pid = if pid == 0.0 {
            if !super::windows::metrics::supported_signal(number) {
                return Err(throw(
                    &ctx,
                    SysError::new("EINVAL", "invalid argument", "", "kill"),
                ));
            }
            std::process::id() as f64
        } else {
            pid
        };
        #[cfg(all(feature = "async-io", feature = "node"))]
        if pid < 0.0 {
            return super::windows::child::signal_group((-pid) as u32, number)
                .map(|_| true)
                .map_err(|code| {
                    throw(
                        &ctx,
                        SysError::new(code, super::windows::errno::message(code), "", "kill"),
                    )
                });
        }
        #[cfg(not(all(feature = "async-io", feature = "node")))]
        if pid < 0.0 {
            return Err(throw(
                &ctx,
                SysError::new("ESRCH", "no such process", "", "kill"),
            ));
        }
        super::windows::metrics::signal(pid as u32, number)
            .map(|_| true)
            .map_err(|code| {
                throw(
                    &ctx,
                    SysError::new(code, super::windows::errno::message(code), "", "kill"),
                )
            })
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = (pid, signal);
        Err(Exception::throw_message(
            &ctx,
            "process.kill is only supported on Unix",
        ))
    }
}

#[cfg(unix)]
#[rquickjs::function]
pub fn uid() -> f64 {
    unsafe { getuid() as f64 }
}

#[cfg(unix)]
#[rquickjs::function]
pub fn euid() -> f64 {
    unsafe { geteuid() as f64 }
}

#[cfg(unix)]
#[rquickjs::function]
pub fn gid() -> f64 {
    unsafe { getgid() as f64 }
}

#[cfg(unix)]
#[rquickjs::function]
pub fn egid() -> f64 {
    unsafe { getegid() as f64 }
}

// ---------------------------------------------------------------------------
// OS information
// ---------------------------------------------------------------------------

#[rquickjs::function]
pub fn available_parallelism() -> f64 {
    std::thread::available_parallelism()
        .map(|count| count.get() as f64)
        .unwrap_or(1.0)
}

#[cfg(not(windows))]
fn meminfo_kilobytes(key: &str) -> Option<u64> {
    let text = std::fs::read_to_string("/proc/meminfo").ok()?;
    for line in text.lines() {
        let mut fields = line.split_whitespace();
        if fields.next() == Some(key) {
            return fields.next().and_then(|value| value.parse::<u64>().ok());
        }
    }
    None
}

#[rquickjs::function]
pub fn totalmem() -> f64 {
    #[cfg(windows)]
    {
        super::windows::metrics::physical_memory().ullTotalPhys as f64
    }
    #[cfg(not(windows))]
    {
        meminfo_kilobytes("MemTotal:")
            .unwrap_or(0)
            .saturating_mul(1024) as f64
    }
}

#[rquickjs::function]
pub fn freemem() -> f64 {
    #[cfg(windows)]
    {
        super::windows::metrics::physical_memory().ullAvailPhys as f64
    }
    #[cfg(not(windows))]
    {
        meminfo_kilobytes("MemAvailable:")
            .or_else(|| meminfo_kilobytes("MemFree:"))
            .unwrap_or(0)
            .saturating_mul(1024) as f64
    }
}

#[rquickjs::function]
pub fn os_uptime() -> f64 {
    #[cfg(windows)]
    {
        super::windows::metrics::uptime()
    }
    #[cfg(not(windows))]
    std::fs::read_to_string("/proc/uptime")
        .ok()
        .and_then(|text| {
            text.split_whitespace()
                .next()
                .and_then(|value| value.parse::<f64>().ok())
        })
        .unwrap_or(0.0)
}

#[rquickjs::function]
pub fn loadavg<'js>(ctx: Ctx<'js>) -> Result<Array<'js>> {
    let values = Array::new(ctx.clone())?;
    #[cfg(windows)]
    let parsed = [0.0; 3];
    #[cfg(not(windows))]
    let parsed = std::fs::read_to_string("/proc/loadavg")
        .ok()
        .map(|text| {
            text.split_whitespace()
                .take(3)
                .filter_map(|value| value.parse::<f64>().ok())
                .collect::<Vec<f64>>()
        })
        .unwrap_or_default();
    for (index, value) in parsed.iter().enumerate() {
        values.set(index, *value)?;
    }
    Ok(values)
}

#[cfg(not(windows))]
fn cpu_models() -> Vec<(String, f64)> {
    let text = std::fs::read_to_string("/proc/cpuinfo").unwrap_or_default();
    let mut models = Vec::new();
    for block in text.split("\n\n") {
        if !block.contains("processor") {
            continue;
        }
        let mut model = "unknown".to_string();
        let mut speed = 0.0;
        for line in block.lines() {
            if let Some((key, value)) = line.split_once(':') {
                match key.trim() {
                    "model name" => model = value.trim().to_string(),
                    "cpu MHz" => {
                        speed = value.trim().parse::<f64>().unwrap_or(0.0);
                    }
                    _ => {}
                }
            }
        }
        models.push((model, speed));
    }
    models
}

#[cfg(not(windows))]
fn cpu_times_line(line: &str) -> Option<Vec<u64>> {
    let mut fields = line.split_whitespace();
    fields.next()?;
    let mut values = Vec::new();
    for field in fields.take(8) {
        values.push(field.parse::<u64>().ok()?);
    }
    if values.len() < 5 {
        return None;
    }
    Some(values)
}

#[cfg(not(windows))]
fn ticks_to_ms(ticks: u64) -> f64 {
    let hz = clock_ticks_per_second().max(1);
    ticks as f64 * 1000.0 / hz as f64
}

#[rquickjs::function]
pub fn cpus<'js>(ctx: Ctx<'js>) -> Result<Array<'js>> {
    #[cfg(windows)]
    let (models, cores) = super::windows::metrics::cpu_info();
    #[cfg(windows)]
    let ticks_to_ms = |ticks: u64| ticks as f64 / 10000.0;
    #[cfg(not(windows))]
    let (models, cores) = {
        let models = cpu_models();
        let stat_text = std::fs::read_to_string("/proc/stat").unwrap_or_default();
        let mut cores: Vec<Vec<u64>> = Vec::new();
        for line in stat_text.lines() {
            if let Some(rest) = line.strip_prefix("cpu") {
                if rest.starts_with(|character: char| character.is_ascii_digit()) {
                    if let Some(values) = cpu_times_line(line) {
                        cores.push(values);
                    }
                }
            }
        }
        if cores.is_empty() {
            cores.push(vec![0; 8]);
        }
        (models, cores)
    };
    let output = Array::new(ctx.clone())?;
    for (index, values) in cores.iter().enumerate() {
        let (model, speed) = models
            .get(index)
            .cloned()
            .or_else(|| models.last().cloned())
            .unwrap_or_else(|| ("unknown".to_string(), 0.0));
        let times = Object::new(ctx.clone())?;
        times.set("user", ticks_to_ms(values[0]))?;
        times.set("nice", ticks_to_ms(values[1]))?;
        times.set("sys", ticks_to_ms(values[2]))?;
        times.set("idle", ticks_to_ms(values[3]))?;
        let irq = values.get(5).copied().unwrap_or(0) + values.get(6).copied().unwrap_or(0);
        times.set("irq", ticks_to_ms(irq))?;
        let entry = Object::new(ctx.clone())?;
        entry.set("model", model)?;
        entry.set("speed", speed)?;
        entry.set("times", times)?;
        output.set(index, entry)?;
    }
    Ok(output)
}

fn passwd_entry(uid: u32) -> Option<(String, String, String)> {
    let text = std::fs::read_to_string("/etc/passwd").ok()?;
    for line in text.lines() {
        let fields: Vec<&str> = line.split(':').collect();
        if fields.len() >= 7 && fields[2].parse::<u32>().ok() == Some(uid) {
            return Some((
                fields[0].to_string(),
                fields[5].to_string(),
                fields[6].to_string(),
            ));
        }
    }
    None
}

#[rquickjs::function]
pub fn user_info<'js>(ctx: Ctx<'js>) -> Result<Object<'js>> {
    let object = Object::new(ctx.clone())?;
    #[cfg(unix)]
    {
        let uid = unsafe { getuid() };
        let gid = unsafe { getgid() };
        let entry = passwd_entry(uid);
        let username = entry
            .as_ref()
            .map(|entry| entry.0.clone())
            .or_else(|| std::env::var("USER").ok())
            .unwrap_or_else(|| "unknown".to_string());
        let home = entry
            .as_ref()
            .map(|entry| entry.1.clone())
            .or_else(|| std::env::var("HOME").ok())
            .unwrap_or_else(|| "/".to_string());
        let shell = entry
            .as_ref()
            .map(|entry| entry.2.clone())
            .or_else(|| std::env::var("SHELL").ok())
            .unwrap_or_else(|| "/bin/sh".to_string());
        object.set("uid", uid as f64)?;
        object.set("gid", gid as f64)?;
        object.set("username", username)?;
        object.set("homedir", home)?;
        object.set("shell", shell)?;
    }
    #[cfg(not(unix))]
    {
        object.set("uid", -1.0)?;
        object.set("gid", -1.0)?;
        object.set("username", std::env::var("USERNAME").unwrap_or_default())?;
        object.set("homedir", homedir())?;
        object.set("shell", rquickjs::Null)?;
    }
    Ok(object)
}

#[cfg(all(feature = "node", any(windows, target_os = "linux")))]
struct NetworkInterfaceEntry {
    name: String,
    address: String,
    netmask: String,
    family: &'static str,
    mac: String,
    internal: bool,
    scopeid: u32,
}

#[cfg(all(feature = "node", target_os = "linux"))]
fn collect_network_interfaces() -> Vec<NetworkInterfaceEntry> {
    use std::collections::HashMap;

    let mut list: *mut libc::ifaddrs = std::ptr::null_mut();
    if unsafe { libc::getifaddrs(&mut list) } != 0 {
        return Vec::new();
    }

    let mut entries = Vec::new();
    let mut macs: HashMap<String, String> = HashMap::new();
    let mut current = list;
    while !current.is_null() {
        let interface = unsafe { &*current };
        if interface.ifa_name.is_null() || interface.ifa_addr.is_null() {
            current = interface.ifa_next;
            continue;
        }

        let name = unsafe { std::ffi::CStr::from_ptr(interface.ifa_name) }
            .to_string_lossy()
            .into_owned();
        let family = unsafe { (*interface.ifa_addr).sa_family as i32 };
        let internal = interface.ifa_flags & libc::IFF_LOOPBACK as u32 != 0;

        if family == libc::AF_PACKET {
            let link = unsafe { &*(interface.ifa_addr as *const libc::sockaddr_ll) };
            let length = (link.sll_halen as usize).min(link.sll_addr.len());
            if length > 0 {
                let mac = link.sll_addr[..length]
                    .iter()
                    .map(|byte| format!("{byte:02x}"))
                    .collect::<Vec<_>>()
                    .join(":");
                macs.insert(name, mac);
            }
        } else if family == libc::AF_INET {
            let address = unsafe { &*(interface.ifa_addr as *const libc::sockaddr_in) };
            let netmask = if interface.ifa_netmask.is_null() {
                0
            } else {
                unsafe {
                    (*(interface.ifa_netmask as *const libc::sockaddr_in))
                        .sin_addr
                        .s_addr
                }
            };
            entries.push(NetworkInterfaceEntry {
                name: name.clone(),
                address: std::net::Ipv4Addr::from(u32::from_be(address.sin_addr.s_addr))
                    .to_string(),
                netmask: std::net::Ipv4Addr::from(u32::from_be(netmask)).to_string(),
                family: "IPv4",
                mac: String::new(),
                internal,
                scopeid: 0,
            });
        } else if family == libc::AF_INET6 {
            let address = unsafe { &*(interface.ifa_addr as *const libc::sockaddr_in6) };
            let netmask = if interface.ifa_netmask.is_null() {
                [0u8; 16]
            } else {
                unsafe {
                    (*(interface.ifa_netmask as *const libc::sockaddr_in6))
                        .sin6_addr
                        .s6_addr
                }
            };
            entries.push(NetworkInterfaceEntry {
                name: name.clone(),
                address: std::net::Ipv6Addr::from(address.sin6_addr.s6_addr).to_string(),
                netmask: std::net::Ipv6Addr::from(netmask).to_string(),
                family: "IPv6",
                mac: String::new(),
                internal,
                scopeid: address.sin6_scope_id,
            });
        }

        current = interface.ifa_next;
    }
    unsafe { libc::freeifaddrs(list) };

    for entry in &mut entries {
        entry.mac = macs
            .get(&entry.name)
            .cloned()
            .unwrap_or_else(|| "00:00:00:00:00:00".to_string());
    }
    entries
}

#[cfg(all(feature = "node", windows))]
fn windows_interfaces() -> std::io::Result<Vec<NetworkInterfaceEntry>> {
    use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
    let mut entries = Vec::new();
    for adapter in ipconfig::get_adapters().map_err(std::io::Error::other)? {
        if adapter.oper_status() != ipconfig::OperStatus::IfOperStatusUp {
            continue;
        }
        let mac = adapter
            .physical_address()
            .unwrap_or(&[0; 6])
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<Vec<_>>()
            .join(":");
        for &ip in adapter.ip_addresses() {
            // GetAdaptersAddresses includes host routes as well as network
            // prefixes. Prefer the longest matching subnet over a host route.
            let width = if ip.is_ipv4() { 32 } else { 128 };
            let bits = |ip: IpAddr| match ip {
                IpAddr::V4(v) => u128::from(u32::from(v)),
                IpAddr::V6(v) => u128::from(v),
            };
            let mask = |n: u32| u128::MAX.checked_shl(width - n).unwrap_or(0);
            let prefix = adapter
                .prefixes()
                .iter()
                .filter_map(|&(network, n)| {
                    (network.is_ipv4() == ip.is_ipv4()
                        && n > 0
                        && n < width
                        && (bits(network) ^ bits(ip)) & mask(n) == 0)
                        .then_some(n)
                })
                .max()
                .unwrap_or(width);
            let netmask = if ip.is_ipv4() {
                Ipv4Addr::from(mask(prefix) as u32).to_string()
            } else {
                Ipv6Addr::from(mask(prefix)).to_string()
            };
            entries.push(NetworkInterfaceEntry {
                name: adapter.friendly_name().to_owned(),
                address: ip.to_string(),
                netmask,
                family: if ip.is_ipv4() { "IPv4" } else { "IPv6" },
                mac: mac.clone(),
                internal: adapter.if_type() == ipconfig::IfType::SoftwareLoopback,
                scopeid: if matches!(ip,IpAddr::V6(a) if a.is_unicast_link_local()) {
                    adapter.ipv6_if_index()
                } else {
                    0
                },
            });
        }
    }
    Ok(entries)
}

#[cfg(all(feature = "node", any(windows, target_os = "linux")))]
#[rquickjs::function]
pub fn network_interfaces<'js>(ctx: Ctx<'js>) -> Result<Array<'js>> {
    let output = Array::new(ctx.clone())?;
    #[cfg(windows)]
    let entries =
        windows_interfaces().map_err(|e| throw(&ctx, SysError::io("getifaddrs", "", e)))?;
    #[cfg(target_os = "linux")]
    let entries = collect_network_interfaces();
    for (index, entry) in entries.into_iter().enumerate() {
        let object = Object::new(ctx.clone())?;
        object.set("name", entry.name)?;
        object.set("address", entry.address)?;
        object.set("netmask", entry.netmask)?;
        object.set("family", entry.family)?;
        object.set("mac", entry.mac)?;
        object.set("internal", entry.internal)?;
        object.set("scopeid", entry.scopeid as f64)?;
        output.set(index, object)?;
    }
    Ok(output)
}

#[cfg(all(feature = "node", not(any(windows, target_os = "linux"))))]
#[rquickjs::function]
pub fn network_interfaces<'js>(ctx: Ctx<'js>) -> Result<Array<'js>> {
    Array::new(ctx)
}

#[rquickjs::function]
pub fn get_priority<'js>(ctx: Ctx<'js>, pid: f64) -> Result<f64> {
    #[cfg(windows)]
    return super::windows::metrics::priority(pid as i32, None)
        .map(f64::from)
        .map_err(|code| {
            throw(
                &ctx,
                SysError::new(
                    code,
                    super::windows::errno::message(code),
                    "",
                    "getpriority",
                ),
            )
        });
    #[cfg(not(windows))]
    match (pid >= 0.0).then(|| read_proc_stat(pid)).flatten() {
        Some(stat) => Ok(stat.nice as f64),
        None => Err(throw(
            &ctx,
            SysError::new(
                "ESRCH",
                format!("no such process, pid {}", pid as u32),
                "",
                "getpriority",
            ),
        )),
    }
}

#[cfg(unix)]
#[rquickjs::function]
pub fn set_priority<'js>(ctx: Ctx<'js>, priority: f64, pid: f64) -> Result<()> {
    if !(-20.0..=19.0).contains(&priority) {
        return Err(Exception::throw_range(
            &ctx,
            "priority must be between -20 and 19",
        ));
    }
    if pid < 0.0 {
        return Err(Exception::throw_range(&ctx, "pid must not be negative"));
    }
    reset_errno();
    let result = unsafe { setpriority(0, pid as u32, priority as i32) };
    if result == 0 {
        Ok(())
    } else {
        Err(throw(&ctx, errno_sys_error("setpriority")))
    }
}

#[cfg(windows)]
#[rquickjs::function]
pub fn set_priority<'js>(ctx: Ctx<'js>, priority: f64, pid: f64) -> Result<()> {
    super::windows::metrics::priority(pid as i32, Some(priority as i32))
        .map(|_| ())
        .map_err(|code| {
            throw(
                &ctx,
                SysError::new(
                    code,
                    super::windows::errno::message(code),
                    "",
                    "setpriority",
                ),
            )
        })
}

#[cfg(not(any(unix, windows)))]
#[rquickjs::function]
pub fn set_priority<'js>(ctx: Ctx<'js>, _priority: f64, _pid: f64) -> Result<()> {
    Err(Exception::throw_message(
        &ctx,
        "setPriority is only supported on Unix",
    ))
}

#[cfg(unix)]
extern "C" {
    #[link_name = "kill"]
    fn sys_kill(pid: i32, signal: i32) -> i32;
    fn getuid() -> u32;
    fn geteuid() -> u32;
    fn getgid() -> u32;
    fn getegid() -> u32;
    fn setuid(uid: u32) -> i32;
    fn seteuid(uid: u32) -> i32;
    fn setgid(gid: u32) -> i32;
    fn setegid(gid: u32) -> i32;
    fn setgroups(size: usize, list: *const u32) -> i32;
    fn getgroups(size: i32, list: *mut u32) -> i32;
    fn initgroups(user: *const std::ffi::c_char, group: u32) -> i32;
    #[link_name = "execve"]
    fn libc_execve(
        path: *const std::ffi::c_char,
        argv: *const *const std::ffi::c_char,
        envp: *const *const std::ffi::c_char,
    ) -> i32;
    fn setpriority(which: i32, who: u32, priority: i32) -> i32;
    #[link_name = "umask"]
    fn libc_umask(mask: u32) -> u32;
    #[cfg(target_os = "linux")]
    fn getauxval(kind: u64) -> u64;
    #[cfg(target_os = "linux")]
    fn __errno_location() -> *mut i32;
    #[cfg(target_os = "linux")]
    fn clock_gettime(clock_id: i32, value: *mut Timespec) -> i32;
}

#[cfg(unix)]
fn sys_umask(mask: u32) -> u32 {
    unsafe { libc_umask(mask) }
}

#[cfg(unix)]
fn sys_getgroups(size: i32, list: *mut u32) -> i32 {
    unsafe { getgroups(size, list) }
}

#[cfg(unix)]
fn sys_setuid(uid: u32) -> i32 {
    unsafe { setuid(uid) }
}

#[cfg(unix)]
fn sys_seteuid(euid: u32) -> i32 {
    unsafe { seteuid(euid) }
}

#[cfg(unix)]
fn sys_setgid(gid: u32) -> i32 {
    unsafe { setgid(gid) }
}

#[cfg(unix)]
fn sys_setegid(egid: u32) -> i32 {
    unsafe { setegid(egid) }
}

#[cfg(unix)]
fn sys_setgroups(size: usize, list: *const u32) -> i32 {
    unsafe { setgroups(size, list) }
}

#[cfg(unix)]
fn sys_initgroups(user: *const std::ffi::c_char, group: u32) -> i32 {
    unsafe { initgroups(user, group) }
}

#[cfg(unix)]
fn sys_execve(
    path: *const std::ffi::c_char,
    argv: *const *const std::ffi::c_char,
    envp: *const *const std::ffi::c_char,
) -> i32 {
    unsafe { libc_execve(path, argv, envp) }
}
