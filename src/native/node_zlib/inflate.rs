use super::{Codec, Config, ZlibFailure};
use flate2::{Crc, Decompress, FlushDecompress, Status};
fn map_decompress_error(error: flate2::DecompressError) -> ZlibFailure {
    if error.needs_dictionary().is_some() {
        ZlibFailure::new("Z_NEED_DICT", 2, "Decompression failed: need dictionary")
    } else {
        ZlibFailure::data(error.to_string())
    }
}

// Count output as the decoder produces it, including across gzip members.
// A one-byte probe distinguishes an exact fit from an oversized stream.
pub(super) struct InflateOutput<'a> {
    pub chunk_size: usize,
    pub limit: usize,
    pub remaining: usize,
    pub chunks: &'a mut Vec<Vec<u8>>,
}
impl InflateOutput<'_> {
    fn capacity(&self) -> usize {
        self.chunk_size.min(self.remaining.saturating_add(1))
    }
    fn append(&mut self, mut bytes: Vec<u8>, produced: usize) -> Result<(), ZlibFailure> {
        self.remaining = self
            .remaining
            .checked_sub(produced)
            .ok_or_else(|| ZlibFailure::buffer_too_large(self.limit))?;
        bytes.truncate(produced);
        // Avoid retaining a full chunk per tiny gzip member.
        if bytes.len() < bytes.capacity() / 2 {
            bytes.shrink_to_fit();
        }
        self.chunks.push(bytes);
        Ok(())
    }
}

pub(super) struct FlateDecompressState {
    pub(super) trailing: bool,
    pub(super) unused: usize,
    dictionary: Vec<u8>,
    decoder: Decompress,
    gzip: Option<GzipDecoder>,
    ended: bool,
}

impl FlateDecompressState {
    pub(super) fn new(codec: Codec, config: &mut Config) -> Result<Self, ZlibFailure> {
        let mut decoder = Decompress::new_with_window_bits(
            codec == Codec::Deflate,
            config.window_bits.max(9) as u8,
        );
        let mut dictionary = std::mem::take(&mut config.dictionary);
        if codec == Codec::Raw && !dictionary.is_empty() {
            decoder
                .set_dictionary(&dictionary)
                .map_err(map_decompress_error)?;
            dictionary.clear();
        }
        Ok(Self {
            decoder,
            dictionary,
            unused: 0,
            trailing: false,
            gzip: (codec == Codec::Gzip).then(GzipDecoder::new),
            ended: false,
        })
    }
    pub(super) fn process(
        &mut self,
        input: &[u8],
        flag: i32,
        sink: &mut InflateOutput<'_>,
    ) -> std::result::Result<(), ZlibFailure> {
        if self.ended {
            self.trailing |= !input.is_empty();
            self.unused += input.len();
            return Ok(());
        }
        if let Some(gzip) = self.gzip.as_mut() {
            // A member boundary is not necessarily end-of-stream: more
            // concatenated members may arrive in a later chunk. `finish` is
            // the only place that decides the gzip stream is complete.
            gzip.process(input, sink)?;
            self.trailing = gzip.trailing;
            self.unused = gzip.unused;
            return Ok(());
        }
        let flush = decompress_flush(flag)?;
        self.pump(input, flush, sink).map(|_| ())
    }

    fn pump(
        &mut self,
        input: &[u8],
        flush: FlushDecompress,
        sink: &mut InflateOutput<'_>,
    ) -> std::result::Result<Status, ZlibFailure> {
        let mut remaining = input;
        loop {
            let capacity = sink.capacity();
            let mut output = vec![0_u8; capacity];
            let before_in = self.decoder.total_in();
            let before_out = self.decoder.total_out();
            let status = match self.decoder.decompress(remaining, &mut output, flush) {
                Ok(status) => status,
                Err(error) if error.needs_dictionary().is_some() => {
                    if self.dictionary.is_empty() {
                        return Err(ZlibFailure::new("Z_NEED_DICT", 2, "Missing dictionary"));
                    }
                    self.decoder
                        .set_dictionary(&self.dictionary)
                        .map_err(|_| ZlibFailure::new("Z_NEED_DICT", 2, "Bad dictionary"))?;
                    self.dictionary.clear();
                    Status::Ok
                }
                Err(error) => return Err(map_decompress_error(error)),
            };
            let consumed = (self.decoder.total_in() - before_in) as usize;
            let produced = (self.decoder.total_out() - before_out) as usize;
            if produced > 0 {
                sink.append(output, produced)?;
            }
            remaining = &remaining[consumed..];
            if status == Status::StreamEnd {
                self.trailing = !remaining.is_empty();
                self.unused += remaining.len();
                self.ended = true;
                return Ok(status);
            }
            if remaining.is_empty() {
                if produced < capacity {
                    return Ok(status);
                }
            } else if consumed == 0 && produced == 0 {
                return Err(ZlibFailure::data("decompression made no progress"));
            }
        }
    }

    pub(super) fn finish(
        &mut self,
        sink: &mut InflateOutput<'_>,
    ) -> std::result::Result<(), ZlibFailure> {
        if self.ended {
            return Ok(());
        }
        if let Some(gzip) = self.gzip.as_mut() {
            gzip.finish()?;
            self.ended = true;
            return Ok(());
        }
        self.pump(&[], FlushDecompress::Finish, sink)?;
        if !self.ended {
            return Err(ZlibFailure::new(
                "Z_BUF_ERROR",
                -5,
                "unexpected end of file",
            ));
        }
        Ok(())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum GzipPhase {
    Header,
    Body,
    Trailer,
}

struct GzipDecoder {
    trailing: bool,
    unused: usize,
    phase: GzipPhase,
    header: GzipHeaderParser,
    decoder: Decompress,
    crc: Crc,
    size: u32,
    trailer: [u8; 8],
    trailer_len: usize,
    members: u32,
}

impl GzipDecoder {
    fn new() -> Self {
        Self {
            phase: GzipPhase::Header,
            trailing: false,
            unused: 0,
            header: GzipHeaderParser::new(),
            decoder: Decompress::new(false),
            crc: Crc::new(),
            size: 0,
            trailer: [0; 8],
            trailer_len: 0,
            members: 0,
        }
    }

    fn process(
        &mut self,
        input: &[u8],
        sink: &mut InflateOutput<'_>,
    ) -> std::result::Result<(), ZlibFailure> {
        let mut pos = 0;
        while pos < input.len() {
            match self.phase {
                GzipPhase::Header => {
                    if self.members > 0 && self.header.is_pristine() {
                        self.trailing = true;
                        if self.unused > 0 || input[pos] == 0 {
                            self.unused += input.len() - pos;
                            break;
                        }
                    }
                    if self.header.push(input[pos])? {
                        self.phase = GzipPhase::Body;
                        self.decoder.reset(false);
                        self.crc.reset();
                        self.size = 0;
                    }
                    pos += 1;
                }
                GzipPhase::Body => {
                    let capacity = sink.capacity();
                    let mut output = vec![0_u8; capacity];
                    let before_in = self.decoder.total_in();
                    let before_out = self.decoder.total_out();
                    let status = self
                        .decoder
                        .decompress(&input[pos..], &mut output, FlushDecompress::None)
                        .map_err(map_decompress_error)?;
                    let consumed = (self.decoder.total_in() - before_in) as usize;
                    let produced = (self.decoder.total_out() - before_out) as usize;
                    if produced > 0 {
                        self.crc.update(&output[..produced]);
                        self.size = self.size.wrapping_add(produced as u32);
                        sink.append(output, produced)?;
                    }
                    pos += consumed;
                    match status {
                        Status::StreamEnd => {
                            self.phase = GzipPhase::Trailer;
                            self.trailer_len = 0;
                        }
                        Status::Ok | Status::BufError => {
                            if consumed == 0 && produced == 0 {
                                if pos < input.len() {
                                    return Err(ZlibFailure::data(
                                        "decompression made no progress",
                                    ));
                                }
                                return Ok(());
                            }
                        }
                    }
                }
                GzipPhase::Trailer => {
                    let take = (8 - self.trailer_len).min(input.len() - pos);
                    self.trailer[self.trailer_len..self.trailer_len + take]
                        .copy_from_slice(&input[pos..pos + take]);
                    self.trailer_len += take;
                    pos += take;
                    if self.trailer_len == 8 {
                        let expected_crc =
                            u32::from_le_bytes(self.trailer[0..4].try_into().unwrap());
                        let expected_size =
                            u32::from_le_bytes(self.trailer[4..8].try_into().unwrap());
                        if expected_crc != self.crc.sum() {
                            return Err(ZlibFailure::data("incorrect data check"));
                        }
                        if expected_size != self.size {
                            return Err(ZlibFailure::data("incorrect length check"));
                        }
                        self.members += 1;
                        self.phase = GzipPhase::Header;
                        self.header.reset();
                    }
                }
            }
        }
        Ok(())
    }

    fn finish(&mut self) -> std::result::Result<(), ZlibFailure> {
        if self.phase != GzipPhase::Header || !self.header.is_pristine() || self.members == 0 {
            return Err(ZlibFailure::new(
                "Z_BUF_ERROR",
                -5,
                "unexpected end of file",
            ));
        }
        Ok(())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum GzipHeaderStep {
    Fixed,
    ExtraLength,
    Extra,
    Name,
    Comment,
    HeaderCrc,
    Done,
}

struct GzipHeaderParser {
    step: GzipHeaderStep,
    fixed: [u8; 10],
    fixed_len: usize,
    flags: u8,
    extra_len: [u8; 2],
    extra_len_len: usize,
    extra_left: usize,
    header_crc: [u8; 2],
    header_crc_len: u8,
    header_crc_left: u8,
    crc: Crc,
}

impl GzipHeaderParser {
    fn new() -> Self {
        Self {
            step: GzipHeaderStep::Fixed,
            fixed: [0; 10],
            fixed_len: 0,
            flags: 0,
            extra_len: [0; 2],
            extra_len_len: 0,
            extra_left: 0,
            header_crc: [0; 2],
            header_crc_len: 0,
            header_crc_left: 0,
            crc: Crc::new(),
        }
    }

    fn reset(&mut self) {
        *self = Self::new();
    }

    fn is_pristine(&self) -> bool {
        self.step == GzipHeaderStep::Fixed && self.fixed_len == 0
    }

    fn after_flags(&mut self) {
        if self.flags & 0x04 != 0 {
            self.step = GzipHeaderStep::ExtraLength;
        } else if self.flags & 0x08 != 0 {
            self.step = GzipHeaderStep::Name;
        } else if self.flags & 0x10 != 0 {
            self.step = GzipHeaderStep::Comment;
        } else if self.flags & 0x02 != 0 {
            self.begin_header_crc();
        } else {
            self.step = GzipHeaderStep::Done;
        }
    }

    fn after_name(&mut self) {
        if self.flags & 0x10 != 0 {
            self.step = GzipHeaderStep::Comment;
        } else if self.flags & 0x02 != 0 {
            self.begin_header_crc();
        } else {
            self.step = GzipHeaderStep::Done;
        }
    }

    fn after_comment(&mut self) {
        if self.flags & 0x02 != 0 {
            self.begin_header_crc();
        } else {
            self.step = GzipHeaderStep::Done;
        }
    }

    fn after_extra(&mut self) {
        if self.flags & 0x08 != 0 {
            self.step = GzipHeaderStep::Name;
        } else if self.flags & 0x10 != 0 {
            self.step = GzipHeaderStep::Comment;
        } else if self.flags & 0x02 != 0 {
            self.begin_header_crc();
        } else {
            self.step = GzipHeaderStep::Done;
        }
    }

    fn begin_header_crc(&mut self) {
        self.header_crc = [0; 2];
        self.header_crc_len = 0;
        self.header_crc_left = 2;
        self.step = GzipHeaderStep::HeaderCrc;
    }

    fn push(&mut self, byte: u8) -> std::result::Result<bool, ZlibFailure> {
        if !matches!(self.step, GzipHeaderStep::HeaderCrc | GzipHeaderStep::Done) {
            self.crc.update(&[byte]);
        }
        match self.step {
            GzipHeaderStep::Fixed => {
                self.fixed[self.fixed_len] = byte;
                self.fixed_len += 1;
                if self.fixed_len == 2 && (self.fixed[0] != 0x1f || self.fixed[1] != 0x8b) {
                    return Err(ZlibFailure::data("incorrect header check"));
                }
                if self.fixed_len == 3 && self.fixed[2] != 8 {
                    return Err(ZlibFailure::data("unknown compression method"));
                }
                if self.fixed_len == self.fixed.len() {
                    if self.fixed[0] != 0x1f
                        || self.fixed[1] != 0x8b
                        || self.fixed[2] != 8
                        || self.fixed[3] & 0xe0 != 0
                    {
                        return Err(ZlibFailure::data("incorrect header check"));
                    }
                    self.flags = self.fixed[3];
                    self.after_flags();
                }
            }
            GzipHeaderStep::ExtraLength => {
                self.extra_len[self.extra_len_len] = byte;
                self.extra_len_len += 1;
                if self.extra_len_len == 2 {
                    self.extra_left = u16::from_le_bytes(self.extra_len) as usize;
                    if self.extra_left == 0 {
                        self.after_extra();
                    } else {
                        self.step = GzipHeaderStep::Extra;
                    }
                }
            }
            GzipHeaderStep::Extra => {
                self.extra_left -= 1;
                if self.extra_left == 0 {
                    self.after_extra();
                }
            }
            GzipHeaderStep::Name => {
                if byte == 0 {
                    self.after_name();
                }
            }
            GzipHeaderStep::Comment => {
                if byte == 0 {
                    self.after_comment();
                }
            }
            GzipHeaderStep::HeaderCrc => {
                self.header_crc[self.header_crc_len as usize] = byte;
                self.header_crc_len += 1;
                self.header_crc_left -= 1;
                if self.header_crc_left == 0 {
                    let expected = u16::from_le_bytes(self.header_crc);
                    if expected != (self.crc.sum() & 0xffff) as u16 {
                        return Err(ZlibFailure::data("header crc mismatch"));
                    }
                    self.step = GzipHeaderStep::Done;
                }
            }
            GzipHeaderStep::Done => {}
        }
        Ok(self.step == GzipHeaderStep::Done)
    }
}
fn decompress_flush(flag: i32) -> std::result::Result<FlushDecompress, ZlibFailure> {
    match flag {
        0 => Ok(FlushDecompress::None),
        1..=5 => Ok(FlushDecompress::Sync),
        _ => Err(ZlibFailure::new(
            "ERR_INVALID_ARG_VALUE",
            0,
            format!("Unsupported zlib flush flag: {flag}"),
        )),
    }
}
