// Adapted from Node.js v24.24.0 lib/stream/promises.js (MIT; see ../LICENSE.node).
import * as depPrimordials from "../../streams/intrinsics.js";
import depUtils from "./utils.js";
import depPipeline from "./pipeline.js";
import depEndOfStream from "./end-of-stream.js";

const { ArrayIsArray, ArrayPrototypePop } = depPrimordials;

const { isIterable, isNodeStream, isWebStream } = depUtils;

const { pipelineImpl: pl } = depPipeline;
const { finished } = depEndOfStream;

function pipeline(...streams) {
    return new Promise((resolve, reject) => {
        let signal;
        let end;
        const lastArg = streams[streams.length - 1];
        if (
            lastArg &&
            typeof lastArg === "object" &&
            !isNodeStream(lastArg) &&
            !isIterable(lastArg) &&
            !isWebStream(lastArg)
        ) {
            const options = ArrayPrototypePop(streams);
            signal = options.signal;
            end = options.end;
        }

        let lastStream = streams[streams.length - 1];
        if (streams.length === 1 && ArrayIsArray(streams[0])) {
            lastStream = streams[0][streams[0].length - 1];
        }

        const stream = pl(
            streams,
            (err, value) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(value);
                }
            },
            { signal, end }
        );

        if (typeof lastStream === "function" && stream.readable) {
            stream.resume();
        }
    });
}

export default {
    finished,
    pipeline,
};
