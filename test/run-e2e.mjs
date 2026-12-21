// `npm test`: starts `wrangler dev` with fresh local state, runs test/e2e-local.mjs against it, then stops it.
// Needs no .dev.vars, no OpenAI key and no Cloudflare login: the e2e flow never calls OpenAI or Workers AI.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PORT = 8799;
const BASE = `http://localhost:${PORT}`;
const SETUP_CODE = "e2e-setup-code";
const state = mkdtempSync(join(tmpdir(), "engram-e2e-"));

const dev = spawn(
  "npx",
  [
    "wrangler", "dev",
    // No remote bindings, so the check runs without a Cloudflare login. It never calls Workers AI.
    "--local",
    "--port", String(PORT),
    "--ip", "127.0.0.1",
    // Keeps the request host as localhost. Otherwise wrangler rewrites it to the production route.
    "--local-upstream", `localhost:${PORT}`,
    "--persist-to", state,
    "--var", `PUBLIC_URL:${BASE}`,
    "--var", `SETUP_CODE:${SETUP_CODE}`,
    "--var", "OPENAI_API_KEY:sk-e2e-unused",
  ],
  { stdio: ["ignore", "pipe", "pipe"] },
);
let devLog = "";
dev.stdout.on("data", (d) => (devLog += d));
dev.stderr.on("data", (d) => (devLog += d));

function stop(code) {
  dev.kill("SIGTERM");
  rmSync(state, { recursive: true, force: true });
  process.exit(code);
}

const deadline = Date.now() + 60_000;
while (true) {
  const ok = await fetch(`${BASE}/health`).then((r) => r.ok).catch(() => false);
  if (ok) break;
  if (dev.exitCode !== null || Date.now() > deadline) {
    console.error(`wrangler dev did not start:\n${devLog.slice(-2000)}`);
    stop(1);
  }
  await new Promise((r) => setTimeout(r, 500));
}

const e2e = spawn("node", [join(import.meta.dirname, "e2e-local.mjs"), BASE, SETUP_CODE], { stdio: "inherit" });
e2e.on("exit", (code) => stop(code ?? 1));
