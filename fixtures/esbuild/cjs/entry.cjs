const fs = require("node:fs");
const path = require("node:path");
const { Buffer } = require("node:buffer");
const dep = require("./dep.cjs");

const file = process.argv[2];
fs.writeFileSync(file, Buffer.from("cjs-" + dep.value, "utf8"));
console.log("cjs", fs.readFileSync(file, "utf8"), path.basename(file));
