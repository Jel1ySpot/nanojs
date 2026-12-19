//! Incremental engines shared by Node one-shot, stream, and Web codecs.
mod brotli;
mod deflate;
mod inflate;
mod zstd;
use self::{
    brotli::{BrotliCompressState, BrotliDecompressState},
    deflate::FlateCompressState,
    inflate::FlateDecompressState,
    zstd::{ZstdCompressState, ZstdDecompressState},
};
#[cfg(feature = "async-io")]
use crate::engine::event_loop::TaskDelivery;
use rquickjs::class::{Trace, Tracer};
#[cfg(feature = "async-io")]
use rquickjs::Value;
use rquickjs::{Array, Class, Ctx, Exception, JsLifetime, Object, Result, TypedArray};
use zlib_rs::Strategy;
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
fn parse_codec<'js>(ctx: &Ctx<'js>, value: &str) -> Result<Codec> {
    Codec::parse(value)
        .ok_or_else(|| Exception::throw_type(ctx, &format!("Unknown compression codec: {value}")))
}
struct Config {
    codec: Codec,
    operation: Operation,
    level: i32,
    lgwin: u32,
    chunk_size: usize,
    max_output: usize,
    params: Vec<(i32, i32)>,
    pledged: Option<u64>,
    strategy: Strategy,
    window_bits: i32,
    mem_level: i32,
    dictionary: Vec<u8>,
    #[cfg(feature = "async-io")]
    finish: i32,
    #[cfg(feature = "async-io")]
    strict: bool,
}
impl Config {
    fn read<'js>(
        ctx: &Ctx<'js>,
        codec: &str,
        operation: &str,
        options: Object<'js>,
    ) -> Result<Self> {
        let codec = parse_codec(ctx, codec)?;
        let operation = Operation::parse(operation)
            .ok_or_else(|| Exception::throw_type(ctx, "invalid codec operation"))?;
        let pledged: f64 = options.get("pledgedSrcSize")?;
        let strategy: i32 = options.get("strategy")?;
        let dictionary = options
            .get::<_, Option<TypedArray<u8>>>("dictionary")?
            .map(|data| super::copy_typed_bytes(&data))
            .unwrap_or_default();
        Ok(Self {
            codec,
            operation,
            level: options.get("level")?,
            lgwin: options.get("lgwin")?,
            chunk_size: options.get("chunkSize")?,
            max_output: options.get::<_, f64>("maxOutput")? as usize,
            params: param_pairs(options.get("params")?)?,
            pledged: (pledged >= 0.0).then_some(pledged as u64),
            strategy: Strategy::try_from(strategy)
                .map_err(|_| Exception::throw_range(ctx, "invalid strategy"))?,
            window_bits: options.get("windowBits")?,
            mem_level: options.get("memLevel")?,
            dictionary,
            #[cfg(feature = "async-io")]
            finish: options.get("finishFlush")?,
            #[cfg(feature = "async-io")]
            strict: options.get("rejectGarbageAfterEnd")?,
        })
    }
}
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
    fn new(mut config: Config) -> std::result::Result<Self, ZlibFailure> {
        let codec = config.codec;
        let operation = config.operation;
        let chunk_size = config.chunk_size;
        let engine = match (codec, operation) {
            (Codec::Brotli, Operation::Compress) => {
                Engine::BrotliCompress(BrotliCompressState::new(
                    config.level,
                    config.lgwin,
                    &config.params,
                    config.dictionary,
                )?)
            }
            (Codec::Brotli, Operation::Decompress) => Engine::BrotliDecompress(
                BrotliDecompressState::new(config.dictionary, &config.params)?,
            ),
            (Codec::Zstd, Operation::Compress) => Engine::ZstdCompress(ZstdCompressState::new(
                config.level,
                &config.params,
                config.pledged,
                &config.dictionary,
            )?),
            (Codec::Zstd, Operation::Decompress) => Engine::ZstdDecompress(
                ZstdDecompressState::new(&config.params, &config.dictionary)?,
            ),
            (_, Operation::Compress) => {
                Engine::FlateCompress(FlateCompressState::new(codec, &config)?)
            }
            (_, Operation::Decompress) => {
                Engine::FlateDecompress(FlateDecompressState::new(codec, &mut config)?)
            }
        };
        Ok(Self {
            engine,
            chunk_size,
            max_output: config.max_output,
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
                let mut sink = inflate::InflateOutput {
                    chunk_size,
                    limit: self.max_output,
                    remaining: self.max_output.saturating_sub(self.total_out),
                    chunks: &mut chunks,
                };
                engine.process(input, flag, &mut sink)?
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

    fn trailing(&self) -> bool {
        match &self.engine {
            Engine::FlateDecompress(d) => d.trailing,
            Engine::BrotliDecompress(d) => d.trailing,
            Engine::ZstdDecompress(d) => d.trailing,
            _ => false,
        }
    }
    fn pending(&self) -> bool {
        matches!(&self.engine,Engine::BrotliDecompress(d) if d.pending.is_some())
    }
    fn finish(&mut self, flag: i32) -> std::result::Result<Vec<Vec<u8>>, ZlibFailure> {
        if self.ended {
            return Ok(Vec::new());
        }
        let chunk_size = self.chunk_size;
        let mut chunks = Vec::new();
        match &mut self.engine {
            Engine::FlateCompress(engine) => engine.finish(flag, chunk_size, &mut chunks)?,
            Engine::FlateDecompress(engine) => {
                let mut sink = inflate::InflateOutput {
                    chunk_size,
                    limit: self.max_output,
                    remaining: self.max_output.saturating_sub(self.total_out),
                    chunks: &mut chunks,
                };
                if flag == 4 {
                    engine.finish(&mut sink)?
                } else {
                    engine.process(&[], flag, &mut sink)?
                }
            }
            Engine::BrotliCompress(engine) => {
                if flag == 2 {
                    engine.finish(chunk_size, &mut chunks)?
                } else {
                    engine.process(&[], flag, chunk_size, &mut chunks)?
                }
            }
            Engine::BrotliDecompress(engine) => {
                if flag == 2 {
                    engine.finish()?
                }
            }
            Engine::ZstdCompress(engine) => engine.finish(flag, chunk_size, &mut chunks)?,
            Engine::ZstdDecompress(engine) => {
                if flag == 2 {
                    engine.finish()?
                }
            }
        }
        self.ended = true;
        self.record(chunks)
    }

    fn bytes_written(&self) -> f64 {
        // Node exposes the number of bytes written to the engine, not the
        // number of bytes emitted. For decompression this is compressed input.
        let unused = match &self.engine {
            Engine::FlateDecompress(d) => d.unused,
            Engine::BrotliDecompress(d) => d.unused,
            _ => 0,
        };
        self.total_in.saturating_sub(unused as u64) as f64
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

    #[qjs(rename = "params")]
    fn params(&mut self, ctx: Ctx<'_>, level: i32, strategy: i32) -> Result<()> {
        let Some(StreamState {
            engine: Engine::FlateCompress(compressor),
            ..
        }) = &mut self.inner
        else {
            return Err(Exception::throw_type(&ctx, "not a deflate compressor"));
        };
        let strategy = Strategy::try_from(strategy)
            .map_err(|_| Exception::throw_range(&ctx, "invalid strategy"))?;
        compressor
            .params(level, strategy)
            .map_err(|error| throw_failure(&ctx, error))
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

    #[qjs(rename = "hasTrailingData")]
    fn has_trailing_data(&self) -> bool {
        self.inner.as_ref().is_some_and(StreamState::trailing)
    }

    #[qjs(rename = "hasPendingOutput")]
    fn has_pending_output(&self) -> bool {
        self.inner.as_ref().is_some_and(StreamState::pending)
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
    options: Object<'js>,
) -> Result<Class<'js, ZlibStream>> {
    let config = Config::read(&ctx, &codec, &operation, options)?;
    let state = StreamState::new(config).map_err(|error| throw_failure(&ctx, error))?;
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
#[cfg(feature = "async-io")]
fn process_all(mut config: Config, data: Vec<u8>) -> std::result::Result<Vec<u8>, ZlibFailure> {
    if config.codec == Codec::Zstd
        && config.operation == Operation::Compress
        && config.pledged.is_none()
    {
        config.pledged = Some(data.len() as u64);
    }
    let finish = config.finish;
    let strict = config.strict;
    let mut state = StreamState::new(config)?;
    let mut chunks = state.process(&data, 0)?;
    while state.pending() {
        chunks.extend(state.process(&[], 0)?);
    }
    chunks.extend(state.finish(finish)?);
    if strict && state.trailing() {
        return Err(ZlibFailure::new(
            "ERR_TRAILING_JUNK_AFTER_STREAM_END",
            0,
            "Trailing junk found after the end of the compressed stream",
        ));
    }
    if chunks.len() == 1 {
        return Ok(chunks.pop().unwrap());
    }
    let mut output = Vec::with_capacity(state.total_out);
    for chunk in chunks {
        output.extend_from_slice(&chunk);
    }
    Ok(output)
}
#[cfg(feature = "async-io")]
#[rquickjs::function]
fn process_async<'js>(
    ctx: Ctx<'js>,
    codec: String,
    operation: String,
    options: Object<'js>,
    data: TypedArray<'js, u8>,
) -> Result<rquickjs::Promise<'js>> {
    let config = Config::read(&ctx, &codec, &operation, options)?;
    let data = super::copy_typed_bytes(&data);
    let future = async move {
        match blocking::unblock(move || process_all(config, data)).await {
            Ok(output) => TaskDelivery::resolve(move |ctx| {
                Ok(TypedArray::new(ctx.clone(), output)?.into_value())
            }),
            Err(error) => TaskDelivery::reject(move |ctx| zlib_error_value(ctx, error)),
        }
    };
    super::promise::spawn_promise(&ctx, true, future)
}
pub(crate) fn bindings<'js>(ctx: &Ctx<'js>) -> Result<Object<'js>> {
    let zlib = Object::new(ctx.clone())?;
    zlib.set("streamCreate", js_stream_create)?;
    zlib.set("crc32", js_crc32)?;
    #[cfg(feature = "async-io")]
    zlib.set("processAsync", js_process_async)?;
    Ok(zlib)
}
