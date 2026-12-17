//! Transfer only owned TCP handles between JS contexts. Reactor registration
//! and all JS objects belong to the receiving context.
use super::*;
use crate::native::state;
#[cfg(unix)]
use std::os::fd::OwnedFd as Owned;
#[cfg(windows)]
use std::os::windows::io::OwnedSocket as Owned;
pub(crate) enum Moved {
    Bound(Owned),
    Server(Owned),
    Socket(Owned),
}
pub(crate) fn take_handle(ctx: &Ctx, kind: &str, id: u64) -> Result<Moved> {
    match kind {
        "bound" => {
            let fd = bound::duplicate_bound(ctx, id)?;
            state::<RefCell<State>>(ctx).borrow_mut().bound.remove(&id);
            Ok(Moved::Bound(fd))
        }
        "server" => {
            let fd = duplicate_socket(ctx, id, true)?;
            remove_server(&state::<RefCell<State>>(ctx), id);
            Ok(Moved::Server(fd))
        }
        "socket" => {
            let fd = duplicate_socket(ctx, id, false)?;
            if let Some(entry) = state::<RefCell<State>>(ctx)
                .borrow_mut()
                .sockets
                .remove(&id)
            {
                entry.cancel.close();
            }
            Ok(Moved::Socket(fd))
        }
        _ => Err(Exception::throw_type(ctx, "invalid handle type")),
    }
}
pub(crate) fn received<'js>(ctx: &Ctx<'js>, moved: Moved) -> Result<Object<'js>> {
    let (kind, info) = match moved {
        Moved::Bound(bound) => ("bound", bound::store(ctx, bound::from_socket(bound))?),
        Moved::Server(fd) => {
            let obj = Object::new(ctx.clone())?;
            obj.set("reservation", bound::store(ctx, bound::from_socket(fd))?)?;
            ("server", obj)
        }
        Moved::Socket(fd) => {
            let tcp = TcpStream::try_from(fd)
                .map_err(|e| Exception::throw_message(ctx, error_code(&e)))?;
            let stream = Stream::Tcp(tcp);
            let info = socket_info_value(ctx, &stream.info())?;
            info.set("handle", adopt_stream(ctx, stream))?;
            ("socket", info)
        }
    };
    info.set("kind", kind)?;
    Ok(info)
}
