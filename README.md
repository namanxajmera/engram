# Engram

Personal memory for AI tools. Any MCP client can store facts about you and search them later. It runs on Cloudflare Workers.

Search combines keyword match, vector similarity and generated questions, then reranks the results. Edits keep the old version in history.

## Connect

Use the URL `https://your-engram-url/mcp`. There is no API key. The client opens a login page, and you approve it with your passkey.

- **Claude Code:** `claude mcp add engram https://your-engram-url/mcp -t http -s user`, then run `/mcp` to log in.
- **claude.ai, ChatGPT, Poke:** add the URL as a custom connector. Leave the client ID and secret empty.
- **Cursor:** add `"engram": { "url": "https://your-engram-url/mcp" }` under `mcpServers` in `~/.cursor/mcp.json`.

The web UI at `/ui` shows your memories and the connected apps. You can revoke an app there.

## Local development

Needs Node.js 22+.

```bash
npm install
cp .dev.vars.example .dev.vars   # add your OPENAI_API_KEY
npm run dev -- --local-upstream localhost:8787
```

```bash
npm run typecheck
npm test   # runs the full OAuth, passkey and MCP flow against a local Worker. No OpenAI key needed.
```

## Deploy

Cloudflare Workers Builds runs `npm test` on every branch push. A failing test blocks the PR from merging. Pushes to `main` run the tests again, then deploy. `npm test` needs no secrets, so it also runs in a cloud session.

For a new setup:

1. Run `npx wrangler kv namespace create OAUTH_KV` and put the id in `wrangler.jsonc`.
2. Set `PUBLIC_URL` and `routes` in `wrangler.jsonc` to your domain.
3. Run `npx wrangler deploy`.
4. Run `npx wrangler secret put OPENAI_API_KEY` and `npx wrangler secret put SETUP_CODE`.
5. Open `/setup`, enter the setup code, and create your passkey.
6. Run `npx wrangler secret delete SETUP_CODE`.

To add a passkey on another device, set `SETUP_CODE` again and repeat steps 5 and 6.

## Config

| Name | Kind | Purpose |
|---|---|---|
| `PUBLIC_URL` | var | Public base URL |
| `QUESTION_MODEL` | var | OpenAI model that writes search questions |
| `REDIRECT_ALLOWLIST` | var | Extra https origins that may receive OAuth codes |
| `OPENAI_API_KEY` | secret | Embeddings and questions |
| `SETUP_CODE` | secret | Turns on `/setup`. Delete it after use. |

## Security

Only your passkey can approve a client, so only you can read or write memories. Anyone can register a client, but a client gets no access until you approve it. The auth endpoints allow 30 requests per minute per IP, and `robots.txt` blocks search engines.

## Logs

Each request writes one JSON line to Workers Logs. It never logs memory content or tokens. Watch live with `npx wrangler tail engram`.

## License

MIT
