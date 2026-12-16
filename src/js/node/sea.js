import { codedError } from "./errors.js";
import { validateString } from "./validators.js";

// NJSAP2 packages use a different container from Node SEA binaries.
function isSea() {
    return false;
}
function unavailable() {
    throw codedError(
        "ERR_NOT_IN_SINGLE_EXECUTABLE_APPLICATION",
        "Operation cannot be invoked when not in a single-executable application"
    );
}
function getRawAsset(key) {
    validateString(key, "key");
    unavailable();
}
function getAsset(key, encoding) {
    validateString(key, "key");
    if (encoding !== undefined) validateString(encoding, "encoding");
    unavailable();
}
function getAssetAsBlob(key) {
    validateString(key, "key");
    unavailable();
}
function getAssetKeys() {
    unavailable();
}
export default { isSea, getAsset, getRawAsset, getAssetAsBlob, getAssetKeys };
