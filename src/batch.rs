use nanojs::njc::compile;
use nanojs::Format;

// Each request and response starts with a tag and a little-endian u32 byte count.
pub fn serve() -> std::io::Result<()> {
    use std::io::{self, Read, Write};
    let mut input = io::stdin().lock();
    let mut out = io::stdout().lock();
    let mut head = [0; 5];
    while input.read(&mut head[..1])? != 0 {
        input.read_exact(&mut head[1..])?;
        let n = u32::from_le_bytes(head[1..].try_into().unwrap()) as usize;
        if n > 256 << 20 {
            return Err(io::Error::other("oversized source"));
        }
        let mut src = vec![0; n];
        input.read_exact(&mut src)?;
        let result = match head[0] {
            0 => compile(&src, Some(Format::Esm)),
            1 => compile(&src, Some(Format::Cjs)),
            _ => Err("invalid format tag".into()),
        };
        let status = u8::from(result.is_err());
        let data = result.unwrap_or_else(String::into_bytes);
        let size = u32::try_from(data.len()).map_err(io::Error::other)?;
        out.write_all(&[status])?;
        out.write_all(&size.to_le_bytes())?;
        out.write_all(&data)?;
        out.flush()?;
    }
    Ok(())
}
