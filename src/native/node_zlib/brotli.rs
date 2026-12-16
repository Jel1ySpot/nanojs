use super::ZlibFailure;
use brotlic_sys as br;
use std::ptr;

fn initialization() -> ZlibFailure {
    ZlibFailure::new("ERR_ZLIB_INITIALIZATION_FAILED", 0, "Initialization failed")
}

// The prepared dictionary references its input. Drop both only after the encoder.
pub(super) struct BrotliCompressState {
    state: *mut br::BrotliEncoderState,
    prepared: *mut br::BrotliEncoderPreparedDictionary,
    dictionary: Vec<u8>,
}
impl Drop for BrotliCompressState {
    fn drop(&mut self) {
        unsafe {
            br::BrotliEncoderDestroyInstance(self.state);
            if !self.prepared.is_null() {
                br::BrotliEncoderDestroyPreparedDictionary(self.prepared);
            }
        }
    }
}
impl BrotliCompressState {
    pub(super) fn new(
        level: i32,
        lgwin: u32,
        params: &[(i32, i32)],
        dictionary: Vec<u8>,
    ) -> Result<Self, ZlibFailure> {
        let state = unsafe { br::BrotliEncoderCreateInstance(None, None, ptr::null_mut()) };
        if state.is_null() {
            return Err(initialization());
        }
        let mut encoder = Self {
            state,
            prepared: ptr::null_mut(),
            dictionary,
        };
        let base = [
            (br::BrotliEncoderParameter_BROTLI_PARAM_QUALITY, level),
            (br::BrotliEncoderParameter_BROTLI_PARAM_LGWIN, lgwin as i32),
        ];
        for &(id, value) in base.iter().chain(params) {
            if unsafe { br::BrotliEncoderSetParameter(state, id, value as u32) } == 0 {
                return Err(initialization());
            }
        }
        if !encoder.dictionary.is_empty() {
            encoder.prepared = unsafe {
                br::BrotliEncoderPrepareDictionary(
                    br::BrotliSharedDictionaryType_BROTLI_SHARED_DICTIONARY_RAW,
                    encoder.dictionary.len(),
                    encoder.dictionary.as_ptr(),
                    level,
                    None,
                    None,
                    ptr::null_mut(),
                )
            };
            if encoder.prepared.is_null()
                || unsafe { br::BrotliEncoderAttachPreparedDictionary(state, encoder.prepared) }
                    == 0
            {
                return Err(initialization());
            }
        }
        Ok(encoder)
    }
    pub(super) fn process(
        &mut self,
        input: &[u8],
        op: i32,
        size: usize,
        chunks: &mut Vec<Vec<u8>>,
    ) -> Result<(), ZlibFailure> {
        let mut available = input.len();
        let mut next = input.as_ptr();
        loop {
            let mut out = vec![0u8; size];
            let mut left = size;
            let mut dest = out.as_mut_ptr();
            // Both buffers remain live until this synchronous call returns.
            if unsafe {
                br::BrotliEncoderCompressStream(
                    self.state,
                    op,
                    &mut available,
                    &mut next,
                    &mut left,
                    &mut dest,
                    ptr::null_mut(),
                )
            } == 0
            {
                return Err(ZlibFailure::brotli("Compression failed"));
            }
            if left < size {
                out.truncate(size - left);
                chunks.push(out);
            }
            if available == 0 && unsafe { br::BrotliEncoderHasMoreOutput(self.state) } == 0 {
                return Ok(());
            }
        }
    }
    pub(super) fn finish(
        &mut self,
        size: usize,
        chunks: &mut Vec<Vec<u8>>,
    ) -> Result<(), ZlibFailure> {
        if unsafe { br::BrotliEncoderIsFinished(self.state) } != 0 {
            return Ok(());
        }
        self.process(
            &[],
            br::BrotliEncoderOperation_BROTLI_OPERATION_FINISH,
            size,
            chunks,
        )
    }
}

pub(super) struct BrotliDecompressState {
    state: *mut br::BrotliDecoderState,
    dictionary: Vec<u8>,
    pub(super) trailing: bool,
    pub(super) unused: usize,
    pub(super) pending: Option<(Vec<u8>, usize)>,
}
impl Drop for BrotliDecompressState {
    fn drop(&mut self) {
        unsafe {
            br::BrotliDecoderDestroyInstance(self.state);
        }
    }
}
impl BrotliDecompressState {
    pub(super) fn new(dictionary: Vec<u8>, params: &[(i32, i32)]) -> Result<Self, ZlibFailure> {
        let state = unsafe { br::BrotliDecoderCreateInstance(None, None, ptr::null_mut()) };
        if state.is_null() {
            return Err(initialization());
        }
        let decoder = Self {
            state,
            dictionary,
            trailing: false,
            unused: 0,
            pending: None,
        };
        for &(id, value) in params {
            if unsafe { br::BrotliDecoderSetParameter(state, id, value as u32) } == 0 {
                return Err(initialization());
            }
        }
        if !decoder.dictionary.is_empty()
            && unsafe {
                br::BrotliDecoderAttachDictionary(
                    state,
                    br::BrotliSharedDictionaryType_BROTLI_SHARED_DICTIONARY_RAW,
                    decoder.dictionary.len(),
                    decoder.dictionary.as_ptr(),
                )
            } == 0
        {
            return Err(initialization());
        }
        Ok(decoder)
    }
    pub(super) fn process(
        &mut self,
        input: &[u8],
        _flag: i32,
        size: usize,
        chunks: &mut Vec<Vec<u8>>,
    ) -> Result<(), ZlibFailure> {
        let pending = self.pending.take();
        let input = match &pending {
            Some((bytes, index)) => &bytes[*index..],
            None => input,
        };
        let mut out = vec![0u8; size];
        let mut left = size;
        let mut dest = out.as_mut_ptr();
        let mut available = input.len();
        let mut next = input.as_ptr();
        let result = unsafe {
            br::BrotliDecoderDecompressStream(
                self.state,
                &mut available,
                &mut next,
                &mut left,
                &mut dest,
                ptr::null_mut(),
            )
        };
        if left < size {
            out.truncate(size - left);
            chunks.push(out);
        }
        match result {
            br::BrotliDecoderResult_BROTLI_DECODER_RESULT_SUCCESS => {
                self.unused += available;
                self.trailing |= available != 0;
            }
            br::BrotliDecoderResult_BROTLI_DECODER_RESULT_NEEDS_MORE_INPUT => {}
            br::BrotliDecoderResult_BROTLI_DECODER_RESULT_NEEDS_MORE_OUTPUT => {
                let used = input.len() - available;
                self.pending = Some(match pending {
                    Some((bytes, index)) => (bytes, index + used),
                    None => (input[used..].to_vec(), 0),
                });
            }
            _ => {
                let errno = unsafe { br::BrotliDecoderGetErrorCode(self.state) };
                let code = match errno {
                    -1 => "ERR__ERROR_FORMAT_EXUBERANT_NIBBLE",
                    -3 => "ERR__ERROR_FORMAT_EXUBERANT_META_NIBBLE",
                    -4 => "ERR__ERROR_FORMAT_SIMPLE_HUFFMAN_ALPHABET",
                    -5 => "ERR__ERROR_FORMAT_SIMPLE_HUFFMAN_SAME",
                    -6 => "ERR__ERROR_FORMAT_CL_SPACE",
                    -7 => "ERR__ERROR_FORMAT_HUFFMAN_SPACE",
                    -8 => "ERR__ERROR_FORMAT_CONTEXT_MAP_REPEAT",
                    -9 => "ERR__ERROR_FORMAT_BLOCK_LENGTH_1",
                    -10 => "ERR__ERROR_FORMAT_BLOCK_LENGTH_2",
                    -11 => "ERR__ERROR_FORMAT_TRANSFORM",
                    -12 => "ERR__ERROR_FORMAT_DICTIONARY",
                    -13 => "ERR__ERROR_FORMAT_WINDOW_BITS",
                    -14 => "ERR__ERROR_FORMAT_PADDING_1",
                    -15 => "ERR__ERROR_FORMAT_PADDING_2",
                    -16 => "ERR__ERROR_FORMAT_DISTANCE",
                    -17 => "ERR__ERROR_FORMAT_BLOCK_SWITCH",
                    _ => "ERR__ERROR_FORMAT_RESERVED",
                };
                return Err(ZlibFailure::new(code, errno, "Decompression failed"));
            }
        }
        Ok(())
    }
    pub(super) fn finish(&mut self) -> Result<(), ZlibFailure> {
        if unsafe { br::BrotliDecoderIsFinished(self.state) } != 0 {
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
