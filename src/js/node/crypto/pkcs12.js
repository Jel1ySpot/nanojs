import native from "njs:native/crypto";
import { bufferView } from "../../byte_views.js";
import { invalidArgType, codedError } from "../errors.js";
import { validateObject } from "../validators.js";
import { createPrivateKey } from "./keys.js";
import { X509Certificate } from "./x509.js";
function bytes(value, name) {
    const result = bufferView(value);
    if (!result)
        throw invalidArgType(name, ["ArrayBuffer", "Buffer", "TypedArray", "DataView"], value);
    return result;
}
export function parsePKCS12(input, options = {}) {
    const data = bytes(input, "bundle");
    validateObject(options, "options");
    const { passphrase = "" } = options;
    const pass =
        typeof passphrase === "string"
            ? passphrase
            : new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
                  bytes(passphrase, "options.passphrase")
              );
    if (pass.includes("\0"))
        throw codedError(
            "ERR_INVALID_ARG_VALUE",
            "The property 'options.passphrase' must not contain null bytes",
            TypeError
        );
    const { key, cert, ca } = native.parsePKCS12(data, pass);
    return {
        privateKey: key ? createPrivateKey({ key, format: "der", type: "pkcs8" }) : null,
        certificate: cert ? new X509Certificate(cert) : null,
        additionalCertificates: ca.map((value) => new X509Certificate(value)),
    };
}
