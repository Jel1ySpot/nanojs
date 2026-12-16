// Adapted from Node.js v24.24.0 lib/internal/streams/operators.js (MIT; see ../LICENSE.node).
import * as depPrimordials from "../../streams/intrinsics.js";
import * as depHelpers from "./helpers.js";
import * as depErrors from "./errors.js";
import * as depValidators from "../validators.js";
import depEndOfStream from "./end-of-stream.js";

const {
    ArrayPrototypePush,
    MathFloor,
    NumberIsNaN,
    PromisePrototypeThen,
    PromiseReject,
    PromiseResolve,
} = depPrimordials;

const { AbortController, AbortSignal } = depHelpers;

const {
    AbortError,
    codes: { ERR_MISSING_ARGS, ERR_OUT_OF_RANGE },
} = depErrors;
const { validateAbortSignal, validateInteger, validateObject, validateFunction } = depValidators;
const { kResistStopPropagation } = depHelpers;
const { finished } = depEndOfStream;

const kEmpty = Symbol("kEmpty");
const kEof = Symbol("kEof");

function map(fn, options) {
    validateFunction(fn, "fn");
    if (options != null) {
        validateObject(options, "options");
    }
    if (options?.signal != null) {
        validateAbortSignal(options.signal, "options.signal");
    }

    let concurrency = 1;
    if (options?.concurrency != null) {
        concurrency = MathFloor(options.concurrency);
    }

    let highWaterMark = concurrency - 1;
    if (options?.highWaterMark != null) {
        highWaterMark = MathFloor(options.highWaterMark);
    }

    validateInteger(concurrency, "options.concurrency", 1);
    validateInteger(highWaterMark, "options.highWaterMark", 0);

    highWaterMark += concurrency;

    return async function* map() {
        const signal = AbortSignal.any([options?.signal].filter(Boolean));
        const stream = this;
        const queue = [];
        const signalOpt = { signal };

        let next;
        let resume;
        let done = false;
        let cnt = 0;

        function onCatch() {
            done = true;
            afterItemProcessed();
        }

        function afterItemProcessed() {
            cnt -= 1;
            maybeResume();
        }

        function maybeResume() {
            if (resume && !done && cnt < concurrency && queue.length < highWaterMark) {
                resume();
                resume = null;
            }
        }

        async function pump() {
            try {
                for await (let val of stream) {
                    if (done) {
                        return;
                    }

                    if (signal.aborted) {
                        throw new AbortError();
                    }

                    try {
                        val = fn(val, signalOpt);

                        if (val === kEmpty) {
                            continue;
                        }

                        val = PromiseResolve(val);
                    } catch (err) {
                        val = PromiseReject(err);
                    }

                    cnt += 1;

                    PromisePrototypeThen(val, afterItemProcessed, onCatch);

                    queue.push(val);
                    if (next) {
                        next();
                        next = null;
                    }

                    if (!done && (queue.length >= highWaterMark || cnt >= concurrency)) {
                        await new Promise((resolve) => {
                            resume = resolve;
                        });
                    }
                }
                queue.push(kEof);
            } catch (err) {
                const val = PromiseReject(err);
                PromisePrototypeThen(val, afterItemProcessed, onCatch);
                queue.push(val);
            } finally {
                done = true;
                if (next) {
                    next();
                    next = null;
                }
            }
        }

        pump();

        try {
            while (true) {
                while (queue.length > 0) {
                    const val = await queue[0];

                    if (val === kEof) {
                        return;
                    }

                    if (signal.aborted) {
                        throw new AbortError();
                    }

                    if (val !== kEmpty) {
                        yield val;
                    }

                    queue.shift();
                    maybeResume();
                }

                await new Promise((resolve) => {
                    next = resolve;
                });
            }
        } finally {
            done = true;
            if (resume) {
                resume();
                resume = null;
            }
        }
    }.call(this);
}

async function some(fn, options = undefined) {
    for await (const unused of filter.call(this, fn, options)) {
        return true;
    }
    return false;
}

async function every(fn, options = undefined) {
    validateFunction(fn, "fn");

    return !(await some.call(
        this,
        async (...args) => {
            return !(await fn(...args));
        },
        options
    ));
}

async function find(fn, options) {
    for await (const result of filter.call(this, fn, options)) {
        return result;
    }
    return undefined;
}

async function forEach(fn, options) {
    validateFunction(fn, "fn");
    async function forEachFn(value, options) {
        await fn(value, options);
        return kEmpty;
    }

    for await (const unused of map.call(this, forEachFn, options));
}

function filter(fn, options) {
    validateFunction(fn, "fn");
    async function filterFn(value, options) {
        if (await fn(value, options)) {
            return value;
        }
        return kEmpty;
    }
    return map.call(this, filterFn, options);
}

class ReduceAwareErrMissingArgs extends ERR_MISSING_ARGS {
    constructor() {
        super("reduce");
        this.message = "Reduce of an empty stream requires an initial value";
    }
}

async function reduce(reducer, initialValue, options) {
    validateFunction(reducer, "reducer");
    if (options != null) {
        validateObject(options, "options");
    }
    if (options?.signal != null) {
        validateAbortSignal(options.signal, "options.signal");
    }

    let hasInitialValue = arguments.length > 1;
    if (options?.signal?.aborted) {
        const err = new AbortError(undefined, { cause: options.signal.reason });
        this.once("error", () => {});

        await finished(this.destroy(err));
        throw err;
    }
    const ac = new AbortController();
    const signal = ac.signal;
    if (options?.signal) {
        const opts = { once: true, [kResistStopPropagation]: true };
        options.signal.addEventListener("abort", () => ac.abort(), opts);
    }
    let gotAnyItemFromStream = false;
    try {
        for await (const value of this) {
            gotAnyItemFromStream = true;
            if (options?.signal?.aborted) {
                throw new AbortError();
            }
            if (!hasInitialValue) {
                initialValue = value;
                hasInitialValue = true;
            } else {
                initialValue = await reducer(initialValue, value, { signal });
            }
        }
        if (!gotAnyItemFromStream && !hasInitialValue) {
            throw new ReduceAwareErrMissingArgs();
        }
    } finally {
        ac.abort();
    }
    return initialValue;
}

async function toArray(options) {
    if (options != null) {
        validateObject(options, "options");
    }
    if (options?.signal != null) {
        validateAbortSignal(options.signal, "options.signal");
    }

    const result = [];
    for await (const val of this) {
        if (options?.signal?.aborted) {
            throw new AbortError(undefined, { cause: options.signal.reason });
        }
        ArrayPrototypePush(result, val);
    }
    return result;
}

function flatMap(fn, options) {
    const values = map.call(this, fn, options);
    return async function* flatMap() {
        for await (const val of values) {
            yield* val;
        }
    }.call(this);
}

function toIntegerOrInfinity(number) {
    number = Number(number);
    if (NumberIsNaN(number)) {
        return 0;
    }
    if (number < 0) {
        throw new ERR_OUT_OF_RANGE("number", ">= 0", number);
    }
    return number;
}

function drop(number, options = undefined) {
    if (options != null) {
        validateObject(options, "options");
    }
    if (options?.signal != null) {
        validateAbortSignal(options.signal, "options.signal");
    }

    number = toIntegerOrInfinity(number);
    return async function* drop() {
        if (options?.signal?.aborted) {
            throw new AbortError();
        }
        for await (const val of this) {
            if (options?.signal?.aborted) {
                throw new AbortError();
            }
            if (number-- <= 0) {
                yield val;
            }
        }
    }.call(this);
}

function take(number, options = undefined) {
    if (options != null) {
        validateObject(options, "options");
    }
    if (options?.signal != null) {
        validateAbortSignal(options.signal, "options.signal");
    }

    number = toIntegerOrInfinity(number);
    return async function* take() {
        if (options?.signal?.aborted) {
            throw new AbortError();
        }
        for await (const val of this) {
            if (options?.signal?.aborted) {
                throw new AbortError();
            }
            if (number-- > 0) {
                yield val;
            }

            if (number <= 0) {
                return;
            }
        }
    }.call(this);
}

export const streamReturningOperators = {
    drop,
    filter,
    flatMap,
    map,
    take,
};

export const promiseReturningOperators = {
    every,
    forEach,
    reduce,
    toArray,
    some,
    find,
};
