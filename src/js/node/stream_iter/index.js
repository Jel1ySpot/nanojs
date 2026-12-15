import * as protocols from "./protocol.js";
import * as consumers from "./consumers.js";
import * as transforms from "./transform.js";
import * as interop from "./interop.js";
import { from, fromSync } from "./from.js";

const Stream = Object.freeze({ from, fromSync, ...consumers, ...transforms, ...protocols });
export default { Stream, ...Stream, ...interop };
