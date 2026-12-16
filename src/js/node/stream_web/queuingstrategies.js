// Adapted from Node.js v24.24.0 lib/internal/webstreams/queuingstrategies.js (MIT; see ../LICENSE.node).
import {
    ObjectDefineProperties,
    ObjectDefineProperty,
    SymbolToStringTag,
} from "../stream/primordials.js";
import * as errors from "./errors.js";
import { kInspect, kEnumerableProperty } from "./helpers.js";
import { customInspect, getNonWritablePropertyDescriptor } from "./util.js";
import { validateObject } from "../validators.js";

const { ERR_MISSING_OPTION } = errors;

const nameDescriptor = { __proto__: null, value: "size" };
const byteSizeFunction = ObjectDefineProperty((chunk) => chunk.byteLength, "name", nameDescriptor);
const countSizeFunction = ObjectDefineProperty(() => 1, "name", nameDescriptor);

class ByteLengthQueuingStrategy {
    #state;
    #byteSizeFunction = byteSizeFunction;

    constructor(init) {
        validateObject(init, "init");
        if (init.highWaterMark === undefined) throw new ERR_MISSING_OPTION("init.highWaterMark");

        this.#state = {
            highWaterMark: +init.highWaterMark,
        };
    }

    get highWaterMark() {
        return this.#state.highWaterMark;
    }

    get size() {
        return this.#byteSizeFunction;
    }

    [kInspect](depth, options) {
        return customInspect(depth, options, "ByteLengthQueuingStrategy", {
            highWaterMark: this.highWaterMark,
        });
    }
}

ObjectDefineProperties(ByteLengthQueuingStrategy.prototype, {
    highWaterMark: kEnumerableProperty,
    size: kEnumerableProperty,
    [SymbolToStringTag]: getNonWritablePropertyDescriptor(ByteLengthQueuingStrategy.name),
});

class CountQueuingStrategy {
    #state;
    #countSizeFunction = countSizeFunction;

    constructor(init) {
        validateObject(init, "init");
        if (init.highWaterMark === undefined) throw new ERR_MISSING_OPTION("init.highWaterMark");

        this.#state = {
            highWaterMark: +init.highWaterMark,
        };
    }

    get highWaterMark() {
        return this.#state.highWaterMark;
    }

    get size() {
        return this.#countSizeFunction;
    }

    [kInspect](depth, options) {
        return customInspect(depth, options, "CountQueuingStrategy", {
            highWaterMark: this.highWaterMark,
        });
    }
}

ObjectDefineProperties(CountQueuingStrategy.prototype, {
    highWaterMark: kEnumerableProperty,
    size: kEnumerableProperty,
    [SymbolToStringTag]: getNonWritablePropertyDescriptor(CountQueuingStrategy.name),
});
export { ByteLengthQueuingStrategy, CountQueuingStrategy };
