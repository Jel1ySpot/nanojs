import web from "../streams/web.js";
import { CompressionStream, DecompressionStream } from "./stream_web/compression.js";

export default { ...web, CompressionStream, DecompressionStream };
