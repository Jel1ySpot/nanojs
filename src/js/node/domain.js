import EventEmitter, { domainState } from "./events.js";
import { invalidArgOfType } from "./errors.js";

const stack = [];

function setActive(value) {
    domainState.active = process.domain = domain.active = value;
}

function checkCallback(fn) {
    if (typeof fn !== "function") throw invalidArgOfType("fn", "function", fn);
}

class Domain extends EventEmitter {
    constructor() {
        super();
        this.domain = null;
        this.members = [];
    }

    enter() {
        stack.push(this);
        setActive(this);
    }

    exit() {
        const index = stack.lastIndexOf(this);
        if (index < 0) return;
        stack.length = index;
        setActive(stack.at(-1));
    }

    add(emitter) {
        if (emitter.domain === this) return;
        for (let parent = this; parent; parent = parent.domain) {
            if (parent === emitter) return;
        }
        emitter.domain?.remove(emitter);
        emitter.domain = this;
        this.members.push(emitter);
    }

    remove(emitter) {
        if (emitter.domain === this) emitter.domain = null;
        const index = this.members.indexOf(emitter);
        if (index !== -1) this.members.splice(index, 1);
    }

    run(fn, ...args) {
        checkCallback(fn);
        return invoke(this, fn, this, args);
    }

    bind(fn) {
        checkCallback(fn);
        const owner = this;
        function bound(...args) {
            return invoke(owner, fn, this, args);
        }
        bound.domain = owner;
        return bound;
    }

    intercept(fn) {
        checkCallback(fn);
        const owner = this;
        function intercepted(error, ...args) {
            if (error instanceof Error) {
                Object.assign(error, { domain: owner, domainBound: fn, domainThrown: false });
                owner.emit("error", error);
                return;
            }
            return invoke(owner, fn, this, args);
        }
        intercepted.domain = owner;
        return intercepted;
    }

    _errorHandler(error) {
        if (error && typeof error === "object")
            Object.assign(error, { domain: this, domainThrown: true });
        this.exit();
        return this.emit("error", error);
    }
}

// An exception that escapes the entry point still needs its throwing domain
// when process._fatalException dispatches it.
function invoke(owner, fn, receiver, args) {
    owner.enter();
    const result = fn.apply(receiver, args);
    owner.exit();
    return result;
}

function createDomain() {
    return new Domain();
}

const domain = { _stack: stack, Domain, createDomain, create: createDomain, active: null };
export default domain;
