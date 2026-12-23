//! Scoped store allocation tracking for embedders with an external reachability graph.
use super::*;
use crate::{func::TrampolineIdx, Store};
use core::marker::PhantomData;
use slab::Slab;
use smallvec::SmallVec;

/// Slot removal never renumbers an outstanding handle. Limits count live entries.
#[derive(Debug)]
pub(in crate::store) struct Arena<I, T> {
    entries: Slab<T>,
    index: PhantomData<I>,
}

impl<I: ArenaIndex, T> Arena<I, T> {
    pub(in crate::store) fn new() -> Self {
        Self {
            entries: Slab::new(),
            index: PhantomData,
        }
    }

    pub(super) fn len(&self) -> usize {
        self.entries.len()
    }

    pub(in crate::store) fn alloc(&mut self, value: T) -> I {
        I::from_usize(self.entries.insert(value))
    }

    pub(in crate::store) fn get(&self, index: I) -> Option<&T> {
        self.entries.get(index.into_usize())
    }

    pub(super) fn get_mut(&mut self, index: I) -> Option<&mut T> {
        self.entries.get_mut(index.into_usize())
    }

    pub(super) fn get_pair_mut(&mut self, a: I, b: I) -> Option<(&mut T, &mut T)> {
        let [a, b] = self
            .entries
            .get_disjoint_mut([a.into_usize(), b.into_usize()])
            .ok()?;
        Some((a, b))
    }

    fn remove(&mut self, index: I) {
        self.entries.remove(index.into_usize());
    }
}

#[derive(Debug)]
pub(in crate::store) enum Allocation {
    Func(FuncIdx),
    Trampoline(TrampolineIdx),
    Instance(InstanceIdx),
    Table(TableIdx),
    Global(GlobalIdx),
    Memory(MemoryIdx),
    DataSegment(DataSegmentIdx),
    ElementSegment(ElementSegmentIdx),
}

/// Entities allocated by one call to [`Store::track_allocations`].
/// Dropping the record leaves the entities in the store.
#[derive(Debug)]
pub struct StoreAllocations {
    store: StoreIdx,
    entries: SmallVec<[Allocation; 2]>,
}

impl StoreAllocations {
    /// Newly allocated functions, excluding borrowed imports.
    pub fn functions(&self) -> impl Iterator<Item = Func> + '_ {
        self.entries.iter().filter_map(|entry| match entry {
            Allocation::Func(idx) => Some(Func::from_inner(Stored::new(self.store, *idx))),
            _ => None,
        })
    }

    /// Newly allocated tables, including private ones.
    pub fn tables(&self) -> impl Iterator<Item = Table> + '_ {
        self.entries.iter().filter_map(|entry| match entry {
            Allocation::Table(idx) => Some(Table::from_inner(Stored::new(self.store, *idx))),
            _ => None,
        })
    }

    /// Newly allocated globals, including private ones.
    pub fn globals(&self) -> impl Iterator<Item = Global> + '_ {
        self.entries.iter().filter_map(|entry| match entry {
            Allocation::Global(idx) => Some(Global::from_inner(Stored::new(self.store, *idx))),
            _ => None,
        })
    }
}

impl StoreInner {
    pub(in crate::store) fn record(&mut self, entry: Allocation) {
        if let Some(record) = &mut self.recording {
            record.entries.push(entry);
        }
    }
}

impl<T> Store<T> {
    /// Records owned allocations, including partial allocations on a returned error.
    /// External objects have independent lifetimes and are excluded. Nested scopes
    /// own their own allocations.
    pub fn track_allocations<R>(
        &mut self,
        f: impl FnOnce(&mut Self) -> R,
    ) -> (R, StoreAllocations) {
        let outer = self.inner.recording.replace(StoreAllocations {
            store: self.inner.store_idx,
            entries: SmallVec::new(),
        });
        let result = f(self);
        let owned = core::mem::replace(&mut self.inner.recording, outer).unwrap();
        (result, owned)
    }

    /// Drops an unreachable group of entities and recycles their slots.
    ///
    /// # Safety
    ///
    /// No handle to any released entity may be used again, including through
    /// guest references, suspended stacks, host views or cached exports. Slots
    /// may be reused immediately by the next allocation.
    pub unsafe fn release_allocations(&mut self, owned: StoreAllocations) {
        assert_eq!(owned.store, self.inner.store_idx);
        for entry in owned.entries {
            match entry {
                Allocation::Func(i) => self.inner.funcs.remove(i),
                Allocation::Trampoline(i) => self.typed.trampolines.remove(i),
                Allocation::Instance(i) => self.inner.instances.remove(i),
                Allocation::Table(i) => self.inner.tables.remove(i),
                Allocation::Global(i) => self.inner.globals.remove(i),
                Allocation::Memory(i) => self.inner.memories.remove(i),
                Allocation::DataSegment(i) => self.inner.datas.remove(i),
                Allocation::ElementSegment(i) => self.inner.elems.remove(i),
            }
        }
    }
}
