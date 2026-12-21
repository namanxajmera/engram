// One structured log line per request. Workers Logs indexes the JSON fields, so usage can be
// counted and grouped (by tool, client, status) in the dashboard or with `cf o11y telemetry query`.
// Never logs memory content, tokens or secrets.

type Props = { clientId?: string; clientName?: string | null } | undefined;

/** JSON-RPC methods in an MCP POST body, with the tool name or resource URI. */
export async function rpcCalls(request: Request): Promise<string[] | undefined> {
  if (request.method !== "POST") return undefined;
  try {
    const body: unknown = await request.clone().json();
    const calls = (Array.isArray(body) ? body : [body]) as { method?: string; params?: { name?: string; uri?: string } }[];
    return calls.map((c) => {
      if (c?.method === "tools/call") return `tools/call:${c.params?.name}`;
      if (c?.method === "resources/read") return `resources/read:${c.params?.uri}`;
      return String(c?.method);
    });
  } catch {
    return ["invalid-json"];
  }
}

/** The grant id from an access token `user:grant:secret`. It names the client's grant, not the secret. */
export function grantId(request: Request): string | undefined {
  const token = request.headers.get("Authorization")?.match(/^Bearer\s+(.+)$/i)?.[1];
  const parts = token?.split(":");
  return parts?.length === 3 ? parts[1] : undefined;
}

/** The OAuth error code from a failed response: the WWW-Authenticate `error` or the JSON `error`. */
async function errorCode(response: Response): Promise<string | undefined> {
  if (response.status < 400) return undefined;
  const challenge = response.headers.get("WWW-Authenticate")?.match(/error="([^"]+)"/)?.[1];
  if (challenge) return challenge;
  if (!response.headers.get("Content-Type")?.includes("application/json")) return undefined;
  const body = (await response.clone().json().catch(() => null)) as { error?: unknown; error_description?: string } | null;
  if (!body?.error) return undefined;
  const code = typeof body.error === "string" ? body.error : JSON.stringify(body.error).slice(0, 200);
  return body.error_description ? `${code}: ${body.error_description}` : code;
}

export async function logRequest(entry: {
  request: Request;
  response: Response;
  startedAt: number;
  rpc: string[] | undefined;
  props: Props;
}): Promise<void> {
  const { request, response, startedAt, rpc, props } = entry;
  const url = new URL(request.url);
  const line: Record<string, unknown> = {
    event: "request",
    method: request.method,
    path: url.pathname,
    status: response.status,
    ms: Date.now() - startedAt,
    ua: request.headers.get("User-Agent")?.slice(0, 80),
    country: (request.cf as { country?: string } | undefined)?.country,
    hasToken: request.headers.has("Authorization"),
  };
  if (rpc) line.rpc = rpc;
  // Header names only, never values: shows what a failing client sends.
  if (url.pathname.startsWith("/mcp") && response.status >= 400) line.headers = [...request.headers.keys()];
  if (url.pathname === "/authorize" && request.method === "GET") {
    line.clientId = url.searchParams.get("client_id");
    const redirect = url.searchParams.get("redirect_uri");
    line.redirectHost = redirect ? URL.parse(redirect)?.host ?? "invalid" : null;
  }
  const grant = grantId(request);
  if (grant) line.grant = grant;
  if (props?.clientName !== undefined) line.client = props.clientName ?? props.clientId;
  const error = await errorCode(response);
  if (error) line.error = error;
  console.log(JSON.stringify(line));
}
