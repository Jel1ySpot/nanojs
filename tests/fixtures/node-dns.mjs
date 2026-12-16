import dns, { Resolver, promises as dnsPromisesFromDns } from "node:dns";
import dnsPromises from "node:dns/promises";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const cjsDns = require("node:dns");

function fail(message) {
    throw new Error(message);
}

function assert(condition, message) {
    if (!condition) fail(message);
}

function assertEqual(actual, expected, message) {
    if (actual !== expected) {
        fail(message + ": expected " + JSON.stringify(expected) + ", received " + JSON.stringify(actual));
    }
}

function assertDeep(actual, expected, message) {
    assertEqual(JSON.stringify(actual), JSON.stringify(expected), message);
}

function callbackCall(fn, ...args) {
    return new Promise((resolve, reject) => {
        try {
            fn(...args, (error, ...values) => {
                if (error) {
                    reject(error);
                    return;
                }
                if (values.length === 1) resolve(values[0]);
                else resolve(values);
            });
        } catch (error) {
            reject(error);
        }
    });
}

function errorCode(promise) {
    return promise.then(
        () => fail("expected an error"),
        (error) => error.code,
    );
}

async function main() {
    const port = Number(process.env.NJS_DNS_PORT);
    const blackhole = Number(process.env.NJS_DNS_BLACKHOLE_PORT);
    assert(Number.isInteger(port) && port > 0, "NJS_DNS_PORT must be provided by the test harness");
    assert(Number.isInteger(blackhole) && blackhole > 0, "NJS_DNS_BLACKHOLE_PORT must be provided");

    assertEqual(cjsDns, dns, "CJS and ESM default identity");
    assertEqual(dns.promises, dnsPromisesFromDns, "dns.promises export");
    assertEqual(dnsPromisesFromDns, dnsPromises, "node:dns/promises identity");
    assertEqual(typeof Resolver, "function", "Resolver export");

    // setServers/getServers canonicalize ports and validate input.
    dns.setServers([`127.0.0.1:${port}`]);
    assertDeep(dns.getServers(), [`127.0.0.1:${port}`], "getServers");
    let invalid = null;
    try {
        dns.setServers(["not-an-ip"]);
    } catch (error) {
        invalid = error;
    }
    assert(invalid && invalid.code === "ERR_INVALID_IP_ADDRESS", "invalid server code");
    dns.setServers([`127.0.0.1:${port}`]);

    // Operating-system lookup path (NSS, /etc/hosts).
    const lookup = await callbackCall(dns.lookup, "localhost");
    assert(Array.isArray(lookup) && typeof lookup[0] === "string", "lookup address");
    assert(lookup[1] === 4 || lookup[1] === 6, "lookup family");
    const all = await callbackCall(dns.lookup, "localhost", { all: true, family: 4 });
    assert(Array.isArray(all) && all.length > 0, "lookup all");
    assert(all.every((entry) => entry.family === 4 && typeof entry.address === "string"), "lookup all family");
    const ordered = await callbackCall(dns.lookup, "localhost", { all: true, order: "ipv4first" });
    let sawV6 = false;
    for (const entry of ordered) {
        if (entry.family === 6) sawV6 = true;
        else assert(!sawV6, "ipv4first ordering");
    }
    // An overlong DNS label fails locally even with wildcard DNS.
    assertEqual(await errorCode(callbackCall(dns.lookup, "a".repeat(64) + ".invalid")), "ENOTFOUND", "lookup ENOTFOUND");

    const service = await callbackCall(dns.lookupService, "127.0.0.1", 80);
    assert(Array.isArray(service) && typeof service[0] === "string" && service[0].length > 0, "lookupService hostname");
    assert(typeof service[1] === "string" && service[1].length > 0, "lookupService service");

    // DNS protocol path served by the local fixture.
    assertDeep(await callbackCall(dns.resolve4, "example.test"), ["127.0.0.2"], "resolve4 A");
    assertDeep(await callbackCall(dns.resolve6, "example.test"), ["::1"], "resolve6 AAAA");
    assertDeep(await callbackCall(dns.resolveTxt, "example.test"), [["hello", "world"]], "resolveTxt");
    assertDeep(
        await callbackCall(dns.resolveMx, "example.test"),
        [{ priority: 10, exchange: "mail.example.test" }],
        "resolveMx",
    );
    assertDeep(await callbackCall(dns.resolveCname, "alias.example.test"), ["example.test"], "resolveCname");
    assertDeep(await callbackCall(dns.resolve, "example.test", "TXT"), [["hello", "world"]], "resolve rrtype");
    const naptr = [{
        flags: "U",
        service: "E2U+sip",
        regexp: "!^.*$!sip:info@example.test!",
        replacement: "replacement.example.test",
        order: 100,
        preference: 10,
    }];
    assertDeep(await callbackCall(dns.resolveNaptr, "naptr.example.test"), naptr, "resolveNaptr");
    assertDeep(await callbackCall(dns.resolve, "naptr.example.test", "NAPTR"), naptr, "resolve NAPTR");
    assertDeep(await dnsPromises.resolveNaptr("naptr.example.test"), naptr, "promises.resolveNaptr");
    assertDeep(await callbackCall(dns.reverse, "127.0.0.2"), ["ptr.example.test"], "reverse PTR");
    const soa = await callbackCall(dns.resolveSoa, "example.test");
    assertEqual(soa.nsname, "ns.example.test", "SOA nsname");
    assertEqual(soa.hostmaster, "hostmaster.example.test", "SOA hostmaster");
    assertEqual(soa.serial, 7, "SOA serial");

    assertEqual(await errorCode(callbackCall(dns.resolve4, "missing.test")), "ENOTFOUND", "NXDOMAIN");
    assertEqual(await errorCode(callbackCall(dns.resolve4, "nodata.test")), "ENODATA", "NODATA");
    assertDeep(await callbackCall(dns.resolve4, "truncated.test"), ["127.0.0.3"], "TC/TCP fallback");

    // Resolver instances share the same transport but own their options.
    const resolver = new Resolver({ timeout: 400, tries: 1 });
    resolver.setServers([`127.0.0.1:${port}`]);
    assertDeep(resolver.getServers(), [`127.0.0.1:${port}`], "Resolver.getServers");
    assertDeep(await callbackCall((host, cb) => resolver.resolve4(host, cb), "example.test"), ["127.0.0.2"], "Resolver.resolve4");

    const slow = new Resolver({ timeout: 150, tries: 1 });
    slow.setServers([`127.0.0.1:${blackhole}`]);
    assertEqual(
        await errorCode(callbackCall((host, cb) => slow.resolve4(host, cb), "example.test")),
        "ETIMEOUT",
        "Resolver timeout",
    );

    const cancelled = new Resolver({ timeout: 300, tries: 1 });
    cancelled.setServers([`127.0.0.1:${blackhole}`]);
    const cancelledPromise = callbackCall((host, cb) => cancelled.resolve4(host, cb), "example.test");
    setTimeout(() => cancelled.cancel(), 30);
    assertEqual(await errorCode(cancelledPromise), "ECANCELLED", "Resolver.cancel");

    // Promises API uses the same backend.
    assertDeep(await dnsPromises.resolve4("example.test"), ["127.0.0.2"], "promises.resolve4");
    assertDeep(await dnsPromisesFromDns.resolveTxt("example.test"), [["hello", "world"]], "promises.resolveTxt");
    const promiseLookup = await dnsPromises.lookup("localhost", { all: true, family: 4 });
    assert(Array.isArray(promiseLookup) && promiseLookup.length > 0, "promises.lookup all");
    const single = await dnsPromises.lookup("localhost", { family: 4 });
    assert(typeof single.address === "string" && single.family === 4, "promises.lookup single");

    dns.setDefaultResultOrder("ipv4first");
    assertEqual(dns.getDefaultResultOrder(), "ipv4first", "setDefaultResultOrder");
    dns.setDefaultResultOrder("verbatim");

    assertDeep(await dnsPromises.resolve4("example.test", { ttl: true }), [{address:"127.0.0.2",ttl:60}], "A with TTL");
    resolver.setLocalAddress("127.0.0.1");
    assertDeep(await callbackCall((host, cb) => resolver.resolve4(host, {ttl:true}, cb), "truncated.test"), [{address:"127.0.0.3",ttl:60}], "source-bound TCP fallback with TTL");

    let typeError = null;
    try {
        dns.resolve("example.test", "NOT_A_RECORD", () => {});
    } catch (error) {
        typeError = error;
    }
    assert(typeError && typeError.code === "ERR_INVALID_ARG_VALUE", "unsupported rrtype");

    process.stdout.write("dns-ok\n");
}

await main();
