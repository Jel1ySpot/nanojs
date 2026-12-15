import runtime from "njs:native/runtime";
import { defineGlobal, lazyGlobal } from "./globals.js";
import process from "./node/process.js";

defineGlobal("global", globalThis, true);
lazyGlobal("Buffer", () => runtime.load("node/buffer.js").Buffer);
defineGlobal("process", process);
