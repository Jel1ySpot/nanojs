//! Lower memory instructions to private imports. wasmi executes the original
//! control flow; QuickJS owns all access to memory shared with other workers.
use super::*;
use wasm_encoder::{
    self as enc,
    reencode::{self, Reencode},
    ValType::{self as Ty, F32, F64, I32, I64},
};
use wasmparser::{DataKind, ExternalKind, Operator, TypeRef, Validator};

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
struct Access {
    op: &'static str,
    arg: u32,
}

impl Access {
    fn decode(op: &Operator) -> Option<Self> {
        use Operator::*;
        let (op, arg) = match op {
            MemorySize { .. } => ("size", 0),
            MemoryGrow { .. } => ("grow", 0),
            MemoryFill { .. } => ("fill", 0),
            MemoryCopy { .. } => ("copy", 0),
            MemoryInit { data_index, .. } => ("init", *data_index),
            DataDrop { data_index } => ("drop", *data_index),
            AtomicFence => ("fence", 0),
            _ => return memory_access(op),
        };
        Some(Self { op, arg })
    }

    fn signature(self) -> (&'static [Ty], &'static [Ty]) {
        match self.op {
            "size" => (&[], &[I32]),
            "grow" => (&[I32], &[I32]),
            "fill" | "copy" | "init" => (&[I32, I32, I32], &[]),
            "drop" | "fence" => (&[], &[]),
            "memory_atomic_notify" => (&[I32, I32], &[I32]),
            "memory_atomic_wait32" => (&[I32, I32, I64], &[I32]),
            "memory_atomic_wait64" => (&[I32, I64, I64], &[I32]),
            "f32_store" => (&[I32, F32], &[]),
            "f64_store" => (&[I32, F64], &[]),
            "f32_load" => (&[I32], &[F32]),
            "f64_load" => (&[I32], &[F64]),
            op if op.starts_with("i64_") => {
                if op.contains("store") {
                    (&[I32, I64], &[])
                } else if op.contains("load") {
                    (&[I32], &[I64])
                } else if op.contains("cmpxchg") {
                    (&[I32, I64, I64], &[I64])
                } else {
                    (&[I32, I64], &[I64])
                }
            }
            op if op.contains("store") => (&[I32, I32], &[]),
            op if op.contains("load") => (&[I32], &[I32]),
            op if op.contains("cmpxchg") => (&[I32, I32, I32], &[I32]),
            _ => (&[I32, I32], &[I32]),
        }
    }
}

fn memory_access(op: &Operator) -> Option<Access> {
    // wasmparser supplies canonical operation names and the complete MemArg family.
    macro_rules! access {
        ($visit:ident, memarg, $value:expr) => {
            Some(Access {
                op: &stringify!($visit)[6..],
                arg: $value.offset as u32,
            })
        };
        ($($other:tt)*) => {
            None
        };
    }
    macro_rules! ops {
        ($( @$proposal:ident $op:ident $({ $($arg:ident: $ty:ty),* })? => $visit:ident ($($ann:tt)*))*) => {
            match op {
                $(Operator::$op $({ $($arg),* })? => access!($visit $(, $($arg, $arg),* )?),)*
                _ => None,
            }
        }
    }
    #[allow(unused_variables)]
    let result = wasmparser::for_each_operator!(ops);
    result
}

#[derive(Default)]
struct Lower {
    ops: Vec<Access>,
    indices: HashMap<Access, u32>,
    first_type: u32,
    namespace: String,
    has_imports: bool,
}

impl Lower {
    fn imports(&self, imports: &mut enc::ImportSection) {
        for i in 0..self.ops.len() as u32 {
            imports.import(
                &self.namespace,
                &i.to_string(),
                enc::EntityType::Function(self.first_type + i),
            );
        }
    }
}

type Encoded<T> = std::result::Result<T, reencode::Error<std::convert::Infallible>>;
impl Reencode for Lower {
    type Error = std::convert::Infallible;
    fn function_index(&mut self, index: u32) -> u32 {
        index + self.ops.len() as u32
    }
    fn parse_type_section(
        &mut self,
        types: &mut enc::TypeSection,
        section: wasmparser::TypeSectionReader,
    ) -> Encoded<()> {
        reencode::utils::parse_type_section(self, types, section)?;
        self.first_type = types.len();
        for op in &self.ops {
            let (params, results) = op.signature();
            types
                .ty()
                .function(params.iter().copied(), results.iter().copied());
        }
        Ok(())
    }
    fn intersperse_section_hook(
        &mut self,
        module: &mut enc::Module,
        after: Option<enc::SectionId>,
        _: Option<enc::SectionId>,
    ) -> Encoded<()> {
        if !self.has_imports && after == Some(enc::SectionId::Type) {
            let mut imports = enc::ImportSection::new();
            self.imports(&mut imports);
            module.section(&imports);
        }
        Ok(())
    }
    fn parse_import_section(
        &mut self,
        imports: &mut enc::ImportSection,
        section: wasmparser::ImportSectionReader,
    ) -> Encoded<()> {
        self.imports(imports);
        for item in section {
            let item = item?;
            if !matches!(item.ty, TypeRef::Memory(_)) {
                self.parse_import(imports, item)?;
            }
        }
        Ok(())
    }
    fn parse_memory_section(
        &mut self,
        _: &mut enc::MemorySection,
        _: wasmparser::MemorySectionReader,
    ) -> Encoded<()> {
        Ok(())
    }
    fn parse_export(&mut self, exports: &mut enc::ExportSection, export: wasmparser::Export) {
        if export.kind != ExternalKind::Memory {
            reencode::utils::parse_export(self, exports, export);
        }
    }
    fn data_count(&mut self, _: u32) -> u32 {
        0
    }
    fn parse_data_section(
        &mut self,
        _: &mut enc::DataSection,
        _: wasmparser::DataSectionReader,
    ) -> Encoded<()> {
        Ok(())
    }
    fn instruction<'a>(&mut self, op: Operator<'a>) -> Encoded<enc::Instruction<'a>> {
        if let Some(access) = Access::decode(&op) {
            if let Some(&index) = self.indices.get(&access) {
                return Ok(enc::Instruction::Call(index));
            }
        }
        reencode::utils::instruction(self, op)
    }
}

pub(super) struct Threaded {
    module: Compiled,
    exports: Vec<(String, u32)>,
    memory: wasmparser::MemoryType,
    import: Option<(usize, String, String)>,
    aliases: Vec<(usize, String)>,
    segments: Vec<(Option<u32>, Vec<u8>)>,
    ops: Vec<Access>,
}

impl Threaded {
    pub(super) fn compile(bytes: &[u8]) -> Option<Self> {
        if !shared::declares_shared(bytes) {
            return None;
        }
        Validator::new().validate_all(bytes).ok()?;
        let mut lower = Lower::default();
        let mut memory = None;
        let mut import = None;
        let mut aliases = Vec::new();
        let mut segments = Vec::new();
        let mut namespaces = std::collections::HashSet::new();
        for part in Parser::new(0).parse_all(bytes) {
            match part.ok()? {
                Payload::ImportSection(section) => {
                    lower.has_imports = true;
                    for (i, item) in section.into_iter().enumerate() {
                        let item = item.ok()?;
                        namespaces.insert(item.module);
                        if let TypeRef::Memory(ty) = item.ty {
                            if memory.replace(ty).is_some() {
                                return None;
                            }
                            import = Some((i, item.module.to_owned(), item.name.to_owned()));
                        }
                    }
                }
                Payload::MemorySection(section) => {
                    for m in section {
                        if memory.replace(m.ok()?).is_some() {
                            return None;
                        }
                    }
                }
                Payload::ExportSection(section) => {
                    for (i, item) in section.into_iter().enumerate() {
                        let item = item.ok()?;
                        if item.kind == ExternalKind::Memory {
                            aliases.push((i, item.name.to_owned()));
                        }
                    }
                }
                Payload::CodeSectionEntry(body) => {
                    for op in body.get_operators_reader().ok()? {
                        if let Some(access) = Access::decode(&op.ok()?) {
                            if access.op.starts_with("v128_") {
                                return None;
                            }
                            lower.indices.entry(access).or_insert_with(|| {
                                lower.ops.push(access);
                                lower.ops.len() as u32 - 1
                            });
                        }
                    }
                }
                Payload::DataSection(section) => {
                    for data in section {
                        let data = data.ok()?;
                        let offset = match data.kind {
                            DataKind::Passive => None,
                            DataKind::Active { offset_expr, .. } => {
                                let mut ops = offset_expr.get_operators_reader();
                                let Operator::I32Const { value } = ops.read().ok()? else {
                                    return None;
                                };
                                if !matches!(ops.read().ok()?, Operator::End) {
                                    return None;
                                }
                                Some(value as u32)
                            }
                        };
                        segments.push((offset, data.data.to_vec()));
                    }
                }
                _ => {}
            }
        }
        let memory = memory?;
        if !memory.shared || memory.memory64 || memory.page_size_log2.is_some() {
            return None;
        }
        while namespaces.contains(lower.namespace.as_str()) {
            lower.namespace.push('_');
        }
        let mut out = enc::Module::new();
        lower
            .parse_core_module(&mut out, Parser::new(0), bytes)
            .ok()?;
        let out = out.finish();
        let module = Module::new(&new_engine(), &out).ok()?;
        let (module, exports) = Compiled::prepare(module, &out).ok()?;
        Some(Self {
            module,
            exports,
            memory,
            import,
            aliases,
            segments,
            ops: lower.ops,
        })
    }

    pub(super) fn describe(self, ctx: Ctx) -> Result<Object> {
        let info = describe_module(ctx.clone(), self.module, self.exports)?;
        let plan = Object::new(ctx.clone())?;
        plan.set("initial", self.memory.initial as u32)?;
        plan.set("maximum", self.memory.maximum.unwrap() as u32)?;
        if let Some((index, module, name)) = self.import {
            let item = Object::new(ctx.clone())?;
            item.set("index", index)?;
            item.set("module", module)?;
            item.set("name", name)?;
            item.set("kind", "memory")?;
            plan.set("import", item)?;
        }
        let aliases = Array::new(ctx.clone())?;
        for (i, (index, name)) in self.aliases.into_iter().enumerate() {
            let alias = Object::new(ctx.clone())?;
            alias.set("index", index)?;
            alias.set("name", name)?;
            alias.set("kind", "memory")?;
            aliases.set(i, alias)?;
        }
        plan.set("aliases", aliases)?;
        let data = Array::new(ctx.clone())?;
        for (i, (offset, bytes)) in self.segments.into_iter().enumerate() {
            let item = Object::new(ctx.clone())?;
            item.set("offset", offset)?;
            item.set("bytes", TypedArray::new(ctx.clone(), bytes)?)?;
            data.set(i, item)?;
        }
        plan.set("data", data)?;
        let ops = Array::new(ctx.clone())?;
        for (i, access) in self.ops.into_iter().enumerate() {
            let item = Object::new(ctx.clone())?;
            item.set("op", access.op)?;
            item.set("arg", access.arg)?;
            ops.set(i, item)?;
        }
        plan.set("ops", ops)?;
        info.set("threaded", plan)?;
        Ok(info)
    }
}
