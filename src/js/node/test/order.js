import { validateInteger, validateBoolean } from "../validators.js";
import { invalidArgValue } from "../errors.js";

export function seedFor(options) {
    const { randomSeed, randomize } = options;
    if (randomize !== undefined) validateBoolean(randomize, "options.randomize");
    if (randomSeed !== undefined) validateInteger(randomSeed, "options.randomSeed", 0, 0xffffffff);
    if (!randomize && randomSeed === undefined) return;
    const incompatible = options.watch
        ? "watch"
        : options.rerunFailuresFilePath
          ? "rerun failures"
          : undefined;
    if (incompatible) {
        const key = randomize ? "randomize" : "randomSeed";
        throw invalidArgValue(
            "options." + key,
            options[key],
            "is not supported with " + incompatible + " mode"
        );
    }
    return randomSeed ?? Math.floor(Math.random() * 0x100000000);
}

// Mulberry32, as used by Node's test runner. Each parent owns its sequence.
export function draw(seed) {
    return (size) => {
        seed = (seed + 0x6d2b79f5) | 0;
        let x = Math.imul(seed ^ (seed >>> 15), seed | 1);
        x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
        return Math.floor((((x ^ (x >>> 14)) >>> 0) / 0x100000000) * size);
    };
}

export function ordered(items, seed) {
    if (seed === undefined || items.length < 2) return items;
    const next = draw(seed);
    const remaining = items.slice();
    return items.map(() => remaining.splice(next(remaining.length), 1)[0]);
}

export function siblingQueue(seed, concurrency) {
    const next = seed === undefined ? undefined : draw(seed);
    const pending = [];
    const limit = concurrency === true ? Infinity : concurrency || 1;
    let active = 0;
    function drain() {
        while (active < limit && pending.length) {
            const index = next && pending.length > 1 ? next(pending.length) : 0;
            const [entry] = pending.splice(index, 1);
            active++;
            run(entry);
        }
    }
    async function run(entry) {
        try {
            entry.resolve(await entry.start());
        } catch (error) {
            entry.reject(error);
        } finally {
            active--;
            drain();
        }
    }
    return (start) =>
        new Promise((resolve, reject) => {
            pending.push({ start, resolve, reject });
            if (!next) drain();
            else if (pending.length === 1) Promise.resolve().then(drain);
        });
}
