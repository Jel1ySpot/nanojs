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
JSValue njs_rejection_stack(JSContext *ctx)
{
    if (!JS_IsNumber(ctx->error_stack_trace_limit) || ctx->rt->in_build_stack_trace ||
        js_check_stack_overflow(ctx->rt, 32768))
        return JS_UNDEFINED;
    JSValue pending = JS_GetException(ctx);
    JSValue previous = ctx->error_back_trace;
    ctx->error_back_trace = JS_UNDEFINED;
    build_backtrace(ctx, JS_UNDEFINED, JS_UNDEFINED, NULL, 0, 0, NJS_BACKTRACE_REJECTION);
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

/* Never count native dispatch or embedded modules against the caller's
   limit. The frame is borrowed until the native callback returns. */
static JSStackFrame *njs_script_frame(JSStackFrame *sf)
{
    for (; sf; sf = sf->prev_frame) {
        JSFunctionBytecode *b = JS_GetFunctionBytecode(sf->cur_func);
        if (b && !b->njs_internal)
            return sf;
    }
    return NULL;
}

/* Origin checks must use the real filename, not a sourceURL label. */
JSValue njs_script_filename(JSContext *ctx)
{
    JSStackFrame *sf = njs_script_frame(ctx->rt->current_stack_frame);
    JSAtom file = sf ? JS_GetFunctionBytecode(sf->cur_func)->filename : JS_ATOM_NULL;
    return file ? JS_AtomToString(ctx, file) : JS_UNDEFINED;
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

JSValue njs_capture_stack_frames(JSContext *ctx, uint32_t limit, bool source)
{
    JSStackFrame *sf;
    JSValue frames = JS_NewArray(ctx);
    uint32_t i = 0;

    if (JS_IsException(frames))
        return JS_EXCEPTION;
    sf = ctx->rt->current_stack_frame;
    while (i < limit && (sf = njs_script_frame(sf)) != NULL) {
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
#endif /* CONFIG_NANOJS_DEBUG */
