//! Host libc values for the legacy `node:constants` module.
//!
//! `src/js/node/constants.js` flattens `fs.constants`, `os.constants`, and
//! `crypto.constants`.  The filesystem and priority tables already exist in
//! the JavaScript layer; this module supplies the libc-derived values those
//! tables do not carry (errno numbers, signal numbers, `dlopen` flags, and the
//! missing `stat` mode bits).  Reading them from libc keeps the legacy object
//! aligned with the host ABI instead of duplicating a large numeric table.
//!
//! Windows exposes the CRT and Winsock constants independently of libuv
//! error numbers used by JavaScript exceptions.

#[cfg(windows)]
use super::windows::constants::{errno_object, signals_object};

use rquickjs::{Ctx, Object, Result};

pub(crate) fn bindings<'js>(ctx: &Ctx<'js>) -> rquickjs::Result<rquickjs::Object<'js>> {
    let bridge = Object::new(ctx.clone())?;
    #[cfg(windows)]
    bridge.set(
        "uvErrno",
        rquickjs::Function::new(ctx.clone(), |code: String| {
            -super::windows::errno::number(&code)
        })?,
    )?;
    bridge.set("errno", errno_object(ctx)?)?;
    bridge.set("signals", signals_object(ctx)?)?;
    bridge.set("dlopen", dlopen_object(ctx)?)?;
    bridge.set("fs", fs_object(ctx)?)?;
    Ok(bridge)
}

#[cfg(target_os = "linux")]
macro_rules! set_fields {
    ($object:expr; $($name:literal => $value:expr),* $(,)?) => {{
        $( $object.set($name, $value as i32)?; )*
    }};
}

#[cfg(target_os = "linux")]
fn errno_object<'js>(ctx: &Ctx<'js>) -> Result<Object<'js>> {
    let object = Object::new(ctx.clone())?;
    set_fields!(object;
        "E2BIG" => libc::E2BIG,
        "EACCES" => libc::EACCES,
        "EADDRINUSE" => libc::EADDRINUSE,
        "EADDRNOTAVAIL" => libc::EADDRNOTAVAIL,
        "EAFNOSUPPORT" => libc::EAFNOSUPPORT,
        "EAGAIN" => libc::EAGAIN,
        "EALREADY" => libc::EALREADY,
        "EBADF" => libc::EBADF,
        "EBADMSG" => libc::EBADMSG,
        "EBUSY" => libc::EBUSY,
        "ECANCELED" => libc::ECANCELED,
        "ECHILD" => libc::ECHILD,
        "ECONNABORTED" => libc::ECONNABORTED,
        "ECONNREFUSED" => libc::ECONNREFUSED,
        "ECONNRESET" => libc::ECONNRESET,
        "EDEADLK" => libc::EDEADLK,
        "EDESTADDRREQ" => libc::EDESTADDRREQ,
        "EDOM" => libc::EDOM,
        "EDQUOT" => libc::EDQUOT,
        "EEXIST" => libc::EEXIST,
        "EFAULT" => libc::EFAULT,
        "EFBIG" => libc::EFBIG,
        "EHOSTUNREACH" => libc::EHOSTUNREACH,
        "EIDRM" => libc::EIDRM,
        "EILSEQ" => libc::EILSEQ,
        "EINPROGRESS" => libc::EINPROGRESS,
        "EINTR" => libc::EINTR,
        "EINVAL" => libc::EINVAL,
        "EIO" => libc::EIO,
        "EISCONN" => libc::EISCONN,
        "EISDIR" => libc::EISDIR,
        "ELOOP" => libc::ELOOP,
        "EMFILE" => libc::EMFILE,
        "EMLINK" => libc::EMLINK,
        "EMSGSIZE" => libc::EMSGSIZE,
        "EMULTIHOP" => libc::EMULTIHOP,
        "ENAMETOOLONG" => libc::ENAMETOOLONG,
        "ENETDOWN" => libc::ENETDOWN,
        "ENETRESET" => libc::ENETRESET,
        "ENETUNREACH" => libc::ENETUNREACH,
        "ENFILE" => libc::ENFILE,
        "ENOBUFS" => libc::ENOBUFS,
        "ENODATA" => libc::ENODATA,
        "ENODEV" => libc::ENODEV,
        "ENOENT" => libc::ENOENT,
        "ENOEXEC" => libc::ENOEXEC,
        "ENOLCK" => libc::ENOLCK,
        "ENOLINK" => libc::ENOLINK,
        "ENOMEM" => libc::ENOMEM,
        "ENOMSG" => libc::ENOMSG,
        "ENOPROTOOPT" => libc::ENOPROTOOPT,
        "ENOSPC" => libc::ENOSPC,
        "ENOSR" => libc::ENOSR,
        "ENOSTR" => libc::ENOSTR,
        "ENOSYS" => libc::ENOSYS,
        "ENOTCONN" => libc::ENOTCONN,
        "ENOTDIR" => libc::ENOTDIR,
        "ENOTEMPTY" => libc::ENOTEMPTY,
        "ENOTSOCK" => libc::ENOTSOCK,
        "ENOTSUP" => libc::ENOTSUP,
        "ENOTTY" => libc::ENOTTY,
        "ENXIO" => libc::ENXIO,
        "EOPNOTSUPP" => libc::EOPNOTSUPP,
        "EOVERFLOW" => libc::EOVERFLOW,
        "EPERM" => libc::EPERM,
        "EPIPE" => libc::EPIPE,
        "EPROTO" => libc::EPROTO,
        "EPROTONOSUPPORT" => libc::EPROTONOSUPPORT,
        "EPROTOTYPE" => libc::EPROTOTYPE,
        "ERANGE" => libc::ERANGE,
        "EROFS" => libc::EROFS,
        "ESPIPE" => libc::ESPIPE,
        "ESRCH" => libc::ESRCH,
        "ESTALE" => libc::ESTALE,
        "ETIME" => libc::ETIME,
        "ETIMEDOUT" => libc::ETIMEDOUT,
        "ETXTBSY" => libc::ETXTBSY,
        "EWOULDBLOCK" => libc::EWOULDBLOCK,
        "EXDEV" => libc::EXDEV,
    );
    Ok(object)
}

#[cfg(not(any(target_os = "linux", windows)))]
fn errno_object<'js>(ctx: &Ctx<'js>) -> Result<Object<'js>> {
    Object::new(ctx.clone())
}

#[cfg(target_os = "linux")]
fn signals_object<'js>(ctx: &Ctx<'js>) -> Result<Object<'js>> {
    let object = Object::new(ctx.clone())?;
    set_fields!(object;
        "SIGHUP" => libc::SIGHUP,
        "SIGINT" => libc::SIGINT,
        "SIGQUIT" => libc::SIGQUIT,
        "SIGILL" => libc::SIGILL,
        "SIGTRAP" => libc::SIGTRAP,
        "SIGABRT" => libc::SIGABRT,
        "SIGIOT" => libc::SIGIOT,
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
        "SIGSTKFLT" => libc::SIGSTKFLT,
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
        "SIGPOLL" => libc::SIGPOLL,
        "SIGPWR" => libc::SIGPWR,
        "SIGSYS" => libc::SIGSYS,
    );
    Ok(object)
}

#[cfg(not(any(target_os = "linux", windows)))]
fn signals_object<'js>(ctx: &Ctx<'js>) -> Result<Object<'js>> {
    Object::new(ctx.clone())
}

#[cfg(target_os = "linux")]
fn dlopen_object<'js>(ctx: &Ctx<'js>) -> Result<Object<'js>> {
    let object = Object::new(ctx.clone())?;
    set_fields!(object;
        "RTLD_LAZY" => libc::RTLD_LAZY,
        "RTLD_NOW" => libc::RTLD_NOW,
        "RTLD_GLOBAL" => libc::RTLD_GLOBAL,
        "RTLD_LOCAL" => libc::RTLD_LOCAL,
        "RTLD_DEEPBIND" => libc::RTLD_DEEPBIND,
    );
    Ok(object)
}

#[cfg(not(target_os = "linux"))]
fn dlopen_object<'js>(ctx: &Ctx<'js>) -> Result<Object<'js>> {
    Object::new(ctx.clone())
}

#[cfg(target_os = "linux")]
fn fs_object<'js>(ctx: &Ctx<'js>) -> Result<Object<'js>> {
    let object = Object::new(ctx.clone())?;
    set_fields!(object;
        "O_NOATIME" => libc::O_NOATIME,
        "S_IRWXU" => libc::S_IRWXU,
        "S_IRUSR" => libc::S_IRUSR,
        "S_IWUSR" => libc::S_IWUSR,
        "S_IXUSR" => libc::S_IXUSR,
        "S_IRWXG" => libc::S_IRWXG,
        "S_IRGRP" => libc::S_IRGRP,
        "S_IWGRP" => libc::S_IWGRP,
        "S_IXGRP" => libc::S_IXGRP,
        "S_IRWXO" => libc::S_IRWXO,
        "S_IROTH" => libc::S_IROTH,
        "S_IWOTH" => libc::S_IWOTH,
        "S_IXOTH" => libc::S_IXOTH,
    );
    Ok(object)
}

#[cfg(not(target_os = "linux"))]
fn fs_object<'js>(ctx: &Ctx<'js>) -> Result<Object<'js>> {
    Object::new(ctx.clone())
}
