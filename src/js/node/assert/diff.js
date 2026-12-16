import { internal } from "../util.js";

const options = {
    compact: false,
    showProxy: false,
    depth: 1000,
    customInspect: false,
    maxArrayLength: Infinity,
    maxStringLength: Infinity,
    sorted: true,
    getters: true,
};
const labels = {
    strictEqual: "Expected values to be strictly equal:",
    deepStrictEqual: "Expected values to be strictly deep-equal:",
    partialDeepStrictEqual: "Expected values to be partially and strictly deep-equal:",
    notStrictEqual: 'Expected "actual" to be strictly unequal to:',
    notDeepStrictEqual: 'Expected "actual" not to be strictly deep-equal to:',
    notDeepEqual: 'Expected "actual" not to be loosely deep-equal to:',
    deepEqual: "Expected values to be loosely deep-equal:",
};
const object = (value) => value !== null && typeof value === "object";

function render(value) {
    return internal.inspect(value, options);
}

function same(a, b) {
    return a === b || a + "," === b || a === b + ",";
}

// Prefer aligned lines even when adding a property introduced a trailing comma.
function edits(a, b) {
    // Myers' frontier records the furthest reachable line on each diagonal.
    const history = [];
    const max = Math.min(a.length + b.length, 1024);
    let previous = new Map([[1, 0]]);
    for (let d = 0; d <= max; d++) {
        const frontier = new Map();
        for (let k = -d; k <= d; k += 2) {
            const down = k === -d || (k !== d && previous.get(k - 1) < previous.get(k + 1));
            let x = down ? previous.get(k + 1) : previous.get(k - 1) + 1;
            let y = x - k;
            while (x < a.length && y < b.length && same(a[x], b[y])) {
                x++;
                y++;
            }
            frontier.set(k, x);
            if (x === a.length && y === b.length) {
                const result = [];
                for (let step = d; step >= 0; step--) {
                    const diagonal = x - y,
                        before = history[step - 1];
                    const insert =
                        diagonal === -step ||
                        (diagonal !== step && before.get(diagonal - 1) < before.get(diagonal + 1));
                    const last = insert ? diagonal + 1 : diagonal - 1;
                    const px = step ? before.get(last) : 0,
                        py = step ? px - last : 0;
                    while (x > px && y > py) {
                        const left = a[--x],
                            right = b[--y];
                        result.push("  " + (left.length >= right.length ? left : right));
                    }
                    if (step) result.push(insert ? "- " + b[--y] : "+ " + a[--x]);
                }
                return result.reverse();
            }
        }
        history.push(frontier);
        previous = frontier;
    }
    // Bound trace storage for very dissimilar inputs.
    return a.map((line) => "+ " + line).concat(b.map((line) => "- " + line));
}

function collapse(lines) {
    const out = [];
    for (let i = 0; i < lines.length; ) {
        if (!lines[i].startsWith("  ")) {
            out.push(lines[i++]);
            continue;
        }
        let end = i + 1;
        while (end < lines.length && lines[end].startsWith("  ")) end++;
        if (end - i > 7) out.push(...lines.slice(i, i + 5), "...", lines[end - 1]);
        else out.push(...lines.slice(i, end));
        i = end;
    }
    return out;
}

export function difference(actual, expected, operator, message, diff) {
    const full = diff === "full";
    let heading = message == null ? labels[operator] : String(message);
    if (!Object.hasOwn(labels, operator))
        return heading ?? `${internal.inspect(actual)} ${operator} ${internal.inspect(expected)}`;
    const left = render(actual);
    if (operator.startsWith("not")) {
        if (message != null) return heading;
        if (operator === "notDeepEqual" && left !== render(expected))
            return (
                "Expected values not to be loosely deep-equal:\n\n" +
                left +
                "\n\nshould not loosely deep-equal\n\n" +
                render(expected)
            );
        if (operator === "notStrictEqual" && object(actual))
            heading = 'Expected "actual" not to be reference-equal to "expected":';
        if (operator !== "notDeepEqual" && left.length <= 10 && !left.includes("\n"))
            return heading + " " + left;
        const lines = left.split("\n");
        return (
            heading +
            "\n\n" +
            (!full && lines.length > 50
                ? lines.slice(0, 46).join("\n") + "\n...\n"
                : left + (lines.length > 1 ? "\n" : ""))
        );
    }
    const right = render(expected);
    if (operator === "deepEqual") {
        if (message != null) return heading;
        const trim = (s) => (!full && s.length > 512 ? s.slice(0, 509) + "..." : s);
        return `${heading}\n\n${trim(left)}\n\nshould loosely deep-equal\n\n${trim(right)}`;
    }
    if (left === right) {
        const lines = left.split("\n");
        const value = !full && lines.length > 50 ? lines.slice(0, 46).join("\n") + "\n..." : left;
        return (
            (message ?? "Values have same structure but are not reference-equal:") +
            "\n\n" +
            value +
            "\n"
        );
    }
    const bothObjects = object(actual) && object(expected);
    if (operator === "strictEqual" && bothObjects && message == null)
        heading = 'Expected "actual" to be reference-equal to "expected":';
    if (
        !bothObjects &&
        typeof actual !== "function" &&
        typeof expected !== "function" &&
        left.length + right.length <= 16 &&
        !left.includes("\n") &&
        !right.includes("\n") &&
        !(actual === 0 && expected === 0)
    )
        return `${heading}\n\n${left} !== ${right}\n`;
    const all = edits(left.split("\n"), right.split("\n"));
    const lines = full ? all : collapse(all);
    const skipped = lines.length < all.length ? "... Skipped lines\n" : "";
    let marker = "";
    if (!bothObjects && all.length === 2 && left.length + right.length < 80) {
        let i = 0;
        while (left[i] === right[i]) i++;
        if (i > 2) marker = " ".repeat(i + 2) + "^\n";
    }
    return `${heading}\n+ actual - expected\n${skipped}\n${lines.join("\n")}\n${marker}`;
}
