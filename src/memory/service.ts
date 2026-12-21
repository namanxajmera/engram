// Memory operations shared by the MCP tools and the web UI API. Validation matches the Python version.
import { embed } from "./openai";
import { MAX_CONTENT_LENGTH, MAX_LIMIT, MAX_SOURCE_LENGTH, type Memory, VALID_MEMORY_TYPES } from "./store";

export function memoryStore(env: Env) {
  return env.MEMORY_STORE.get(env.MEMORY_STORE.idFromName("owner"));
}

type Result = object;

function validate(input: { source?: string; memoryType?: string | null; content?: string | null }): string | null {
  if (!input.source || input.source.length > MAX_SOURCE_LENGTH) {
    return `source is required and must be <= ${MAX_SOURCE_LENGTH} chars`;
  }
  if (input.memoryType != null && !VALID_MEMORY_TYPES.has(input.memoryType)) {
    return `invalid memory_type '${input.memoryType}'`;
  }
  if (input.content != null && input.content.length > MAX_CONTENT_LENGTH) {
    return `content exceeds ${MAX_CONTENT_LENGTH} characters`;
  }
  return null;
}

export async function addMemory(
  env: Env,
  input: { content: string; source: string; memoryType: string; validAt: string; tags?: string[] | null },
): Promise<Result> {
  const error = validate(input);
  if (error) return { error };
  const store = memoryStore(env);
  const existingId = await store.findDuplicate(input.content);
  if (existingId !== null) return { id: existingId, status: "duplicate" };
  const [embedding] = await embed(env.OPENAI_API_KEY, [input.content]);
  return store.add({ ...input, tags: input.tags ?? [], embedding });
}

export async function updateMemory(
  env: Env,
  input: {
    id: number;
    source: string;
    content?: string | null;
    tags?: string[] | null;
    memoryType?: string | null;
    validAt?: string | null;
  },
): Promise<Result> {
  const error = validate(input);
  if (error) return { error };
  const embedding = input.content ? (await embed(env.OPENAI_API_KEY, [input.content]))[0] : null;
  return (await memoryStore(env).update({ ...input, embedding })) ?? { error: "not found" };
}

/** Bge-reranker scores, aligned with `documents`. */
async function rerank(env: Env, query: string, documents: string[]): Promise<number[]> {
  // The generated input type leaves out `query`, which the model requires.
  const input = {
    query,
    contexts: documents.map((text) => ({ text })),
    top_k: documents.length,
  } as AiModels["@cf/baai/bge-reranker-base"]["inputs"];
  const res = (await env.AI.run("@cf/baai/bge-reranker-base", input)) as { response?: { id: number; score: number }[] };
  const scores = new Array<number>(documents.length).fill(Number.NEGATIVE_INFINITY);
  for (const r of res.response ?? []) scores[r.id] = r.score;
  return scores;
}

export async function searchMemories(
  env: Env,
  input: { query: string; tag?: string | null; limit?: number },
): Promise<(Memory & { score: number })[]> {
  const limit = Math.min(Math.max(input.limit ?? 5, 1), MAX_LIMIT);
  const [embedding] = await embed(env.OPENAI_API_KEY, [input.query]);
  let candidates = await memoryStore(env).retrieve({ embedding, query: input.query, tag: input.tag, limit });
  if (candidates.length > limit) {
    const scores = await rerank(
      env,
      input.query,
      candidates.map((c) => c.memory.content),
    );
    candidates = candidates
      .map((c, i) => ({ memory: c.memory, score: scores[i] }))
      .sort((a, b) => b.score - a.score);
  }
  return candidates.slice(0, limit).map((c) => ({ ...c.memory, score: Math.round(c.score * 10_000) / 10_000 }));
}
