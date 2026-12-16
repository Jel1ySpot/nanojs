// Adapted from Node.js v24.24.0 lib/internal/streams/passthrough.js (MIT; see ../LICENSE.node).
import { ObjectSetPrototypeOf } from "../../streams/intrinsics.js";
import Transform from "./transform.js";

export default PassThrough;

ObjectSetPrototypeOf(PassThrough.prototype, Transform.prototype);
ObjectSetPrototypeOf(PassThrough, Transform);

function PassThrough(options) {
    if (!(this instanceof PassThrough)) return new PassThrough(options);

    Transform.call(this, options);
}

PassThrough.prototype._transform = function (chunk, encoding, cb) {
    cb(null, chunk);
};
