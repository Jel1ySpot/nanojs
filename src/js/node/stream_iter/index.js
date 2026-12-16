// Adapted from Node.js v24.24.0 lib/stream/iter.js (MIT; see ../LICENSE.node).
import * as depPrimordials from "../../streams/intrinsics.js";
import * as depHelpers from "../stream/helpers.js";
import depTypes from "./types.js";
import depPush from "./push.js";
import depDuplex from "./duplex.js";
import depFrom from "./from.js";
import depPull from "./pull.js";
import depConsumers from "./consumers.js";
import depClassic from "./classic.js";
import depBroadcast from "./broadcast.js";
import depShare from "./share.js";

const { ObjectFreeze } = depPrimordials;

const { emitExperimentalWarning } = depHelpers;
emitExperimentalWarning("stream/iter");

const {
    toStreamable,
    toAsyncStreamable,
    broadcastProtocol,
    shareProtocol,
    shareSyncProtocol,
    drainableProtocol,
} = depTypes;

const { push } = depPush;
const { duplex } = depDuplex;
const { from, fromSync } = depFrom;

const { pull, pullSync, pipeTo, pipeToSync } = depPull;

const {
    bytes,
    bytesSync,
    text,
    textSync,
    arrayBuffer,
    arrayBufferSync,
    array,
    arraySync,
    tap,
    tapSync,
    merge,
    ondrain,
} = depConsumers;

const { fromReadable, fromWritable, toReadable, toReadableSync, toWritable } = depClassic;

const { broadcast, Broadcast } = depBroadcast;
const { share, shareSync, Share, SyncShare } = depShare;

const Stream = ObjectFreeze({
    push,
    duplex,
    from,
    fromSync,

    pull,
    pullSync,

    pipeTo,
    pipeToSync,

    bytes,
    text,
    arrayBuffer,
    array,

    bytesSync,
    textSync,
    arrayBufferSync,
    arraySync,

    merge,

    broadcast,

    share,
    shareSync,

    tap,
    tapSync,

    ondrain,

    toStreamable,
    toAsyncStreamable,
    broadcastProtocol,
    shareProtocol,
    shareSyncProtocol,
    drainableProtocol,
});

export default {
    Stream,

    toStreamable,
    toAsyncStreamable,
    broadcastProtocol,
    shareProtocol,
    shareSyncProtocol,
    drainableProtocol,

    push,
    duplex,
    from,
    fromSync,

    pull,
    pullSync,
    pipeTo,
    pipeToSync,

    bytes,
    text,
    arrayBuffer,
    array,

    bytesSync,
    textSync,
    arrayBufferSync,
    arraySync,

    merge,

    broadcast,
    Broadcast,
    share,
    shareSync,
    Share,
    SyncShare,

    tap,
    tapSync,
    ondrain,

    fromReadable,
    fromWritable,
    toReadable,
    toReadableSync,
    toWritable,
};
