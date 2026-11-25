//! Promise-based filesystem operations.
//!
//! Every operation runs the synchronous primitive on `blocking`'s bounded
//! worker pool. Only plain owned payloads cross the thread boundary; JS values
//! and the event loop remain on the JS thread.

use std::future::Future;
use std::rc::Rc;

use rquickjs::{Array, Ctx, Function, IntoJs, Object, Result, TypedArray, Value};

use crate::engine::event_loop::TaskDelivery;
use crate::engine::Shared;

use super::copy_typed_bytes;
use super::fs::{self, DirEntryData};

pub(crate) fn install<'js>(_ctx: &Ctx<'js>, njs: &Object<'js>, _shared: &Rc<Shared>) -> Result<()> {
    let fs_object: Object = njs.get("fs")?;
    fs_object.set("_readFile", js_read_file_async)?;
    fs_object.set("_readTextFile", js_read_text_file_async)?;
    fs_object.set("_writeFile", js_write_file_async)?;
    fs_object.set("_appendFile", js_append_file_async)?;
    fs_object.set("_readdir", js_readdir_async)?;
    fs_object.set("_mkdir", js_mkdir_async)?;
    fs_object.set("_remove", js_remove_async)?;
    fs_object.set("_rename", js_rename_async)?;
    fs_object.set("_copyFile", js_copy_file_async)?;
    fs_object.set("_stat", js_stat_async)?;
    fs_object.set("_realpath", js_realpath_async)?;
    fs_object.set("_access", js_access_async)?;
    fs_object.set("_accessMode", js_access_mode_async)?;
    fs_object.set("_chmod", js_chmod_async)?;
    fs_object.set("_chown", js_chown_async)?;
    fs_object.set("_lchown", js_lchown_async)?;
    fs_object.set("_truncate", js_truncate_async)?;
    fs_object.set("_symlink", js_symlink_async)?;
    fs_object.set("_readlink", js_readlink_async)?;
    fs_object.set("_link", js_link_async)?;
    fs_object.set("_mkdtemp", js_mkdtemp_async)?;
    fs_object.set("_utimes", js_utimes_async)?;
    fs_object.set("_lutimes", js_lutimes_async)?;
    fs_object.set("_futimes", js_futimes_async)?;
    fs_object.set("_lchmod", js_lchmod_async)?;
    fs_object.set("_statfs", js_statfs_async)?;
    fs_object.set("_open", js_open_async)?;
    fs_object.set("_openNumeric", js_open_numeric_async)?;
    fs_object.set("_close", js_close_async)?;
    fs_object.set("_read", js_read_async)?;
    fs_object.set("_write", js_handle_write_async)?;
    fs_object.set("_fstat", js_fstat_async)?;
    fs_object.set("_fsync", js_fsync_async)?;
    fs_object.set("_fdatasync", js_fdatasync_async)?;
    fs_object.set("_ftruncate", js_ftruncate_async)?;
    fs_object.set("_fchmod", js_fchmod_async)?;
    fs_object.set("_fchown", js_fchown_async)?;
    Ok(())
}

#[rquickjs::function]
pub fn read_file_async<'js>(
    ctx: Ctx<'js>,
    path: String,
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
    let shared = super::shared(&ctx)?;
    let future = async move {
        match blocking::unblock(move || fs::read_file(&path)).await {
            Ok(bytes) => TaskDelivery::resolve(move |ctx| {
                let bytes = TypedArray::new(ctx.clone(), bytes)?;
                Ok(bytes.into_value())
            }),
            Err(error) => reject_delivery(error),
        }
    };
    schedule(&shared, &ctx, resolve, reject, future)
}

#[rquickjs::function]
pub fn read_text_file_async<'js>(
    ctx: Ctx<'js>,
    path: String,
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
    let shared = super::shared(&ctx)?;
    let future = async move {
        match blocking::unblock(move || fs::read_text_file(&path)).await {
            Ok(text) => TaskDelivery::resolve(move |ctx| text.into_js(ctx)),
            Err(error) => reject_delivery(error),
        }
    };
    schedule(&shared, &ctx, resolve, reject, future)
}

#[rquickjs::function]
pub fn write_file_async<'js>(
    ctx: Ctx<'js>,
    path: String,
    data: TypedArray<'js, u8>,
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
    write_async(ctx, path, data, resolve, reject, false)
}

#[rquickjs::function]
pub fn append_file_async<'js>(
    ctx: Ctx<'js>,
    path: String,
    data: TypedArray<'js, u8>,
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
    write_async(ctx, path, data, resolve, reject, true)
}

fn write_async<'js>(
    ctx: Ctx<'js>,
    path: String,
    data: TypedArray<'js, u8>,
    resolve: Function<'js>,
    reject: Function<'js>,
    append: bool,
) -> Result<()> {
    let shared = super::shared(&ctx)?;
    let bytes = copy_typed_bytes(&data);
    let future = async move {
        match blocking::unblock(move || fs::write_file(&path, &bytes, append)).await {
            Ok(()) => unit_delivery(),
            Err(error) => reject_delivery(error),
        }
    };
    schedule(&shared, &ctx, resolve, reject, future)
}

#[rquickjs::function]
pub fn readdir_async<'js>(
    ctx: Ctx<'js>,
    path: String,
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
    let shared = super::shared(&ctx)?;
    let future = async move {
        match blocking::unblock(move || fs::readdir(&path)).await {
            Ok(entries) => TaskDelivery::resolve(move |ctx| entries_to_array(ctx, &entries)),
            Err(error) => reject_delivery(error),
        }
    };
    schedule(&shared, &ctx, resolve, reject, future)
}

#[rquickjs::function]
pub fn mkdir_async<'js>(
    ctx: Ctx<'js>,
    path: String,
    recursive: bool,
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
    let shared = super::shared(&ctx)?;
    let future = async move {
        match blocking::unblock(move || fs::mkdir(&path, recursive)).await {
            Ok(()) => unit_delivery(),
            Err(error) => reject_delivery(error),
        }
    };
    schedule(&shared, &ctx, resolve, reject, future)
}

#[rquickjs::function]
pub fn remove_async<'js>(
    ctx: Ctx<'js>,
    path: String,
    recursive: bool,
    force: bool,
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
    let shared = super::shared(&ctx)?;
    let future = async move {
        match blocking::unblock(move || fs::remove(&path, recursive, force)).await {
            Ok(()) => unit_delivery(),
            Err(error) => reject_delivery(error),
        }
    };
    schedule(&shared, &ctx, resolve, reject, future)
}

#[rquickjs::function]
pub fn rename_async<'js>(
    ctx: Ctx<'js>,
    from: String,
    to: String,
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
    let shared = super::shared(&ctx)?;
    let future = async move {
        match blocking::unblock(move || fs::rename(&from, &to)).await {
            Ok(()) => unit_delivery(),
            Err(error) => reject_delivery(error),
        }
    };
    schedule(&shared, &ctx, resolve, reject, future)
}

#[rquickjs::function]
pub fn copy_file_async<'js>(
    ctx: Ctx<'js>,
    from: String,
    to: String,
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
    let shared = super::shared(&ctx)?;
    let future = async move {
        match blocking::unblock(move || fs::copy_file(&from, &to)).await {
            Ok(()) => unit_delivery(),
            Err(error) => reject_delivery(error),
        }
    };
    schedule(&shared, &ctx, resolve, reject, future)
}

#[rquickjs::function]
pub fn stat_async<'js>(
    ctx: Ctx<'js>,
    path: String,
    follow: bool,
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
    let shared = super::shared(&ctx)?;
    let future = async move {
        match blocking::unblock(move || fs::stat(&path, follow)).await {
            Ok(stat) => TaskDelivery::resolve(move |ctx| {
                let object = stat.to_object(ctx)?;
                Ok(object.into_value())
            }),
            Err(error) => reject_delivery(error),
        }
    };
    schedule(&shared, &ctx, resolve, reject, future)
}

#[rquickjs::function]
pub fn realpath_async<'js>(
    ctx: Ctx<'js>,
    path: String,
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
    let shared = super::shared(&ctx)?;
    let future = async move {
        match blocking::unblock(move || fs::realpath(&path)).await {
            Ok(path) => TaskDelivery::resolve(move |ctx| path.into_js(ctx)),
            Err(error) => reject_delivery(error),
        }
    };
    schedule(&shared, &ctx, resolve, reject, future)
}

#[rquickjs::function]
pub fn access_async<'js>(
    ctx: Ctx<'js>,
    path: String,
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
    let shared = super::shared(&ctx)?;
    let future = async move {
        match blocking::unblock(move || fs::access(&path)).await {
            Ok(()) => unit_delivery(),
            Err(error) => reject_delivery(error),
        }
    };
    schedule(&shared, &ctx, resolve, reject, future)
}

#[rquickjs::function]
pub fn access_mode_async<'js>(
    ctx: Ctx<'js>,
    path: String,
    mode: f64,
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
    let shared = super::shared(&ctx)?;
    let future = async move {
        match blocking::unblock(move || fs::access_mode(&path, mode as i32)).await {
            Ok(()) => unit_delivery(),
            Err(error) => reject_delivery(error),
        }
    };
    schedule(&shared, &ctx, resolve, reject, future)
}

#[rquickjs::function]
pub fn chmod_async<'js>(
    ctx: Ctx<'js>,
    path: String,
    mode: f64,
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
    let shared = super::shared(&ctx)?;
    let future = async move {
        match blocking::unblock(move || fs::chmod(&path, mode as u32)).await {
            Ok(()) => unit_delivery(),
            Err(error) => reject_delivery(error),
        }
    };
    schedule(&shared, &ctx, resolve, reject, future)
}

#[rquickjs::function]
pub fn chown_async<'js>(
    ctx: Ctx<'js>,
    path: String,
    uid: f64,
    gid: f64,
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
    let shared = super::shared(&ctx)?;
    let future = async move {
        match blocking::unblock(move || fs::chown(&path, uid as u32, gid as u32, true)).await {
            Ok(()) => unit_delivery(),
            Err(error) => reject_delivery(error),
        }
    };
    schedule(&shared, &ctx, resolve, reject, future)
}

#[rquickjs::function]
pub fn lchown_async<'js>(
    ctx: Ctx<'js>,
    path: String,
    uid: f64,
    gid: f64,
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
    let shared = super::shared(&ctx)?;
    let future = async move {
        match blocking::unblock(move || fs::chown(&path, uid as u32, gid as u32, false)).await {
            Ok(()) => unit_delivery(),
            Err(error) => reject_delivery(error),
        }
    };
    schedule(&shared, &ctx, resolve, reject, future)
}

#[rquickjs::function]
pub fn truncate_async<'js>(
    ctx: Ctx<'js>,
    path: String,
    length: f64,
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
    let shared = super::shared(&ctx)?;
    let future = async move {
        match blocking::unblock(move || fs::truncate(&path, length.max(0.0) as u64)).await {
            Ok(()) => unit_delivery(),
            Err(error) => reject_delivery(error),
        }
    };
    schedule(&shared, &ctx, resolve, reject, future)
}

#[rquickjs::function]
pub fn symlink_async<'js>(
    ctx: Ctx<'js>,
    target: String,
    path: String,
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
    let shared = super::shared(&ctx)?;
    let future = async move {
        match blocking::unblock(move || fs::symlink(&target, &path)).await {
            Ok(()) => unit_delivery(),
            Err(error) => reject_delivery(error),
        }
    };
    schedule(&shared, &ctx, resolve, reject, future)
}

#[rquickjs::function]
pub fn readlink_async<'js>(
    ctx: Ctx<'js>,
    path: String,
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
    let shared = super::shared(&ctx)?;
    let future = async move {
        match blocking::unblock(move || fs::readlink(&path)).await {
            Ok(target) => TaskDelivery::resolve(move |ctx| target.into_js(ctx)),
            Err(error) => reject_delivery(error),
        }
    };
    schedule(&shared, &ctx, resolve, reject, future)
}

#[rquickjs::function]
pub fn link_async<'js>(
    ctx: Ctx<'js>,
    existing: String,
    path: String,
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
    let shared = super::shared(&ctx)?;
    let future = async move {
        match blocking::unblock(move || fs::hard_link(&existing, &path)).await {
            Ok(()) => unit_delivery(),
            Err(error) => reject_delivery(error),
        }
    };
    schedule(&shared, &ctx, resolve, reject, future)
}

#[rquickjs::function]
pub fn mkdtemp_async<'js>(
    ctx: Ctx<'js>,
    prefix: String,
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
    let shared = super::shared(&ctx)?;
    let future = async move {
        match blocking::unblock(move || fs::mkdtemp(&prefix)).await {
            Ok(path) => TaskDelivery::resolve(move |ctx| path.into_js(ctx)),
            Err(error) => reject_delivery(error),
        }
    };
    schedule(&shared, &ctx, resolve, reject, future)
}

#[rquickjs::function]
pub fn utimes_async<'js>(
    ctx: Ctx<'js>,
    path: String,
    atime: f64,
    mtime: f64,
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
    let shared = super::shared(&ctx)?;
    let future = async move {
        match blocking::unblock(move || fs::utimes(&path, atime, mtime, true)).await {
            Ok(()) => unit_delivery(),
            Err(error) => reject_delivery(error),
        }
    };
    schedule(&shared, &ctx, resolve, reject, future)
}

#[rquickjs::function]
pub fn lutimes_async<'js>(
    ctx: Ctx<'js>,
    path: String,
    atime: f64,
    mtime: f64,
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
    let shared = super::shared(&ctx)?;
    let future = async move {
        match blocking::unblock(move || fs::utimes(&path, atime, mtime, false)).await {
            Ok(()) => unit_delivery(),
            Err(error) => reject_delivery(error),
        }
    };
    schedule(&shared, &ctx, resolve, reject, future)
}

#[rquickjs::function]
pub fn futimes_async<'js>(
    ctx: Ctx<'js>,
    fd: f64,
    atime: f64,
    mtime: f64,
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
    let shared = super::shared(&ctx)?;
    let future = async move {
        match blocking::unblock(move || fs::handles::futimes(fd as u32, atime, mtime)).await {
            Ok(()) => unit_delivery(),
            Err(error) => reject_delivery(error),
        }
    };
    schedule(&shared, &ctx, resolve, reject, future)
}

#[rquickjs::function]
pub fn lchmod_async<'js>(
    ctx: Ctx<'js>,
    path: String,
    mode: f64,
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
    let shared = super::shared(&ctx)?;
    let future = async move {
        match blocking::unblock(move || fs::lchmod(&path, mode as u32)).await {
            Ok(()) => unit_delivery(),
            Err(error) => reject_delivery(error),
        }
    };
    schedule(&shared, &ctx, resolve, reject, future)
}

#[rquickjs::function]
pub fn statfs_async<'js>(
    ctx: Ctx<'js>,
    path: String,
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
    let shared = super::shared(&ctx)?;
    let future = async move {
        match blocking::unblock(move || fs::statfs(&path)).await {
            Ok(data) => TaskDelivery::resolve(move |ctx| {
                let object = data.to_object(ctx)?;
                Ok(object.into_value())
            }),
            Err(error) => reject_delivery(error),
        }
    };
    schedule(&shared, &ctx, resolve, reject, future)
}

#[rquickjs::function]
pub fn open_async<'js>(
    ctx: Ctx<'js>,
    path: String,
    flags: String,
    mode: f64,
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
    let shared = super::shared(&ctx)?;
    let future = async move {
        let mode = if mode > 0.0 {
            Some(mode as u32 & 0o7777)
        } else {
            None
        };
        match blocking::unblock(move || fs::handles::open(&path, &flags, mode)).await {
            Ok(fd) => TaskDelivery::resolve(move |ctx| (fd as f64).into_js(ctx)),
            Err(error) => reject_delivery(error),
        }
    };
    schedule(&shared, &ctx, resolve, reject, future)
}

#[rquickjs::function]
pub fn open_numeric_async<'js>(
    ctx: Ctx<'js>,
    path: String,
    flags: f64,
    mode: f64,
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
    let shared = super::shared(&ctx)?;
    let future = async move {
        let mode = if mode > 0.0 {
            Some(mode as u32 & 0o7777)
        } else {
            None
        };
        match blocking::unblock(move || fs::handles::open_numeric(&path, flags as i32, mode)).await
        {
            Ok(fd) => TaskDelivery::resolve(move |ctx| (fd as f64).into_js(ctx)),
            Err(error) => reject_delivery(error),
        }
    };
    schedule(&shared, &ctx, resolve, reject, future)
}

#[rquickjs::function]
pub fn close_async<'js>(
    ctx: Ctx<'js>,
    fd: f64,
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
    let shared = super::shared(&ctx)?;
    let future = async move {
        match blocking::unblock(move || fs::handles::close(fd as u32)).await {
            Ok(()) => unit_delivery(),
            Err(error) => reject_delivery(error),
        }
    };
    schedule(&shared, &ctx, resolve, reject, future)
}

#[rquickjs::function]
pub fn read_async<'js>(
    ctx: Ctx<'js>,
    fd: f64,
    length: f64,
    position: f64,
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
    let shared = super::shared(&ctx)?;
    let future = async move {
        match blocking::unblock(move || {
            fs::handles::read(fd as u32, length.max(0.0) as usize, position)
        })
        .await
        {
            Ok(bytes) => TaskDelivery::resolve(move |ctx| {
                let bytes = TypedArray::new(ctx.clone(), bytes)?;
                Ok(bytes.into_value())
            }),
            Err(error) => reject_delivery(error),
        }
    };
    schedule(&shared, &ctx, resolve, reject, future)
}

#[rquickjs::function]
pub fn handle_write_async<'js>(
    ctx: Ctx<'js>,
    fd: f64,
    data: TypedArray<'js, u8>,
    position: f64,
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
    let shared = super::shared(&ctx)?;
    let bytes = copy_typed_bytes(&data);
    let future = async move {
        match blocking::unblock(move || fs::handles::write(fd as u32, &bytes, position)).await {
            Ok(count) => TaskDelivery::resolve(move |ctx| (count as f64).into_js(ctx)),
            Err(error) => reject_delivery(error),
        }
    };
    schedule(&shared, &ctx, resolve, reject, future)
}

#[rquickjs::function]
pub fn fstat_async<'js>(
    ctx: Ctx<'js>,
    fd: f64,
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
    let shared = super::shared(&ctx)?;
    let future = async move {
        match blocking::unblock(move || fs::handles::fstat(fd as u32)).await {
            Ok(stat) => TaskDelivery::resolve(move |ctx| {
                let object = stat.to_object(ctx)?;
                Ok(object.into_value())
            }),
            Err(error) => reject_delivery(error),
        }
    };
    schedule(&shared, &ctx, resolve, reject, future)
}

#[rquickjs::function]
pub fn fsync_async<'js>(
    ctx: Ctx<'js>,
    fd: f64,
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
    let shared = super::shared(&ctx)?;
    let future = async move {
        match blocking::unblock(move || fs::handles::fsync(fd as u32)).await {
            Ok(()) => unit_delivery(),
            Err(error) => reject_delivery(error),
        }
    };
    schedule(&shared, &ctx, resolve, reject, future)
}

#[rquickjs::function]
pub fn fdatasync_async<'js>(
    ctx: Ctx<'js>,
    fd: f64,
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
    let shared = super::shared(&ctx)?;
    let future = async move {
        match blocking::unblock(move || fs::handles::fdatasync(fd as u32)).await {
            Ok(()) => unit_delivery(),
            Err(error) => reject_delivery(error),
        }
    };
    schedule(&shared, &ctx, resolve, reject, future)
}

#[rquickjs::function]
pub fn ftruncate_async<'js>(
    ctx: Ctx<'js>,
    fd: f64,
    length: f64,
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
    let shared = super::shared(&ctx)?;
    let future = async move {
        match blocking::unblock(move || fs::handles::ftruncate(fd as u32, length.max(0.0) as u64))
            .await
        {
            Ok(()) => unit_delivery(),
            Err(error) => reject_delivery(error),
        }
    };
    schedule(&shared, &ctx, resolve, reject, future)
}

#[rquickjs::function]
pub fn fchmod_async<'js>(
    ctx: Ctx<'js>,
    fd: f64,
    mode: f64,
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
    let shared = super::shared(&ctx)?;
    let future = async move {
        match blocking::unblock(move || fs::handles::fchmod(fd as u32, mode as u32)).await {
            Ok(()) => unit_delivery(),
            Err(error) => reject_delivery(error),
        }
    };
    schedule(&shared, &ctx, resolve, reject, future)
}

#[rquickjs::function]
pub fn fchown_async<'js>(
    ctx: Ctx<'js>,
    fd: f64,
    uid: f64,
    gid: f64,
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
    let shared = super::shared(&ctx)?;
    let future = async move {
        match blocking::unblock(move || fs::handles::fchown(fd as u32, uid as u32, gid as u32))
            .await
        {
            Ok(()) => unit_delivery(),
            Err(error) => reject_delivery(error),
        }
    };
    schedule(&shared, &ctx, resolve, reject, future)
}

fn schedule<'js, F>(
    shared: &Rc<Shared>,
    ctx: &Ctx<'js>,
    resolve: Function<'js>,
    reject: Function<'js>,
    future: F,
) -> Result<()>
where
    F: Future<Output = TaskDelivery> + 'static,
{
    shared
        .event_loop
        .borrow_mut()
        .spawn_task(ctx, resolve, reject, future)?;
    Ok(())
}

fn reject_delivery(error: fs::SysError) -> TaskDelivery {
    TaskDelivery::reject(move |ctx| error.to_js_value(ctx))
}

fn unit_delivery() -> TaskDelivery {
    TaskDelivery::resolve(|ctx| ().into_js(ctx))
}

fn entries_to_array<'js>(ctx: &Ctx<'js>, entries: &[DirEntryData]) -> Result<Value<'js>> {
    let array = Array::new(ctx.clone())?;
    for (index, entry) in entries.iter().enumerate() {
        array.set(index, entry.to_object(ctx)?)?;
    }
    Ok(array.into_value())
}
