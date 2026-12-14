//! Native compression primitives for `node:zlib`.
//!
//! `flate2` implements gzip, zlib-wrapped deflate, and raw deflate; the
//! `brotli` crate implements the Brotli stream format. This module moves bytes:
//! argument validation, option names, `Buffer` conversion, callbacks, and the
//! stream facade live in `src/js/node/zlib.js`.
//!
//! One-shot sync/async calls are bounded by an explicit byte limit. The stream
//! classes keep live incremental engine state here, so `_transform` can emit
//! output before `_flush` and `flush()` can drain the engine at a byte
//! boundary. Gzip framing is generated and validated in this module; deflate
//! and raw streams are delegated to `flate2`.
//!
//! `reset()` and `params()` are intentionally not exposed: this module has no
//! true reset/strategy implementation on the pure-Rust flate2 backend, and a
//! partial implementation would silently change stream semantics.

use std::io::{self, Cursor, Read, Write};

use brotli::enc::encode::{
    BrotliEncoderDestroyInstance, BrotliEncoderOperation, BrotliEncoderParameter,
    BrotliEncoderStateStruct,
};
use brotli::enc::StandardAlloc;
use brotli::{BrotliDecompressStream, BrotliResult, BrotliState, HeapAlloc, HuffmanCode};
use flate2::{Compress, Compression, Crc, Decompress, FlushCompress, FlushDecompress, Status};
use rquickjs::class::{Trace, Tracer};
use rquickjs::{Array, Class, Ctx, Exception, JsLifetime, Object, Result, TypedArray};
use zstd::zstd_safe::zstd_sys::{ZSTD_EndDirective, ZSTD_strategy};
use zstd::zstd_safe::{self, CParameter, DParameter, InBuffer, OutBuffer};

#[cfg(feature = "async-io")]
use rquickjs::{Function, Value};

#[cfg(feature = "async-io")]
use crate::engine::event_loop::TaskDelivery;

/// Default decompression ceiling when the caller does not pass
/// `maxOutputLength`. Node defaults to `buffer.kMaxLength`; a smaller explicit
/// limit keeps a corrupt stream from exhausting memory in this engine.
const DEFAULT_MAX_OUTPUT: usize = 256 * 1024 * 1024;

/// Compression output is data-dependent (Brotli can expand incompressible
/// input), so it uses a separate hard ceiling.
const MAX_COMPRESS_OUTPUT: usize = 1024 * 1024 * 1024;

const READ_CHUNK: usize = 16 * 1024;
const CODEC_BUFFER: usize = 4096;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Codec {
    Gzip,
    Deflate,
    Raw,
    Brotli,
    Zstd,
}

impl Codec {
    fn parse(value: &str) -> Option<Self> {
        match value {
            "gzip" => Some(Self::Gzip),
            "deflate" => Some(Self::Deflate),
            "raw" => Some(Self::Raw),
            "brotli" => Some(Self::Brotli),
            "zstd" => Some(Self::Zstd),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Operation {
    Compress,
    Decompress,
}

impl Operation {
    fn parse(value: &str) -> Option<Self> {
        match value {
            "compress" => Some(Self::Compress),
            "decompress" => Some(Self::Decompress),
            _ => None,
        }
    }
}

struct ZlibFailure {
    code: &'static str,
    errno: i32,
    message: String,
}

impl ZlibFailure {
    fn new(code: &'static str, errno: i32, message: impl Into<String>) -> Self {
        Self {
            code,
            errno,
            message: message.into(),
        }
    }

    fn data(message: impl Into<String>) -> Self {
        Self::new("Z_DATA_ERROR", -3, message)
    }

    fn buffer_too_large(limit: usize) -> Self {
        Self::new(
            "ERR_BUFFER_TOO_LARGE",
            0,
            format!("Cannot create a Buffer larger than {limit} bytes"),
        )
    }

    fn brotli(message: impl Into<String>) -> Self {
        Self::new("ERR__ERROR_FORMAT_RESERVED", -2, message)
    }

    fn stream(message: impl Into<String>) -> Self {
        Self::new("Z_STREAM_ERROR", -2, message)
    }
}

fn throw_failure<'js>(ctx: &Ctx<'js>, failure: ZlibFailure) -> rquickjs::Error {
    match Exception::from_message(ctx.clone(), &failure.message) {
        Ok(exception) => {
            let _ = exception.as_object().set("code", failure.code);
            if failure.errno != 0 {
                let _ = exception.as_object().set("errno", failure.errno);
            }
            exception.throw()
        }
        Err(error) => error,
    }
}

/// Build an `Error` value for a promise rejection. `TaskDelivery::Reject`
/// passes this value to the JS reject callback; throwing would abort delivery.
#[cfg(feature = "async-io")]
fn zlib_error_value<'js>(ctx: &Ctx<'js>, failure: ZlibFailure) -> Result<Value<'js>> {
    let exception = Exception::from_message(ctx.clone(), &failure.message)?;
    let object = exception.into_object();
    object.set("code", failure.code)?;
    if failure.errno != 0 {
        object.set("errno", failure.errno)?;
    }
    Ok(object.into_value())
}

fn output_limit(value: f64, fallback: usize) -> usize {
    if !value.is_finite() || value < 0.0 {
        fallback
    } else {
        // A caller-supplied limit is honored exactly; the fallback only
        // applies when no limit was supplied.
        value as usize
    }
}

fn map_read_error(error: io::Error) -> ZlibFailure {
    match error.kind() {
        io::ErrorKind::UnexpectedEof => {
            ZlibFailure::new("Z_BUF_ERROR", -5, "unexpected end of file")
        }
        _ => ZlibFailure::data(error.to_string()),
    }
}

fn map_write_error(error: io::Error) -> ZlibFailure {
    ZlibFailure::new("Z_STREAM_ERROR", -2, error.to_string())
}

fn read_limited<R: Read>(mut reader: R, limit: usize) -> std::result::Result<Vec<u8>, ZlibFailure> {
    let mut output = Vec::new();
    output
        .try_reserve(limit.min(64 * 1024))
        .map_err(|_| ZlibFailure::new("Z_MEM_ERROR", -4, "out of memory"))?;
    let mut buffer = [0_u8; READ_CHUNK];
    loop {
        let read = match reader.read(&mut buffer) {
            Ok(read) => read,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(map_read_error(error)),
        };
        if read == 0 {
            return Ok(output);
        }
        if read > limit - output.len() {
            return Err(ZlibFailure::buffer_too_large(limit));
        }
        output.extend_from_slice(&buffer[..read]);
    }
}

fn flate_level(level: i32) -> u32 {
    if level < 0 {
        6
    } else {
        level as u32
    }
}

fn compress_bytes(
    codec: Codec,
    data: &[u8],
    level: i32,
    lgwin: u32,
    limit: usize,
    params: &[(i32, i32)],
    pledged_src_size: Option<u64>,
) -> std::result::Result<Vec<u8>, ZlibFailure> {
    match codec {
        Codec::Gzip => {
            let mut encoder = flate2::write::GzEncoder::new(
                Vec::new(),
                flate2::Compression::new(flate_level(level)),
            );
            encoder.write_all(data).map_err(map_write_error)?;
            let output = encoder.finish().map_err(map_write_error)?;
            if output.len() > limit {
                return Err(ZlibFailure::buffer_too_large(limit));
            }
            Ok(output)
        }
        Codec::Deflate => {
            let mut encoder = flate2::write::ZlibEncoder::new(
                Vec::new(),
                flate2::Compression::new(flate_level(level)),
            );
            encoder.write_all(data).map_err(map_write_error)?;
            let output = encoder.finish().map_err(map_write_error)?;
            if output.len() > limit {
                return Err(ZlibFailure::buffer_too_large(limit));
            }
            Ok(output)
        }
        Codec::Raw => {
            let mut encoder = flate2::write::DeflateEncoder::new(
                Vec::new(),
                flate2::Compression::new(flate_level(level)),
            );
            encoder.write_all(data).map_err(map_write_error)?;
            let output = encoder.finish().map_err(map_write_error)?;
            if output.len() > limit {
                return Err(ZlibFailure::buffer_too_large(limit));
            }
            Ok(output)
        }
        Codec::Brotli => {
            let quality = if level < 0 { 11 } else { level as u32 };
            let window = if lgwin == 0 { 22 } else { lgwin };
            let reader =
                brotli::CompressorReader::new(Cursor::new(data), CODEC_BUFFER, quality, window);
            read_limited(reader, limit)
        }
        Codec::Zstd => {
            let mut state = ZstdCompressState::new(level, params, pledged_src_size)?;
            let mut chunks = Vec::new();
            state.process(data, 0, CODEC_BUFFER, &mut chunks)?;
            state.finish(2, CODEC_BUFFER, &mut chunks)?;
            join_chunks(chunks, limit)
        }
    }
}

fn validate_gzip_header(data: &[u8]) -> std::result::Result<(), ZlibFailure> {
    if data.len() >= 2 && !(data[0] == 0x1f && data[1] == 0x8b) {
        return Err(ZlibFailure::data("incorrect header check"));
    }
    Ok(())
}

fn validate_zlib_header(data: &[u8]) -> std::result::Result<(), ZlibFailure> {
    if data.len() >= 2 {
        let cmf = data[0];
        let flg = data[1];
        if cmf & 0x0f != 8 || ((u16::from(cmf) << 8) | u16::from(flg)) % 31 != 0 {
            return Err(ZlibFailure::data("incorrect header check"));
        }
    }
    Ok(())
}

fn decompress_bytes(
    codec: Codec,
    data: &[u8],
    limit: usize,
    params: &[(i32, i32)],
) -> std::result::Result<Vec<u8>, ZlibFailure> {
    match codec {
        Codec::Gzip => {
            validate_gzip_header(data)?;
            // MultiGzDecoder matches Node's handling of concatenated members
            // and its rejection of trailing garbage.
            let reader = flate2::read::MultiGzDecoder::new(Cursor::new(data));
            read_limited(reader, limit)
        }
        Codec::Deflate => {
            validate_zlib_header(data)?;
            let reader = flate2::read::ZlibDecoder::new(Cursor::new(data));
            read_limited(reader, limit)
        }
        Codec::Raw => {
            let reader = flate2::read::DeflateDecoder::new(Cursor::new(data));
            read_limited(reader, limit)
        }
        Codec::Brotli => {
            let reader = brotli::Decompressor::new(Cursor::new(data), CODEC_BUFFER);
            read_limited(reader, limit).map_err(|failure| {
                if failure.code == "Z_DATA_ERROR" || failure.code == "Z_BUF_ERROR" {
                    ZlibFailure::brotli("Decompression failed")
                } else {
                    failure
                }
            })
        }
        Codec::Zstd => {
            let mut state = ZstdDecompressState::new(params)?;
            let mut chunks = Vec::new();
            state.process(data, 0, CODEC_BUFFER, &mut chunks)?;
            state.finish()?;
            join_chunks(chunks, limit)
        }
    }
}

fn join_chunks(chunks: Vec<Vec<u8>>, limit: usize) -> std::result::Result<Vec<u8>, ZlibFailure> {
    let total = chunks
        .iter()
        .try_fold(0_usize, |total, chunk| total.checked_add(chunk.len()))
        .ok_or_else(|| ZlibFailure::buffer_too_large(limit))?;
    if total > limit {
        return Err(ZlibFailure::buffer_too_large(limit));
    }
    let mut output = Vec::with_capacity(total);
    for chunk in chunks {
        output.extend_from_slice(&chunk);
    }
    Ok(output)
}

fn parse_codec<'js>(ctx: &Ctx<'js>, value: &str) -> Result<Codec> {
    Codec::parse(value)
        .ok_or_else(|| Exception::throw_type(ctx, &format!("Unknown compression codec: {value}")))
}

fn validate_level(ctx: &Ctx<'_>, codec: Codec, level: i32) -> Result<()> {
    let valid = match codec {
        Codec::Brotli => (-1..=11).contains(&level),
        Codec::Zstd => true,
        _ => (-1..=9).contains(&level),
    };
    if valid {
        Ok(())
    } else {
        Err(throw_failure(
            ctx,
            ZlibFailure::new(
                "ERR_OUT_OF_RANGE",
                0,
                format!("The value of \"level\" is out of range. Received {level}"),
            ),
        ))
    }
}

fn map_compress_error(error: flate2::CompressError) -> ZlibFailure {
    ZlibFailure::stream(error.to_string())
}

fn map_decompress_error(error: flate2::DecompressError) -> ZlibFailure {
    if error.needs_dictionary().is_some() {
        ZlibFailure::new("Z_NEED_DICT", 2, "Decompression failed: need dictionary")
    } else {
        ZlibFailure::data(error.to_string())
    }
}

// ---------------------------------------------------------------------------
// Incremental flate state
// ---------------------------------------------------------------------------

struct FlateCompressState {
    /// True when this compressor emits its own 10-byte gzip header/trailer.
    gzip: bool,
    level: i32,
    compressor: Compress,
    header_sent: bool,
    crc: Crc,
    input_size: u32,
    finished: bool,
}

impl FlateCompressState {
    fn new(codec: Codec, level: i32) -> Self {
        let gzip = codec == Codec::Gzip;
        let compressor = Compress::new(
            Compression::new(flate_level(level)),
            codec == Codec::Deflate,
        );
        Self {
            gzip,
            level,
            compressor,
            header_sent: !gzip,
            crc: Crc::new(),
            input_size: 0,
            finished: false,
        }
    }

    fn gzip_header(level: i32) -> [u8; 10] {
        // Node's zlib uses OS 3 (Unix) and an XFL hint for fast/max levels.
        let xfl = if level == 9 {
            2
        } else if level == 1 {
            4
        } else {
            0
        };
        [0x1f, 0x8b, 8, 0, 0, 0, 0, 0, xfl, 3]
    }

    fn send_header(&mut self, chunks: &mut Vec<Vec<u8>>) {
        if !self.header_sent {
            chunks.push(Self::gzip_header(self.level).to_vec());
            self.header_sent = true;
        }
    }

    fn process(
        &mut self,
        input: &[u8],
        flag: i32,
        chunk_size: usize,
        chunks: &mut Vec<Vec<u8>>,
    ) -> std::result::Result<(), ZlibFailure> {
        if self.finished {
            return Err(ZlibFailure::stream("write after end"));
        }
        self.send_header(chunks);
        if self.gzip {
            self.crc.update(input);
            self.input_size = self.input_size.wrapping_add(input.len() as u32);
        }
        let flush = compress_flush(flag)?;
        self.pump(input, flush, chunk_size, chunks)
    }

    fn pump(
        &mut self,
        input: &[u8],
        flush: FlushCompress,
        chunk_size: usize,
        chunks: &mut Vec<Vec<u8>>,
    ) -> std::result::Result<(), ZlibFailure> {
        let mut remaining = input;
        loop {
            let mut output = vec![0_u8; chunk_size];
            let before_in = self.compressor.total_in();
            let before_out = self.compressor.total_out();
            let status = self
                .compressor
                .compress(remaining, &mut output, flush)
                .map_err(map_compress_error)?;
            let consumed = (self.compressor.total_in() - before_in) as usize;
            let produced = (self.compressor.total_out() - before_out) as usize;
            if produced > 0 {
                chunks.push(output[..produced].to_vec());
            }
            remaining = &remaining[consumed..];
            match status {
                Status::StreamEnd => return Ok(()),
                Status::Ok | Status::BufError => {
                    if remaining.is_empty() {
                        // A non-None flush call emits a flush marker every
                        // time it is invoked. Stop once the last call did not
                        // fill the output buffer: all pending output has been
                        // drained, and another call would only add markers.
                        if flush == FlushCompress::None || produced < output.len() {
                            return Ok(());
                        }
                    } else if consumed == 0 && produced == 0 {
                        return Err(ZlibFailure::stream("compression made no progress"));
                    }
                }
            }
        }
    }

    fn finish(
        &mut self,
        chunk_size: usize,
        chunks: &mut Vec<Vec<u8>>,
    ) -> std::result::Result<(), ZlibFailure> {
        if self.finished {
            return Ok(());
        }
        self.send_header(chunks);
        loop {
            let mut output = vec![0_u8; chunk_size];
            let before_out = self.compressor.total_out();
            let status = self
                .compressor
                .compress(&[], &mut output, FlushCompress::Finish)
                .map_err(map_compress_error)?;
            let produced = (self.compressor.total_out() - before_out) as usize;
            if produced > 0 {
                chunks.push(output[..produced].to_vec());
            }
            if status == Status::StreamEnd {
                break;
            }
            if produced == 0 {
                return Err(ZlibFailure::new(
                    "Z_BUF_ERROR",
                    -5,
                    "compression did not finish",
                ));
            }
        }
        if self.gzip {
            let mut trailer = Vec::with_capacity(8);
            trailer.extend_from_slice(&self.crc.sum().to_le_bytes());
            trailer.extend_from_slice(&self.input_size.to_le_bytes());
            chunks.push(trailer);
        }
        self.finished = true;
        Ok(())
    }
}

struct FlateDecompressState {
    decoder: Decompress,
    gzip: Option<GzipDecoder>,
    ended: bool,
}

impl FlateDecompressState {
    fn new(codec: Codec) -> Self {
        let gzip = codec == Codec::Gzip;
        Self {
            decoder: Decompress::new(codec == Codec::Deflate),
            gzip: if gzip { Some(GzipDecoder::new()) } else { None },
            ended: false,
        }
    }

    fn process(
        &mut self,
        input: &[u8],
        flag: i32,
        chunk_size: usize,
        chunks: &mut Vec<Vec<u8>>,
    ) -> std::result::Result<(), ZlibFailure> {
        if self.ended {
            return Ok(());
        }
        if let Some(gzip) = self.gzip.as_mut() {
            // A member boundary is not necessarily end-of-stream: more
            // concatenated members may arrive in a later chunk. `finish` is
            // the only place that decides the gzip stream is complete.
            gzip.process(input, chunk_size, chunks)?;
            return Ok(());
        }
        let flush = decompress_flush(flag)?;
        self.pump(input, flush, chunk_size, chunks).map(|_| ())
    }

    fn pump(
        &mut self,
        input: &[u8],
        flush: FlushDecompress,
        chunk_size: usize,
        chunks: &mut Vec<Vec<u8>>,
    ) -> std::result::Result<Status, ZlibFailure> {
        let mut remaining = input;
        loop {
            let mut output = vec![0_u8; chunk_size];
            let before_in = self.decoder.total_in();
            let before_out = self.decoder.total_out();
            let status = self
                .decoder
                .decompress(remaining, &mut output, flush)
                .map_err(map_decompress_error)?;
            let consumed = (self.decoder.total_in() - before_in) as usize;
            let produced = (self.decoder.total_out() - before_out) as usize;
            if produced > 0 {
                chunks.push(output[..produced].to_vec());
            }
            remaining = &remaining[consumed..];
            if status == Status::StreamEnd {
                self.ended = true;
                return Ok(status);
            }
            if remaining.is_empty() {
                if flush == FlushDecompress::None || produced == 0 {
                    return Ok(status);
                }
            } else if consumed == 0 && produced == 0 {
                return Err(ZlibFailure::data("decompression made no progress"));
            }
        }
    }

    fn finish(
        &mut self,
        chunk_size: usize,
        chunks: &mut Vec<Vec<u8>>,
    ) -> std::result::Result<(), ZlibFailure> {
        if self.ended {
            return Ok(());
        }
        if let Some(gzip) = self.gzip.as_mut() {
            gzip.finish()?;
            self.ended = true;
            return Ok(());
        }
        self.pump(&[], FlushDecompress::Finish, chunk_size, chunks)?;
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
        chunk_size: usize,
        chunks: &mut Vec<Vec<u8>>,
    ) -> std::result::Result<(), ZlibFailure> {
        let mut pos = 0;
        while pos < input.len() {
            match self.phase {
                GzipPhase::Header => {
                    if self.header.push(input[pos])? {
                        self.phase = GzipPhase::Body;
                        self.decoder.reset(false);
                        self.crc.reset();
                        self.size = 0;
                    }
                    pos += 1;
                }
                GzipPhase::Body => {
                    let mut output = vec![0_u8; chunk_size];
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
                        chunks.push(output[..produced].to_vec());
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

// ---------------------------------------------------------------------------
// Incremental Brotli state
// ---------------------------------------------------------------------------

type BrotliDecoder = BrotliState<HeapAlloc<u8>, HeapAlloc<u32>, HeapAlloc<HuffmanCode>>;

/// `compress_stream` requires a callback that is generic over the input
/// lifetimes. A named function item satisfies that bound; an inferred closure
/// captures one concrete lifetime and fails to generalize.
fn ignore_metablock(
    _data: &mut brotli::enc::interface::PredictionModeContextMap<
        brotli::enc::InputReferenceMut<'_>,
    >,
    _commands: &mut [brotli::enc::StaticCommand],
    _input: brotli::enc::InputPair<'_>,
    _alloc: &mut StandardAlloc,
) {
}

struct BrotliCompressState {
    state: BrotliEncoderStateStruct<StandardAlloc>,
    total_out: Option<usize>,
    finished: bool,
}

impl Drop for BrotliCompressState {
    fn drop(&mut self) {
        BrotliEncoderDestroyInstance(&mut self.state);
    }
}

impl BrotliCompressState {
    fn new(level: i32, lgwin: u32) -> std::result::Result<Self, ZlibFailure> {
        let quality = if level < 0 { 11 } else { level as u32 };
        let window = if lgwin == 0 { 22 } else { lgwin };
        let mut state = BrotliEncoderStateStruct::new(StandardAlloc::default());
        if !state.set_parameter(BrotliEncoderParameter::BROTLI_PARAM_QUALITY, quality)
            || !state.set_parameter(BrotliEncoderParameter::BROTLI_PARAM_LGWIN, window)
        {
            return Err(ZlibFailure::stream("invalid Brotli parameters"));
        }
        Ok(Self {
            state,
            total_out: Some(0),
            finished: false,
        })
    }

    fn process(
        &mut self,
        input: &[u8],
        flag: i32,
        chunk_size: usize,
        chunks: &mut Vec<Vec<u8>>,
    ) -> std::result::Result<(), ZlibFailure> {
        if self.finished {
            return Err(ZlibFailure::stream("write after end"));
        }
        let op = brotli_operation(flag)?;
        self.run(op, input, chunk_size, chunks)
    }

    fn run(
        &mut self,
        op: BrotliEncoderOperation,
        input: &[u8],
        chunk_size: usize,
        chunks: &mut Vec<Vec<u8>>,
    ) -> std::result::Result<(), ZlibFailure> {
        let mut available_in = input.len();
        let mut input_offset = 0_usize;
        loop {
            let previous_in = available_in;
            let mut output = vec![0_u8; chunk_size];
            let mut available_out = output.len();
            let mut output_offset = 0_usize;
            let ok = self.state.compress_stream(
                op,
                &mut available_in,
                input,
                &mut input_offset,
                &mut available_out,
                &mut output,
                &mut output_offset,
                &mut self.total_out,
                &mut ignore_metablock,
            );
            if !ok {
                return Err(ZlibFailure::brotli("Compression failed"));
            }
            if output_offset > 0 {
                chunks.push(output[..output_offset].to_vec());
            }
            match op {
                BrotliEncoderOperation::BROTLI_OPERATION_PROCESS => {
                    if available_in == 0 && !self.state.has_more_output() {
                        return Ok(());
                    }
                }
                BrotliEncoderOperation::BROTLI_OPERATION_FLUSH => {
                    if !self.state.has_more_output() {
                        return Ok(());
                    }
                }
                BrotliEncoderOperation::BROTLI_OPERATION_FINISH => {
                    if self.state.is_finished() {
                        return Ok(());
                    }
                }
                _ => {
                    return Err(ZlibFailure::stream("unsupported Brotli operation"));
                }
            }
            if output_offset == 0 && available_in == previous_in {
                if available_in == 0 && !self.state.has_more_output() {
                    if op != BrotliEncoderOperation::BROTLI_OPERATION_FINISH
                        || self.state.is_finished()
                    {
                        return Ok(());
                    }
                    return Err(ZlibFailure::brotli("Compression did not finish"));
                }
                if available_in > 0 || !self.state.has_more_output() {
                    return Err(ZlibFailure::brotli("Compression made no progress"));
                }
            }
        }
    }

    fn finish(
        &mut self,
        chunk_size: usize,
        chunks: &mut Vec<Vec<u8>>,
    ) -> std::result::Result<(), ZlibFailure> {
        if self.finished {
            return Ok(());
        }
        self.run(
            BrotliEncoderOperation::BROTLI_OPERATION_FINISH,
            &[],
            chunk_size,
            chunks,
        )?;
        self.finished = true;
        Ok(())
    }
}

struct BrotliDecompressState {
    state: BrotliDecoder,
    ended: bool,
    // Retain the unread suffix while the JS readable is backpressured.
    pending: Option<(Vec<u8>, usize)>,
}

impl BrotliDecompressState {
    fn new() -> Self {
        Self {
            state: BrotliDecoder::new(
                HeapAlloc::default(),
                HeapAlloc::default(),
                HeapAlloc::default(),
            ),
            ended: false,
            pending: None,
        }
    }

    fn process(
        &mut self,
        input: &[u8],
        _flag: i32,
        chunk_size: usize,
        chunks: &mut Vec<Vec<u8>>,
    ) -> std::result::Result<(), ZlibFailure> {
        if self.ended {
            return Ok(());
        }
        let pending = self.pending.take();
        let (input, mut input_offset) = match &pending {
            Some((bytes, offset)) => (bytes.as_slice(), *offset),
            None => (input, 0),
        };
        let mut available_in = input.len() - input_offset;
        {
            let mut output = vec![0_u8; chunk_size];
            let mut available_out = output.len();
            let mut output_offset = 0_usize;
            let mut total_out = 0_usize;
            let result = BrotliDecompressStream(
                &mut available_in,
                &mut input_offset,
                input,
                &mut available_out,
                &mut output_offset,
                &mut output,
                &mut total_out,
                &mut self.state,
            );
            if output_offset > 0 {
                chunks.push(output[..output_offset].to_vec());
            }
            match result {
                BrotliResult::ResultSuccess => {
                    self.ended = true;
                    return Ok(());
                }
                BrotliResult::NeedsMoreOutput => {
                    if output_offset == 0 {
                        return Err(ZlibFailure::brotli("Decompression made no progress"));
                    }
                    self.pending = Some(match pending {
                        Some((bytes, _)) => (bytes, input_offset),
                        None => (input[input_offset..].to_vec(), 0),
                    });
                    Ok(())
                }
                BrotliResult::NeedsMoreInput => {
                    return Ok(());
                }
                BrotliResult::ResultFailure => {
                    return Err(ZlibFailure::brotli("Decompression failed"));
                }
            }
        }
    }

    fn finish(&mut self) -> std::result::Result<(), ZlibFailure> {
        if self.ended {
            Ok(())
        } else {
            Err(ZlibFailure::new(
                "Z_BUF_ERROR",
                -5,
                "unexpected end of file",
            ))
        }
    }
}

// ---------------------------------------------------------------------------
// Incremental Zstd state
// ---------------------------------------------------------------------------

fn zstd_error_name(code: zstd_safe::ErrorCode) -> &'static str {
    let numeric = unsafe { zstd::zstd_safe::zstd_sys::ZSTD_getErrorCode(code) };
    match numeric as u32 {
        0 => "ZSTD_error_no_error",
        1 => "ZSTD_error_GENERIC",
        10 => "ZSTD_error_prefix_unknown",
        12 => "ZSTD_error_version_unsupported",
        14 => "ZSTD_error_frameParameter_unsupported",
        16 => "ZSTD_error_frameParameter_windowTooLarge",
        20 => "ZSTD_error_corruption_detected",
        22 => "ZSTD_error_checksum_wrong",
        24 => "ZSTD_error_literals_headerWrong",
        30 => "ZSTD_error_dictionary_corrupted",
        32 => "ZSTD_error_dictionary_wrong",
        34 => "ZSTD_error_dictionaryCreation_failed",
        40 => "ZSTD_error_parameter_unsupported",
        41 => "ZSTD_error_parameter_combination_unsupported",
        42 => "ZSTD_error_parameter_outOfBound",
        44 => "ZSTD_error_tableLog_tooLarge",
        46 => "ZSTD_error_maxSymbolValue_tooLarge",
        48 => "ZSTD_error_maxSymbolValue_tooSmall",
        49 => "ZSTD_error_cannotProduce_uncompressedBlock",
        50 => "ZSTD_error_stabilityCondition_notRespected",
        60 => "ZSTD_error_stage_wrong",
        62 => "ZSTD_error_init_missing",
        64 => "ZSTD_error_memory_allocation",
        66 => "ZSTD_error_workSpace_tooSmall",
        70 => "ZSTD_error_dstSize_tooSmall",
        72 => "ZSTD_error_srcSize_wrong",
        74 => "ZSTD_error_dstBuffer_null",
        80 => "ZSTD_error_noForwardProgress_destFull",
        82 => "ZSTD_error_noForwardProgress_inputEmpty",
        100 => "ZSTD_error_frameIndex_tooLarge",
        102 => "ZSTD_error_seekableIO",
        104 => "ZSTD_error_dstBuffer_wrong",
        105 => "ZSTD_error_srcBuffer_wrong",
        106 => "ZSTD_error_sequenceProducer_failed",
        107 => "ZSTD_error_externalSequences_invalid",
        _ => "ZSTD_error_GENERIC",
    }
}

fn zstd_failure(code: zstd_safe::ErrorCode) -> ZlibFailure {
    let numeric = unsafe { zstd::zstd_safe::zstd_sys::ZSTD_getErrorCode(code) } as u32;
    ZlibFailure::new(
        zstd_error_name(code),
        numeric as i32,
        zstd_safe::get_error_name(code),
    )
}

fn zstd_invalid_param(id: i32) -> ZlibFailure {
    ZlibFailure::new(
        "ERR_ZSTD_INVALID_PARAM",
        0,
        format!("{id} is not a valid zstd parameter"),
    )
}

fn zstd_parameter_failed() -> ZlibFailure {
    ZlibFailure::new(
        "ERR_ZLIB_INITIALIZATION_FAILED",
        0,
        "Setting parameter failed",
    )
}

fn zstd_strategy(value: i32) -> Option<ZSTD_strategy> {
    Some(match value {
        1 => ZSTD_strategy::ZSTD_fast,
        2 => ZSTD_strategy::ZSTD_dfast,
        3 => ZSTD_strategy::ZSTD_greedy,
        4 => ZSTD_strategy::ZSTD_lazy,
        5 => ZSTD_strategy::ZSTD_lazy2,
        6 => ZSTD_strategy::ZSTD_btlazy2,
        7 => ZSTD_strategy::ZSTD_btopt,
        8 => ZSTD_strategy::ZSTD_btultra,
        9 => ZSTD_strategy::ZSTD_btultra2,
        _ => return None,
    })
}

fn zstd_c_parameter(id: i32, value: i32) -> Option<CParameter> {
    let unsigned = value.max(0) as u32;
    Some(match id {
        100 => CParameter::CompressionLevel(value),
        101 => CParameter::WindowLog(unsigned),
        102 => CParameter::HashLog(unsigned),
        103 => CParameter::ChainLog(unsigned),
        104 => CParameter::SearchLog(unsigned),
        105 => CParameter::MinMatch(unsigned),
        106 => CParameter::TargetLength(unsigned),
        107 => CParameter::Strategy(zstd_strategy(value)?),
        160 => CParameter::EnableLongDistanceMatching(value != 0),
        161 => CParameter::LdmHashLog(unsigned),
        162 => CParameter::LdmMinMatch(unsigned),
        163 => CParameter::LdmBucketSizeLog(unsigned),
        164 => CParameter::LdmHashRateLog(unsigned),
        200 => CParameter::ContentSizeFlag(value != 0),
        201 => CParameter::ChecksumFlag(value != 0),
        202 => CParameter::DictIdFlag(value != 0),
        400 => CParameter::NbWorkers(unsigned),
        401 => CParameter::JobSize(unsigned),
        402 => CParameter::OverlapSizeLog(unsigned),
        _ => return None,
    })
}

fn zstd_c_parameter_known(id: i32) -> bool {
    matches!(id, 100..=107 | 160..=164 | 200..=202 | 400..=402)
}

fn zstd_d_parameter(id: i32, value: i32) -> Option<DParameter> {
    Some(match id {
        100 => DParameter::WindowLogMax(value.max(0) as u32),
        _ => return None,
    })
}

fn zstd_d_parameter_known(id: i32) -> bool {
    id == 100
}

fn zstd_directive(flag: i32) -> std::result::Result<ZSTD_EndDirective, ZlibFailure> {
    match flag {
        0 => Ok(ZSTD_EndDirective::ZSTD_e_continue),
        1 => Ok(ZSTD_EndDirective::ZSTD_e_flush),
        2 => Ok(ZSTD_EndDirective::ZSTD_e_end),
        _ => Err(ZlibFailure::new(
            "ERR_OUT_OF_RANGE",
            0,
            format!("Unsupported zstd flush flag: {flag}"),
        )),
    }
}

struct ZstdCompressState {
    ctx: zstd_safe::CCtx<'static>,
    finished: bool,
}

impl ZstdCompressState {
    fn new(
        level: i32,
        params: &[(i32, i32)],
        pledged_src_size: Option<u64>,
    ) -> std::result::Result<Self, ZlibFailure> {
        let mut ctx = zstd_safe::CCtx::create();
        ctx.set_parameter(CParameter::CompressionLevel(level))
            .map_err(zstd_failure)?;
        ctx.set_pledged_src_size(pledged_src_size)
            .map_err(zstd_failure)?;
        for &(id, value) in params {
            let parameter = zstd_c_parameter(id, value).ok_or_else(|| {
                if zstd_c_parameter_known(id) {
                    zstd_parameter_failed()
                } else {
                    zstd_invalid_param(id)
                }
            })?;
            ctx.set_parameter(parameter).map_err(zstd_failure)?;
        }
        Ok(Self {
            ctx,
            finished: false,
        })
    }

    fn process(
        &mut self,
        input: &[u8],
        flag: i32,
        chunk_size: usize,
        chunks: &mut Vec<Vec<u8>>,
    ) -> std::result::Result<(), ZlibFailure> {
        if self.finished {
            return Err(ZlibFailure::stream("write after end"));
        }
        let directive = zstd_directive(flag)?;
        self.run(directive, input, chunk_size, chunks)
    }

    fn run(
        &mut self,
        directive: ZSTD_EndDirective,
        input: &[u8],
        chunk_size: usize,
        chunks: &mut Vec<Vec<u8>>,
    ) -> std::result::Result<(), ZlibFailure> {
        let mut input_buffer = InBuffer::around(input);
        let mut last_remaining = usize::MAX;
        loop {
            let before_in = input_buffer.pos();
            let mut output = vec![0_u8; chunk_size];
            let mut output_buffer = OutBuffer::around(&mut output);
            let remaining = self
                .ctx
                .compress_stream2(&mut output_buffer, &mut input_buffer, directive)
                .map_err(zstd_failure)?;
            let produced = output_buffer.pos();
            if produced > 0 {
                chunks.push(output[..produced].to_vec());
            }
            let consumed_all = input_buffer.pos() == input.len();
            match directive {
                ZSTD_EndDirective::ZSTD_e_continue => {
                    if consumed_all && produced < chunk_size {
                        return Ok(());
                    }
                }
                ZSTD_EndDirective::ZSTD_e_flush => {
                    if remaining == 0 && consumed_all {
                        return Ok(());
                    }
                }
                ZSTD_EndDirective::ZSTD_e_end => {
                    if remaining == 0 && consumed_all {
                        self.finished = true;
                        return Ok(());
                    }
                }
            }
            if produced == 0
                && input_buffer.pos() == before_in
                && (directive == ZSTD_EndDirective::ZSTD_e_continue || remaining >= last_remaining)
            {
                return Err(ZlibFailure::new(
                    "ZSTD_error_noForwardProgress_inputEmpty",
                    0,
                    "Zstd compression made no progress",
                ));
            }
            last_remaining = remaining;
        }
    }

    fn finish(
        &mut self,
        flag: i32,
        chunk_size: usize,
        chunks: &mut Vec<Vec<u8>>,
    ) -> std::result::Result<(), ZlibFailure> {
        if self.finished {
            return Ok(());
        }
        let directive = zstd_directive(flag)?;
        self.run(directive, &[], chunk_size, chunks)?;
        if directive == ZSTD_EndDirective::ZSTD_e_end {
            self.finished = true;
        }
        Ok(())
    }
}

struct ZstdDecompressState {
    ctx: zstd_safe::DCtx<'static>,
    at_boundary: bool,
    saw_frame: bool,
}

impl ZstdDecompressState {
    fn new(params: &[(i32, i32)]) -> std::result::Result<Self, ZlibFailure> {
        let mut ctx = zstd_safe::DCtx::create();
        for &(id, value) in params {
            let parameter = zstd_d_parameter(id, value).ok_or_else(|| {
                if zstd_d_parameter_known(id) {
                    zstd_parameter_failed()
                } else {
                    zstd_invalid_param(id)
                }
            })?;
            ctx.set_parameter(parameter).map_err(zstd_failure)?;
        }
        Ok(Self {
            ctx,
            at_boundary: false,
            saw_frame: false,
        })
    }

    fn process(
        &mut self,
        input: &[u8],
        _flag: i32,
        chunk_size: usize,
        chunks: &mut Vec<Vec<u8>>,
    ) -> std::result::Result<(), ZlibFailure> {
        if input.is_empty() {
            return Ok(());
        }
        let mut input_buffer = InBuffer::around(input);
        loop {
            let before_in = input_buffer.pos();
            let mut output = vec![0_u8; chunk_size];
            let mut output_buffer = OutBuffer::around(&mut output);
            let result = self
                .ctx
                .decompress_stream(&mut output_buffer, &mut input_buffer)
                .map_err(zstd_failure)?;
            let produced = output_buffer.pos();
            if produced > 0 {
                chunks.push(output[..produced].to_vec());
            }
            let consumed_all = input_buffer.pos() == input.len();
            if result == 0 {
                self.at_boundary = true;
                self.saw_frame = true;
                if consumed_all && produced < chunk_size {
                    return Ok(());
                }
            } else {
                self.at_boundary = false;
                if consumed_all && produced < chunk_size {
                    return Ok(());
                }
                if produced == 0 && input_buffer.pos() == before_in {
                    return Err(ZlibFailure::new(
                        "ZSTD_error_noForwardProgress_inputEmpty",
                        0,
                        "Zstd decompression made no progress",
                    ));
                }
            }
        }
    }

    fn finish(&mut self) -> std::result::Result<(), ZlibFailure> {
        if self.saw_frame && self.at_boundary {
            Ok(())
        } else {
            Err(ZlibFailure::new(
                "Z_BUF_ERROR",
                -5,
                "unexpected end of file",
            ))
        }
    }
}

fn compress_flush(flag: i32) -> std::result::Result<FlushCompress, ZlibFailure> {
    match flag {
        0 => Ok(FlushCompress::None),
        1 => Ok(FlushCompress::Partial),
        2 => Ok(FlushCompress::Sync),
        3 => Ok(FlushCompress::Full),
        _ => Err(ZlibFailure::new(
            "ERR_INVALID_ARG_VALUE",
            0,
            format!("Unsupported zlib flush flag: {flag}"),
        )),
    }
}

fn decompress_flush(flag: i32) -> std::result::Result<FlushDecompress, ZlibFailure> {
    match flag {
        0 => Ok(FlushDecompress::None),
        1..=3 => Ok(FlushDecompress::Sync),
        _ => Err(ZlibFailure::new(
            "ERR_INVALID_ARG_VALUE",
            0,
            format!("Unsupported zlib flush flag: {flag}"),
        )),
    }
}

fn brotli_operation(flag: i32) -> std::result::Result<BrotliEncoderOperation, ZlibFailure> {
    match flag {
        0 => Ok(BrotliEncoderOperation::BROTLI_OPERATION_PROCESS),
        1..=3 => Ok(BrotliEncoderOperation::BROTLI_OPERATION_FLUSH),
        _ => Err(ZlibFailure::new(
            "ERR_INVALID_ARG_VALUE",
            0,
            format!("Unsupported Brotli flush flag: {flag}"),
        )),
    }
}

// ---------------------------------------------------------------------------
// Stream state and JS class
// ---------------------------------------------------------------------------

enum Engine {
    FlateCompress(FlateCompressState),
    FlateDecompress(FlateDecompressState),
    BrotliCompress(BrotliCompressState),
    BrotliDecompress(BrotliDecompressState),
    ZstdCompress(ZstdCompressState),
    ZstdDecompress(ZstdDecompressState),
}

struct StreamState {
    engine: Engine,
    chunk_size: usize,
    max_output: usize,
    total_in: u64,
    total_out: usize,
    ended: bool,
}

impl StreamState {
    fn new(
        codec: Codec,
        operation: Operation,
        level: i32,
        lgwin: u32,
        chunk_size: usize,
        max_output: f64,
        params: &[(i32, i32)],
        pledged_src_size: Option<u64>,
    ) -> std::result::Result<Self, ZlibFailure> {
        let valid_level = match codec {
            Codec::Brotli => (-1..=11).contains(&level),
            Codec::Zstd => true,
            _ => (-1..=9).contains(&level),
        };
        if !valid_level {
            return Err(ZlibFailure::new(
                "ERR_OUT_OF_RANGE",
                0,
                format!("The value of \"level\" is out of range. Received {level}"),
            ));
        }
        if codec == Codec::Brotli && lgwin != 0 && !(10..=24).contains(&lgwin) {
            return Err(ZlibFailure::new(
                "ERR_OUT_OF_RANGE",
                0,
                format!("The value of \"lgwin\" is out of range. Received {lgwin}"),
            ));
        }
        let chunk_size = chunk_size.max(64);
        let fallback = match operation {
            Operation::Compress => MAX_COMPRESS_OUTPUT,
            Operation::Decompress => DEFAULT_MAX_OUTPUT,
        };
        let engine = match (codec, operation) {
            (Codec::Brotli, Operation::Compress) => {
                Engine::BrotliCompress(BrotliCompressState::new(level, lgwin)?)
            }
            (Codec::Brotli, Operation::Decompress) => {
                Engine::BrotliDecompress(BrotliDecompressState::new())
            }
            (Codec::Zstd, Operation::Compress) => {
                Engine::ZstdCompress(ZstdCompressState::new(level, params, pledged_src_size)?)
            }
            (Codec::Zstd, Operation::Decompress) => {
                Engine::ZstdDecompress(ZstdDecompressState::new(params)?)
            }
            (_, Operation::Compress) => {
                Engine::FlateCompress(FlateCompressState::new(codec, level))
            }
            (_, Operation::Decompress) => Engine::FlateDecompress(FlateDecompressState::new(codec)),
        };
        Ok(Self {
            engine,
            chunk_size,
            max_output: output_limit(max_output, fallback),
            total_in: 0,
            total_out: 0,
            ended: false,
        })
    }

    fn record(&mut self, chunks: Vec<Vec<u8>>) -> std::result::Result<Vec<Vec<u8>>, ZlibFailure> {
        let added = chunks
            .iter()
            .try_fold(0_usize, |total, chunk| total.checked_add(chunk.len()))
            .ok_or_else(|| ZlibFailure::buffer_too_large(self.max_output))?;
        if added > self.max_output.saturating_sub(self.total_out) {
            return Err(ZlibFailure::buffer_too_large(self.max_output));
        }
        self.total_out += added;
        Ok(chunks)
    }

    fn process(
        &mut self,
        input: &[u8],
        flag: i32,
    ) -> std::result::Result<Vec<Vec<u8>>, ZlibFailure> {
        if self.ended {
            return Err(ZlibFailure::stream("write after end"));
        }
        self.total_in = self.total_in.wrapping_add(input.len() as u64);
        let chunk_size = self.chunk_size;
        let mut chunks = Vec::new();
        match &mut self.engine {
            Engine::FlateCompress(engine) => {
                engine.process(input, flag, chunk_size, &mut chunks)?
            }
            Engine::FlateDecompress(engine) => {
                engine.process(input, flag, chunk_size, &mut chunks)?
            }
            Engine::BrotliCompress(engine) => {
                engine.process(input, flag, chunk_size, &mut chunks)?
            }
            Engine::BrotliDecompress(engine) => {
                engine.process(input, flag, chunk_size, &mut chunks)?
            }
            Engine::ZstdCompress(engine) => engine.process(input, flag, chunk_size, &mut chunks)?,
            Engine::ZstdDecompress(engine) => {
                engine.process(input, flag, chunk_size, &mut chunks)?
            }
        }
        self.record(chunks)
    }

    fn flush(&mut self, flag: i32) -> std::result::Result<Vec<Vec<u8>>, ZlibFailure> {
        if self.ended {
            return Err(ZlibFailure::stream("write after end"));
        }
        let chunk_size = self.chunk_size;
        let mut chunks = Vec::new();
        match &mut self.engine {
            Engine::FlateCompress(engine) => engine.process(&[], flag, chunk_size, &mut chunks)?,
            Engine::FlateDecompress(engine) => {
                engine.process(&[], flag, chunk_size, &mut chunks)?
            }
            Engine::BrotliCompress(engine) => engine.process(&[], flag, chunk_size, &mut chunks)?,
            Engine::BrotliDecompress(engine) => {
                engine.process(&[], flag, chunk_size, &mut chunks)?
            }
            Engine::ZstdCompress(engine) => engine.process(&[], flag, chunk_size, &mut chunks)?,
            Engine::ZstdDecompress(engine) => engine.process(&[], flag, chunk_size, &mut chunks)?,
        }
        self.record(chunks)
    }

    fn finish(&mut self, flag: i32) -> std::result::Result<Vec<Vec<u8>>, ZlibFailure> {
        if self.ended {
            return Ok(Vec::new());
        }
        let chunk_size = self.chunk_size;
        let mut chunks = Vec::new();
        match &mut self.engine {
            Engine::FlateCompress(engine) => engine.finish(chunk_size, &mut chunks)?,
            Engine::FlateDecompress(engine) => engine.finish(chunk_size, &mut chunks)?,
            Engine::BrotliCompress(engine) => engine.finish(chunk_size, &mut chunks)?,
            Engine::BrotliDecompress(engine) => engine.finish()?,
            Engine::ZstdCompress(engine) => engine.finish(flag, chunk_size, &mut chunks)?,
            Engine::ZstdDecompress(engine) => engine.finish()?,
        }
        self.ended = true;
        self.record(chunks)
    }

    fn bytes_written(&self) -> f64 {
        // Node exposes the number of bytes written to the engine, not the
        // number of bytes emitted. For decompression this is compressed input.
        self.total_in as f64
    }
}

#[rquickjs::class]
struct ZlibStream {
    inner: Option<StreamState>,
}

impl<'js> Trace<'js> for ZlibStream {
    fn trace<'a>(&self, _tracer: Tracer<'a, 'js>) {}
}

// The struct contains no JavaScript values, so it is safe for any `'js`.
unsafe impl<'js> JsLifetime<'js> for ZlibStream {
    type Changed<'to> = ZlibStream;
}

fn chunks_array<'js>(ctx: &Ctx<'js>, chunks: Vec<Vec<u8>>) -> Result<Array<'js>> {
    let array = Array::new(ctx.clone())?;
    for (index, chunk) in chunks.into_iter().enumerate() {
        array.set(index, TypedArray::new(ctx.clone(), chunk)?)?;
    }
    Ok(array)
}

#[rquickjs::methods]
impl ZlibStream {
    #[qjs(rename = "process")]
    fn process<'js>(
        &mut self,
        ctx: Ctx<'js>,
        input: TypedArray<'js, u8>,
        flag: i32,
    ) -> Result<Array<'js>> {
        let bytes = super::copy_typed_bytes(&input);
        let inner = self
            .inner
            .as_mut()
            .ok_or_else(|| throw_failure(&ctx, ZlibFailure::stream("stream is closed")))?;
        let chunks = inner
            .process(&bytes, flag)
            .map_err(|failure| throw_failure(&ctx, failure))?;
        chunks_array(&ctx, chunks)
    }

    #[qjs(rename = "flush")]
    fn flush<'js>(&mut self, ctx: Ctx<'js>, flag: i32) -> Result<Array<'js>> {
        let inner = self
            .inner
            .as_mut()
            .ok_or_else(|| throw_failure(&ctx, ZlibFailure::stream("stream is closed")))?;
        let chunks = inner
            .flush(flag)
            .map_err(|failure| throw_failure(&ctx, failure))?;
        chunks_array(&ctx, chunks)
    }

    #[qjs(rename = "finish")]
    fn finish<'js>(&mut self, ctx: Ctx<'js>, flag: i32) -> Result<Array<'js>> {
        let inner = self
            .inner
            .as_mut()
            .ok_or_else(|| throw_failure(&ctx, ZlibFailure::stream("stream is closed")))?;
        let chunks = inner
            .finish(flag)
            .map_err(|failure| throw_failure(&ctx, failure))?;
        chunks_array(&ctx, chunks)
    }

    #[qjs(rename = "hasPendingOutput")]
    fn has_pending_output(&self) -> bool {
        matches!(self.inner.as_ref().map(|s| &s.engine),Some(Engine::BrotliDecompress(d)) if d.pending.is_some())
    }

    #[qjs(rename = "bytesWritten")]
    fn bytes_written(&self) -> f64 {
        self.inner
            .as_ref()
            .map(StreamState::bytes_written)
            .unwrap_or(0.0)
    }

    #[qjs(rename = "ended")]
    fn ended(&self) -> bool {
        self.inner.as_ref().map(|inner| inner.ended).unwrap_or(true)
    }

    #[qjs(rename = "close")]
    fn close(&mut self) {
        self.inner = None;
    }
}

#[rquickjs::function]
fn stream_create<'js>(
    ctx: Ctx<'js>,
    codec: String,
    operation: String,
    level: i32,
    lgwin: u32,
    chunk_size: u32,
    max_output: f64,
    params: Array<'js>,
    pledged_src_size: f64,
) -> Result<Class<'js, ZlibStream>> {
    let codec = parse_codec(&ctx, &codec)?;
    let operation = Operation::parse(&operation).ok_or_else(|| {
        Exception::throw_type(&ctx, &format!("Unknown stream operation: {operation}"))
    })?;
    let params = param_pairs(params)?;
    let pledged = if pledged_src_size.is_finite() && pledged_src_size >= 0.0 {
        Some(pledged_src_size as u64)
    } else {
        None
    };
    let state = StreamState::new(
        codec,
        operation,
        level,
        lgwin,
        chunk_size as usize,
        max_output,
        &params,
        pledged,
    )
    .map_err(|failure| throw_failure(&ctx, failure))?;
    Class::instance(ctx, ZlibStream { inner: Some(state) })
}

fn param_pairs<'js>(params: Array<'js>) -> Result<Vec<(i32, i32)>> {
    let length = params.len();
    let mut pairs = Vec::with_capacity(length / 2);
    let mut index = 0;
    while index + 1 < length {
        let id: i32 = params.get(index)?;
        let value: i32 = params.get(index + 1)?;
        pairs.push((id, value));
        index += 2;
    }
    Ok(pairs)
}

// ---------------------------------------------------------------------------
// CRC-32
// ---------------------------------------------------------------------------

const fn crc32_table() -> [u32; 256] {
    let mut table = [0_u32; 256];
    let mut index = 0;
    while index < 256 {
        let mut crc = index as u32;
        let mut bit = 0;
        while bit < 8 {
            crc = if crc & 1 != 0 {
                0xedb8_8320 ^ (crc >> 1)
            } else {
                crc >> 1
            };
            bit += 1;
        }
        table[index] = crc;
        index += 1;
    }
    table
}

static CRC32_TABLE: [u32; 256] = crc32_table();

fn crc32_bytes(initial: u32, data: &[u8]) -> u32 {
    let mut crc = !initial;
    for &byte in data {
        crc = CRC32_TABLE[((crc ^ u32::from(byte)) & 0xff) as usize] ^ (crc >> 8);
    }
    !crc
}

#[rquickjs::function]
fn crc32<'js>(_ctx: Ctx<'js>, data: TypedArray<'js, u8>, initial: f64) -> Result<f64> {
    let bytes = super::copy_typed_bytes(&data);
    let initial = if initial.is_finite() {
        initial as u32
    } else {
        0
    };
    Ok(f64::from(crc32_bytes(initial, &bytes)))
}

// ---------------------------------------------------------------------------
// One-shot functions
// ---------------------------------------------------------------------------

#[rquickjs::function]
fn compress_sync<'js>(
    ctx: Ctx<'js>,
    codec: String,
    data: TypedArray<'js, u8>,
    level: i32,
    lgwin: u32,
    max_output: f64,
    params: Array<'js>,
    pledged_src_size: f64,
) -> Result<TypedArray<'js, u8>> {
    let codec = parse_codec(&ctx, &codec)?;
    validate_level(&ctx, codec, level)?;
    let bytes = super::copy_typed_bytes(&data);
    let params = param_pairs(params)?;
    let pledged = if pledged_src_size.is_finite() && pledged_src_size >= 0.0 {
        Some(pledged_src_size as u64)
    } else {
        None
    };
    let limit = output_limit(max_output, MAX_COMPRESS_OUTPUT);
    let output = compress_bytes(codec, &bytes, level, lgwin, limit, &params, pledged)
        .map_err(|failure| throw_failure(&ctx, failure))?;
    TypedArray::new(ctx, output)
}

#[rquickjs::function]
fn decompress_sync<'js>(
    ctx: Ctx<'js>,
    codec: String,
    data: TypedArray<'js, u8>,
    max_output: f64,
    params: Array<'js>,
) -> Result<TypedArray<'js, u8>> {
    let codec = parse_codec(&ctx, &codec)?;
    let bytes = super::copy_typed_bytes(&data);
    let params = param_pairs(params)?;
    let limit = output_limit(max_output, DEFAULT_MAX_OUTPUT);
    let output = decompress_bytes(codec, &bytes, limit, &params)
        .map_err(|failure| throw_failure(&ctx, failure))?;
    TypedArray::new(ctx, output)
}

#[rquickjs::function]
fn supported_codecs<'js>(ctx: Ctx<'js>) -> Result<Array<'js>> {
    let output = Array::new(ctx)?;
    for (index, name) in ["gzip", "deflate", "raw", "brotli", "zstd"]
        .into_iter()
        .enumerate()
    {
        output.set(index, name)?;
    }
    Ok(output)
}

#[cfg(feature = "async-io")]
#[rquickjs::function]
fn compress_async<'js>(
    ctx: Ctx<'js>,
    codec: String,
    data: TypedArray<'js, u8>,
    level: i32,
    lgwin: u32,
    max_output: f64,
    params: Array<'js>,
    pledged_src_size: f64,
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
    let parsed = parse_codec(&ctx, &codec)?;
    validate_level(&ctx, parsed, level)?;
    let shared = super::shared(&ctx)?;
    let bytes = super::copy_typed_bytes(&data);
    let params = param_pairs(params)?;
    let pledged = if pledged_src_size.is_finite() && pledged_src_size >= 0.0 {
        Some(pledged_src_size as u64)
    } else {
        None
    };
    let limit = output_limit(max_output, MAX_COMPRESS_OUTPUT);
    let future = async move {
        match blocking::unblock(move || {
            compress_bytes(parsed, &bytes, level, lgwin, limit, &params, pledged)
        })
        .await
        {
            Ok(output) => TaskDelivery::resolve(move |ctx| {
                Ok(TypedArray::new(ctx.clone(), output)?.into_value())
            }),
            Err(failure) => TaskDelivery::reject(move |ctx| zlib_error_value(ctx, failure)),
        }
    };
    shared
        .event_loop
        .borrow_mut()
        .spawn_task(&ctx, resolve, reject, future)?;
    Ok(())
}

#[cfg(feature = "async-io")]
#[rquickjs::function]
fn decompress_async<'js>(
    ctx: Ctx<'js>,
    codec: String,
    data: TypedArray<'js, u8>,
    max_output: f64,
    params: Array<'js>,
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
    let parsed = parse_codec(&ctx, &codec)?;
    let shared = super::shared(&ctx)?;
    let bytes = super::copy_typed_bytes(&data);
    let params = param_pairs(params)?;
    let limit = output_limit(max_output, DEFAULT_MAX_OUTPUT);
    let future = async move {
        match blocking::unblock(move || decompress_bytes(parsed, &bytes, limit, &params)).await {
            Ok(output) => TaskDelivery::resolve(move |ctx| {
                Ok(TypedArray::new(ctx.clone(), output)?.into_value())
            }),
            Err(failure) => TaskDelivery::reject(move |ctx| zlib_error_value(ctx, failure)),
        }
    };
    shared
        .event_loop
        .borrow_mut()
        .spawn_task(&ctx, resolve, reject, future)?;
    Ok(())
}

/// Install the private `njs.zlib` namespace used by the JavaScript facade.
pub fn install<'js>(ctx: &Ctx<'js>, njs: &Object<'js>) -> Result<()> {
    let zlib = Object::new(ctx.clone())?;
    zlib.set("compressSync", js_compress_sync)?;
    zlib.set("decompressSync", js_decompress_sync)?;
    zlib.set("supportedCodecs", js_supported_codecs)?;
    zlib.set("streamCreate", js_stream_create)?;
    zlib.set("crc32", js_crc32)?;
    #[cfg(feature = "async-io")]
    {
        zlib.set("compressAsync", js_compress_async)?;
        zlib.set("decompressAsync", js_decompress_async)?;
    }
    njs.set("zlib", zlib)?;
    Ok(())
}
