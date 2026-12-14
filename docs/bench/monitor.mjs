import { readFileSync } from "node:fs";

function sample() {
  const uptime = readFileSync("/proc/uptime", "utf8");
  console.log(Math.floor(Number(uptime.split(" ")[0])));
}

sample();
setInterval(sample, 1000);
