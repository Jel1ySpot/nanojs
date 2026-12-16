use std::io;

#[cfg(target_os = "linux")]
pub(super) fn enable() -> io::Result<()> {
    use std::ffi::c_void;
    use std::os::unix::fs::MetadataExt;
    let inode = std::fs::metadata("/proc/self/exe")?.ino();
    let maps = std::fs::read_to_string("/proc/self/maps")?;
    for line in maps.lines() {
        let mut fields = line.split_ascii_whitespace();
        let Some((start, end)) = fields.next().and_then(|range| range.split_once('-')) else {
            continue;
        };
        if fields.next() != Some("r-xp")
            || fields.nth(2).and_then(|n| n.parse::<u64>().ok()) != Some(inode)
        {
            continue;
        }
        let (Ok(start), Ok(end)) = (
            usize::from_str_radix(start, 16),
            usize::from_str_radix(end, 16),
        ) else {
            continue;
        };
        if end <= start {
            continue;
        }
        // SAFETY: the range is an existing private mapping; madvise only changes its paging policy.
        if unsafe { libc::madvise(start as *mut c_void, end - start, libc::MADV_HUGEPAGE) } == 0 {
            return Ok(());
        }
        return Err(io::Error::last_os_error());
    }
    Err(io::Error::new(
        io::ErrorKind::NotFound,
        "executable mapping not found",
    ))
}

#[cfg(not(target_os = "linux"))]
pub(super) fn enable() -> io::Result<()> {
    Err(io::ErrorKind::Unsupported.into())
}
