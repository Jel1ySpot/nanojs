use super::{Codec, Config, ZlibFailure};
use zlib_rs::{
    c_api::z_stream,
    deflate::{self, DeflateStream},
    DeflateConfig, DeflateFlush, ReturnCode, Strategy,
};

pub(super) struct FlateCompressState {
    stream: z_stream,
    finished: bool,
}
impl Drop for FlateCompressState {
    fn drop(&mut self) {
        let _ = deflate::end(self.inner());
    }
}
impl FlateCompressState {
    pub(super) fn new(codec: Codec, config: &Config) -> Result<Self, ZlibFailure> {
        let bits = config.window_bits.max(9);
        let options = DeflateConfig {
            level: config.level,
            window_bits: match codec {
                Codec::Gzip => bits + 16,
                Codec::Raw => -bits,
                _ => bits,
            },
            mem_level: config.mem_level,
            strategy: config.strategy,
            ..Default::default()
        };
        let mut stream = z_stream::default();
        if deflate::init(&mut stream, options) != ReturnCode::Ok {
            return Err(ZlibFailure::stream("Initialization failed"));
        }
        let mut state = Self {
            stream,
            finished: false,
        };
        if !config.dictionary.is_empty()
            && codec != Codec::Gzip
            && deflate::set_dictionary(state.inner(), &config.dictionary) != ReturnCode::Ok
        {
            return Err(ZlibFailure::stream("Bad dictionary"));
        }
        Ok(state)
    }
    fn inner(&mut self) -> &mut DeflateStream<'_> {
        // Only initialized z_stream values enter this type. Drop calls end exactly once.
        unsafe { DeflateStream::from_stream_mut(&mut self.stream) }
            .expect("initialized deflate stream")
    }
    fn clear(&mut self) {
        self.stream.next_in = std::ptr::null();
        self.stream.next_out = std::ptr::null_mut();
        self.stream.avail_in = 0;
        self.stream.avail_out = 0;
    }
    pub(super) fn params(&mut self, level: i32, strategy: Strategy) -> Result<(), ZlibFailure> {
        // JS queues a sync flush before the parameter change.
        self.stream.next_out = std::ptr::NonNull::dangling().as_ptr();
        let result = deflate::params(self.inner(), level, strategy);
        self.clear();
        if result != ReturnCode::Ok {
            return Err(ZlibFailure::stream("Failed to set compression parameters"));
        }
        Ok(())
    }
    pub(super) fn process(
        &mut self,
        mut input: &[u8],
        flag: i32,
        chunk_size: usize,
        chunks: &mut Vec<Vec<u8>>,
    ) -> Result<(), ZlibFailure> {
        if self.finished {
            return if input.is_empty() {
                Ok(())
            } else {
                Err(ZlibFailure::stream("write after end"))
            };
        }
        let flush =
            DeflateFlush::try_from(flag).map_err(|_| ZlibFailure::stream("Invalid flush mode"))?;
        loop {
            let mut output = vec![0u8; chunk_size];
            self.stream.next_in = input.as_ptr();
            self.stream.avail_in = input.len() as u32;
            self.stream.next_out = output.as_mut_ptr();
            self.stream.avail_out = chunk_size as u32;
            let status = deflate::deflate(self.inner(), flush);
            let consumed = input.len() - self.stream.avail_in as usize;
            let produced = chunk_size - self.stream.avail_out as usize;
            self.clear();
            if produced > 0 {
                output.truncate(produced);
                chunks.push(output);
            }
            input = &input[consumed..];
            match status {
                ReturnCode::StreamEnd => {
                    self.finished = true;
                    break;
                }
                ReturnCode::Ok | ReturnCode::BufError
                    if input.is_empty()
                        && produced < chunk_size
                        && flush != DeflateFlush::Finish =>
                {
                    break
                }
                ReturnCode::Ok | ReturnCode::BufError if consumed + produced > 0 => continue,
                _ => return Err(ZlibFailure::stream("compression made no progress")),
            }
        }
        Ok(())
    }
    pub(super) fn finish(
        &mut self,
        flag: i32,
        size: usize,
        chunks: &mut Vec<Vec<u8>>,
    ) -> Result<(), ZlibFailure> {
        self.process(&[], flag, size, chunks)
    }
}
