// One-time migration route. It works only while the IMPORT_TOKEN secret exists. Delete the secret after
// the import and the route answers 404.
import { embed } from "./memory/openai";
import { memoryStore } from "./memory/service";
import type { Memory } from "./memory/store";

const MAX_BATCH = 100;

function authorized(request: Request, env: Env): boolean {
  if (!env.IMPORT_TOKEN) return false;
  const given = new TextEncoder().encode(request.headers.get("Authorization") ?? "");
  const expected = new TextEncoder().encode(`Bearer ${env.IMPORT_TOKEN}`);
  return given.length === expected.length && crypto.subtle.timingSafeEqual(given, expected);
}

export async function handleAdminRoutes(request: Request, env: Env): Promise<Response | null> {
  const { pathname } = new URL(request.url);
  if (!pathname.startsWith("/admin/")) return null;
  if (!authorized(request, env)) return new Response("Not found", { status: 404 });
  const store = memoryStore(env);

  if (request.method === "GET" && pathname === "/admin/stats") return Response.json(await store.stats());

  if (request.method === "POST" && pathname === "/admin/import") {
    const { memories } = (await request.json()) as { memories: Memory[] };
    if (!Array.isArray(memories) || memories.length === 0 || memories.length > MAX_BATCH) {
      return Response.json({ error: `send 1 to ${MAX_BATCH} memories per request` }, { status: 400 });
    }
    const embeddings = await embed(
      env.OPENAI_API_KEY,
      memories.map((m) => m.content),
    );
    const result = await store.importBatch(memories.map((memory, i) => ({ memory, embedding: embeddings[i] })));
    return Response.json(result);
  }

  return new Response("Not found", { status: 404 });
}
