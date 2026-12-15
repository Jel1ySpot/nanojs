//! WASI syscalls operate on the paused instance's linear memory. The JS layer
//! handles lifecycle, import overrides and proc_exit.
use super::*;
use std::{
    future::Future,
    task::{Context, Poll, Waker},
};
use wasi_common::{
    snapshots::{
        preview_0::wasi_unstable as unstable, preview_1::wasi_snapshot_preview1 as preview1,
    },
    sync::{self, WasiCtxBuilder},
    WasiCtx, WasiFile,
};
use wiggle::GuestMemory;

type Duplicate = fn(u32) -> std::io::Result<std::fs::File>;

#[rquickjs::class]
struct Wasi {
    ctx: WasiCtx,
    legacy: bool,
}
native_class!(Wasi);

fn stream(fd: u32, duplicate: Duplicate) -> std::io::Result<Box<dyn WasiFile>> {
    Ok(match fd {
        0 => Box::new(sync::stdio::stdin()),
        1 => Box::new(sync::stdio::stdout()),
        2 => Box::new(sync::stdio::stderr()),
        _ => Box::new(sync::file::File::from_cap_std(cap_std::fs::File::from_std(
            duplicate(fd)?,
        ))),
    })
}

fn create<'js>(
    ctx: Ctx<'js>,
    options: Object<'js>,
    duplicate: Duplicate,
) -> Result<Class<'js, Wasi>> {
    let mut builder = WasiCtxBuilder::new();
    builder
        .args(&options.get::<_, Vec<String>>("args")?)
        .map_err(|e| error(&ctx, e))?;
    for pair in options.get::<_, Vec<Array>>("env")? {
        builder
            .env(&pair.get::<String>(0)?, &pair.get::<String>(1)?)
            .map_err(|e| error(&ctx, e))?;
    }
    for pair in options.get::<_, Vec<Array>>("preopens")? {
        let dir =
            match sync::Dir::open_ambient_dir(pair.get::<String>(1)?, sync::ambient_authority()) {
                Ok(dir) => dir,
                Err(e) => {
                    let ex = Exception::from_message(ctx.clone(), &format!("uvwasi_init: {e}"))?;
                    let code = match e.kind() {
                        std::io::ErrorKind::NotFound => "UVWASI_ENOENT",
                        std::io::ErrorKind::PermissionDenied => "UVWASI_EACCES",
                        std::io::ErrorKind::NotADirectory => "UVWASI_ENOTDIR",
                        _ => "UVWASI_EIO",
                    };
                    ex.as_object().set("code", code)?;
                    return Err(ex.throw());
                }
            };
        builder
            .preopened_dir(dir, pair.get::<String>(0)?)
            .map_err(|e| error(&ctx, e))?;
    }
    builder
        .stdin(stream(options.get("stdin")?, duplicate).map_err(|e| error(&ctx, e))?)
        .stdout(stream(options.get("stdout")?, duplicate).map_err(|e| error(&ctx, e))?)
        .stderr(stream(options.get("stderr")?, duplicate).map_err(|e| error(&ctx, e))?);
    Class::instance(
        ctx,
        Wasi {
            ctx: builder.build(),
            legacy: options.get("legacy")?,
        },
    )
}

// wasi-common's sync provider completes each syscall on its first poll.
fn sync_result(
    future: impl Future<Output = wiggle::anyhow::Result<i32>>,
) -> wiggle::anyhow::Result<i32> {
    match std::pin::pin!(future).poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(result) => result,
        Poll::Pending => wiggle::anyhow::bail!("WASI operation requires an asynchronous provider"),
    }
}

macro_rules! syscalls {
    ($($name:ident($($i:literal),*)),* $(,)?)=>{
        const NAMES:&[&str]=&[$(stringify!($name)),*,"sock_accept"];
        fn dispatch(wasi:&mut Wasi,mem:&mut GuestMemory,name:&str,a:[i64;9])->wiggle::anyhow::Result<i32>{
            match name{
                $(stringify!($name)=>if wasi.legacy{
                    sync_result(unstable::$name(&mut wasi.ctx,mem,$(a[$i] as _),*))
                }else{
                    sync_result(preview1::$name(&mut wasi.ctx,mem,$(a[$i] as _),*))
                },)*
                "sock_accept" if !wasi.legacy=>sync_result(preview1::sock_accept(&mut wasi.ctx,mem,a[0] as _,a[1] as _,a[2] as _)),
                _=>wiggle::anyhow::bail!("Unsupported WASI syscall {name}")
            }
        }
    }
}
syscalls! {
    args_get(0,1),args_sizes_get(0,1),clock_res_get(0,1),clock_time_get(0,1,2),
    environ_get(0,1),environ_sizes_get(0,1),fd_advise(0,1,2,3),fd_allocate(0,1,2),
    fd_close(0),fd_datasync(0),fd_fdstat_get(0,1),fd_fdstat_set_flags(0,1),
    fd_fdstat_set_rights(0,1,2),fd_filestat_get(0,1),fd_filestat_set_size(0,1),
    fd_filestat_set_times(0,1,2,3),fd_pread(0,1,2,3,4),fd_prestat_get(0,1),
    fd_prestat_dir_name(0,1,2),fd_pwrite(0,1,2,3,4),fd_read(0,1,2,3),
    fd_readdir(0,1,2,3,4),fd_renumber(0,1),fd_seek(0,1,2,3),fd_sync(0),fd_tell(0,1),
    fd_write(0,1,2,3),path_create_directory(0,1,2),path_filestat_get(0,1,2,3,4),
    path_filestat_set_times(0,1,2,3,4,5,6),path_link(0,1,2,3,4,5,6),
    path_open(0,1,2,3,4,5,6,7,8),path_readlink(0,1,2,3,4,5),path_remove_directory(0,1,2),
    path_rename(0,1,2,3,4,5),path_symlink(0,1,2,3,4),path_unlink_file(0,1,2),
    poll_oneoff(0,1,2,3),proc_raise(0),random_get(0,1),sched_yield(),
    sock_recv(0,1,2,3,4,5),sock_send(0,1,2,3,4),sock_shutdown(0,1)
}

fn syscall<'js>(
    ctx: Ctx<'js>,
    wasi: Class<'js, Wasi>,
    machine: Class<'js, Machine<'js>>,
    id: usize,
    name: String,
    args: Array<'js>,
) -> Result<i32> {
    let mut a = [0; 9];
    for (i, v) in a.iter_mut().enumerate().take(args.len()) {
        let val: Value = args.get(i)?;
        *v = if let Some(b) = val.as_big_int() {
            b.clone().to_i64()?
        } else {
            args.get::<Coerced<i32>>(i)?.0 as i64
        };
    }
    let mut machine = machine.try_borrow_mut()?;
    let m = machine
        .items
        .get(id)
        .and_then(|v| v.into_memory())
        .ok_or_else(|| error(&ctx, "missing memory"))?;
    let mut mem = GuestMemory::Unshared(m.data_mut(&mut machine.store));
    dispatch(&mut *wasi.try_borrow_mut()?, &mut mem, &name, a).map_err(|e| error(&ctx, e))
}

pub fn install<'js>(ctx: &Ctx<'js>, obj: &Object<'js>, duplicate: Duplicate) -> Result<()> {
    obj.set("wasiNames", NAMES.to_vec())?;
    obj.set(
        "wasiCreate",
        Function::new(ctx.clone(), move |ctx, options| {
            create(ctx, options, duplicate)
        })?,
    )?;
    obj.set("syscall", Function::new(ctx.clone(), syscall)?)?;
    Ok(())
}
