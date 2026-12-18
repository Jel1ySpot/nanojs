//! A fatal error may originate on a foreign thread. Collect the JavaScript
//! metadata at addon load, then write the report without entering QuickJS.
use rquickjs::{Ctx, Exception, Result};
use serde_json::{json, Value};
use std::{
    ffi::c_char,
    io::Write,
    path::PathBuf,
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};

struct Snapshot {
    owner: usize,
    directory: PathBuf,
    header: Value,
    exclude_env: bool,
    compact: bool,
    libraries: Vec<String>,
}
static SNAPSHOT: Mutex<Option<Snapshot>> = Mutex::new(None);

pub(in crate::native) fn configure(
    ctx: Ctx,
    directory: String,
    header: String,
    exclude_env: bool,
    compact: bool,
) -> Result<()> {
    let owner = ctx.as_raw().as_ptr() as usize;
    let header = serde_json::from_str(&header)
        .map_err(|_| Exception::throw_message(&ctx, "Invalid report metadata"))?;
    let mut state = SNAPSHOT.lock().unwrap();
    let libraries = state
        .take()
        .filter(|s| s.owner == owner)
        .map(|s| s.libraries)
        .unwrap_or_default();
    *state = Some(Snapshot {
        owner,
        directory: directory.into(),
        header,
        exclude_env,
        compact,
        libraries,
    });
    Ok(())
}
pub(super) fn loaded(ctx: &Ctx, path: String) {
    if let Some(state) = SNAPSHOT
        .lock()
        .unwrap()
        .as_mut()
        .filter(|s| s.owner == ctx.as_raw().as_ptr() as usize)
    {
        if !state.libraries.contains(&path) {
            state.libraries.push(path);
        }
    }
}
pub(super) fn clear(ctx: &Ctx) {
    let mut state = SNAPSHOT.lock().unwrap();
    if state
        .as_ref()
        .is_some_and(|s| s.owner == ctx.as_raw().as_ptr() as usize)
    {
        *state = None;
    }
}

#[cfg(unix)]
fn limits() -> Value {
    let mut result = json!({});
    for (name, id) in [
        ("open_files", libc::RLIMIT_NOFILE),
        ("stack_size_bytes", libc::RLIMIT_STACK),
        ("data_seg_size_bytes", libc::RLIMIT_DATA),
        ("cpu_time_seconds", libc::RLIMIT_CPU),
        ("max_locked_memory_bytes", libc::RLIMIT_MEMLOCK),
        ("max_user_processes", libc::RLIMIT_NPROC),
        ("virtual_memory_bytes", libc::RLIMIT_AS),
    ] {
        let mut limit = std::mem::MaybeUninit::uninit();
        // SAFETY: getrlimit initializes the record on success.
        if unsafe { libc::getrlimit(id, limit.as_mut_ptr()) } == 0 {
            let limit = unsafe { limit.assume_init() };
            let amount = |n| {
                if n == libc::RLIM_INFINITY {
                    json!("unlimited")
                } else {
                    json!(n)
                }
            };
            result[name] = json!({"soft":amount(limit.rlim_cur),"hard":amount(limit.rlim_max)});
        }
    }
    result
}

#[no_mangle]
unsafe extern "C" fn njs_fatal_report(
    event: *const c_char,
    time: *const c_char,
    frames: *const usize,
    len: usize,
) {
    let Ok(mut state) = SNAPSHOT.try_lock() else {
        return;
    };
    let Some(snapshot) = state.take() else { return };
    let mut header = snapshot.header;
    let stamp = std::ffi::CStr::from_ptr(time).to_string_lossy();
    let pid = std::process::id();
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    let name = format!(
        "report.{}.{}.{pid}.0.001.json",
        stamp[..10].replace('-', ""),
        stamp[11..19].replace(':', "")
    );
    let path = snapshot.directory.join(&name);
    header["event"] = json!(std::ffi::CStr::from_ptr(event).to_string_lossy());
    header["trigger"] = json!("FatalError");
    header["reportVersion"] = json!(5);
    header["filename"] = json!(name);
    header["processId"] = json!(pid);
    header["threadId"] = Value::Null;
    header["cwd"] = json!(std::env::current_dir().unwrap_or_default());
    header["wordSize"] = json!(usize::BITS);
    header["dumpEventTime"] = json!(stamp);
    header["dumpEventTimeStamp"] = json!(now.to_string());
    let native: Vec<_> = std::slice::from_raw_parts(frames, len)
        .iter()
        .map(|pc| json!({"pc":format!("{pc:#x}"),"symbol":""}))
        .collect();
    let mut report = json!({"header":header,"nativeStack":native,"javascriptStack":{},"libuv":[],
        "sharedObjects":snapshot.libraries,"resourceUsage":super::super::process::report_usage(),"workers":[]});
    #[cfg(unix)]
    {
        report["userLimits"] = limits();
    }
    if !snapshot.exclude_env {
        report["environmentVariables"] = Value::Object(
            std::env::vars_os()
                .map(|(k, v)| (k.to_string_lossy().into_owned(), json!(v.to_string_lossy())))
                .collect(),
        );
    }
    let mut options = std::fs::OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let write = || -> std::io::Result<()> {
        let mut f = options.open(&path)?;
        if snapshot.compact {
            serde_json::to_writer(&mut f, &report)?;
        } else {
            serde_json::to_writer_pretty(&mut f, &report)?;
        }
        f.write_all(b"\n")
    };
    if let Err(error) = write() {
        eprintln!("Cannot write fatal report {}: {error}", path.display());
    }
}
