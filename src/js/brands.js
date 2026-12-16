export const getter = (prototype, name) => {
        if (!prototype) return null;
        const descriptor = Object.getOwnPropertyDescriptor(prototype, name);
        return descriptor && typeof descriptor.get === "function" ? descriptor.get : null;
    };
export const brand = (intrinsic, value) => {
        if (value == null) return false;
        try {
            intrinsic.call(value);
            return true;
        } catch (_) {
            return false;
        }
    };

    const dataViewByteLength = getter(DataView.prototype, "byteLength");
    const arrayBufferByteLength = getter(ArrayBuffer.prototype, "byteLength");
    const sharedArrayBufferByteLength =
        typeof SharedArrayBuffer === "function"
            ? getter(SharedArrayBuffer.prototype, "byteLength")
            : null;
export const isArrayBuffer = (value) =>
        arrayBufferByteLength !== null && brand(arrayBufferByteLength, value);
export const isSharedArrayBuffer = (value) =>
        sharedArrayBufferByteLength !== null && brand(sharedArrayBufferByteLength, value);
export const isDataView = (value) => dataViewByteLength !== null && brand(dataViewByteLength, value);
