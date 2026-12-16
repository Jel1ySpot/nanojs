// Adapted from Node.js v24.24.0 lib/internal/streams/passthrough.js (MIT; see ../LICENSE.node).
import * as depPrimordials from "../../streams/intrinsics.js";
import depTransform from "./transform.js";

const { ObjectSetPrototypeOf } = depPrimordials;

export default PassThrough;

const Transform = depTransform;
ObjectSetPrototypeOf(PassThrough.prototype, Transform.prototype);
ObjectSetPrototypeOf(PassThrough, Transform);

function PassThrough(options) {
    if (!(this instanceof PassThrough)) return new PassThrough(options);

    Transform.call(this, options);
}

PassThrough.prototype._transform = function (chunk, encoding, cb) {
    cb(null, chunk);
};
