import { Performance, performance } from "./perf_hooks/performance.js";
import {
    PerformanceEntry,
    PerformanceMark,
    PerformanceMeasure,
    PerformanceResourceTiming,
} from "./perf_hooks/entries.js";
import { PerformanceObserver, PerformanceObserverEntryList } from "./perf_hooks/observer.js";
import {
    createHistogram,
    createSlidingWindowHistogram,
    importHistogram,
    monitorEventLoopDelay,
} from "./perf_hooks/histogram.js";
import { eventLoopUtilization } from "./perf_hooks/timing.js";
import { timerify } from "./perf_hooks/timerify.js";
const constants = Object.freeze({
    NODE_PERFORMANCE_GC_MAJOR: 4,
    NODE_PERFORMANCE_GC_MINOR: 1,
    NODE_PERFORMANCE_GC_MINOR_MARK_SWEEP: 2,
    NODE_PERFORMANCE_GC_INCREMENTAL: 8,
    NODE_PERFORMANCE_GC_WEAKCB: 16,
    NODE_PERFORMANCE_GC_FLAGS_NO: 0,
    NODE_PERFORMANCE_GC_FLAGS_CONSTRUCT_RETAINED: 2,
    NODE_PERFORMANCE_GC_FLAGS_FORCED: 4,
    NODE_PERFORMANCE_GC_FLAGS_SYNCHRONOUS_PHANTOM_PROCESSING: 8,
    NODE_PERFORMANCE_GC_FLAGS_ALL_AVAILABLE_GARBAGE: 16,
    NODE_PERFORMANCE_GC_FLAGS_ALL_EXTERNAL_MEMORY: 32,
    NODE_PERFORMANCE_GC_FLAGS_SCHEDULE_IDLE: 64,
});

const perfHooks = {
    Performance,
    PerformanceEntry,
    PerformanceMark,
    PerformanceMeasure,
    PerformanceObserver,
    PerformanceObserverEntryList,
    PerformanceResourceTiming,
    constants,
    createHistogram,
    createSlidingWindowHistogram,
    eventLoopUtilization,
    importHistogram,
    monitorEventLoopDelay,
    performance,
    timerify,
};

export default perfHooks;
