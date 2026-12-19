//! Windows command preparation. Keep the application path independent of argv[0].
use std::collections::BTreeMap;
use std::env;
use std::ffi::{OsStr, OsString};
use std::fs::File;
use std::io::{self, PipeReader, PipeWriter};
use std::mem::{size_of, size_of_val};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::path::{Path, PathBuf};
use std::ptr::{null, null_mut};
use windows_sys::Win32::Foundation::{DuplicateHandle, DUPLICATE_SAME_ACCESS, HANDLE};
use windows_sys::Win32::System::Threading::*;

mod wait;
pub use wait::Child;

pub enum Stdio {
    Piped,
    Null,
    Inherit,
    Handle(OwnedHandle),
}

impl<T: Into<OwnedHandle>> From<T> for Stdio {
    fn from(handle: T) -> Self {
        Self::Handle(handle.into())
    }
}

impl Stdio {
    pub fn piped() -> Self {
        Self::Piped
    }
    pub fn null() -> Self {
        Self::Null
    }
    pub fn inherit() -> Self {
        Self::Inherit
    }

    fn prepare<T>(
        self,
        index: usize,
        split: impl FnOnce(PipeReader, PipeWriter) -> (OwnedHandle, T),
    ) -> io::Result<(OwnedHandle, Option<T>)> {
        let source = match self {
            Self::Piped => {
                let (reader, writer) = io::pipe()?;
                let (child, parent) = split(reader, writer);
                return Ok((inheritable(child.as_raw_handle())?, Some(parent)));
            }
            Self::Handle(handle) => handle,
            Self::Inherit => {
                let handle = match index {
                    0 => io::stdin().as_raw_handle(),
                    1 => io::stdout().as_raw_handle(),
                    _ => io::stderr().as_raw_handle(),
                };
                if !handle.is_null()
                    && handle != windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE
                {
                    return Ok((inheritable(handle)?, None));
                }
                null_device(index)?
            }
            Self::Null => null_device(index)?,
        };
        Ok((inheritable(source.as_raw_handle())?, None))
    }
}

fn null_device(index: usize) -> io::Result<OwnedHandle> {
    File::options()
        .read(index == 0)
        .write(index != 0)
        .open("NUL")
        .map(Into::into)
}

fn inheritable(source: HANDLE) -> io::Result<OwnedHandle> {
    let mut result = null_mut();
    // SAFETY: the source is borrowed until duplication completes. Only the
    // new, independently owned handle is made inheritable.
    unsafe {
        let current = GetCurrentProcess();
        if DuplicateHandle(
            current,
            source,
            current,
            &mut result,
            0,
            1,
            DUPLICATE_SAME_ACCESS,
        ) == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(OwnedHandle::from_raw_handle(result))
    }
}

fn wide(s: &OsStr) -> io::Result<Vec<u16>> {
    let mut words: Vec<_> = s.encode_wide().collect();
    if words.contains(&0) {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    words.push(0);
    Ok(words)
}

// CRT command lines only treat backslashes specially before a quotation
// mark. A trailing run immediately before our closing quote also doubles.
fn argument(line: &mut String, arg: &str) {
    let quoted = arg.is_empty() || arg.contains([' ', '\t']);
    if quoted {
        line.push('"');
    }
    let mut slashes = 0;
    for c in arg.chars() {
        if c == '"' {
            line.extend(std::iter::repeat_n('\\', slashes + 1));
        }
        line.push(c);
        slashes = if c == '\\' { slashes + 1 } else { 0 };
    }
    if quoted {
        line.extend(std::iter::repeat_n('\\', slashes));
        line.push('"');
    }
}

pub struct Command {
    file: String,
    pub argv0: Option<String>,
    pub verbatim: bool,
    pub flags: u32,
    args: Vec<String>,
    cwd: Option<PathBuf>,
    vars: BTreeMap<String, (OsString, OsString)>,
    stdio: [Stdio; 3],
    pipes: Vec<OwnedHandle>,
    terminate: bool,
}

impl Command {
    pub fn new(file: &str) -> Self {
        Self {
            file: file.to_owned(),
            argv0: None,
            verbatim: false,
            flags: 0,
            args: Vec::new(),
            cwd: None,
            vars: env::vars_os()
                .map(|(k, v)| (k.to_string_lossy().to_uppercase(), (k, v)))
                .collect(),
            stdio: [Stdio::Inherit, Stdio::Inherit, Stdio::Inherit],
            pipes: Vec::new(),
            terminate: false,
        }
    }
    pub fn inherit_pipe(&mut self, pipe: OwnedHandle) -> io::Result<usize> {
        let child = inheritable(pipe.as_raw_handle())?;
        let value = child.as_raw_handle() as usize;
        self.pipes.push(child);
        Ok(value)
    }
    pub fn env(&mut self, key: &str, value: impl Into<OsString>) -> &mut Self {
        self.vars
            .insert(key.to_uppercase(), (key.into(), value.into()));
        self
    }
    pub fn env_clear(&mut self) {
        self.vars.clear();
    }
    pub fn envs(&mut self, pairs: Vec<(String, String)>) {
        for (key, value) in pairs {
            self.env(&key, value);
        }
    }
    pub fn env_remove(&mut self, key: &str) {
        self.vars.remove(&key.to_uppercase());
    }
    pub fn arg(&mut self, arg: String) {
        self.args.push(arg);
    }
    pub fn current_dir(&mut self, dir: String) {
        self.cwd = Some(dir.into());
    }
    pub fn kill_on_drop(&mut self, enabled: bool) {
        self.terminate = enabled;
    }
    pub fn stdin(&mut self, stream: Stdio) {
        self.stdio[0] = stream;
    }
    pub fn stdout(&mut self, stream: Stdio) {
        self.stdio[1] = stream;
    }
    pub fn stderr(&mut self, stream: Stdio) {
        self.stdio[2] = stream;
    }

    fn environment(&self) -> Vec<u16> {
        let mut block = Vec::new();
        for (key, value) in self.vars.values() {
            block.extend(key.encode_wide());
            block.push('=' as u16);
            block.extend(value.encode_wide());
            block.push(0);
        }
        if block.is_empty() {
            block.push(0);
        }
        block.push(0);
        block
    }

    fn executable(&self, cwd: &Path) -> io::Result<PathBuf> {
        let file = Path::new(&self.file);
        let path = self
            .vars
            .get("PATH")
            .map(|(_, v)| v.clone())
            .or_else(|| env::var_os("PATH"))
            .unwrap_or_default();
        let bare = file.file_name() == Some(file.as_os_str());
        // Let CreateProcessW report access and reparse errors for explicit
        // paths. Path::is_file would erase those details as a missing file.
        if !bare && file.extension().is_some() {
            return Ok(cwd.join(file));
        }
        let dirs =
            std::iter::once(PathBuf::new()).chain(env::split_paths(&path).take_while(|_| bare));
        for dir in dirs {
            let candidate = cwd.join(dir).join(file);
            if file.extension().is_some() && candidate.symlink_metadata().is_ok() {
                return Ok(candidate);
            }
            for ext in [".com", ".exe"] {
                let mut name = candidate.clone().into_os_string();
                name.push(ext);
                let name = PathBuf::from(name);
                if name.symlink_metadata().is_ok_and(|m| !m.is_dir()) {
                    return Ok(name);
                }
            }
            if candidate.symlink_metadata().is_ok_and(|m| !m.is_dir()) {
                return Ok(candidate);
            }
        }
        Err(io::ErrorKind::NotFound.into())
    }

    fn command_line(&self) -> io::Result<Vec<u16>> {
        let first = self.argv0.as_deref().unwrap_or(&self.file);
        let mut line = String::new();
        // argv[0] uses a separate CRT grammar without backslash escapes.
        if self.verbatim {
            line.push_str(first);
        } else if first.contains('"') {
            return Err(io::ErrorKind::InvalidInput.into());
        } else if first.is_empty() || first.contains([' ', '\t']) {
            line.push('"');
            line.push_str(first);
            line.push('"');
        } else {
            line.push_str(first);
        }
        for arg in &self.args {
            line.push(' ');
            if self.verbatim {
                line.push_str(arg);
            } else {
                argument(&mut line, arg);
            }
        }
        let words = wide(OsStr::new(&line))?;
        if words.len() > 32767 {
            return Err(io::Error::from_raw_os_error(87));
        }
        Ok(words)
    }

    pub fn spawn(self) -> io::Result<Child> {
        let dir = std::path::absolute(self.cwd.as_deref().unwrap_or(Path::new(".")))?;
        let exe = wide(self.executable(&dir)?.as_os_str())?;
        let cwd = wide(dir.as_os_str())?;
        let mut line = self.command_line()?;
        let env = self.environment();
        let [input, out, err] = self.stdio;
        let (input, stdin) = input.prepare(0, |r, w| (r.into(), w))?;
        let output = |r: PipeReader, w: PipeWriter| (w.into(), r);
        let (out, stdout) = out.prepare(1, output)?;
        let (err, stderr) = err.prepare(2, output)?;
        let handles = [input, out, err];
        let raw: Vec<_> = handles
            .iter()
            .chain(&self.pipes)
            .map(AsRawHandle::as_raw_handle)
            .collect();
        let mut size = 0;
        // SAFETY: the first call queries the required byte count, then the
        // pointer-aligned allocation remains live through list destruction.
        unsafe {
            InitializeProcThreadAttributeList(null_mut(), 1, 0, &mut size);
        }
        if size == 0 {
            return Err(io::Error::last_os_error());
        }
        let mut storage = vec![0usize; size.div_ceil(size_of::<usize>())];
        let list = storage.as_mut_ptr().cast();
        let mut info = PROCESS_INFORMATION::default();
        // SAFETY: all strings, the handle whitelist, and the attribute list
        // remain valid for CreateProcessW. The child receives only these
        // standard streams and IPC endpoints, including concurrent launches.
        unsafe {
            if InitializeProcThreadAttributeList(list, 1, 0, &mut size) == 0 {
                return Err(io::Error::last_os_error());
            }
            let mut startup = STARTUPINFOEXW::default();
            startup.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
            startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
            [
                startup.StartupInfo.hStdInput,
                startup.StartupInfo.hStdOutput,
                startup.StartupInfo.hStdError,
            ] = [raw[0], raw[1], raw[2]];
            startup.lpAttributeList = list;
            let ok = UpdateProcThreadAttribute(
                list,
                0,
                PROC_THREAD_ATTRIBUTE_HANDLE_LIST as usize,
                raw.as_ptr().cast(),
                size_of_val(raw.as_slice()),
                null_mut(),
                null(),
            ) != 0
                && CreateProcessW(
                    exe.as_ptr(),
                    line.as_mut_ptr(),
                    null(),
                    null(),
                    1,
                    self.flags
                        | if self.flags & CREATE_NEW_PROCESS_GROUP != 0 {
                            CREATE_SUSPENDED
                        } else {
                            0
                        }
                        | CREATE_UNICODE_ENVIRONMENT
                        | EXTENDED_STARTUPINFO_PRESENT,
                    env.as_ptr().cast(),
                    cwd.as_ptr(),
                    &startup.StartupInfo,
                    &mut info,
                ) != 0;
            let failure = (!ok).then(io::Error::last_os_error);
            DeleteProcThreadAttributeList(list);
            if let Some(error) = failure {
                return Err(error);
            }
            let thread = OwnedHandle::from_raw_handle(info.hThread);
            let process = OwnedHandle::from_raw_handle(info.hProcess);
            // Assign before the child can spawn descendants. No kill-on-close:
            // detached programs can outlive their parent.
            let group = if self.flags & CREATE_NEW_PROCESS_GROUP != 0 {
                let group = Group::attach(info.dwProcessId, &process).and_then(|group| {
                    if ResumeThread(thread.as_raw_handle()) == u32::MAX {
                        Err(io::Error::last_os_error())
                    } else {
                        Ok(group)
                    }
                });
                match group {
                    Ok(group) => Some(group),
                    Err(error) => {
                        TerminateProcess(process.as_raw_handle(), 1);
                        return Err(error);
                    }
                }
            } else {
                None
            };
            Ok(Child {
                _group: group,
                process,
                pid: info.dwProcessId,
                stdin,
                stdout,
                stderr,
                terminate: self.terminate,
            })
        }
    }
}

/// Consume a launcher's private IPC handle once. Environment strings select
/// candidates only. The kernel must confirm the endpoint and both creators.
pub(in crate::native) fn take_pipe(
    value: usize,
    parent: u32,
    name: &str,
) -> io::Result<OwnedHandle> {
    use windows_sys::Win32::{
        Foundation::{
            GetHandleInformation, SetHandleInformation, HANDLE_FLAG_INHERIT, INVALID_HANDLE_VALUE,
        },
        Storage::FileSystem::{FileNameInfo, GetFileInformationByHandleEx},
        System::{Console::*, Pipes::*},
    };
    static CLAIM: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _guard = CLAIM.lock().unwrap_or_else(|p| p.into_inner());
    let raw = value as HANDLE;
    let mut flags = 0;
    let mut server = 0;
    let mut client = 0;
    let mut info = 0;
    // FILE_NAME_INFO starts with a byte count and a variable-length WCHAR
    // string. Use aligned storage sized for the private pipe namespace.
    let mut buffer = [0u32; 64];
    // SAFETY: until all checks pass we only query the numeric handle.
    // No I/O, close or mutation of an arbitrary supplied handle is allowed.
    unsafe {
        if parent == 0
            || raw.is_null()
            || raw == INVALID_HANDLE_VALUE
            || [STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE]
                .iter()
                .any(|id| GetStdHandle(*id) == raw)
            || GetHandleInformation(raw, &mut flags) == 0
            || flags & HANDLE_FLAG_INHERIT == 0
            || GetNamedPipeInfo(raw, &mut info, null_mut(), null_mut(), null_mut()) == 0
            || info & PIPE_SERVER_END != 0
            || GetNamedPipeServerProcessId(raw, &mut server) == 0
            || server != parent
            || GetNamedPipeClientProcessId(raw, &mut client) == 0
            || client != parent
            || GetFileInformationByHandleEx(
                raw,
                FileNameInfo,
                buffer.as_mut_ptr().cast(),
                size_of_val(&buffer) as u32,
            ) == 0
        {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        let bytes = buffer[0] as usize;
        if bytes % 2 != 0 || bytes > size_of_val(&buffer) - 4 {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let path = std::slice::from_raw_parts(buffer.as_ptr().add(1).cast::<u16>(), bytes / 2);
        if !path.iter().copied().eq(name.encode_utf16()) {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        if SetHandleInformation(raw, HANDLE_FLAG_INHERIT, 0) == 0 {
            return Err(io::Error::last_os_error());
        }
        // The launcher's extra handle is reserved for this bootstrap.
        // Clearing inheritance also prevents a second successful claim.
        Ok(OwnedHandle::from_raw_handle(raw))
    }
}

use std::sync::{LazyLock, Mutex};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectBasicAccountingInformation,
    QueryInformationJobObject, TerminateJobObject, JOBOBJECT_BASIC_ACCOUNTING_INFORMATION,
};

static GROUPS: LazyLock<Mutex<std::collections::HashMap<u32, OwnedHandle>>> =
    LazyLock::new(Mutex::default);
struct Group(u32);
impl Group {
    fn attach(pid: u32, process: &OwnedHandle) -> io::Result<Self> {
        // SAFETY: the new job is private and the process is suspended.
        let job = unsafe {
            let raw = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if raw.is_null() {
                return Err(io::Error::last_os_error());
            }
            let job = OwnedHandle::from_raw_handle(raw);
            if AssignProcessToJobObject(raw, process.as_raw_handle()) == 0 {
                return Err(io::Error::last_os_error());
            }
            job
        };
        GROUPS
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(pid, job);
        Ok(Self(pid))
    }
}
impl Drop for Group {
    fn drop(&mut self) {
        GROUPS
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.0);
    }
}
pub(in crate::native) fn signal_group(pid: u32, signal: i32) -> Result<(), &'static str> {
    if !super::metrics::supported_signal(signal) {
        return Err("ENOSYS");
    }
    let groups = GROUPS.lock().unwrap_or_else(|e| e.into_inner());
    let job = groups.get(&pid).ok_or("ESRCH")?;
    // SAFETY: the lock protects the job handle for the entire operation.
    let mut info = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
    // SAFETY: the job stays registered while the matching accounting record is filled.
    if unsafe {
        QueryInformationJobObject(
            job.as_raw_handle(),
            JobObjectBasicAccountingInformation,
            std::ptr::from_mut(&mut info).cast(),
            size_of_val(&info) as u32,
            null_mut(),
        )
    } == 0
    {
        return Err("EPERM");
    }
    if info.ActiveProcesses == 0 {
        return Err("ESRCH");
    }
    if signal != 0 && unsafe { TerminateJobObject(job.as_raw_handle(), 1) } == 0 {
        return Err("EPERM");
    }
    Ok(())
}

#[test]
fn empty_registered_job_is_not_a_live_process_group() {
    // SAFETY: the test owns a new, unnamed job with no assigned processes.
    let job = unsafe {
        let raw = CreateJobObjectW(null(), null());
        assert!(!raw.is_null());
        OwnedHandle::from_raw_handle(raw)
    };
    let group = Group(u32::MAX);
    assert!(GROUPS.lock().unwrap().insert(group.0, job).is_none());
    assert_eq!(signal_group(group.0, 0), Err("ESRCH"));
}
