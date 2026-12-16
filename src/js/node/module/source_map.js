import { validateObject } from "../validators.js";

const BASE64_DIGITS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64_VALUES = Object.create(null);
const kParseMappingPayload = Symbol("parseMappingPayload");
const kParseMap = Symbol("parseMap");
const kValidate = Symbol("validateCachedMap");
for (let index = 0; index < BASE64_DIGITS.length; index += 1) {
    BASE64_VALUES[BASE64_DIGITS[index]] = index;
}

class StringCharIterator {
    constructor(string, validate) {
        this.string = string;
        this.validate = validate;
        this.position = 0;
    }
    next() {
        return this.string[this.position++];
    }
    peek() {
        return this.string[this.position];
    }
    hasNext() {
        return this.position < this.string.length;
    }
}

function isMappingSeparator(char) {
    return char === "," || char === ";" || char === undefined;
}

function decodeVLQ(iterator) {
    let result = 0;
    let shift = 0;
    let digit;
    do {
        digit = BASE64_VALUES[iterator.next()];
        if (iterator.validate && (digit === undefined || (shift === 30 && digit > 3))) {
            throw new SyntaxError("Invalid source map VLQ");
        }
        result += (digit & 31) << shift;
        shift += 5;
    } while (digit & 32);
    const negative = result & 1;
    result >>>= 1;
    return negative ? (result === 0 ? -0x80000000 : -result) : result;
}

function compareSourceMapEntry(left, right) {
    for (let index = 0; index < 5; index += 1) {
        const a = left[index] === undefined ? 0 : left[index];
        const b = right[index] === undefined ? 0 : right[index];
        if (a !== b) return a < b ? -1 : 1;
    }
    return 0;
}

function cloneSourceMapV3(payload) {
    validateObject(payload, "payload");
    const clone = {
        ...(payload.version !== undefined ? { version: payload.version } : {}),
        sources: Array.isArray(payload.sources) ? payload.sources.slice() : [],
        ...(Array.isArray(payload.names) ? { names: payload.names.slice() } : {}),
        ...(typeof payload.mappings === "string" ? { mappings: payload.mappings } : {}),
    };
    if (payload.file !== undefined) clone.file = payload.file;
    if (payload.sourceRoot !== undefined) clone.sourceRoot = payload.sourceRoot;
    if (Array.isArray(payload.sourcesContent)) {
        clone.sourcesContent = payload.sourcesContent.slice();
    }
    if (Array.isArray(payload.sections)) {
        clone.sections = payload.sections.map((section) => {
            if (!section || typeof section !== "object") return section;
            const copy = {
                offset: section.offset,
                map: cloneSourceMapV3(section.map),
            };
            return copy;
        });
    }
    return clone;
}

// Only enforce non-negative locations and valid indices for files used to
// render diagnostics. The public SourceMap API permits signed coordinates.
export function cachedSourceMap(payload, lineLengths) {
    return new SourceMap(payload, { lineLengths, [kValidate]: true });
}

export class SourceMap {
    constructor(payload, options) {
        this._payload = cloneSourceMapV3(payload instanceof SourceMap ? payload.payload : payload);
        this._mappings = [];
        this._sources = Object.create(null);
        this._sourceContentByURL = Object.create(null);
        this._lineLengths = undefined;
        this[kParseMappingPayload](options?.[kValidate]);
        if (options && Array.isArray(options.lineLengths) && options.lineLengths.length) {
            this._lineLengths = options.lineLengths.slice();
        }
    }

    get payload() {
        return cloneSourceMapV3(this._payload);
    }

    get lineLengths() {
        return this._lineLengths ? this._lineLengths.slice() : undefined;
    }

    [kParseMappingPayload](validate) {
        if (this._payload.sections) {
            for (const section of this._payload.sections) {
                this[kParseMap](section.map, section.offset.line, section.offset.column);
            }
        } else {
            this[kParseMap](this._payload, 0, 0, validate);
        }
        this._mappings.sort(compareSourceMapEntry);
    }

    [kParseMap](map, lineNumber, columnNumber, validate) {
        let sourceIndex = 0;
        let sourceLineNumber = 0;
        let sourceColumnNumber = 0;
        let nameIndex = 0;

        const sources = map.sources;
        for (let index = 0; index < map.sources.length; index += 1) {
            const url = map.sources[index];
            this._sources[url] = true;
            if (typeof map.sourcesContent?.[index] === "string") {
                this._sourceContentByURL[url] = map.sourcesContent[index];
            }
        }

        const iterator = new StringCharIterator(map.mappings ?? "", validate);
        let sourceURL = sources[sourceIndex];
        while (true) {
            if (iterator.peek() === ",") {
                if (validate && iterator.position === 0)
                    throw new SyntaxError("Empty source map segment");
                iterator.next();
            } else {
                while (iterator.peek() === ";") {
                    lineNumber += 1;
                    columnNumber = 0;
                    iterator.next();
                }
                if (!iterator.hasNext()) break;
            }

            columnNumber += decodeVLQ(iterator);
            if (validate && columnNumber < 0) throw new SyntaxError("Invalid generated column");
            if (isMappingSeparator(iterator.peek())) {
                this._mappings.push([lineNumber, columnNumber]);
                continue;
            }

            const sourceIndexDelta = decodeVLQ(iterator);
            if (sourceIndexDelta) {
                sourceIndex += sourceIndexDelta;
                sourceURL = sources[sourceIndex];
            }
            sourceLineNumber += decodeVLQ(iterator);
            sourceColumnNumber += decodeVLQ(iterator);
            if (
                validate &&
                (sourceURL === undefined || sourceLineNumber < 0 || sourceColumnNumber < 0)
            ) {
                throw new SyntaxError("Invalid original source location");
            }

            let name;
            if (!isMappingSeparator(iterator.peek())) {
                nameIndex += decodeVLQ(iterator);
                name = map.names ? map.names[nameIndex] : undefined;
                if (validate && (name === undefined || !isMappingSeparator(iterator.peek()))) {
                    throw new SyntaxError("Invalid named source map segment");
                }
            }

            this._mappings.push([
                lineNumber,
                columnNumber,
                sourceURL,
                sourceLineNumber,
                sourceColumnNumber,
                name,
            ]);
        }
    }

    findEntry(lineOffset, columnOffset) {
        let first = 0;
        let count = this._mappings.length;
        while (count > 1) {
            const step = count >> 1;
            const middle = first + step;
            const mapping = this._mappings[middle];
            if (
                lineOffset < mapping[0] ||
                (lineOffset === mapping[0] && columnOffset < mapping[1])
            ) {
                count = step;
            } else {
                first = middle;
                count -= step;
            }
        }
        const entry = this._mappings[first];
        if (
            !first &&
            entry &&
            (lineOffset < entry[0] || (lineOffset === entry[0] && columnOffset < entry[1]))
        ) {
            return {};
        } else if (!entry) {
            return {};
        }
        return {
            generatedLine: entry[0],
            generatedColumn: entry[1],
            originalSource: entry[2],
            originalLine: entry[3],
            originalColumn: entry[4],
            name: entry[5],
        };
    }

    findOrigin(lineNumber, columnNumber) {
        const range = this.findEntry(lineNumber - 1, columnNumber - 1);
        if (
            range.originalSource === undefined ||
            range.originalLine === undefined ||
            range.originalColumn === undefined ||
            range.generatedLine === undefined ||
            range.generatedColumn === undefined
        ) {
            return {};
        }
        const lineOffset = lineNumber - range.generatedLine;
        const columnOffset = columnNumber - range.generatedColumn;
        return {
            name: range.name,
            fileName: range.originalSource,
            lineNumber: range.originalLine + lineOffset,
            columnNumber: range.originalColumn + columnOffset,
        };
    }
}
