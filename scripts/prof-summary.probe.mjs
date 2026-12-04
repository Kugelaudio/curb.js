// Sums a .cpuprofile's self time by function and by where it lives.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
const dir = process.argv[2];
for (const file of readdirSync(dir).filter((f) => f.endsWith(".cpuprofile"))) {
  const p = JSON.parse(readFileSync(join(dir, file), "utf8"));
  const self = new Map(p.nodes.map((n) => [n.id, 0]));
  const dt = p.timeDeltas;
  for (let i = 0; i < p.samples.length; i++) self.set(p.samples[i], (self.get(p.samples[i]) ?? 0) + (dt[i] ?? 0));
  const byFn = new Map(), byPlace = new Map();
  let total = 0;
  for (const n of p.nodes) {
    const us = self.get(n.id) ?? 0; total += us;
    const url = n.callFrame.url || "(native)";
    const place = url.includes("node_modules/") ? "pkg:" + url.split("node_modules/").pop().split("/").slice(0, url.split("node_modules/").pop().startsWith("@") ? 2 : 1).join("/") : url.includes("/src/") ? "src:" + url.split("/src/").pop() : url.replace(/^.*\//, "");
    const fn = `${n.callFrame.functionName || "(anon)"} ${place}`;
    byFn.set(fn, (byFn.get(fn) ?? 0) + us);
    byPlace.set(place.startsWith("src:") ? "src:" + place.slice(4).split("/")[0] : place, (byPlace.get(place.startsWith("src:") ? "src:" + place.slice(4).split("/")[0] : place) ?? 0) + us);
  }
  const top = (m, k) => [...m].sort((a, b) => b[1] - a[1]).slice(0, k).map(([name, us]) => `  ${(us / 1000).toFixed(0).padStart(6)} ms  ${name}`).join("\n");
  console.log(`== ${file}: ${(total / 1000).toFixed(0)} ms sampled\n-- by place\n${top(byPlace, 15)}\n-- by function\n${top(byFn, 25)}`);
}
