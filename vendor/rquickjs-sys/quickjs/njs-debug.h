/* Private nanojs embedder hooks. Included once from quickjs.c after the
   interpreter types, line decoder and native backtrace builder are defined. */
static JSAtom njs_frame_file(JSFunctionBytecode *b)
{
    return b->debug_filename ? b->debug_filename : b->filename;
}

static int njs_frame_line(JSContext *ctx, JSFunctionBytecode *b,
                          const uint8_t *pc, int *column)
{
    if (!pc || pc <= b->byte_code_buf) {
        *column = 0;
        return 0;
    }
    return find_line_num(ctx, b, pc - b->byte_code_buf - 1, column);
}

/* The rejection tracker cannot invoke user stack formatters or coerce objects. */
JSValue njs_raw_stack(JSContext *ctx, JSValueConst skip)
{
    if (!JS_IsNumber(ctx->error_stack_trace_limit) || ctx->rt->in_build_stack_trace ||
        js_check_stack_overflow(ctx->rt, 32768))
        return JS_UNDEFINED;
    JSValue pending = JS_GetException(ctx);
    JSValue previous = ctx->error_back_trace;
    ctx->error_back_trace = JS_UNDEFINED;
    int flags = NJS_BACKTRACE_REJECTION;
    if (!JS_IsUndefined(skip))
        flags |= JS_BACKTRACE_FLAG_FILTER_FUNC | JS_BACKTRACE_FLAG_SKIP_FIRST_LEVEL;
    build_backtrace(ctx, JS_UNDEFINED, skip, NULL, 0, 0, flags);
    JSValue trace = ctx->error_back_trace;
    ctx->error_back_trace = previous;
    JS_Throw(ctx, pending);
    return trace;
}

static void njs_clear_throw_site(JSContext *ctx)
{
    JS_FreeAtom(ctx, ctx->throw_file);
    ctx->throw_file = JS_ATOM_NULL;
    set_value(ctx, &ctx->throw_excerpt, JS_UNDEFINED);
}

static void njs_record_throw_site(JSContext *ctx, JSFunctionBytecode *b, const uint8_t *pc)
{
    njs_clear_throw_site(ctx);
    ctx->throw_file = JS_DupAtom(ctx, njs_frame_file(b));
    ctx->throw_line = njs_frame_line(ctx, b, pc, &ctx->throw_column);
    if (!b->source || ctx->throw_line < 1 ||
        (!b->njs_builtin && (!b->eval_origin || b->func_name != JS_ATOM__eval_)))
        return;
    const char *line = b->source;
    for (int row = b->njs_builtin ? b->line_num : 1; row < ctx->throw_line; row++) {
        line = strchr(line, '\n');
        if (!line)
            return;
        line++;
    }
    size_t length = strcspn(line, "\r\n");
    if (length <= 16384) {
        JSValue pending = JS_GetException(ctx);
        JSValue excerpt = JS_NewStringLen(ctx, line, length);
        if (!JS_IsException(excerpt))
            ctx->throw_excerpt = excerpt;
        JS_Throw(ctx, pending);
    }
}

void njs_set_default_prepare(JSContext *ctx, JSValueConst hook)
{
    set_value(ctx, &ctx->njs_default_prepare, js_dup(hook));
}

void njs_set_eval_source(JSContext *ctx, JSValueConst hook)
{
    set_value(ctx, &ctx->njs_eval_source, js_dup(hook));
}

JSValue njs_take_throw_site(JSContext *ctx, int *line, int *column, JSValue *excerpt)
{
    JSAtom file = ctx->throw_file;
    if (file == JS_ATOM_NULL)
        return JS_UNDEFINED;
    ctx->throw_file = JS_ATOM_NULL;
    *line = ctx->throw_line;
    *column = ctx->throw_column;
    *excerpt = ctx->throw_excerpt;
    ctx->throw_excerpt = JS_UNDEFINED;
    JSValue name = JS_AtomToString(ctx, file);
    JS_FreeAtom(ctx, file);
    return name;
}

/* Native dispatch never counts against the limit. Environment tracing
   also needs embedded JS callers. The frame is borrowed until resume. */
static JSStackFrame *njs_script_frame(JSStackFrame *sf, bool internal)
{
    for (; sf; sf = sf->prev_frame) {
        JSFunctionBytecode *b = JS_GetFunctionBytecode(sf->cur_func);
        if (b && (internal || !b->njs_internal))
            return sf;
    }
    return NULL;
}

/* Origin checks must use the real filename, not a sourceURL label. */
JSValue njs_script_filename(JSContext *ctx, int *line, int *column)
{
    JSStackFrame *sf = njs_script_frame(ctx->rt->current_stack_frame, false);
    if (!sf)
        return JS_UNDEFINED;
    JSFunctionBytecode *b = JS_GetFunctionBytecode(sf->cur_func);
    if (line && column)
        *line = njs_frame_line(ctx, b, sf->cur_pc, column);
    return b->filename ? JS_AtomToString(ctx, b->filename) : JS_UNDEFINED;
}

#ifdef CONFIG_NANOJS_DEBUG
/* No JS_GetProperty, prototype setters, function/receiver references or
   stack formatting hooks. DefineProperty consumes the owned value. */
static int njs_debug_field(JSContext *ctx, JSValueConst obj, const char *key, JSValue v)
{
    if (JS_IsException(v))
        return -1;
    return JS_DefinePropertyValueStr(ctx, obj, key, v, JS_PROP_ENUMERABLE);
}

static JSValue njs_frame_snapshot(JSContext *ctx, JSStackFrame *sf, bool source)
{
    JSFunctionBytecode *b = JS_GetFunctionBytecode(sf->cur_func);
    JSAtom file = njs_frame_file(b);
    JSValueConst name = function_name_value(sf->cur_func);
    JSValue obj = JS_NewObjectProto(ctx, JS_NULL);
    int col, line;

    if (JS_IsException(obj))
        return JS_EXCEPTION;
    line = njs_frame_line(ctx, b, sf->cur_pc, &col);
    if (njs_debug_field(ctx, obj, "scriptName", file ? JS_AtomToString(ctx, file) : JS_NULL) < 0 ||
        njs_debug_field(ctx, obj, "functionName", js_dup(name)) < 0 ||
        njs_debug_field(ctx, obj, "lineNumber", js_int32(line)) < 0 ||
        njs_debug_field(ctx, obj, "columnNumber", js_int32(col)) < 0 ||
        njs_debug_field(ctx, obj, "isEval", js_bool(b->eval_origin != JS_ATOM_NULL)) < 0 ||
        njs_debug_field(ctx, obj, "isConstructor", js_bool(sf->is_constructor)) < 0 ||
        (source && b->source &&
         njs_debug_field(ctx, obj, "source", JS_NewStringLen(ctx, b->source, b->source_len)) < 0) ||
        JS_PreventExtensions(ctx, obj) < 0) {
        JS_FreeValue(ctx, obj);
        return JS_EXCEPTION;
    }
    return obj;
}

JSValue njs_capture_stack_frames(JSContext *ctx, const uint32_t *requested,
                                 bool source, bool internal)
{
    JSStackFrame *sf;
    JSValue frames = JS_NewArray(ctx);
    uint32_t i = 0, limit;

    if (JS_IsException(frames))
        return JS_EXCEPTION;
    /* Explicit requests (including util.getCallSites) are independent
       of Error. For diagnostics use only the stored numeric limit. */
    if (requested) {
        limit = *requested;
    } else {
        double n = 0;
        if (JS_IsNumber(ctx->error_stack_trace_limit))
            JS_ToFloat64(ctx, &n, ctx->error_stack_trace_limit);
        limit = !(n > 0) ? 0 : n >= UINT32_MAX ? UINT32_MAX : (uint32_t)n;
    }
    sf = ctx->rt->current_stack_frame;
    while (i < limit && (sf = njs_script_frame(sf, internal)) != NULL) {
        JSValue frame = njs_frame_snapshot(ctx, sf, source);
        if (JS_IsException(frame) ||
            JS_DefinePropertyValueUint32(ctx, frames, i++, frame, JS_PROP_ENUMERABLE) < 0) {
            JS_FreeValue(ctx, frames);
            return JS_EXCEPTION;
        }
        if (JS_GetFunctionBytecode(sf->cur_func)->backtrace_barrier)
            break;
        sf = sf->prev_frame;
    }
    return frames;
}

/* A live native call suspends its bytecode callers. Copy only named
   parameter and local slots, never temporaries or references into a frame. */
static JSValue njs_slot_snapshot(JSContext *ctx, JSAtom name, JSValueConst v, bool argument)
{
    JSValue obj = JS_NewObjectProto(ctx, JS_NULL);
    const char *kind;
    JSValue value = JS_UNDEFINED;

    if (JS_IsException(obj))
        return JS_EXCEPTION;
    if (JS_IsUninitialized(v)) {
        kind = "uninitialized";
    } else if (JS_IsUndefined(v)) {
        kind = "undefined";
    } else if (JS_IsNull(v)) {
        kind = "null";
    } else if (JS_IsBool(v) || JS_IsNumber(v) || JS_IsString(v)) {
        kind = JS_IsBool(v) ? "boolean" : JS_IsNumber(v) ? "number" : "string";
        value = js_dup(v);
    } else if (JS_IsBigInt(v)) {
        kind = "bigint";
        value = JS_ToString(ctx, v);
        if (JS_IsException(value))
            goto fail;
    } else if (JS_IsSymbol(v)) {
        kind = "symbol";
    } else if (JS_IsObject(v)) {
        kind = JS_IsFunction(ctx, v) ? "function" : "object";
    } else {
        kind = "unavailable";
    }
    if (njs_debug_field(ctx, obj, "value", value) < 0 ||
        njs_debug_field(ctx, obj, "kind", JS_NewString(ctx, kind)) < 0 ||
        njs_debug_field(ctx, obj, "name", JS_AtomToString(ctx, name)) < 0 ||
        njs_debug_field(ctx, obj, "argument", js_bool(argument)) < 0)
        goto fail;
    return obj;
 fail:
    JS_FreeValue(ctx, obj);
    return JS_EXCEPTION;
}

JSValue njs_frame_locals(JSContext *ctx, uint32_t index)
{
    JSStackFrame *sf = ctx->rt->current_stack_frame;
    JSFunctionBytecode *b;
    JSValue slots;
    uint32_t count = 0;

    /* A JSClassCall (including rquickjs RustFunction) enters the host
       directly, without pushing a C-function frame. Only the suspended
       script's saved PC and owning realm are relevant here. */
    for (;;) {
        sf = njs_script_frame(sf, false);
        if (!sf)
            return JS_UNDEFINED;
        b = JS_GetFunctionBytecode(sf->cur_func);
        if (!sf->cur_pc || b->realm != ctx)
            return JS_UNDEFINED;
        if (index == 0)
            break;
        if (b->backtrace_barrier)
            return JS_UNDEFINED;
        index--;
        sf = sf->prev_frame;
    }
    if (!b->vardefs && (b->arg_count || b->var_count))
        return JS_NULL;
    slots = JS_NewArray(ctx);
    if (JS_IsException(slots))
        return JS_EXCEPTION;
    for (int i = 0; i < b->arg_count + b->var_count; i++) {
        JSAtom name = b->vardefs[i].var_name;
        bool argument = i < b->arg_count;
        JSValueConst v;
        JSValue slot;

        if (!name || name == JS_ATOM_empty_string || name == JS_ATOM__ret_ ||
            name == JS_ATOM__var_ || name == JS_ATOM__arg_var_ || name == JS_ATOM__with_ ||
            name == JS_ATOM_home_object || name == JS_ATOM_this_active_func ||
            name == JS_ATOM_new_target || name == JS_ATOM_this)
            continue;
        v = argument ? sf->arg_buf[i] : sf->var_buf[i - b->arg_count];
        slot = njs_slot_snapshot(ctx, name, v, argument);
        if (JS_IsException(slot) ||
            JS_DefinePropertyValueUint32(ctx, slots, count++, slot, JS_PROP_ENUMERABLE) < 0) {
            JS_FreeValue(ctx, slots);
            return JS_EXCEPTION;
        }
    }
    return slots;
}
#endif /* CONFIG_NANOJS_DEBUG */
