import { Buffer } from "./buffer.js";
import { codedError, invalidArgType } from "./errors.js";

const maxUInt32 = 0xffffffff;
const fields = [
    [1, "headerTableSize", 4096],
    [2, "enablePush", true],
    [3, "maxConcurrentStreams", maxUInt32],
    [4, "initialWindowSize", 65535, 0, 0x7fffffff],
    [5, "maxFrameSize", 16384, 16384, 0xffffff],
    [6, "maxHeaderSize", 65535],
    [8, "enableConnectProtocol", false],
];

export function getDefaultSettings() {
    const result = Object.create(null);
    for (const [, name, value] of fields) result[name] = value;
    result.maxHeaderListSize = result.maxHeaderSize;
    return result;
}

function validate(name, value, boolean = false, min = 0, max = maxUInt32) {
    if (
        boolean
            ? typeof value !== "boolean"
            : typeof value !== "number" || value < min || value > max || !Number.isFinite(value)
    )
        throw codedError(
            "ERR_HTTP2_INVALID_SETTING_VALUE",
            'Invalid value for setting "' + name + '": ' + value,
            boolean ? TypeError : RangeError
        );
}

export function getPackedSettings(settings = {}) {
    if (!settings || typeof settings !== "object" || Array.isArray(settings))
        throw invalidArgType("settings", "of type object", settings);
    const values = [];
    for (const [id, name, initial, min, max] of fields) {
        const key = id === 6 && settings.maxHeaderSize === undefined ? "maxHeaderListSize" : name;
        const value = settings[key];
        if (value === undefined) continue;
        validate(key, value, typeof initial === "boolean", min, max);
        values.push([id, Number(value)]);
    }
    if (settings.customSettings !== undefined) {
        const custom = Object.entries(settings.customSettings);
        if (custom.length > 10)
            throw codedError(
                "ERR_HTTP2_TOO_MANY_CUSTOM_SETTINGS",
                "Only 10 custom settings are allowed"
            );
        for (const [key, value] of custom) {
            validate("customSettings:id", Number(key), false, 0, 65535);
            validate("customSettings:value", value);
            values.push([Number(key), value]);
        }
    }
    const bytes = Buffer.alloc(values.length * 6);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let i = 0; i < values.length; i++) {
        view.setUint16(i * 6, values[i][0]);
        view.setUint32(i * 6 + 2, values[i][1]);
    }
    return bytes;
}

export function getUnpackedSettings(buf, options) {
    if (!ArrayBuffer.isView(buf) || buf instanceof DataView)
        throw invalidArgType("buf", "an instance of Buffer or TypedArray", buf);
    if (buf.length % 6)
        throw codedError(
            "ERR_HTTP2_INVALID_PACKED_SETTINGS_LENGTH",
            "Packed settings length must be a multiple of six",
            RangeError
        );
    const bytes = buf instanceof Uint8Array ? buf : Uint8Array.from(buf);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const result = {};
    for (let offset = 0; offset < bytes.length; offset += 6) {
        const id = view.getUint16(offset);
        const value = view.getUint32(offset + 2);
        const field = fields.find((entry) => entry[0] === id);
        if (!field) {
            (result.customSettings ??= {})[id] = value;
            continue;
        }
        const [, name, initial, min, max] = field;
        const boolean = typeof initial === "boolean";
        result[name] = boolean ? !!value : value;
        if (options?.validate) validate(name, result[name], boolean, min, max);
        if (id === 6) result.maxHeaderListSize = value;
    }
    return result;
}
