# Adjacent

A connector for Claude and ChatGPT that introduces founders who are exploring the same problem.
`adjacent` is a placeholder name.

- [`DESIGN.md`](DESIGN.md): tool contracts, data model, auth flow, safety rules.
- [`SETUP.md`](SETUP.md): accounts, secrets, deploy and the staging checklist.
- [`SUBMISSION.md`](SUBMISSION.md): directory listings.

## Status

All seven milestones are built: sign-in, nine tools, matching, email introductions with signed
links, background jobs, rate limits, an admin page, the public pages and a demo seeder. The
server runs no language model: it retrieves candidates, and each user's own assistant judges
them. It is tested against stand-ins (171 tests) and **has never been deployed**: no real Google, Postgres,
model, email or client call has been made. [`SETUP.md`](SETUP.md) is the path to a staging
deploy and lists what that first run has to prove.

## Layout

```
apps/connector/src      Cloudflare Worker: MCP endpoint, OAuth, link pages, jobs, admin
apps/connector/public   landing, docs, privacy, terms (static assets of the same Worker)
apps/connector/eval     labelled synthetic cards and the matching evaluation
apps/connector/scripts  demo seeder, pre-launch check
packages/db             Drizzle schema and SQL migrations
SUBMISSION.md           directory listing materials and reviewer walkthrough
```

## Develop

Requires Node 22 or later and pnpm 10.

```sh
pnpm install
pnpm lint        # biome
pnpm typecheck   # generates Worker types, then tsc
pnpm test        # vitest: tools against PGlite (node), HTTP layer in the Workers runtime
pnpm dev         # wrangler dev on http://localhost:8787
pnpm --filter @adjacent/connector eval       # matching evaluation (offline by default)
pnpm --filter @adjacent/connector seed       # demo founders (see SETUP.md)
pnpm --filter @adjacent/connector prelaunch  # placeholders still to fill in
```

After changing `packages/db/src/schema.ts`, run `pnpm --filter @adjacent/db generate` and commit
the new migration.

`GET /healthz` returns the server name and version. The MCP endpoint is `/mcp`; point the
[MCP Inspector](https://github.com/modelcontextprotocol/inspector) at it.

Set `WRANGLER_SEND_METRICS=false` to stop Wrangler's telemetry prompts.
