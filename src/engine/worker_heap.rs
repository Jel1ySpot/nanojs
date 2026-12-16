use super::{caught, internal, Engine, EngineError};
use rquickjs::{qjs, Ctx, Function};
use std::{cell::Cell, rc::Rc};

const MIB: usize = 1024 * 1024;
const MIN_BOOTSTRAP: usize = 8 * MIB;
const EXIT_RESERVE: usize = MIB;

extern "C" {
    fn njs_allocated_bytes(runtime: *mut qjs::JSRuntime) -> usize;
    pub(crate) fn njs_heap_exhausted(runtime: *mut qjs::JSRuntime) -> bool;
}

pub(crate) fn exhausted(ctx: &Ctx) -> bool {
    // SAFETY: this runs on the worker thread owning the runtime.
    unsafe { njs_heap_exhausted(qjs::JS_GetRuntime(ctx.as_raw().as_ptr())) }
}

pub(crate) struct Budget {
    limit: usize,
    remaining: Cell<u32>,
    next: Cell<usize>,
    exhausted: Rc<Cell<bool>>,
}

impl Engine {
    pub(crate) fn limit_worker_heap(
        &self,
        mb: u32,
        count: u32,
        exhausted: Rc<Cell<bool>>,
    ) -> Result<(), String> {
        let limit = (mb as usize)
            .checked_mul(MIB)
            .ok_or("Heap limit exceeds address space")?;
        if limit < MIN_BOOTSTRAP {
            exhausted.set(true);
            return Err("Worker heap too small for bootstrap".into());
        }
        self.runtime.as_ref().unwrap().set_memory_limit(limit);
        let budget = Budget {
            limit,
            remaining: Cell::new(0),
            next: Cell::new(usize::MAX),
            exhausted,
        };
        budget.enable(count);
        self.shared
            .as_ref()
            .unwrap()
            .worker_heap
            .set(budget)
            .map_err(|_| "Worker heap already configured".into())
    }
}

impl Budget {
    pub(crate) fn megabytes(&self) -> u32 {
        (self.limit / MIB) as u32
    }

    pub(crate) fn enable(&self, count: u32) {
        if count != 0 && self.next.get() == usize::MAX {
            self.remaining.set(count);
            self.next.set(self.limit - self.limit / 3);
        }
    }

    fn fail(&self) -> EngineError {
        self.exhausted.set(true);
        EngineError::new("Worker heap exhausted")
    }

    pub(super) fn finish(&self, ctx: &Ctx) -> Result<(), EngineError> {
        if exhausted(ctx) {
            return Err(self.fail());
        }
        Ok(())
    }

    pub(super) fn checkpoint(&self, ctx: &Ctx) -> Result<(), EngineError> {
        self.finish(ctx)?;
        // SAFETY: the allocator's byte count is read only by its owning thread.
        let used = || unsafe { njs_allocated_bytes(qjs::JS_GetRuntime(ctx.as_raw().as_ptr())) };
        let stop = self.limit - EXIT_RESERVE;
        if used() < self.next.get().min(stop) {
            return Ok(());
        }
        ctx.run_gc();
        let live = used();
        if live >= stop {
            return Err(self.fail());
        }
        if live >= self.next.get() && self.remaining.get() > 0 {
            let left = self.remaining.get() - 1;
            self.remaining.set(left);
            self.next.set(if left == 0 {
                stop
            } else {
                live + ((stop - live) / 2).max(1)
            });
            let write: Function = internal::import(ctx, "node/v8/heap.js")
                .and_then(|module| module.get("writeHeapSnapshot"))
                .map_err(|e| caught(ctx, e))?;
            write.call::<_, ()>(()).map_err(|e| caught(ctx, e))?;
            ctx.run_gc();
        }
        Ok(())
    }
}
