use super::*;
pub(super) fn exit_signal(status: &std::process::ExitStatus) -> Option<i32> {
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        status.signal()
    }
    #[cfg(not(unix))]
    {
        let _ = status;
        None
    }
}

pub(super) fn signal_name(signal: i32) -> String {
    #[cfg(unix)]
    {
        let name = match signal {
            libc::SIGHUP => "SIGHUP",
            libc::SIGINT => "SIGINT",
            libc::SIGQUIT => "SIGQUIT",
            libc::SIGILL => "SIGILL",
            libc::SIGTRAP => "SIGTRAP",
            libc::SIGABRT => "SIGABRT",
            libc::SIGBUS => "SIGBUS",
            libc::SIGFPE => "SIGFPE",
            libc::SIGKILL => "SIGKILL",
            libc::SIGUSR1 => "SIGUSR1",
            libc::SIGSEGV => "SIGSEGV",
            libc::SIGUSR2 => "SIGUSR2",
            libc::SIGPIPE => "SIGPIPE",
            libc::SIGALRM => "SIGALRM",
            libc::SIGTERM => "SIGTERM",
            libc::SIGCHLD => "SIGCHLD",
            libc::SIGCONT => "SIGCONT",
            libc::SIGSTOP => "SIGSTOP",
            libc::SIGTSTP => "SIGTSTP",
            libc::SIGTTIN => "SIGTTIN",
            libc::SIGTTOU => "SIGTTOU",
            libc::SIGURG => "SIGURG",
            libc::SIGXCPU => "SIGXCPU",
            libc::SIGXFSZ => "SIGXFSZ",
            libc::SIGVTALRM => "SIGVTALRM",
            libc::SIGPROF => "SIGPROF",
            libc::SIGWINCH => "SIGWINCH",
            libc::SIGIO => "SIGIO",
            libc::SIGSYS => "SIGSYS",
            _ => return format!("SIG{signal}"),
        };
        name.to_string()
    }
    #[cfg(not(unix))]
    {
        match signal {
            1 => "SIGHUP".into(),
            2 => "SIGINT".into(),
            3 => "SIGQUIT".into(),
            9 => "SIGKILL".into(),
            15 => "SIGTERM".into(),
            _ => format!("SIG{signal}"),
        }
    }
}

pub(super) fn signal_number(name: &str) -> Option<i32> {
    #[cfg(unix)]
    {
        let value = match name {
            "SIGHUP" => libc::SIGHUP,
            "SIGINT" => libc::SIGINT,
            "SIGQUIT" => libc::SIGQUIT,
            "SIGILL" => libc::SIGILL,
            "SIGTRAP" => libc::SIGTRAP,
            "SIGABRT" => libc::SIGABRT,
            "SIGBUS" => libc::SIGBUS,
            "SIGFPE" => libc::SIGFPE,
            "SIGKILL" => libc::SIGKILL,
            "SIGUSR1" => libc::SIGUSR1,
            "SIGSEGV" => libc::SIGSEGV,
            "SIGUSR2" => libc::SIGUSR2,
            "SIGPIPE" => libc::SIGPIPE,
            "SIGALRM" => libc::SIGALRM,
            "SIGTERM" => libc::SIGTERM,
            "SIGCHLD" => libc::SIGCHLD,
            "SIGCONT" => libc::SIGCONT,
            "SIGSTOP" => libc::SIGSTOP,
            "SIGTSTP" => libc::SIGTSTP,
            "SIGTTIN" => libc::SIGTTIN,
            "SIGTTOU" => libc::SIGTTOU,
            "SIGURG" => libc::SIGURG,
            "SIGXCPU" => libc::SIGXCPU,
            "SIGXFSZ" => libc::SIGXFSZ,
            "SIGVTALRM" => libc::SIGVTALRM,
            "SIGPROF" => libc::SIGPROF,
            "SIGWINCH" => libc::SIGWINCH,
            "SIGIO" => libc::SIGIO,
            "SIGSYS" => libc::SIGSYS,
            _ => return None,
        };
        Some(value)
    }
    #[cfg(not(unix))]
    {
        match name {
            "SIGHUP" => Some(1),
            "SIGINT" => Some(2),
            "SIGQUIT" => Some(3),
            "SIGKILL" => Some(9),
            "SIGTERM" => Some(15),
            _ => None,
        }
    }
}

#[rquickjs::function]
pub fn kill<'js>(ctx: Ctx<'js>, id: f64, signal: Value<'js>) -> Result<bool> {
    let handle = lookup(&ctx, id)?;
    let number = if signal.is_string() {
        let text: String = signal.get()?;
        signal_number(&text).or_else(|| match text.parse::<i32>() {
            Ok(number) if number > 0 => Some(number),
            _ => None,
        })
    } else if signal.is_number() {
        let number: f64 = signal.get()?;
        if number.fract() == 0.0 && number >= 0.0 && number <= i32::MAX as f64 {
            Some(number as i32)
        } else {
            None
        }
    } else {
        None
    };
    let Some(number) = number else {
        return Err(throw_with_code(
            &ctx,
            "ERR_UNKNOWN_SIGNAL",
            "Unknown signal",
        ));
    };
    if handle.exited.get() {
        return Ok(false);
    }
    #[cfg(not(windows))]
    {
        let mut child = handle.child.borrow_mut();
        if let Some(child) = child.as_mut() {
            if let Ok(Some(_)) = child.try_status() {
                handle.exited.set(true);
                return Ok(false);
            }
        }
    }

    #[cfg(unix)]
    {
        let pid = handle.pid as libc::pid_t;
        let result = unsafe { libc::kill(-pid, number) };
        if result == 0 {
            return Ok(true);
        }
        let error = io::Error::last_os_error();
        if error.raw_os_error() == Some(libc::ESRCH) {
            let result = unsafe { libc::kill(pid, number) };
            return Ok(result == 0);
        }
        Ok(false)
    }
    #[cfg(windows)]
    {
        if handle.termination.get().is_some() {
            return Ok(false);
        }
        let number = match number {
            0 | 2 | 3 | 9 | 15 => number,
            // SIGWINCH is a resize notification, never a termination request.
            28 => {
                return Err(throw_with_code(
                    &ctx,
                    "ENOSYS",
                    "SIGWINCH is unavailable on Windows",
                ))
            }
            _ => 9,
        };
        match crate::native::windows::metrics::signal_process(&handle.process, number) {
            Ok(()) => {
                if number != 0 {
                    handle.termination.set(Some(number));
                }
                Ok(true)
            }
            Err("ESRCH") => Ok(false),
            Err(code) => Err(throw_with_code(
                &ctx,
                code,
                crate::native::windows::errno::message(code),
            )),
        }
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = number;
        let _ = handle;
        Err(throw_with_code(
            &ctx,
            "ERR_UNSUPPORTED_OPERATION",
            "child process signals are only supported on Unix",
        ))
    }
}
