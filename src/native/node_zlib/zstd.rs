use super::ZlibFailure;
use ::zstd::zstd_safe::zstd_sys::{ZSTD_EndDirective, ZSTD_strategy};
use ::zstd::zstd_safe::{self, CParameter, DParameter, InBuffer, OutBuffer};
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

pub(super) struct ZstdCompressState {
    ctx: zstd_safe::CCtx<'static>,
    finished: bool,
}

impl ZstdCompressState {
    pub(super) fn new(
        level: i32,
        params: &[(i32, i32)],
        pledged_src_size: Option<u64>,
        dictionary: &[u8],
    ) -> std::result::Result<Self, ZlibFailure> {
        let mut ctx = zstd_safe::CCtx::create();
        ctx.set_parameter(CParameter::CompressionLevel(level))
            .map_err(zstd_failure)?;
        if !dictionary.is_empty() {
            ctx.load_dictionary(dictionary).map_err(zstd_failure)?;
        }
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
            ctx.set_parameter(parameter)
                .map_err(|_| zstd_parameter_failed())?;
        }
        Ok(Self {
            ctx,
            finished: false,
        })
    }

    pub(super) fn process(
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

    pub(super) fn finish(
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

pub(super) struct ZstdDecompressState {
    ctx: zstd_safe::DCtx<'static>,
    at_boundary: bool,
    saw_frame: bool,
    prefix: [u8; 4],
    prefix_len: usize,
    pub(super) trailing: bool,
}

impl ZstdDecompressState {
    pub(super) fn new(
        params: &[(i32, i32)],
        dictionary: &[u8],
    ) -> std::result::Result<Self, ZlibFailure> {
        let mut ctx = zstd_safe::DCtx::create();
        if !dictionary.is_empty() {
            ctx.load_dictionary(dictionary).map_err(zstd_failure)?;
        }
        for &(id, value) in params {
            let parameter = zstd_d_parameter(id, value).ok_or_else(|| {
                if zstd_d_parameter_known(id) {
                    zstd_parameter_failed()
                } else {
                    zstd_invalid_param(id)
                }
            })?;
            ctx.set_parameter(parameter)
                .map_err(|_| zstd_parameter_failed())?;
        }
        Ok(Self {
            ctx,
            at_boundary: false,
            saw_frame: false,
            prefix: [0; 4],
            prefix_len: 0,
            trailing: false,
        })
    }

    pub(super) fn process(
        &mut self,
        input: &[u8],
        _flag: i32,
        chunk_size: usize,
        chunks: &mut Vec<Vec<u8>>,
    ) -> std::result::Result<(), ZlibFailure> {
        use zstd_safe::zstd_sys::{
            ZSTD_MAGICNUMBER, ZSTD_MAGIC_SKIPPABLE_MASK, ZSTD_MAGIC_SKIPPABLE_START,
        };
        if input.is_empty() || self.trailing {
            return Ok(());
        }
        let mut input_buffer = InBuffer::around(input);
        loop {
            // Only start a subsequent frame after a complete magic number.
            if self.at_boundary {
                let rest = &input[input_buffer.pos()..];
                let take = (self.prefix.len() - self.prefix_len).min(rest.len());
                self.prefix[self.prefix_len..self.prefix_len + take].copy_from_slice(&rest[..take]);
                self.prefix_len += take;
                if self.prefix_len < self.prefix.len() {
                    return Ok(());
                }
                let magic = u32::from_le_bytes(self.prefix);
                if magic != ZSTD_MAGICNUMBER
                    && magic & ZSTD_MAGIC_SKIPPABLE_MASK != ZSTD_MAGIC_SKIPPABLE_START
                {
                    self.trailing = true;
                    return Ok(());
                }
                self.prefix_len = 0;
                self.at_boundary = false;
                input_buffer.set_pos(input_buffer.pos() + take);
                self.ctx
                    .decompress_stream(
                        &mut OutBuffer::around(&mut [][..]),
                        &mut InBuffer::around(&self.prefix),
                    )
                    .map_err(zstd_failure)?;
                if input_buffer.pos() == input.len() {
                    return Ok(());
                }
            }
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
                if consumed_all {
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

    pub(super) fn finish(&mut self) -> std::result::Result<(), ZlibFailure> {
        if self.saw_frame && self.at_boundary {
            self.trailing |= self.prefix_len > 0;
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
