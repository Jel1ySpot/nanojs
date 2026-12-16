//! A fixed address range lets standalone memory grow without copying live pages.
use super::*;
use std::ptr::NonNull;

const WASM_PAGE: usize = 1 << 16;
const ADDRESS_SPACE: usize = 1 << 32;

#[rquickjs::class]
pub(super) struct Reservation {
    base: NonNull<u8>,
    size: usize,
    committed: usize,
}
native_class!(Reservation);

impl Drop for Reservation {
    fn drop(&mut self) {
        // Every attached ArrayBuffer retains this object until detach or collection.
        unsafe { libc::munmap(self.base.as_ptr().cast(), self.size) };
    }
}

fn allocation_error(ctx: &Ctx) -> rquickjs::Error {
    Exception::throw_range(ctx, "WebAssembly.Memory(): could not allocate memory")
}

pub(super) fn reserve(ctx: Ctx, is64: bool) -> Result<Option<Class<Reservation>>> {
    // Memory32 guards the full address plus an unsigned offset. Memory64
    // uses twice that span. Even PROT_NONE pages count against RLIMIT_AS.
    let size = ADDRESS_SPACE * if is64 { 4 } else { 2 };
    let mut limit = libc::rlimit {
        rlim_cur: 0,
        rlim_max: 0,
    };
    if unsafe { libc::getrlimit(libc::RLIMIT_AS, &mut limit) } == 0 && limit.rlim_cur <= size as u64
    {
        return Ok(None);
    }
    let ptr = unsafe {
        libc::mmap(
            std::ptr::null_mut(),
            size,
            libc::PROT_NONE,
            libc::MAP_PRIVATE | libc::MAP_ANONYMOUS,
            -1,
            0,
        )
    };
    if ptr == libc::MAP_FAILED {
        return Err(allocation_error(&ctx));
    }
    let base = NonNull::new(ptr.cast()).ok_or_else(|| allocation_error(&ctx))?;
    Class::instance(
        ctx,
        Reservation {
            base,
            size,
            committed: 0,
        },
    )
    .map(Some)
}

#[rquickjs::methods]
impl Reservation {
    fn view<'js>(
        &mut self,
        ctx: Ctx<'js>,
        owner: rquickjs::function::This<Value<'js>>,
        pages: usize,
    ) -> Result<ArrayBuffer<'js>> {
        let len = pages
            .checked_mul(WASM_PAGE)
            .filter(|&n| n < self.size && n >= self.committed)
            .ok_or_else(|| allocation_error(&ctx))?;
        if len > self.committed {
            // Only the newly exposed, page-aligned suffix becomes accessible.
            let rc = unsafe {
                libc::mprotect(
                    self.base.as_ptr().add(self.committed).cast(),
                    len - self.committed,
                    libc::PROT_READ | libc::PROT_WRITE,
                )
            };
            if rc != 0 {
                return Err(allocation_error(&ctx));
            }
            self.committed = len;
        }
        memory::wrap(ctx, owner.0, None, self.base.as_ptr(), len)
    }
}
