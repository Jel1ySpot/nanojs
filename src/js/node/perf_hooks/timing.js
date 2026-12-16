import nativePerf from "njs:native/perf";
const clockNow = nativePerf.now;
import { PerformanceEntry } from "./entries.js";
function getLoopStats() {
    return nativePerf.loopStats();
}
function eventLoopUtilization(util1, util2) {
    return utilization(getLoopStats(), util1, util2);
}
export function utilization(stats, util1, util2) {
    if (!stats.started) {
        return { idle: 0, active: 0, utilization: 0 };
    }
    const idle = stats.idle;
    const elapsed = stats.elapsed;
    const active = elapsed > idle ? elapsed - idle : 0;

    if (util2) {
        const idleDelta = util1.idle - util2.idle;
        const activeDelta = util1.active - util2.active;
        return {
            idle: idleDelta,
            active: activeDelta,
            utilization: activeDelta / (idleDelta + activeDelta),
        };
    }
    if (util1 === undefined) {
        return {
            idle,
            active,
            utilization: active / (idle + active),
        };
    }
    const idleDelta = idle - util1.idle;
    const activeDelta = active - util1.active;
    return {
        idle: idleDelta,
        active: activeDelta,
        utilization: activeDelta / (idleDelta + activeDelta),
    };
}

const { nodeStart, v8Start, environment } = nativePerf;
const nodeTimingPrototype = Object.create(PerformanceEntry.prototype);
nodeTimingPrototype.toJSON = function toJSON() {
    return {
        name: "node",
        entryType: "node",
        startTime: 0,
        duration: clockNow(),
        nodeStart,
        v8Start,
        bootstrapComplete: nodeTiming.bootstrapComplete,
        environment,
        loopStart: nodeTiming.loopStart,
        loopExit: nodeTiming.loopExit,
        idleTime: nodeTiming.idleTime,
    };
};

const nodeTiming = Object.create(nodeTimingPrototype);
Object.defineProperties(nodeTiming, {
    name: {
        enumerable: true,
        configurable: true,
        value: "node",
    },
    entryType: {
        enumerable: true,
        configurable: true,
        value: "node",
    },
    startTime: {
        enumerable: true,
        configurable: true,
        value: 0,
    },
    duration: {
        enumerable: true,
        configurable: true,
        get() {
            return clockNow();
        },
    },
    nodeStart: {
        enumerable: true,
        configurable: true,
        get() {
            return nodeStart;
        },
    },
    v8Start: {
        enumerable: true,
        configurable: true,
        get() {
            return v8Start;
        },
    },
    environment: {
        enumerable: true,
        configurable: true,
        get() {
            return environment;
        },
    },
    loopStart: {
        enumerable: true,
        configurable: true,
        get() {
            const stats = getLoopStats();
            return stats.started ? stats.start : -1;
        },
    },
    loopExit: {
        enumerable: true,
        configurable: true,
        get() {
            const stats = getLoopStats();
            if (!stats.exited) return -1;
            return stats.start + stats.exitOffset;
        },
    },
    bootstrapComplete: {
        enumerable: true,
        configurable: true,
        get() {
            return nativePerf.bootstrapComplete();
        },
    },
    idleTime: {
        enumerable: true,
        configurable: true,
        get() {
            return getLoopStats().idle;
        },
    },
    uvMetricsInfoBigInt: {
        configurable: true,
        get() {
            const { loopCount, events, eventsWaiting } = this.uvMetricsInfo;
            return {
                loopCount: BigInt(loopCount),
                events: BigInt(events),
                eventsWaiting: BigInt(eventsWaiting),
            };
        },
    },
    uvMetricsInfo: {
        enumerable: true,
        configurable: true,
        get() {
            const stats = getLoopStats();
            return {
                loopCount: stats.started ? stats.loopCount : 0,
                events: stats.started ? stats.events : 0,
                eventsWaiting: stats.started ? stats.eventsWaiting : 0,
            };
        },
    },
});
export { nodeTiming, eventLoopUtilization };
