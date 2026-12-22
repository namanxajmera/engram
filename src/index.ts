import { OAuthProvider } from "@cloudflare/workers-oauth-provider";
import { createMcpHandler, hostHeaderValidationResponse } from "@modelcontextprotocol/server";

import { TOKENS } from "./auth/pages";
import { handleAuthRoutes } from "./auth/routes";
import { createMcpServer } from "./mcp";
import { ownerAuth } from "./auth/owner";
import { grantId, logRequest, rpcCalls } from "./requestLog";
import { handleUiApi } from "./uiApi";
import ui from "./ui/ui.html";

export { OwnerAuth } from "./auth/owner";
export { MemoryStore } from "./memory/store";

/** Public endpoints that anyone can call before login. AUTH_LIMIT caps them per IP. */
const AUTH_PATHS = ["/register", "/authorize", "/authorize/options", "/token", "/setup", "/setup/options", "/setup/verify"];

const OAUTH_CLIENT_HOSTS = ["claude.ai", "claude.com", "chatgpt.com", "chat.openai.com", "poke.com"];

/** The MCP endpoint. The OAuth provider has already checked the access token. */
const apiHandler = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname !== "/mcp") return new Response("Not found", { status: 404 });
    const hosts = [new URL(env.PUBLIC_URL).hostname, "localhost", "127.0.0.1"];
    // Host and Origin checks block DNS rebinding and calls from other websites' pages.
    const badHost = hostHeaderValidationResponse(request, hosts);
    if (badHost) return badHost;
    const origin = request.headers.get("Origin");
    const originHost = origin && URL.canParse(origin) ? new URL(origin).hostname : origin;
    if (originHost && ![...hosts, ...OAUTH_CLIENT_HOSTS].includes(originHost)) {
      return new Response("Forbidden origin", { status: 403 });
    }
    return createMcpHandler(() => createMcpServer(env)).fetch(request);
  },
};

/** Public routes: health, the web UI, the passkey login and the web UI API. Everything else is 404. */
const defaultHandler = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") return Response.json({ status: "ok" });
    if (request.method === "GET" && url.pathname === "/ui") {
      return new Response(ui.replace("/*TOKENS*/", TOKENS), {
        headers: { "Content-Type": "text/html; charset=utf-8", "X-Frame-Options": "DENY", "Cache-Control": "no-store" },
      });
    }
    return (
      (await handleUiApi(request, env, ctx)) ??
      (await handleAuthRoutes(request, env)) ??
      new Response("Not found", { status: 404 })
    );
  },
};

let provider: OAuthProvider<Env> | null = null;

function getProvider(env: Env): OAuthProvider<Env> {
  provider ??= new OAuthProvider<Env>({
    apiRoute: ["/mcp"],
    apiHandler,
    defaultHandler,
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/token",
    clientRegistrationEndpoint: "/register",
    clientIdMetadataDocumentEnabled: true,
    accessTokenTTL: 60 * 60,
    // A grant lives while the client keeps refreshing, and dies after 30 idle days.
    refreshTokenTTL: 365 * 24 * 60 * 60,
    refreshTokenIdleTTL: 30 * 24 * 60 * 60,
    resourceMetadata: {
      // The MCP URL itself. Clients such as Poke key their tokens by this resource.
      resource: `${env.PUBLIC_URL}/mcp`,
      authorization_servers: [env.PUBLIC_URL],
      bearer_methods_supported: ["header"],
      resource_name: "Engram",
    },
  });
  return provider;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const startedAt = Date.now();
    const { pathname } = new URL(request.url);
    if (pathname === "/robots.txt") return new Response("User-agent: *\nDisallow: /\n");
    if (AUTH_PATHS.includes(pathname)) {
      const { success } = await env.AUTH_LIMIT.limit({ key: request.headers.get("CF-Connecting-IP") ?? "unknown" });
      if (!success) {
        const response = new Response("Too many requests. Try again in a minute.", { status: 429, headers: { "Retry-After": "60" } });
        ctx.waitUntil(logRequest({ request, response, startedAt, rpc: undefined, props: undefined }));
        return response;
      }
    }
    const isMcp = pathname === "/mcp";
    const rpc = isMcp ? await rpcCalls(request) : undefined;
    // Stateless Streamable HTTP offers no GET stream, so the MCP spec answer to GET is 405.
    // Some clients (Poke) probe the transport with a GET that carries no token. A 401 there
    // sends them back into the OAuth flow forever instead of on to POST.
    const response =
      isMcp && request.method === "GET" && !request.headers.has("Authorization")
        ? new Response("Method not allowed. Use POST for Streamable HTTP.", { status: 405, headers: { Allow: "POST" } })
        : await getProvider(env).fetch(request, env, ctx);
    // The OAuth provider sets ctx.props after it validates the access token.
    const props = (ctx as ExecutionContext & { props?: { clientId?: string; clientName?: string | null } }).props;
    ctx.waitUntil(logRequest({ request, response, startedAt, rpc, props }));
    // props exist only after the provider validated the token, so the grant id is trustworthy here.
    const grant = props ? grantId(request) : undefined;
    if (isMcp && grant) ctx.waitUntil(ownerAuth(env).touchGrant(grant));
    return response;
  },
} satisfies ExportedHandler<Env>;
