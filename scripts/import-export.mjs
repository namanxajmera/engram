// One-time import of a Python-era export (GET /api/memories output) into the Worker.
// Run: node scripts/import-export.mjs <export.json> <base url> <file holding IMPORT_TOKEN>
// The Worker re-embeds every memory and queues Reverse HyDE questions. Original ids and history are kept.
import { readFileSync } from "node:fs";

const [exportPath, base, tokenPath] = process.argv.slice(2);
if (!exportPath || !base || !tokenPath) {
  console.error("usage: node scripts/import-export.mjs <export.json> <base url> <token file>");
  process.exit(2);
}
const token = readFileSync(tokenPath, "utf8").trim();
const memories = JSON.parse(readFileSync(exportPath, "utf8"));
const BATCH = 50;
const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

let inserted = 0;
let skipped = 0;
for (let i = 0; i < memories.length; i += BATCH) {
  const batch = memories.slice(i, i + BATCH);
  const res = await fetch(`${base}/admin/import`, { method: "POST", headers, body: JSON.stringify({ memories: batch }) });
  if (!res.ok) {
    console.error(`batch at ${i} failed with ${res.status}: ${await res.text()}`);
    process.exit(1);
  }
  const result = await res.json();
  inserted += result.inserted;
  skipped += result.skipped;
  console.log(`batch ${i / BATCH + 1}: inserted ${result.inserted}, skipped ${result.skipped}`);
}
console.log(`done: ${memories.length} in export, ${inserted} inserted, ${skipped} skipped`);
const stats = await fetch(`${base}/admin/stats`, { headers }).then((r) => r.json());
console.log("store:", JSON.stringify(stats));
