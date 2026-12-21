// The web UI's API: memories, tags, and the apps connected through OAuth.
// It sits outside the OAuth provider's apiRoute so the OAuth resource can be the /mcp URL, which MCP
// clients expect. unwrapToken rejects unknown, revoked and expired tokens.
import { ownerAuth } from "./auth/owner";
import { memoryStore } from "./memory/service";

const OWNER_ID = "owner";

function unauthorized(): Response {
  return Response.json(
    { error: "invalid_token", error_description: "Missing or invalid access token" },
    { status: 401, headers: { "WWW-Authenticate": 'Bearer realm="OAuth", error="invalid_token"' } },
  );
}

/** Every OAuth grant: one per connected app or browser, with its client and activity. */
async function listGrants(env: Env, currentGrantId: string) {
  const grants = [];
  let cursor: string | undefined;
  do {
    const page = await env.OAUTH_PROVIDER.listUserGrants(OWNER_ID, { limit: 1000, cursor });
    grants.push(...page.items);
    cursor = page.cursor;
  } while (cursor);

  const activity = await ownerAuth(env).grantActivity();
  const clients = new Map<string, Awaited<ReturnType<Env["OAUTH_PROVIDER"]["lookupClient"]>>>();
  for (const clientId of new Set(grants.map((g) => g.clientId))) {
    clients.set(clientId, await env.OAUTH_PROVIDER.lookupClient(clientId));
  }

  return grants
    .map((g) => {
      const client = clients.get(g.clientId);
      const redirect = client?.redirectUris[0];
      return {
        id: g.id,
        clientId: g.clientId,
        clientName: client?.clientName ?? (g.metadata as { clientName?: string } | null)?.clientName ?? null,
        redirectHost: redirect ? (URL.parse(redirect)?.host ?? null) : null,
        createdAt: g.createdAt * 1000,
        expiresAt: g.expiresAt ? g.expiresAt * 1000 : null,
        lastUsed: activity[g.id]?.lastUsed ?? null,
        requests: activity[g.id]?.requests ?? 0,
        isCurrent: g.id === currentGrantId,
      };
    })
    .sort((a, b) => (b.lastUsed ?? b.createdAt) - (a.lastUsed ?? a.createdAt));
}

export async function handleUiApi(request: Request, env: Env, ctx: ExecutionContext): Promise<Response | null> {
  const url = new URL(request.url);
  if (!url.pathname.startsWith("/api/")) return null;
  const token = request.headers.get("Authorization")?.match(/^Bearer\s+(\S+)$/i)?.[1];
  const summary = token ? await env.OAUTH_PROVIDER.unwrapToken(token) : null;
  if (!summary) return unauthorized();
  ctx.waitUntil(ownerAuth(env).touchGrant(summary.grantId));

  if (request.method === "GET" && url.pathname === "/api/memories") {
    return Response.json(await memoryStore(env).list({ limit: null }));
  }
  if (request.method === "GET" && url.pathname === "/api/tags") {
    return Response.json(await memoryStore(env).tagCounts());
  }
  if (request.method === "GET" && url.pathname === "/api/grants") {
    return Response.json(await listGrants(env, summary.grantId));
  }
  const revoke = url.pathname.match(/^\/api\/grants\/([A-Za-z0-9_-]+)$/);
  if (request.method === "DELETE" && revoke) {
    await env.OAUTH_PROVIDER.revokeGrant(revoke[1], OWNER_ID);
    await ownerAuth(env).forgetGrant(revoke[1]);
    console.log(JSON.stringify({ event: "grant_revoked", grant: revoke[1], by: summary.grantId }));
    return Response.json({ revoked: revoke[1] });
  }
  return new Response("Not found", { status: 404 });
}
