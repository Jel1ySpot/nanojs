// Adapted from Node.js v24.24.0 lib/internal/streams/duplexpair.js (MIT; see ../LICENSE.node).
import depDuplex from "./duplex.js";

const Duplex = depDuplex;
function assert(condition) {
    if (!condition) throw new Error("Invalid duplex pair state");
}

const kCallback = Symbol("Callback");
const kInitOtherSide = Symbol("InitOtherSide");

class DuplexSide extends Duplex {
    #otherSide = null;

    constructor(options) {
        super(options);
        this[kCallback] = null;
        this.#otherSide = null;
    }

    [kInitOtherSide](otherSide) {
        if (this.#otherSide === null) {
            this.#otherSide = otherSide;
        } else {
            assert(this.#otherSide === null);
        }
    }

    _read() {
        const callback = this[kCallback];
        if (callback) {
            this[kCallback] = null;
            callback();
        }
    }

    _write(chunk, encoding, callback) {
        assert(this.#otherSide !== null);
        assert(this.#otherSide[kCallback] === null);
        if (chunk.length === 0) {
            process.nextTick(callback);
        } else {
            this.#otherSide.push(chunk);
            this.#otherSide[kCallback] = callback;
        }
    }

    _final(callback) {
        this.#otherSide.on("end", callback);
        this.#otherSide.push(null);
    }

    _destroy(err, callback) {
        const otherSide = this.#otherSide;

        if (otherSide !== null && !otherSide.destroyed) {
            process.nextTick(() => {
                if (otherSide.destroyed) return;

                if (err) {
                    otherSide.destroy();
                } else {
                    otherSide.push(null);
                }
            });
        }

        callback(err);
    }
}

function duplexPair(options) {
    const side0 = new DuplexSide(options);
    const side1 = new DuplexSide(options);
    side0[kInitOtherSide](side1);
    side1[kInitOtherSide](side0);
    return [side0, side1];
}
export default duplexPair;
