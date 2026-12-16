//! Host-managed linear memories for declarative modules without guest code.
use super::*;
use wasmparser::{DataKind, ExternalKind, Operator, TypeRef, Validator};

#[derive(Default)]
pub(super) struct MemoryModule {
    imports: Vec<(String, String)>,
    memories: Vec<wasmparser::MemoryType>,
    exports: Vec<(String, u32)>,
    custom: Vec<(String, Vec<u8>)>,
    segments: Vec<(u32, u64, Vec<u8>)>,
}

pub(super) fn declares_shared(bytes: &[u8]) -> bool {
    for part in Parser::new(0).parse_all(bytes) {
        match part {
            Ok(Payload::ImportSection(section)) => {
                if section
                    .into_iter()
                    .flatten()
                    .any(|i| matches!(i.ty, TypeRef::Memory(ty) if ty.shared))
                {
                    return true;
                }
            }
            Ok(Payload::MemorySection(section)) => {
                return section.into_iter().flatten().any(|m| m.shared)
            }
            Err(_) => break,
            _ => {}
        }
    }
    false
}

impl MemoryModule {
    pub(super) fn parse(bytes: &[u8]) -> Option<Self> {
        if !declares_shared(bytes) {
            return None;
        }
        Validator::new().validate_all(bytes).ok()?;
        let mut plan = Self::default();
        for part in Parser::new(0).parse_all(bytes) {
            match part.ok()? {
                Payload::Version { .. } | Payload::End(_) | Payload::DataCountSection { .. } => {}
                Payload::ImportSection(section) => {
                    for item in section {
                        let item = item.ok()?;
                        let TypeRef::Memory(ty) = item.ty else {
                            return None;
                        };
                        plan.imports.push((item.module.into(), item.name.into()));
                        plan.memories.push(ty);
                    }
                }
                Payload::MemorySection(section) => {
                    for item in section {
                        plan.memories.push(item.ok()?);
                    }
                }
                Payload::ExportSection(section) => {
                    for item in section {
                        let item = item.ok()?;
                        if item.kind != ExternalKind::Memory {
                            return None;
                        }
                        plan.exports.push((item.name.into(), item.index));
                    }
                }
                Payload::CustomSection(section) => plan
                    .custom
                    .push((section.name().into(), section.data().to_vec())),
                Payload::DataSection(section) => {
                    for item in section {
                        let segment = item.ok()?;
                        if let DataKind::Active {
                            memory_index,
                            offset_expr,
                        } = segment.kind
                        {
                            let mut ops = offset_expr.get_operators_reader();
                            let offset = match ops.read().ok()? {
                                Operator::I32Const { value } => u64::from(value as u32),
                                Operator::I64Const { value } => value as u64,
                                _ => return None,
                            };
                            if !matches!(ops.read().ok()?, Operator::End) {
                                return None;
                            }
                            plan.segments
                                .push((memory_index, offset, segment.data.to_vec()));
                        }
                    }
                }
                _ => return None,
            }
        }
        if plan
            .memories
            .iter()
            .any(|m| !m.shared || m.maximum != Some(m.initial) || m.page_size_log2.is_some())
        {
            return None;
        }
        Some(plan)
    }

    pub(super) fn describe(self, ctx: Ctx) -> Result<Object> {
        let result = Object::new(ctx.clone())?;
        let inputs = Array::new(ctx.clone())?;
        for (i, (module, name)) in self.imports.into_iter().enumerate() {
            let item = Object::new(ctx.clone())?;
            item.set("module", module)?;
            item.set("name", name)?;
            item.set("kind", "memory")?;
            inputs.set(i, item)?;
        }
        let memories = Array::new(ctx.clone())?;
        for (i, ty) in self.memories.into_iter().enumerate() {
            let item = Object::new(ctx.clone())?;
            item.set("pages", ty.initial as f64)?;
            item.set("is64", ty.memory64)?;
            memories.set(i, item)?;
        }
        let outputs = Array::new(ctx.clone())?;
        for (i, (name, index)) in self.exports.into_iter().enumerate() {
            let item = Object::new(ctx.clone())?;
            item.set("name", name)?;
            item.set("index", index)?;
            item.set("kind", "memory")?;
            outputs.set(i, item)?;
        }
        let segments = Array::new(ctx.clone())?;
        for (i, (index, offset, bytes)) in self.segments.into_iter().enumerate() {
            let segment = Object::new(ctx.clone())?;
            segment.set("index", index)?;
            segment.set("offset", offset as f64)?;
            segment.set("bytes", TypedArray::new(ctx.clone(), bytes)?)?;
            segments.set(i, segment)?;
        }
        let custom = Array::new(ctx.clone())?;
        for (i, (name, bytes)) in self.custom.into_iter().enumerate() {
            let section = Object::new(ctx.clone())?;
            section.set("name", name)?;
            section.set("bytes", TypedArray::new(ctx.clone(), bytes)?)?;
            custom.set(i, section)?;
        }
        result.set("sharedMemories", memories)?;
        result.set("segments", segments)?;
        result.set("custom", custom)?;
        result.set("imports", inputs)?;
        result.set("exports", outputs)?;
        Ok(result)
    }
}
