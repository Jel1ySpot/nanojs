// Adapted from Node.js v24.24.0 lib/internal/streams/iter/types.js (MIT; see ../LICENSE.node).
import * as depPrimordials from "../../streams/intrinsics.js";

const { SymbolFor } = depPrimordials;

const toStreamable = SymbolFor("Stream.toStreamable");

const toAsyncStreamable = SymbolFor("Stream.toAsyncStreamable");

const broadcastProtocol = SymbolFor("Stream.broadcastProtocol");

const shareProtocol = SymbolFor("Stream.shareProtocol");

const shareSyncProtocol = SymbolFor("Stream.shareSyncProtocol");

const drainableProtocol = SymbolFor("Stream.drainableProtocol");

const kValidatedTransform = Symbol("kValidatedTransform");

const kValidatedSource = Symbol("kValidatedSource");

export default {
    broadcastProtocol,
    drainableProtocol,
    kValidatedSource,
    kValidatedTransform,
    shareProtocol,
    shareSyncProtocol,
    toAsyncStreamable,
    toStreamable,
};
