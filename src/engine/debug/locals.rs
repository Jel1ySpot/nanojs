use rquickjs::{qjs, Ctx, Error, Object, Result, Value};

extern "C" {
    fn njs_frame_locals(ctx: *mut qjs::JSContext, index: u32) -> qjs::JSValue;
}

/// Named slots are reported in bytecode order. Shadowed names may repeat.
/// A slot list is not a reconstruction of the active lexical scope.
#[derive(Debug, PartialEq)]
pub enum Locals {
    NoFrame,
    MissingDebugInfo,
    Slots(Vec<Slot>),
}

#[derive(Debug, PartialEq)]
pub struct Slot {
    pub name: String,
    pub argument: bool,
    pub value: SlotValue,
}

/// Detached primitive data. Objects, functions and symbols expose only a kind.
#[derive(Debug, PartialEq)]
pub enum SlotValue {
    Unavailable,
    Uninitialized,
    Undefined,
    Null,
    Boolean(bool),
    Number(f64),
    String(String),
    BigInt(String),
    Symbol,
    Object,
    Function,
}

/// Read a zero-based script frame during the current native callback.
/// The index is resolved afresh on every call. No frame handle survives resume.
pub fn locals(ctx: &Ctx<'_>, index: u32) -> Result<Locals> {
    // SAFETY: C checks for a suspended caller on this context's thread.
    // Only owned primitives and fresh data records cross the FFI boundary.
    let slots = unsafe {
        let raw = njs_frame_locals(ctx.as_raw().as_ptr(), index);
        if qjs::JS_IsException(raw) {
            return Err(Error::Exception);
        }
        Value::from_raw(ctx.clone(), raw)
    };
    if slots.is_undefined() {
        return Ok(Locals::NoFrame);
    }
    if slots.is_null() {
        return Ok(Locals::MissingDebugInfo);
    }
    let slots = slots.into_array().ok_or(Error::Unknown)?;
    let mut out = Vec::with_capacity(slots.len());
    for entry in slots.iter::<Object>() {
        let entry = entry?;
        let value = match entry.get::<_, String>("kind")?.as_str() {
            "uninitialized" => SlotValue::Uninitialized,
            "undefined" => SlotValue::Undefined,
            "null" => SlotValue::Null,
            "boolean" => SlotValue::Boolean(entry.get("value")?),
            "number" => SlotValue::Number(entry.get("value")?),
            "string" => SlotValue::String(entry.get("value")?),
            "bigint" => SlotValue::BigInt(entry.get("value")?),
            "symbol" => SlotValue::Symbol,
            "object" => SlotValue::Object,
            "function" => SlotValue::Function,
            "unavailable" => SlotValue::Unavailable,
            _ => return Err(Error::Unknown),
        };
        out.push(Slot {
            name: entry.get("name")?,
            argument: entry.get("argument")?,
            value,
        });
    }
    Ok(Locals::Slots(out))
}
