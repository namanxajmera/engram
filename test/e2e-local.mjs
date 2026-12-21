// End-to-end check against `wrangler dev` with a software passkey.
// Run: npm test (starts wrangler dev for you), or node test/e2e-local.mjs <baseUrl> <setupCode> against a running server.
// Covers: passkey setup, client registration, redirect allowlist, passkey approval, PKCE token exchange,
// MCP initialize + tools/list + a tool call, the web UI API, and refresh token rotation.
import { createHash, webcrypto as crypto } from "node:crypto";

const BASE = process.argv[2] ?? "http://localhost:8787";
const SETUP_CODE = process.argv[3] ?? "local-setup-code";
const RP_ID = new URL(BASE).hostname;
const REDIRECT = "http://localhost:3333/callback";

const b64u = (buf) => Buffer.from(buf).toString("base64url");
const sha256 = (data) => createHash("sha256").update(data).digest();
let failures = 0;
function check(name, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` (${detail})` : ""}`);
  if (!ok) failures++;
}

// Minimal CBOR encoder: enough for a "none" attestation object and a COSE EC2 key.
function cbor(value) {
  const head = (major, n) =>
    n < 24 ? Buffer.from([(major << 5) | n]) : n < 256 ? Buffer.from([(major << 5) | 24, n]) : Buffer.from([(major << 5) | 25, n >> 8, n & 255]);
  if (typeof value === "number") return value >= 0 ? head(0, value) : head(1, -1 - value);
  if (typeof value === "string") return Buffer.concat([head(3, Buffer.byteLength(value)), Buffer.from(value)]);
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return Buffer.concat([head(2, value.length), Buffer.from(value)]);
  if (value instanceof Map) {
    return Buffer.concat([head(5, value.size), ...[...value].flatMap(([k, v]) => [cbor(k), cbor(v)])]);
  }
  throw new Error(`cbor: unsupported ${typeof value}`);
}

// ECDSA raw (r||s) to DER, which WebAuthn signatures use.
function derSignature(raw) {
  const int = (b) => {
    let i = 0;
    while (i < b.length - 1 && b[i] === 0) i++;
    b = b.subarray(i);
    return b[0] & 0x80 ? Buffer.concat([Buffer.from([0]), b]) : b;
  };
  const r = int(Buffer.from(raw.subarray(0, 32)));
  const s = int(Buffer.from(raw.subarray(32)));
  const body = Buffer.concat([Buffer.from([2, r.length]), r, Buffer.from([2, s.length]), s]);
  return Buffer.concat([Buffer.from([0x30, body.length]), body]);
}

const keyPair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const jwk = await crypto.subtle.exportKey("jwk", keyPair.publicKey);
const credentialId = crypto.getRandomValues(new Uint8Array(16));
let signCount = 0;

function clientData(type, challenge) {
  return Buffer.from(JSON.stringify({ type, challenge, origin: new URL(BASE).origin, crossOrigin: false }));
}

async function postJson(path, body, headers = {}) {
  const res = await fetch(`${BASE}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null), headers: res.headers };
}

// ── Passkey setup ───────────────────────────────────────────────────────────
check("setup rejects wrong code", (await postJson("/setup/options", { code: "wrong" })).status === 401);
const regOpts = (await postJson("/setup/options", { code: SETUP_CODE })).body;
check("setup returns registration options", typeof regOpts?.challenge === "string");
const cose = new Map([
  [1, 2],
  [3, -7],
  [-1, 1],
  [-2, Buffer.from(jwk.x, "base64url")],
  [-3, Buffer.from(jwk.y, "base64url")],
]);
const regAuthData = Buffer.concat([
  sha256(RP_ID),
  Buffer.from([0x45]), // UP | UV | AT
  Buffer.alloc(4),
  Buffer.alloc(16), // AAGUID
  Buffer.from([0, credentialId.length]),
  Buffer.from(credentialId),
  cbor(cose),
]);
const attestationObject = cbor(new Map([["fmt", "none"], ["attStmt", new Map()], ["authData", regAuthData]]));
const regResult = await postJson("/setup/verify", {
  code: SETUP_CODE,
  credential: {
    id: b64u(credentialId),
    rawId: b64u(credentialId),
    type: "public-key",
    clientExtensionResults: {},
    response: {
      clientDataJSON: b64u(clientData("webauthn.create", regOpts.challenge)),
      attestationObject: b64u(attestationObject),
      transports: ["internal"],
    },
  },
});
check("setup stores passkey", regResult.status === 200, JSON.stringify(regResult.body));

// ── Client registration and redirect allowlist ─────────────────────────────
const register = (redirect) =>
  postJson("/register", {
    redirect_uris: [redirect],
    client_name: "<b>E2E</b> client",
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
  });
const evil = await register("https://evil.example/cb");
const verifier = b64u(crypto.getRandomValues(new Uint8Array(32)));
const challenge = b64u(sha256(verifier));
const authorizeQuery = (clientId) =>
  "?" +
  new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: evil.body?.redirect_uris?.[0] === REDIRECT ? REDIRECT : clientId === evil.body?.client_id ? "https://evil.example/cb" : REDIRECT,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "st",
    resource: `${BASE}/mcp`,
  });
if (evil.status === 201) {
  const page = await fetch(`${BASE}/authorize${authorizeQuery(evil.body.client_id)}`);
  check("authorize blocks unlisted redirect host", page.status === 403, `status ${page.status}`);
} else {
  check("register rejects unlisted redirect host", evil.status >= 400, `status ${evil.status}`);
}

const client = (await register(REDIRECT)).body;
const query = authorizeQuery(client.client_id);
const pageRes = await fetch(`${BASE}/authorize${query}`);
const html = await pageRes.text();
check("authorize page renders", pageRes.status === 200, `status ${pageRes.status}`);
check("authorize page escapes client name", html.includes("&lt;b&gt;E2E&lt;/b&gt;") && !html.includes("<b>E2E</b>"));
check("authorize page denies framing", pageRes.headers.get("x-frame-options") === "DENY");
const prm = await fetch(`${BASE}/.well-known/oauth-protected-resource/mcp`).then((r) => r.json());
check("resource metadata names the /mcp URL", prm.resource === `${BASE}/mcp`, JSON.stringify(prm));
const challenge401 = await fetch(`${BASE}/mcp`, { method: "POST" });
check(
  "anonymous /mcp points to the /mcp resource metadata",
  challenge401.status === 401 && (challenge401.headers.get("www-authenticate") ?? "").includes("/.well-known/oauth-protected-resource/mcp"),
  challenge401.headers.get("www-authenticate") ?? "",
);
check("web UI API rejects a forged token", (await fetch(`${BASE}/api/memories`, { headers: { Authorization: "Bearer owner:x:y" } })).status === 401);

// ── Passkey approval ────────────────────────────────────────────────────────
async function assertion() {
  const opts = (await postJson("/authorize/options", {})).body;
  const authData = Buffer.concat([sha256(RP_ID), Buffer.from([0x05]), Buffer.from([0, 0, 0, ++signCount])]);
  const cd = clientData("webauthn.get", opts.challenge);
  const raw = new Uint8Array(
    await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, keyPair.privateKey, Buffer.concat([authData, sha256(cd)])),
  );
  return {
    id: b64u(credentialId),
    rawId: b64u(credentialId),
    type: "public-key",
    clientExtensionResults: {},
    response: { clientDataJSON: b64u(cd), authenticatorData: b64u(authData), signature: b64u(derSignature(raw)) },
  };
}

const forged = await assertion();
forged.response.signature = b64u(derSignature(crypto.getRandomValues(new Uint8Array(64))));
check("approve rejects a bad signature", (await postJson("/authorize", { query, credential: forged })).status === 401);

const good = await assertion();
const approved = await postJson("/authorize", { query, credential: good });
check("approve with passkey returns redirect", approved.status === 200, JSON.stringify(approved.body));
check("replayed assertion is rejected", (await postJson("/authorize", { query, credential: good })).status === 401);
const redirectTo = new URL(approved.body.redirectTo);
check("redirect goes to the registered callback", `${redirectTo.origin}${redirectTo.pathname}` === REDIRECT);
check("state is preserved", redirectTo.searchParams.get("state") === "st");
const code = redirectTo.searchParams.get("code");

// ── Token exchange ──────────────────────────────────────────────────────────
const tokenReq = (params) =>
  fetch(`${BASE}/token`, { method: "POST", body: new URLSearchParams(params) }).then(async (r) => ({ status: r.status, body: await r.json() }));
const wrongPkce = await tokenReq({ grant_type: "authorization_code", client_id: client.client_id, code, redirect_uri: REDIRECT, code_verifier: "x".repeat(43) });
check("token rejects wrong PKCE verifier", wrongPkce.status === 400, JSON.stringify(wrongPkce.body));
const tokens = await tokenReq({ grant_type: "authorization_code", client_id: client.client_id, code, redirect_uri: REDIRECT, code_verifier: verifier, resource: `${BASE}/mcp` });
check("token exchange succeeds", tokens.status === 200, JSON.stringify(tokens.body).slice(0, 120));

// ── MCP and API with the access token ──────────────────────────────────────
const auth = { Authorization: `Bearer ${tokens.body.access_token}` };
const mcpHeaders = { Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-06-18", ...auth };
const rpcWith = (token) =>
  fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/list", params: {} }),
  }).then((r) => r.status);
// MCP may answer as JSON or as a server-sent event stream. Take the last `data:` line in the stream case.
const rpc = async (method, params, id = 1) => {
  const res = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...mcpHeaders },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  const text = await res.text();
  const data = text.trimStart().startsWith("{") ? text : text.split("\n").filter((l) => l.startsWith("data:")).pop()?.slice(5);
  let body = null;
  try {
    body = JSON.parse(data ?? "null");
  } catch {}
  return { status: res.status, body, raw: text };
};
const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e", version: "1" } });
check("MCP initialize", init.status === 200 && init.body?.result?.serverInfo?.name === "Engram", init.raw.slice(0, 200));
check("MCP sends instructions", (init.body?.result?.instructions ?? "").startsWith("Engram is the user's personal memory service"));
const tools = await rpc("tools/list", {}, 2);
const names = (tools.body?.result?.tools ?? []).map((t) => t.name).sort();
check(
  "MCP lists the six tools",
  JSON.stringify(names) ===
    JSON.stringify(["add_memory_tool", "delete_memory_tool", "get_memory_tool", "list_memories_tool", "search_memories_tool", "update_memory_tool"]),
  names.join(","),
);
const list = await rpc("tools/call", { name: "list_memories_tool", arguments: {} }, 3);
check("MCP list_memories_tool runs", list.status === 200 && !list.body?.result?.isError, JSON.stringify(list.body).slice(0, 160));
const resources = await rpc("resources/list", {}, 4);
check("MCP lists 3 resources", (resources.body?.result?.resources ?? []).length === 3);
const withOrigin = (origin) =>
  fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...mcpHeaders, Origin: origin },
    body: JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/list", params: {} }),
  }).then((r) => r.status);
check("MCP rejects a foreign Origin", (await withOrigin("https://evil.example")) === 403);
check("MCP accepts a known client Origin", (await withOrigin("https://claude.ai")) === 200);
// Poke probes the transport with a tokenless GET. It must get 405, not a 401 that restarts OAuth.
check("tokenless GET /mcp returns 405", (await fetch(`${BASE}/mcp`)).status === 405);
const api = await fetch(`${BASE}/api/memories`, { headers: auth });
check("web UI API accepts the token", api.status === 200);
const grants = await fetch(`${BASE}/api/grants`, { headers: auth }).then((r) => r.json());
const mine = grants.find((g) => g.isCurrent);
check("grants list shows this client by name", mine?.clientName === "<b>E2E</b> client", JSON.stringify(grants).slice(0, 200));
check("grants list counts MCP requests", (mine?.requests ?? 0) >= 4 && mine?.lastUsed > 0, `requests ${mine?.requests}`);
// Revoke a second, throwaway grant: register, approve, exchange, then revoke it from the first token.
const other = (await register(REDIRECT)).body;
const otherQuery = authorizeQuery(other.client_id);
const otherApproved = await postJson("/authorize", { query: otherQuery, credential: await assertion() });
const otherCode = new URL(otherApproved.body.redirectTo).searchParams.get("code");
const otherTokens = await tokenReq({ grant_type: "authorization_code", client_id: other.client_id, code: otherCode, redirect_uri: REDIRECT, code_verifier: verifier, resource: `${BASE}/mcp` });
const otherGrant = otherTokens.body.access_token.split(":")[1];
const revoked = await fetch(`${BASE}/api/grants/${otherGrant}`, { method: "DELETE", headers: auth });
check("revoke from the UI API succeeds", revoked.status === 200);
const afterRevoke = await rpcWith(otherTokens.body.access_token);
check("revoked grant's token is rejected on /mcp", afterRevoke === 401, `status ${afterRevoke}`);

// ── Refresh rotation ────────────────────────────────────────────────────────
// The library keeps the previous refresh token valid until its replacement is first used (documented),
// so a client can retry after losing a refresh response. Using the replacement kills the old one.
const first = await tokenReq({ grant_type: "refresh_token", client_id: client.client_id, refresh_token: tokens.body.refresh_token });
check("refresh succeeds", first.status === 200);
const refreshed = await tokenReq({ grant_type: "refresh_token", client_id: client.client_id, refresh_token: first.body.refresh_token });
check("replacement refresh token works", refreshed.status === 200);
const oldRefresh = await tokenReq({ grant_type: "refresh_token", client_id: client.client_id, refresh_token: tokens.body.refresh_token });
check("original refresh token is dead after its replacement was used", oldRefresh.status === 400, `status ${oldRefresh.status}`);
const newApi = await fetch(`${BASE}/api/memories`, { headers: { Authorization: `Bearer ${refreshed.body.access_token}` } });
check("new access token works", newApi.status === 200);

// ── Code replay revokes the whole grant (OAuth 2.1) ──────────────────────────
const reuse = await tokenReq({ grant_type: "authorization_code", client_id: client.client_id, code, redirect_uri: REDIRECT, code_verifier: verifier });
check("code is single use", reuse.status === 400);
const afterReplay = await fetch(`${BASE}/api/memories`, { headers: { Authorization: `Bearer ${refreshed.body.access_token}` } });
check("code replay revokes the grant's tokens", afterReplay.status === 401, `status ${afterReplay.status}`);

// ── Public surface ─────────────────────────────────────────────────────────
check("robots.txt blocks all crawlers", (await (await fetch(`${BASE}/robots.txt`)).text()).includes("Disallow: /"));
// Runs last: it uses up this IP's auth budget for the minute.
const statuses = [];
for (let i = 0; i < 35; i++) statuses.push((await postJson("/register", { redirect_uris: [REDIRECT] })).status);
check("auth endpoints rate limit one IP", statuses.includes(429), statuses.join(","));

console.log(failures ? `\n${failures} check(s) failed` : "\nall checks passed");
process.exit(failures ? 1 : 0);
