//! wasmi stores only Send + Sync payloads and retains each ExternRef until
//! store destruction. Keep JS values on the owning thread and recycle handles
//! once they leave the Wasm stack, globals and tables.
use super::*;
use std::rc::Weak;
use wasmi::ExternRef;

struct Slot<'js> {
    handle: ExternRef,
    value: Option<Value<'js>>,
    marked: bool,
    generation: u64,
}

pub(super) enum Root {
    Table(Table),
    Global(Global),
}

#[derive(Default)]
pub(super) struct References<'js> {
    slots: Vec<Slot<'js>>,
    free: Vec<usize>,
    budget: usize,
    pub roots: Vec<Root>,
    generation: u64,
    stacks: Vec<Weak<u64>>,
}

impl<'js> Trace<'js> for References<'js> {
    fn trace<'a>(&self, tracer: Tracer<'a, 'js>) {
        for slot in &self.slots {
            slot.value.trace(tracer);
        }
    }
}

impl<'js> References<'js> {
    pub fn insert(&mut self, store: &mut Store<Host<'js>>, value: &Value<'js>) -> Val {
        if value.is_null() {
            return Val::ExternRef(ExternRef::null());
        }
        let i = self.free.pop().unwrap_or_else(|| {
            let i = self.slots.len();
            self.slots.push(Slot {
                handle: ExternRef::new::<usize>(store, i),
                value: None,
                marked: false,
                generation: 0,
            });
            i
        });
        self.slots[i].value = Some(value.clone());
        self.slots[i].generation = self.generation;
        Val::ExternRef(self.slots[i].handle)
    }

    // wasmi continuations do not expose their stack roots. Pin only slots
    // that existed at suspension, so a pending Promise cannot retain values
    // passed to unrelated calls afterwards.
    pub fn suspend(&mut self) -> Rc<u64> {
        let generation = Rc::new(self.generation);
        self.stacks.push(Rc::downgrade(&generation));
        self.generation += 1;
        generation
    }

    fn index(store: &Store<Host<'js>>, handle: ExternRef) -> Option<usize> {
        handle.data(store)?.downcast_ref::<usize>().copied()
    }

    pub fn get(
        &self,
        store: &Store<Host<'js>>,
        ctx: &Ctx<'js>,
        handle: ExternRef,
    ) -> Result<Value<'js>> {
        if handle.is_null() {
            return Ok(Value::new_null(ctx.clone()));
        }
        Self::index(store, handle)
            .and_then(|i| self.slots.get(i)?.value.clone())
            .ok_or_else(|| error(ctx, "Invalid WebAssembly external reference"))
    }

    // A start import can instantiate another module in this store. Remove only
    // the roots registered before the call, preserving all nested instances.
    pub fn discard(&mut self, store: &Store<Host<'js>>, range: std::ops::Range<usize>) {
        self.roots.drain(range);
        self.budget = 0;
        self.collect(store);
    }

    // Called after returning to JS, including traps. Passive element segments
    // can only hold null or values from immutable globals, already rooted here.
    pub fn collect(&mut self, store: &Store<Host<'js>>) {
        self.stacks.retain(|stack| stack.strong_count() > 0);
        if self.slots.len() == self.free.len() {
            return;
        }
        if self.budget > 0 {
            self.budget -= 1;
            return;
        }
        let mut mark = |val| {
            if let Val::ExternRef(handle) = val {
                if let Some(i) = Self::index(store, handle) {
                    self.slots[i].marked = true;
                }
            }
        };
        let mut size = 0;
        for root in &self.roots {
            match root {
                Root::Global(g) => {
                    size += 1;
                    mark(g.get(store));
                }
                Root::Table(t) => {
                    let len = t.size(store);
                    size += len as usize;
                    for index in 0..len {
                        if let Some(val) = t.get(store, index) {
                            mark(val);
                        }
                    }
                }
            }
        }
        let pinned = self.stacks.last().and_then(Weak::upgrade);
        for (i, slot) in self.slots.iter_mut().enumerate() {
            if !slot.marked
                && pinned
                    .as_ref()
                    .is_none_or(|limit| slot.generation > **limit)
                && slot.value.take().is_some()
            {
                self.free.push(i);
            }
            slot.marked = false;
        }
        // Amortize scans of large tables across subsequent operations.
        self.budget = size / 64;
    }
}
