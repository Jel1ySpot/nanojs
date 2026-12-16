use std::{
    sync::LazyLock,
    time::{Instant, SystemTime, UNIX_EPOCH},
};
static ORIGIN: LazyLock<(Instant, f64)> = LazyLock::new(|| {
    (
        Instant::now(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system clock predates epoch")
            .as_secs_f64()
            * 1000.,
    )
});
pub fn initialize() {
    LazyLock::force(&ORIGIN);
}
pub fn origin() -> f64 {
    ORIGIN.1
}
pub fn now() -> f64 {
    ORIGIN.0.elapsed().as_secs_f64() * 1000.
}
#[cfg(all(feature = "node", feature = "async-io"))]
pub fn timestamp(at: Instant) -> f64 {
    at.duration_since(ORIGIN.0).as_secs_f64() * 1000.
}
#[cfg(feature = "node")]
#[derive(Default)]
pub struct Milestones {
    pub node_start: f64,
    pub engine_start: f64,
    pub environment: f64,
    pub bootstrap: std::cell::Cell<f64>,
}
