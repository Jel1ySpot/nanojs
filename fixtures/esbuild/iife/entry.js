const encoder = new TextEncoder();
const url = new URL("https://example.com/");
console.log("iife", encoder.encode("ok").length, url.hostname);
