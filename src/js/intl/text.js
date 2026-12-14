// Intl.Collator and Intl.Segmenter.
//
// The ICU work (collation weights, break iteration) lives in the native text
// backend.  This file implements ECMA-402 synchronization, option
// normalization, prototype shapes, brands, and the segment iterators.
import C from "./core.js";

function install() {
    const Intl = C.Intl;
    const collatorSlots = new WeakMap();
    const segmenterSlots = new WeakMap();
    const segmentsSlots = new WeakMap();
    const segmentIteratorSlots = new WeakMap();

    function isObject(value) {
        return (typeof value === "object" && value !== null) || typeof value === "function";
    }

    function requireSlot(map, receiver, message) {
        if (!isObject(receiver)) {
            throw new TypeError(message);
        }
        const slots = map.get(receiver);
        if (slots === undefined) {
            throw new TypeError(message);
        }
        return slots;
    }

    // OrdinaryCreateFromConstructor uses %Intl.<Ctor>.prototype% from the realm
    // of NewTarget when NewTarget.prototype is not an object.  A JavaScript
    // layer cannot inspect another realm's intrinsics, but when the engine uses
    // a shared Intl object (and for ordinary same-realm construction) the
    // current realm's prototype is the correct default.
    function applyDefaultPrototype(object, newTarget, defaultPrototype) {
        if (newTarget === undefined) {
            return;
        }
        if (!isObject(newTarget.prototype) && Object.getPrototypeOf(object) !== defaultPrototype) {
            Object.setPrototypeOf(object, defaultPrototype);
        }
    }

    function getStringOption(options, key) {
        const value = options[key];
        if (value === undefined) {
            return undefined;
        }
        return C.toString(value);
    }

    function getBooleanOption(options, key) {
        const value = options[key];
        if (value === undefined) {
            return undefined;
        }
        return !!value;
    }

    function isWellFormedCollation(value) {
        if (value.length < 3 || value.length > 8) {
            return false;
        }
        for (let index = 0; index < value.length; index++) {
            const code = value.charCodeAt(index);
            const digit = code >= 0x30 && code <= 0x39;
            const upper = code >= 0x41 && code <= 0x5a;
            const lower = code >= 0x61 && code <= 0x7a;
            if (!digit && !upper && !lower) {
                return false;
            }
        }
        return true;
    }

    function isAsciiAlphaCode(code) {
        return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
    }

    function isAsciiDigitCode(code) {
        return code >= 0x30 && code <= 0x39;
    }

    function isAlphaSubtag(part, minimum, maximum) {
        if (part.length < minimum || part.length > maximum) {
            return false;
        }
        for (let index = 0; index < part.length; index++) {
            if (!isAsciiAlphaCode(part.charCodeAt(index))) {
                return false;
            }
        }
        return true;
    }

    function isDigitSubtag(part, length) {
        if (part.length !== length) {
            return false;
        }
        for (let index = 0; index < part.length; index++) {
            if (!isAsciiDigitCode(part.charCodeAt(index))) {
                return false;
            }
        }
        return true;
    }

    function isAlnumSubtag(part, minimum, maximum) {
        if (part.length < minimum || part.length > maximum) {
            return false;
        }
        for (let index = 0; index < part.length; index++) {
            const code = part.charCodeAt(index);
            if (!isAsciiAlphaCode(code) && !isAsciiDigitCode(code)) {
                return false;
            }
        }
        return true;
    }

    // Returns the subtag index of a real Unicode extension singleton, or -1.
    // Scanning language/script/region/variants is required so that sequence-like
    // subtags inside a private-use tag (`de-x-u-co-phonebk`) are not mistaken for
    // a Unicode extension.  Deliberately avoids regular expressions: constructing
    // a Collator must not mutate the legacy RegExp statics.
    function unicodeExtensionIndex(lower) {
        const parts = lower.split("-");
        if (parts.length < 2 || parts[0].length === 1) {
            return -1;
        }
        let index = 1;
        if (index < parts.length && isAlphaSubtag(parts[index], 4, 4)) {
            index++;
        }
        if (index < parts.length) {
            const region = parts[index];
            if (isAlphaSubtag(region, 2, 2) || isDigitSubtag(region, 3)) {
                index++;
            }
        }
        while (index < parts.length) {
            const part = parts[index];
            if (part.length === 1) {
                return part === "u" ? index : -1;
            }
            const variant =
                isAlnumSubtag(part, 5, 8) ||
                (part.length === 4 &&
                    isAlnumSubtag(part, 4, 4) &&
                    part.charCodeAt(0) >= 0x30 &&
                    part.charCodeAt(0) <= 0x39);
            if (!variant) {
                return -1;
            }
            index++;
        }
        return -1;
    }

    // Parses the relevant Unicode extension keys out of a negotiated locale.
    // Attributes and unrelated keys are intentionally discarded: ECMA-402 only
    // carries collation, numeric, and caseFirst into Collator resolved options.
    function parseUnicodeExtension(locale) {
        const result = { co: "", kn: "none", kf: "none" };
        const lower = locale.toLowerCase();
        const start = unicodeExtensionIndex(lower);
        if (start < 0) {
            return result;
        }
        const parts = lower.split("-");
        let index = start + 1;
        // Attributes are 3..8 character subtags before the first 2 character key.
        while (index < parts.length && parts[index].length !== 2) {
            index++;
        }
        while (index < parts.length) {
            const key = parts[index++];
            const values = [];
            while (index < parts.length && parts[index].length !== 2) {
                values.push(parts[index++]);
            }
            if (key === "co" && values.length !== 0) {
                result.co = values.join("-");
            } else if (key === "kn") {
                if (values.length === 0 || (values.length === 1 && values[0] === "true")) {
                    result.kn = "true";
                } else if (values.length === 1 && values[0] === "false") {
                    result.kn = "false";
                }
            } else if (key === "kf") {
                if (
                    values.length === 1 &&
                    (values[0] === "upper" || values[0] === "lower" || values[0] === "false")
                ) {
                    result.kf = values[0];
                }
            }
        }
        return result;
    }

    // The shared locale bridge reports the negotiated locale as a single tag.
    // For a primitive requested locale, non-Unicode extension groups (notably
    // private use) can be removed before resolution so that sequence-like
    // subtags such as `de-x-u-co-phonebk` never become a Unicode extension.
    // Only primitive strings are inspected: re-reading array-like locales would
    // add observable accesses beyond CanonicalizeLocaleList.
    function sanitizeRequestedLocales(locales) {
        if (typeof locales !== "string") {
            return locales;
        }
        let canonical;
        try {
            const list = C.canonicalLocales(locales);
            canonical = list.length === 1 ? list[0] : undefined;
        } catch (error) {
            return locales;
        }
        if (canonical === undefined) {
            return locales;
        }
        const parts = canonical.split("-");
        let index = 1;
        if (index < parts.length && isAlphaSubtag(parts[index], 4, 4)) {
            index++;
        }
        if (
            index < parts.length &&
            (isAlphaSubtag(parts[index], 2, 2) || isDigitSubtag(parts[index], 3))
        ) {
            index++;
        }
        while (index < parts.length) {
            const part = parts[index];
            if (part.length === 1) {
                break;
            }
            const variant =
                isAlnumSubtag(part, 5, 8) ||
                (part.length === 4 &&
                    isAlnumSubtag(part, 4, 4) &&
                    part.charCodeAt(0) >= 0x30 &&
                    part.charCodeAt(0) <= 0x39);
            if (!variant) {
                return locales;
            }
            index++;
        }
        if (index >= parts.length || parts[index] === "u") {
            return locales;
        }
        return parts.slice(0, index).join("-");
    }

    function buildLocale(base, co, kn, kf) {
        const keys = [];
        if (co !== "") {
            keys.push("co-" + co);
        }
        if (kf !== "none") {
            keys.push("kf-" + kf);
        }
        if (kn === "true") {
            keys.push("kn");
        } else if (kn === "false") {
            keys.push("kn-false");
        }
        return keys.length === 0 ? base : base + "-u-" + keys.join("-");
    }

    function makeCompareFunction(slots) {
        const compare = (left, right) => {
            const leftString = C.toString(left);
            const rightString = C.toString(right);
            return C.call("text", "collate", [
                slots.dataLocale,
                slots.selected,
                slots.kn,
                slots.kf,
                slots.usage,
                slots.sensitivity,
                slots.ignorePunctuation ? "true" : "false",
                slots.numeric ? "true" : "false",
                slots.caseFirst,
                C.utf16Hex(leftString),
                C.utf16Hex(rightString),
            ]);
        };
        Object.defineProperty(compare, "name", { value: "" });
        return compare;
    }

    function Collator() {
        if (new.target === undefined) {
            return new Collator(arguments[0], arguments[1]);
        }
        applyDefaultPrototype(this, new.target, Collator.prototype);
        const locales = arguments[0];
        let options = C.options(arguments[1]);
        const usage = C.stringOption(options, "usage", ["sort", "search"], "sort");
        const resolved = C.resolve(sanitizeRequestedLocales(locales), options, "Collator");

        const collationOption = getStringOption(options, "collation");
        if (collationOption !== undefined && !isWellFormedCollation(collationOption)) {
            throw new RangeError("Invalid collation : " + collationOption);
        }

        const numericOption = getBooleanOption(options, "numeric");
        const caseFirstOption = getStringOption(options, "caseFirst");
        if (
            caseFirstOption !== undefined &&
            caseFirstOption !== "upper" &&
            caseFirstOption !== "lower" &&
            caseFirstOption !== "false"
        ) {
            throw new RangeError(
                "Value " +
                    caseFirstOption +
                    " out of range for Intl.Collator options " +
                    "property caseFirst"
            );
        }
        const sensitivity = C.stringOption(
            options,
            "sensitivity",
            ["base", "accent", "case", "variant"],
            "variant"
        );
        const ignorePunctuationOption = getBooleanOption(options, "ignorePunctuation");

        const extension = parseUnicodeExtension(resolved.locale);
        const result = C.call("text", "resolve", [
            resolved.dataLocale,
            extension.co,
            extension.kn,
            extension.kf,
            collationOption === undefined ? "" : collationOption,
            collationOption === undefined ? "0" : "1",
            numericOption === undefined ? "none" : numericOption ? "true" : "false",
            caseFirstOption === undefined ? "none" : caseFirstOption,
            ignorePunctuationOption === undefined
                ? "none"
                : ignorePunctuationOption
                  ? "true"
                  : "false",
            usage,
        ]);

        // ECMA-402 only reflects a Unicode extension value in the resolved locale
        // when that extension value was the one ultimately used.  An explicit
        // option that differs (or an unsupported option falling back to the
        // extension) does not add or retain unrelated keywords.
        let localeCollation = "";
        if (usage !== "search" && extension.co !== "" && result.co === extension.co) {
            localeCollation = extension.co;
        }
        let localeNumeric = "none";
        if (
            extension.kn !== "none" &&
            (numericOption === undefined || numericOption === (extension.kn === "true"))
        ) {
            localeNumeric = extension.kn;
        }
        let localeCaseFirst = "none";
        if (
            extension.kf !== "none" &&
            (caseFirstOption === undefined || caseFirstOption === extension.kf)
        ) {
            localeCaseFirst = extension.kf;
        }

        collatorSlots.set(this, {
            dataLocale: resolved.dataLocale,
            locale: buildLocale(
                resolved.dataLocale,
                localeCollation,
                localeNumeric,
                localeCaseFirst
            ),
            selected: result.co,
            kn: result.kn,
            kf: result.kf,
            usage,
            sensitivity,
            ignorePunctuation: result.ignorePunctuation,
            collation: result.collation,
            numeric: result.numeric,
            caseFirst: result.caseFirst,
            compare: undefined,
        });
    }

    const collatorMethods = {
        resolvedOptions() {
            const slots = requireSlot(
                collatorSlots,
                this,
                "Method Intl.Collator.prototype.resolvedOptions called on " +
                    "incompatible receiver"
            );
            return {
                locale: slots.locale,
                usage: slots.usage,
                sensitivity: slots.sensitivity,
                ignorePunctuation: slots.ignorePunctuation,
                collation: slots.collation,
                numeric: slots.numeric,
                caseFirst: slots.caseFirst,
            };
        },
    };

    const collatorStaticMethods = {
        supportedLocalesOf(locales) {
            return C.supported(locales, arguments[1], "Collator");
        },
    };

    const collatorPrototype = Collator.prototype;
    Object.defineProperty(Collator, "prototype", {
        writable: false,
        enumerable: false,
        configurable: false,
    });
    Object.defineProperty(collatorPrototype, "constructor", {
        value: Collator,
        writable: true,
        enumerable: false,
        configurable: true,
    });
    Object.defineProperty(collatorPrototype, "resolvedOptions", {
        value: collatorMethods.resolvedOptions,
        writable: true,
        enumerable: false,
        configurable: true,
    });

    const collatorAccessors = {
        get compare() {
            const slots = requireSlot(
                collatorSlots,
                this,
                "Method get Intl.Collator.prototype.compare called on " + "incompatible receiver"
            );
            if (slots.compare === undefined) {
                slots.compare = makeCompareFunction(slots);
            }
            return slots.compare;
        },
    };
    const compareDescriptor = Object.getOwnPropertyDescriptor(collatorAccessors, "compare");
    Object.defineProperty(collatorPrototype, "compare", {
        get: compareDescriptor.get,
        enumerable: false,
        configurable: true,
    });
    Object.defineProperty(Collator, "supportedLocalesOf", {
        value: collatorStaticMethods.supportedLocalesOf,
        writable: true,
        enumerable: false,
        configurable: true,
    });
    Object.defineProperty(collatorPrototype, Symbol.toStringTag, {
        value: "Intl.Collator",
        writable: false,
        enumerable: false,
        configurable: true,
    });

    function Segmenter() {
        if (new.target === undefined) {
            throw new TypeError("Constructor Intl.Segmenter requires 'new'");
        }
        applyDefaultPrototype(this, new.target, Segmenter.prototype);
        const locales = arguments[0];
        const options = C.options(arguments[1]);
        const resolved = C.resolve(locales, options, "Segmenter");
        const granularity = C.stringOption(
            options,
            "granularity",
            ["grapheme", "word", "sentence"],
            "grapheme"
        );
        segmenterSlots.set(this, {
            locale: resolved.dataLocale,
            dataLocale: resolved.dataLocale,
            granularity,
        });
    }

    const segmenterMethods = {
        resolvedOptions() {
            const slots = requireSlot(
                segmenterSlots,
                this,
                "Method Intl.Segmenter.prototype.resolvedOptions called on " +
                    "incompatible receiver"
            );
            return {
                locale: slots.locale,
                granularity: slots.granularity,
            };
        },
        segment(input) {
            const slots = requireSlot(
                segmenterSlots,
                this,
                "Method Intl.Segmenter.prototype.segment called on " + "incompatible receiver"
            );
            const string = C.toString(input);
            const data = C.call("text", "segment", [
                C.utf16Hex(string),
                slots.granularity,
                slots.dataLocale,
            ]);
            const segments = Object.create(segmentsPrototype);
            segmentsSlots.set(segments, {
                input: string,
                granularity: slots.granularity,
                boundaries: data.boundaries,
                wordLike: data.wordLike,
                // Iterators and containing() share the immutable boundary list; every
                // Segment Data object is created from the original input string.
                length: string.length,
            });
            return segments;
        },
    };

    const segmenterStaticMethods = {
        supportedLocalesOf(locales) {
            return C.supported(locales, arguments[1], "Segmenter");
        },
    };

    const segmenterPrototype = Segmenter.prototype;
    Object.defineProperty(Segmenter, "prototype", {
        writable: false,
        enumerable: false,
        configurable: false,
    });
    Object.defineProperty(segmenterPrototype, "constructor", {
        value: Segmenter,
        writable: true,
        enumerable: false,
        configurable: true,
    });
    Object.defineProperty(segmenterPrototype, "resolvedOptions", {
        value: segmenterMethods.resolvedOptions,
        writable: true,
        enumerable: false,
        configurable: true,
    });
    Object.defineProperty(segmenterPrototype, "segment", {
        value: segmenterMethods.segment,
        writable: true,
        enumerable: false,
        configurable: true,
    });
    Object.defineProperty(Segmenter, "supportedLocalesOf", {
        value: segmenterStaticMethods.supportedLocalesOf,
        writable: true,
        enumerable: false,
        configurable: true,
    });
    Object.defineProperty(segmenterPrototype, Symbol.toStringTag, {
        value: "Intl.Segmenter",
        writable: false,
        enumerable: false,
        configurable: true,
    });

    function segmentIndexFor(slots, index) {
        // Right-most boundary <= index.  Callers have already rejected indices
        // outside [0, length).
        const boundaries = slots.boundaries;
        let low = 0;
        let high = boundaries.length - 2;
        while (low < high) {
            const middle = (low + high + 1) >> 1;
            if (boundaries[middle] <= index) {
                low = middle;
            } else {
                high = middle - 1;
            }
        }
        return low;
    }

    function makeSegmentObject(slots, segmentIndex) {
        const start = slots.boundaries[segmentIndex];
        const end = slots.boundaries[segmentIndex + 1];
        const object = {
            segment: slots.input.slice(start, end),
            index: start,
            input: slots.input,
        };
        if (slots.granularity === "word") {
            object.isWordLike = slots.wordLike[segmentIndex];
        }
        return object;
    }

    function toIntegerOrInfinity(value) {
        const number = +value;
        if (number !== number) {
            return 0;
        }
        if (number === Infinity || number === -Infinity) {
            return number;
        }
        return Math.trunc(number);
    }

    const segmentsPrototype = {};
    const segmentsMethods = {
        containing(index) {
            const slots = requireSlot(
                segmentsSlots,
                this,
                "Method %Segments.prototype%.containing called on " + "incompatible receiver"
            );
            const integer = toIntegerOrInfinity(index);
            if (integer < 0 || integer >= slots.length) {
                return undefined;
            }
            const segmentIndex = segmentIndexFor(slots, integer);
            return makeSegmentObject(slots, segmentIndex);
        },
        [Symbol.iterator]() {
            const slots = requireSlot(
                segmentsSlots,
                this,
                "Method %Segments.prototype%[Symbol.iterator] called on " + "incompatible receiver"
            );
            const iterator = Object.create(segmentIteratorPrototype);
            segmentIteratorSlots.set(iterator, {
                segments: slots,
                index: 0,
            });
            return iterator;
        },
    };
    Object.defineProperty(segmentsPrototype, "containing", {
        value: segmentsMethods.containing,
        writable: true,
        enumerable: false,
        configurable: true,
    });
    Object.defineProperty(segmentsPrototype, Symbol.iterator, {
        value: segmentsMethods[Symbol.iterator],
        writable: true,
        enumerable: false,
        configurable: true,
    });

    const segmentIteratorPrototype = {};
    // Node/V8 chain the iterator through %IteratorPrototype% when the engine
    // exposes iterator helpers; QuickJS builds without one still get an
    // iterable iterator through the fallback method below.
    const IteratorConstructor = globalThis.Iterator;
    if (typeof IteratorConstructor === "function" && isObject(IteratorConstructor.prototype)) {
        Object.setPrototypeOf(segmentIteratorPrototype, IteratorConstructor.prototype);
    } else {
        // Without %IteratorPrototype%, supply @@iterator from a hidden parent so
        // the iterator prototype's own keys remain next + toStringTag, matching
        // V8's observable shape.
        const iterableBase = {};
        Object.defineProperty(iterableBase, Symbol.iterator, {
            value: function () {
                return this;
            },
            writable: true,
            enumerable: false,
            configurable: true,
        });
        Object.setPrototypeOf(segmentIteratorPrototype, iterableBase);
    }
    const segmentIteratorMethods = {
        next() {
            const state = requireSlot(
                segmentIteratorSlots,
                this,
                "Method %SegmentIterator.prototype%.next called on " + "incompatible receiver"
            );
            const slots = state.segments;
            if (state.index >= slots.boundaries.length - 1) {
                return { value: undefined, done: true };
            }
            const value = makeSegmentObject(slots, state.index);
            state.index++;
            return { value, done: false };
        },
    };
    Object.defineProperty(segmentIteratorPrototype, "next", {
        value: segmentIteratorMethods.next,
        writable: true,
        enumerable: false,
        configurable: true,
    });
    Object.defineProperty(segmentIteratorPrototype, Symbol.toStringTag, {
        value: "Segmenter String Iterator",
        writable: false,
        enumerable: false,
        configurable: true,
    });

    C.define("Collator", Collator);
    C.define("Segmenter", Segmenter);
}

install();
