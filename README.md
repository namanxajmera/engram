# Engram

Personal memory service for AI tools. Stores facts about you and retrieves them when your AI needs context — across Claude Code, Cursor, Poke, Windsurf, or any MCP client.

Built on [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) with hybrid search (BM25 + vector + Reverse HyDE), reranking, and temporal versioning. Runs on Cloudflare Workers.

## Prerequisites

- **Cloudflare account** with a domain on Cloudflare
- **OpenAI API key** for embeddings (`text-embedding-3-small`) and question generation
- **Node.js 22+**

## Local Development

```bash
git clone https://github.com/namanxajmera/engram.git
cd engram
npm install
cp .dev.vars.example .dev.vars   # then put a real OPENAI_API_KEY in .dev.vars
npm run dev -- --local-upstream localhost:8787
```

`--local-upstream` keeps the request host as `localhost`. Without it, wrangler rewrites the host to the production domain and OAuth discovery returns 404.

## Connect Your AI Tools

Engram accepts only OAuth. A client needs only the URL `https://your-engram-url/mcp`. On the first connection the client opens Engram's approval page, and you approve with your passkey (Touch ID, Face ID or a password manager). The client then gets a 1-hour access token and a refresh token. The refresh token keeps working while the client uses it, and expires after 30 idle days.

**claude.ai / ChatGPT:** Add a custom connector with the URL. Leave the client ID and secret empty.

**Claude Code:**
```bash
claude mcp add engram https://your-engram-url/mcp -t http -s user
```
Run `/mcp` in Claude Code and pick `engram` to log in.

**Poke:** Add the URL as an MCP integration with no API key.

**Any MCP client:** The client must support MCP OAuth: authorization code with PKCE (S256), plus dynamic client registration or a Client ID Metadata Document.

## How It Works

### Writes (add/update)

```
Content → OpenAI embedding → Store in Durable Object SQLite → Return immediately
                                   ↓ (background, Durable Object alarm)
                            LLM generates 3-5 questions this fact answers
                            → Embed questions → Store for Reverse HyDE search
```

Writes return after one embedding call. Question indexing runs in a Durable Object alarm and retries 3 times.

### Reads (search)

```
Query → OpenAI embedding → 3 parallel searches:
                             ├─ Vector similarity (content embeddings)
                             ├─ BM25 keyword match (FTS5)
                             └─ Reverse HyDE (question embeddings)
                           → Reciprocal Rank Fusion
                           → Reranking (bge-reranker-base on Workers AI)
                           → Top results
```

Vectors are compared in the Durable Object's memory. A few thousand 1536-dim vectors take a few milliseconds.

## MCP Resources (passive context)

Clients pull these automatically — no tool call needed.

| Resource | Description |
|---|---|
| `engram://profile` | User identity, preferences, working style |
| `engram://recent` | 10 most recently updated memories |
| `engram://projects` | All project context |

## MCP Tools

| Tool | Required Fields | Description |
|---|---|---|
| `add_memory_tool` | content, source, memory_type, valid_at, tags | Store a fact |
| `search_memories_tool` | query | Hybrid search with reranking |
| `get_memory_tool` | memory_id | Get memory by ID with full edit history |
| `list_memories_tool` | _(none)_ | Browse/filter by type or tag |
| `update_memory_tool` | memory_id, source | Update a memory (old version saved to history) |
| `delete_memory_tool` | memory_id | Soft delete |

**Memory types:** `user`, `feedback`, `project`, `reference`, `general`

**Source:** Required on writes. Lowercase tool identifier (e.g. `claude-code`, `cursor`, `poke`).

## Memory Schema

| Field | Description |
|---|---|
| `content` | One concise fact per memory |
| `tags` | JSON array for filtering |
| `memory_type` | Category (user, feedback, project, reference, general) |
| `source` | Which tool stored it |
| `valid_at` | When this fact became true (not when stored) |
| `invalid_at` | When superseded (null = still current) |
| `history` | Previous versions with source, content, and date ranges |

### Temporal Versioning

Updates push the old version to a history array with source attribution and date ranges. Nothing is lost — any tool can see what changed and when.

## Web UI

Engram includes a built-in memory viewer at `/ui`. Browse all your memories as cards, filter by type or tag, and search across content.

```
https://your-engram-url/ui
```

- Click **Log in**. The page runs the same OAuth login as other clients. Tokens are stored in browser localStorage.
- Cards are color-coded by type: user, project, feedback, reference, general
- Click type tabs or tag pills to filter; tag counts update to reflect active filters
- Text search across content and tags

The `/ui` page itself is public (static HTML with no data). All data requests require an OAuth access token.

## Deploy

All commands run from the repo root.

1. Create the KV namespace for OAuth grants, and put its id in `wrangler.jsonc`:
   ```bash
   npx wrangler kv namespace create OAUTH_KV
   ```
2. Set `PUBLIC_URL` and the `routes` pattern in `wrangler.jsonc` to your domain.
3. Deploy. Wrangler creates the custom domain's DNS record:
   ```bash
   npx wrangler deploy
   ```
4. Set the secrets:
   ```bash
   npx wrangler secret put OPENAI_API_KEY
   ```
   ```bash
   npx wrangler secret put SETUP_CODE
   ```
5. Open `https://your-engram-url/setup`, type the setup code, and create your passkey.
6. Turn setup off:
   ```bash
   npx wrangler secret delete SETUP_CODE
   ```

To add a passkey on another device later, set `SETUP_CODE` again, use `/setup`, then delete it.

### Config

| Name | Kind | Description |
|---|---|---|
| `PUBLIC_URL` | var | Public base URL. OAuth issuer and resource. |
| `QUESTION_MODEL` | var | LLM for Reverse HyDE questions (default `gpt-6-luna`). |
| `REDIRECT_ALLOWLIST` | var | Extra comma-separated https origins that may receive OAuth codes. |
| `OPENAI_API_KEY` | secret | Embeddings and question generation. |
| `SETUP_CODE` | secret | Turns on `/setup` to add a passkey. Delete it after use. |
| `IMPORT_TOKEN` | secret | Turns on `/admin/*` for a one-time import. Delete it after use. |

## Security

The code is public. Every protection relies on secrets or keys, not on hidden code.

- Only `/health`, `/ui`, the OAuth endpoints, `/.well-known/*` and the passkey pages are public. `/mcp` and `/api/*` need an OAuth access token. Every other path is 404.
- You approve every new client with a passkey. A passkey cannot be phished or brute forced.
- `/setup` works only while the `SETUP_CODE` secret exists. Wrong codes lock it for 15 minutes after 10 tries from any caller.
- Authorization codes go only to allowlisted hosts: claude.ai, claude.com, chatgpt.com, chat.openai.com, poke.com, your own host, and loopback for local clients. A phishing client cannot receive a code.
- PKCE (S256) is required. Codes are single use. Replaying a code revokes every token from that grant.
- The approval page shows the client name and the exact host that gets the code. Deny any request you did not start.
- `workers_dev` and preview URLs are off, so only the custom domain serves the Worker.

## Logs

The Worker writes one JSON line per request to Workers Logs. Fields: `method`, `path`, `status`, `ms`, `rpc` (MCP method and tool name), `client`, `grant`, `error` (the OAuth or auth failure reason). It never logs memory content or tokens.

- Live: `npx wrangler tail engram`
- History: Cloudflare dashboard, then Workers, then engram, then Logs. Filter on `event = request` and group by `rpc` or `client` to count usage.

## Stack

- TypeScript on Cloudflare Workers
- `@cloudflare/workers-oauth-provider` (OAuth 2.1 server) and `@simplewebauthn/server` (passkeys)
- MCP server via `agents` + `@modelcontextprotocol/server` (stateless Streamable HTTP)
- Durable Object SQLite + FTS5 (BM25), vectors as BLOBs
- OpenAI `text-embedding-3-small` (1536-dim) and Workers AI `@cf/baai/bge-reranker-base`

## Development

```bash
npm run typecheck   # tsc
npm test            # starts wrangler dev with fresh state and runs the end-to-end check
```

`npm test` drives the real Worker locally with a software passkey. It covers passkey setup, the redirect allowlist, PKCE, MCP tools, the web UI API, connected apps and revoke, and refresh token rotation. It needs no OpenAI key.

## Agent Behavior

Engram's tool descriptions guide AI agents to:

- **Search proactively** at conversation start
- **Store proactively** when they learn facts worth remembering
- **Update over delete** to preserve history
- **Search before storing** to avoid duplicates
- **Attribute** every write with their `source` identifier

For best results, reinforce in your client's system prompt:

```markdown
You have access to Engram, a shared memory service via MCP. Use it proactively:
- Search at the start of every conversation for context
- Store when you learn something worth remembering across sessions
- Always set source to "your-tool-name" and valid_at to when the fact became true
- Search before storing to avoid duplicates — update existing memories instead
```

## License

MIT
