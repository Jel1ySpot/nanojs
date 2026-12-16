export function isPq(type) {
    return /^(?:ml-(?:dsa-(?:44|65|87)|kem-(?:512|768|1024))|slh-dsa-(?:sha2|shake)-(?:128|192|256)[fs])$/.test(
        type
    );
}
const identifiers = {
    "ml-dsa-44": [3, 17],
    "ml-dsa-65": [3, 18],
    "ml-dsa-87": [3, 19],
    "ml-kem-512": [4, 1],
    "ml-kem-768": [4, 2],
    "ml-kem-1024": [4, 3],
};
// The ML private key field is the context-specific [0] seed choice.
export function seedPkcs8(type, seed) {
    const [family, index] = identifiers[type];
    const der = new Uint8Array(22 + seed.length);
    der.set([
        48,
        der.length - 2,
        2,
        1,
        0,
        48,
        11,
        6,
        9,
        96,
        134,
        72,
        1,
        101,
        3,
        4,
        family,
        index,
        4,
        seed.length + 2,
        128,
        seed.length,
    ]);
    der.set(seed, 22);
    return der;
}
export function pqLabel(type) {
    return type.startsWith("slh-")
        ? type.slice(0, -1).toUpperCase() + type.at(-1)
        : type.toUpperCase();
}
