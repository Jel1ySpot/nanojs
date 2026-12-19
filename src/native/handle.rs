//! Monotonic context-local handles. Entries own their resources through Drop.
use std::collections::HashMap;

pub struct HandleTable<T> {
    next: u64,
    entries: HashMap<u64, T>,
}
impl<T> Default for HandleTable<T> {
    fn default() -> Self {
        Self {
            next: 1,
            entries: HashMap::new(),
        }
    }
}
impl<T> HandleTable<T> {
    pub fn allocate(&mut self) -> u64 {
        let id = self.next;
        self.next = id.checked_add(1).expect("handle ID space exhausted");
        id
    }
    pub fn add(&mut self, entry: T) -> u64 {
        let id = self.allocate();
        self.entries.insert(id, entry);
        id
    }
    #[cfg(feature = "async-io")]
    pub fn insert(&mut self, id: u64, entry: T) -> Option<T> {
        self.next = self
            .next
            .max(id.checked_add(1).expect("handle ID space exhausted"));
        self.entries.insert(id, entry)
    }
    #[cfg(any(feature = "node", feature = "winter-tc"))]
    pub fn get_mut(&mut self, id: &u64) -> Option<&mut T> {
        self.entries.get_mut(id)
    }
    pub fn remove(&mut self, id: &u64) -> Option<T> {
        self.entries.remove(id)
    }
    #[cfg(all(feature = "node", feature = "async-io"))]
    pub fn drain(&mut self) -> impl Iterator<Item = (u64, T)> + '_ {
        self.entries.drain()
    }
    #[cfg(feature = "node")]
    pub fn retain(&mut self, f: impl FnMut(&u64, &mut T) -> bool) {
        self.entries.retain(f)
    }
}
impl<T> std::ops::Deref for HandleTable<T> {
    type Target = HashMap<u64, T>;
    fn deref(&self) -> &Self::Target {
        &self.entries
    }
}
#[cfg(feature = "async-io")]
#[derive(Clone)]
pub struct CancelToken {
    pub tx: async_channel::Sender<()>,
    pub rx: async_channel::Receiver<()>,
}
#[cfg(feature = "async-io")]
impl Default for CancelToken {
    fn default() -> Self {
        Self::new()
    }
}
#[cfg(feature = "async-io")]
impl CancelToken {
    pub fn new() -> Self {
        let (tx, rx) = async_channel::bounded(1);
        Self { tx, rx }
    }
    pub fn close(&self) {
        self.tx.close();
    }
    #[cfg(feature = "node")]
    pub async fn cancelled(&self) {
        let _ = self.rx.recv().await;
    }
}

#[cfg(all(feature = "async-io", feature = "node"))]
#[derive(Default)]
pub struct HandleTasks(Vec<u64>);
#[cfg(all(feature = "async-io", feature = "node"))]
impl HandleTasks {
    pub fn track(&mut self, ctx: &rquickjs::Ctx, id: u64) -> rquickjs::Result<()> {
        let shared = super::shared(ctx)?;
        self.0.retain(|t| shared.event_loop.borrow().has_task(*t));
        self.0.push(id);
        Ok(())
    }
    pub fn set_ref(&mut self, ctx: &rquickjs::Ctx, refed: bool) -> rquickjs::Result<()> {
        let shared = super::shared(ctx)?;
        let mut state = shared.event_loop.borrow_mut();
        self.0.retain(|t| state.has_task(*t));
        for &id in &self.0 {
            state.set_task_ref(id, refed)
        }
        Ok(())
    }
}
