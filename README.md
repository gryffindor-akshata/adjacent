# Adjacent

A connector for Claude and ChatGPT that introduces founders who are exploring the same problem.
`adjacent` is a placeholder name.

- [`DESIGN.md`](DESIGN.md): tool contracts, data model, auth flow, safety rules.
- Plan and milestones: see the project plan document.

## Status

Milestone 1 of 7: scaffold and design. The Worker serves an MCP endpoint with no tools yet.

## Layout

```
apps/connector   Cloudflare Worker: MCP endpoint, OAuth, intro pages
apps/site        static landing, privacy, terms, docs (milestone 7)
packages/db      schema and migrations (milestone 2)
evals/matching   labelled card pairs and runner (milestone 4)
```

## Develop

Requires Node 22 or later and pnpm 10.

```sh
pnpm install
pnpm lint        # biome
pnpm typecheck   # generates Worker types, then tsc
pnpm test        # vitest inside the Workers runtime
pnpm dev         # wrangler dev on http://localhost:8787
```

`GET /healthz` returns the server name and version. The MCP endpoint is `/mcp`; point the
[MCP Inspector](https://github.com/modelcontextprotocol/inspector) at it.

Set `WRANGLER_SEND_METRICS=false` to stop Wrangler's telemetry prompts.
