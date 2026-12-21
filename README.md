# Adjacent

A connector for Claude and ChatGPT that introduces founders who are exploring the same problem.
`adjacent` is a placeholder name.

- [`DESIGN.md`](DESIGN.md): tool contracts, data model, auth flow, safety rules.
- Plan and milestones: see the project plan document.

## Status

Milestone 3 of 7. Sign-in works end to end in tests and all nine tools are served to signed-in
users. Embeddings, model re-ranking, email and moderation are not wired yet, so a saved card
stays `pending` and no introduction can be sent. See [`SETUP.md`](SETUP.md) to run and deploy.

## Layout

```
apps/connector   Cloudflare Worker: MCP endpoint, OAuth, intro pages
apps/site        static landing, privacy, terms, docs (milestone 7)
packages/db      Drizzle schema and generated SQL migrations
evals/matching   labelled card pairs and runner (milestone 4)
```

## Develop

Requires Node 22 or later and pnpm 10.

```sh
pnpm install
pnpm lint        # biome
pnpm typecheck   # generates Worker types, then tsc
pnpm test        # vitest: tools against PGlite (node), HTTP layer in the Workers runtime
pnpm dev         # wrangler dev on http://localhost:8787
```

After changing `packages/db/src/schema.ts`, run `pnpm --filter @adjacent/db generate` and commit
the new migration.

`GET /healthz` returns the server name and version. The MCP endpoint is `/mcp`; point the
[MCP Inspector](https://github.com/modelcontextprotocol/inspector) at it.

Set `WRANGLER_SEND_METRICS=false` to stop Wrangler's telemetry prompts.
