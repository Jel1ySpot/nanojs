//! Windows Date needs the offset at the requested instant. The CRT does
//! not interpret IANA TZ names. Share the bundled jiff database with Intl.
use jiff::{tz::TimeZone, Timestamp};

fn offset(milliseconds: i64, local: bool) -> Option<i32> {
    let zone = match std::env::var("TZ") {
        Ok(name) if !name.is_empty() => TimeZone::get(&name).ok()?,
        _ => TimeZone::try_system().ok()?,
    };
    let instant = Timestamp::from_millisecond(milliseconds).ok()?;
    if local {
        // Date constructors supply wall time encoded as UTC. Compatible
        // disambiguation picks the earlier fold and advances across gaps.
        let civil = TimeZone::UTC.to_datetime(instant);
        let actual = zone.to_ambiguous_timestamp(civil).compatible().ok()?;
        Some(((actual.as_millisecond() - milliseconds) / 60_000) as i32)
    } else {
        Some(-zone.to_offset(instant).seconds() / 60)
    }
}

extern "C" fn timezone_offset(time: i64, local: i32) -> i32 {
    std::panic::catch_unwind(|| offset(time, local != 0))
        .ok()
        .flatten()
        .unwrap_or(i32::MAX)
}

pub(super) fn install(ctx: &rquickjs::Ctx) {
    unsafe extern "C" {
        fn njs_set_timezone_offset(
            rt: *mut rquickjs_sys::JSRuntime,
            callback: extern "C" fn(i64, i32) -> i32,
        );
    }
    // SAFETY: this context owns a live runtime. The callback has static
    // lifetime, never accesses JS values and cannot unwind across the ABI.
    unsafe {
        njs_set_timezone_offset(
            rquickjs_sys::JS_GetRuntime(ctx.as_raw().as_ptr()),
            timezone_offset,
        )
    }
}
