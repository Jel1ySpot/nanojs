import native from "njs:native/std";
import { validateString } from "../validators.js";

export function parseEnv(content) {
    validateString(content, "content");
    return native.process.parseEnv(content);
}
