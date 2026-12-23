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

impl Root {
    pub fn visit_functions(&self, store: &Store<Host>, mut visit: impl FnMut(u64)) {
        self.visit(store, ValType::FuncRef, |val| {
            if let Some(func) = val.funcref().and_then(FuncRef::func) {
                visit(func_key(*func));
            }
        });
    }

    fn visit(&self, store: &Store<Host>, ty: ValType, mut visit: impl FnMut(Val)) -> usize {
        match self {
            Self::Global(g) if g.ty(store).content() == ty => {
                visit(g.get(store));
                1
            }
            Self::Table(t) if t.ty(store).element() == ty => {
                let len = t.size(store);
                for index in 0..len {
                    if let Some(value) = t.get(store, index) {
                        visit(value);
                    }
                }
                len as usize
            }
            _ => 0,
        }
    }
}

#[derive(Default)]
pub(super) struct Failed {
    pub roots: Vec<Root>,
    pub owned: Vec<StoreAllocations>,
    pub imports: Vec<(u64, usize, StoreAllocations)>,
    pub generation: u64,
}

#[derive(Default)]
pub(super) struct References<'js> {
    slots: Vec<Slot<'js>>,
    free: Vec<usize>,
    budget: usize,
    pub roots: Vec<Root>,
    pub failed: Vec<Failed>,
    pub generation: u64,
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

    // A trapped start has no JS Instance. Only published functions and
    // suspended guest stacks can still reach its private storage. Follow
    // function references transitively, so private cycles cannot root themselves.
    pub fn sweep(
        &mut self,
        store: &Store<Host<'js>>,
        wrappers: impl Iterator<Item = u64>,
    ) -> (Vec<usize>, Vec<StoreAllocations>) {
        let pinned = self.stacks.iter().rev().find_map(Weak::upgrade);
        let mut owners = HashMap::new();
        let mut hosts = HashMap::new();
        let mut marked = vec![false; self.failed.len()];
        let mut pending = vec![];
        for (index, group) in self.failed.iter().enumerate() {
            for func in group.owned.iter().flat_map(StoreAllocations::functions) {
                owners.insert(func_key(func), index);
            }
            for &(key, _, _) in &group.imports {
                hosts.insert(key, false);
            }
            if pinned
                .as_ref()
                .is_some_and(|limit| group.generation <= **limit)
            {
                marked[index] = true;
                pending.push(index);
            }
        }
        let mut mark = |key, pending: &mut Vec<usize>| {
            if let Some(&index) = owners.get(&key) {
                if !marked[index] {
                    marked[index] = true;
                    pending.push(index);
                }
            } else if let Some(live) = hosts.get_mut(&key) {
                *live = true;
            }
        };
        for key in wrappers {
            mark(key, &mut pending);
        }
        let mut scan = |roots: &[Root], pending: &mut Vec<usize>| {
            for root in roots {
                root.visit_functions(store, |key| mark(key, pending));
            }
        };
        scan(&self.roots, &mut pending);
        while let Some(index) = pending.pop() {
            scan(&self.failed[index].roots, &mut pending);
        }

        let mut released = vec![];
        let mut dead = vec![];
        let mut marks = marked.into_iter();
        self.failed.retain_mut(|group| {
            if marks.next().unwrap() {
                return true;
            }
            // A table may contain a host import directly. It needs just
            // the callback, with no dependency on the guest's private roots.
            group.roots = vec![];
            dead.append(&mut group.owned);
            for (key, callback, owned) in std::mem::take(&mut group.imports) {
                if hosts[&key] {
                    group.imports.push((key, callback, owned));
                } else {
                    released.push(callback);
                    dead.push(owned);
                }
            }
            !group.imports.is_empty()
        });
        if !dead.is_empty() {
            self.budget = 0;
            self.collect(store);
        }
        (released, dead)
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
        for root in self
            .roots
            .iter()
            .chain(self.failed.iter().flat_map(|group| &group.roots))
        {
            size += root.visit(store, ValType::ExternRef, &mut mark);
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
