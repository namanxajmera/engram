// MCP tools and resources. Names, arguments and JSON output match the Python server, so clients see no change.
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import { INSTRUCTIONS } from "./instructions";
import { addMemory, memoryStore, searchMemories, updateMemory } from "./memory/service";

const json = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }] });
const text = (uri: URL, body: string) => ({ contents: [{ uri: uri.href, mimeType: "text/plain", text: body }] });

export function createMcpServer(env: Env): McpServer {
  const server = new McpServer({ name: "Engram", version: "2.0.0" }, { instructions: INSTRUCTIONS });
  const store = memoryStore(env);

  server.registerResource("profile_resource", "engram://profile", { mimeType: "text/plain" }, async (uri) => {
    const grouped = await store.profile();
    if (!grouped.user.length && !grouped.feedback.length) return text(uri, "No profile data yet.");
    const lines: string[] = [];
    if (grouped.user.length) lines.push("## About the user", ...grouped.user.map((c) => `- ${c}`));
    if (grouped.feedback.length) lines.push("\n## Working preferences", ...grouped.feedback.map((c) => `- ${c}`));
    return text(uri, lines.join("\n"));
  });

  server.registerResource("recent_resource", "engram://recent", { mimeType: "text/plain" }, async (uri) => {
    const memories = await store.list({ limit: 10 });
    if (!memories.length) return text(uri, "No memories yet.");
    return text(
      uri,
      memories.map((m) => `[${m.memory_type}] (${m.tags.join(", ") || "untagged"}) ${m.content}`).join("\n"),
    );
  });

  server.registerResource("projects_resource", "engram://projects", { mimeType: "text/plain" }, async (uri) => {
    const memories = await store.list({ memoryType: "project", limit: 50 });
    if (!memories.length) return text(uri, "No project memories yet.");
    const lines = memories.map((m) => `- **[${m.tags.join(", ") || "untagged"}]** ${m.content}`);
    return text(uri, ["## Projects", ...lines].join("\n"));
  });

  server.registerTool(
    "add_memory_tool",
    {
      description: `Store a single fact as a memory. Use PROACTIVELY when the user shares info worth remembering across sessions.

All fields required:
- content: One concise fact. Not a paragraph — one sentence, one fact.
- source: Lowercase identifier for your tool (e.g. 'claude-code', 'poke', 'cursor').
- memory_type: One of: user, feedback, project, reference, general.
- valid_at: When this fact became true (ISO date, e.g. '2026-03-21'), NOT when you're storing it.
- tags: Short lowercase tags for categorization (e.g. ['seo', 'whop-trends']). Use consistent terms. Can be empty [].

IMPORTANT: Search before storing to avoid duplicates. If a related memory exists, use update_memory_tool instead.`,
      inputSchema: z.object({
        content: z.string(),
        source: z.string(),
        memory_type: z.string(),
        valid_at: z.string(),
        tags: z.array(z.string()).nullish(),
      }),
    },
    async (a) =>
      json(
        await addMemory(env, {
          content: a.content,
          source: a.source,
          memoryType: a.memory_type,
          validAt: a.valid_at,
          tags: a.tags,
        }),
      ),
  );

  server.registerTool(
    "search_memories_tool",
    {
      description: `Search memories by semantic similarity. Use PROACTIVELY at the start of every conversation and whenever context might exist.

- query: Descriptive natural language. "user's current job and tech stack" beats "work".
- tag_filter: Optional. Filter to a specific tag (e.g. 'whop-trends').
- limit: Number of results (default 5, max 100).

If the first search misses, rephrase and try again with different terms.`,
      inputSchema: z.object({
        query: z.string(),
        tag_filter: z.string().nullish(),
        limit: z.number().int().default(5),
      }),
    },
    async (a) => json(await searchMemories(env, { query: a.query, tag: a.tag_filter, limit: a.limit })),
  );

  server.registerTool(
    "get_memory_tool",
    {
      description:
        "Retrieve a specific memory by ID, including its full edit history. Use when you need the complete audit trail of a memory — who changed it, when, and what the previous values were.",
      inputSchema: z.object({ memory_id: z.number().int() }),
    },
    async (a) => json((await store.get(a.memory_id)) ?? { error: "not found" }),
  );

  server.registerTool(
    "list_memories_tool",
    {
      description: `Browse memories with optional filters. Use when listing/browsing rather than searching by meaning.

- memory_type: Filter by type (user, feedback, project, reference, general).
- tag: Filter by a specific tag.
- offset/limit: Pagination (default 20 per page, max 100).`,
      inputSchema: z.object({
        memory_type: z.string().nullish(),
        tag: z.string().nullish(),
        offset: z.number().int().default(0),
        limit: z.number().int().default(20),
      }),
    },
    async (a) => json(await store.list({ memoryType: a.memory_type, tag: a.tag, offset: a.offset, limit: a.limit })),
  );

  server.registerTool(
    "update_memory_tool",
    {
      description: `Update an existing memory. Use when a fact has changed — ALWAYS search first to find the memory ID.
The old version is automatically saved in history with source attribution.

Required:
- memory_id: ID of the memory to update.
- source: Lowercase identifier for your tool (e.g. 'claude-code', 'poke', 'cursor').

Optional (only include what changed):
- content: New fact text. Write temporal narratives: "Was X, changed to Y in March 2026".
- tags: Replacement tag list.
- memory_type: New type if miscategorized.
- valid_at: When the NEW fact became true (ISO date), not when you're updating.`,
      inputSchema: z.object({
        memory_id: z.number().int(),
        source: z.string(),
        content: z.string().nullish(),
        tags: z.array(z.string()).nullish(),
        memory_type: z.string().nullish(),
        valid_at: z.string().nullish(),
      }),
    },
    async (a) =>
      json(
        await updateMemory(env, {
          id: a.memory_id,
          source: a.source,
          content: a.content,
          tags: a.tags,
          memoryType: a.memory_type,
          validAt: a.valid_at,
        }),
      ),
  );

  server.registerTool(
    "delete_memory_tool",
    {
      description:
        "Soft-delete a memory by ID. Use sparingly — prefer updating over deleting. Deleted memories are hidden but not destroyed.",
      inputSchema: z.object({ memory_id: z.number().int() }),
    },
    async (a) => json({ deleted: await store.remove(a.memory_id) }),
  );

  return server;
}
