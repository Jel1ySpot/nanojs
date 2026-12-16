use super::*;
pub(super) type HeaderPairs = Vec<(Vec<u8>, Vec<u8>, bool)>;

// nghttp2 copies the fields during submission. The caller keeps the
// backing pairs alive until the submit call returns.
pub(super) fn header_fields(pairs: &mut HeaderPairs) -> Vec<ng::nghttp2_nv> {
    pairs
        .iter_mut()
        .map(|(name, value, sensitive)| ng::nghttp2_nv {
            name: name.as_mut_ptr(),
            value: value.as_mut_ptr(),
            namelen: name.len(),
            valuelen: value.len(),
            flags: if *sensitive {
                ng::NGHTTP2_NV_FLAG_NO_INDEX as u8
            } else {
                0
            },
        })
        .collect()
}

pub(super) fn copy_header_pairs<'js>(ctx: &Ctx<'js>, headers: &Array<'js>) -> Result<HeaderPairs> {
    let mut output = Vec::with_capacity(headers.len());
    let mut total = 0usize;
    for index in 0..headers.len() {
        let pair: Value<'js> = headers.get(index)?;
        let pair = pair
            .as_array()
            .ok_or_else(|| Exception::throw_type(ctx, "headers must be name/value pairs"))?;
        let name: String = pair
            .get(0)
            .map_err(|_| Exception::throw_type(ctx, "invalid HTTP/2 header name"))?;
        let value: String = pair
            .get(1)
            .map_err(|_| Exception::throw_type(ctx, "invalid HTTP/2 header value"))?;
        if !valid_header_name(&name) {
            return Err(Exception::throw_type(
                ctx,
                &format!("invalid HTTP/2 header name: {name:?}"),
            ));
        }
        total = total.saturating_add(name.len()).saturating_add(value.len());
        if total > MAX_HEADER_BYTES || output.len() >= MAX_HEADER_PAIRS {
            return Err(Exception::throw_type(
                ctx,
                "HTTP/2 headers exceed the configured limits",
            ));
        }
        output.push((
            name.into_bytes(),
            value.encode_utf16().map(|v| v as u8).collect(),
            pair.get::<Option<bool>>(2)?.unwrap_or(false),
        ));
    }
    Ok(output)
}

fn valid_header_name(name: &str) -> bool {
    let body = name.strip_prefix(':').unwrap_or(name);
    !body.is_empty()
        && body.bytes().all(|byte| {
            matches!(
                byte,
                b'!' | b'#' | b'$' | b'%' | b'&' | b'\'' | b'*' | b'+' | b'-' | b'.'
                    | b'^' | b'_' | b'`' | b'|' | b'~' | b'0'..=b'9' | b'A'..=b'Z'
                    | b'a'..=b'z'
            )
        })
}
