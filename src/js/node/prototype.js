import runtime from "njs:native/runtime";
export function configurePrototype(realm) {
    if (!runtime.disableProto) return;
    const proto = realm.Object.prototype;
    if (runtime.disableProto === "delete") delete proto.__proto__;
    else {
        const ErrorType = realm.Error;
        function denied() {
            const error = new ErrorType(
                "Accessing Object.prototype.__proto__ has been disallowed with --disable-proto=throw"
            );
            error.code = "ERR_PROTO_ACCESS";
            throw error;
        }
        Object.defineProperty(proto, "__proto__", { get: denied, set: denied, configurable: true });
    }
}
