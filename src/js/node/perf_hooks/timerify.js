import nativePerf from "njs:native/perf";
const clockNow = nativePerf.now;
import { validateFunction, validateObject } from "../validators.js";
import { invalidArgType } from "../errors.js";
import { RecordableHistogram } from "./histogram.js";
import { notifyObservers } from "./observer.js";
import { createEntry, PerformanceFunctionEntry } from "./entries.js";
export function timerify(fn, options = {}) {
    validateFunction(fn, "fn");
    validateObject(options, "options");
    const { histogram } = options;
    if (histogram !== undefined && !(histogram instanceof RecordableHistogram))
        throw invalidArgType("options.histogram", "RecordableHistogram", histogram);
    function wrapped(...args) {
        const startTime = clockNow();
        const finish = () => {
            const duration = clockNow() - startTime;
            histogram?.record(Math.max(1, Math.round(duration * 1e6)));
            const entry = createEntry(PerformanceFunctionEntry.prototype, {
                name: fn.name,
                entryType: "function",
                startTime,
                duration,
                detail: args,
            });
            for (let i = 0; i < args.length; i++) entry[i] = args[i];
            notifyObservers(entry);
        };
        const result = new.target
            ? Reflect.construct(fn, args, new.target === wrapped ? fn : new.target)
            : Reflect.apply(fn, this, args);
        if (result && typeof result.finally === "function") return result.finally(finish);
        finish();
        return result;
    }
    Object.defineProperties(wrapped, {
        name: { value: "timerified " + fn.name, configurable: true },
        length: { value: fn.length, configurable: true },
    });
    return wrapped;
}
