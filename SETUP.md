# Setup and deployment

What you need to create, in order, to run Adjacent locally and deploy it. Everything here uses
accounts and credentials that you hold. None of it has been run by the author of the code, so
treat the first pass as a verification run and note anything that differs.

Command names are for Wrangler 4. If one has changed, `wrangler <command> --help` shows the
current form.

## What works after this (milestone 4)

- Sign-in with Google from Claude, ChatGPT or the MCP Inspector.
- Saving a card, searching and getting graded matches, once `ANTHROPIC_API_KEY` is set and
  the `AI` binding is available.
- Without `ANTHROPIC_API_KEY`: a saved card stays **pending** and search uses the vector
  fallback. The missing pieces fail closed.
- Introductions can be requested and answered, but **no email is sent** until milestone 5.
  Responses work through `list_intros` and `respond_to_intro` in the assistant.

## 1. Prerequisites

- Node 22 or later, pnpm 10.
- `pnpm install` at the repository root.

## 2. Postgres

Any Postgres 15 or later with the `vector` extension available. The plan assumes Neon.

1. Create a project and a database named `adjacent`.
2. Copy the connection string (direct, not pooled: Hyperdrive does the pooling).
3. Apply the migrations. The first one runs `CREATE EXTENSION IF NOT EXISTS vector`.

   ```sh
   DATABASE_URL="postgres://…" pnpm --filter @adjacent/db migrate
   ```

Create a second database or branch for staging and repeat.

## 3. Google sign-in

In Google Cloud Console, under APIs & Services:

1. Configure the OAuth consent screen. User type External. Scopes: `openid`, `email`,
   `profile` (all non-sensitive, so no Google verification review is needed for them).
2. Create credentials, OAuth client ID, type **Web application**.
3. Authorised redirect URIs, one per environment:
   - `http://localhost:8787/callback`
   - `https://<staging-host>/callback`
   - `https://<production-host>/callback`
4. Keep the client ID and client secret for step 5.

While the consent screen is in "Testing" status only listed test users can sign in. Publish it
before inviting anyone else.

## 4. Cloudflare resources

```sh
cd apps/connector
npx wrangler login

# OAuth storage: one namespace per environment.
npx wrangler kv namespace create OAUTH_KV
npx wrangler kv namespace create OAUTH_KV --env staging
npx wrangler kv namespace create OAUTH_KV --env production

# Database access: one Hyperdrive config per environment.
npx wrangler hyperdrive create adjacent-staging    --connection-string="postgres://…"
npx wrangler hyperdrive create adjacent-production --connection-string="postgres://…"
```

Put the printed IDs into `apps/connector/wrangler.jsonc`, replacing every `REPLACE_WITH_…`.

Set `MCP_RESOURCE` for staging and production in the same file to the exact URL clients will
connect to, for example `https://adjacent-connector-staging.<account>.workers.dev/mcp` or
`https://mcp.<your-domain>/mcp`. Every token is bound to this URL, and the hostname is also the
only custom host the MCP endpoint will answer on. Changing it later signs everyone out.

## 5. Secrets

```sh
# Repeat with --env staging and --env production.
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put GOOGLE_CLIENT_SECRET
npx wrangler secret put CONSENT_SECRET      # value: openssl rand -base64 48
npx wrangler secret put ANTHROPIC_API_KEY   # review, need rewriting, match judging
```

The embedding model runs on Workers AI through the `AI` binding declared in `wrangler.jsonc`;
it needs no key. `wrangler dev` calls the real Workers AI service for it, which requires being
logged in.

For local development create `apps/connector/.dev.vars` (already git-ignored):

```
GOOGLE_CLIENT_ID=…
GOOGLE_CLIENT_SECRET=…
CONSENT_SECRET=…
ANTHROPIC_API_KEY=…
```

## 6. Run locally

1. Start a local Postgres with pgvector on port 5432, database `adjacent`, user and password
   `postgres` (this matches `localConnectionString` in `wrangler.jsonc`). For example:

   ```sh
   docker run -d --name adjacent-pg -p 5432:5432 \
     -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=adjacent pgvector/pgvector:pg17
   DATABASE_URL="postgres://postgres:postgres@localhost:5432/adjacent" pnpm --filter @adjacent/db migrate
   ```

2. `pnpm dev`, then check `http://localhost:8787/healthz`.
3. Point the [MCP Inspector](https://github.com/modelcontextprotocol/inspector) at
   `http://localhost:8787/mcp`. It should discover the authorization server, register itself,
   show the consent page, send you to Google and come back connected with nine tools.

## 7. Deploy

```sh
pnpm --filter @adjacent/connector deploy:staging
```

## 8. Verify on staging

- [ ] `GET /healthz` returns `ok: true` and `environment: "staging"`.
- [ ] `POST /mcp` without a token returns 401 with a `WWW-Authenticate` header.
- [ ] `GET /.well-known/oauth-authorization-server` lists `/authorize`, `/oauth/token` and
      `/oauth/register`, and `client_id_metadata_document_supported: true`.
- [ ] MCP Inspector completes sign-in against the staging URL.
- [ ] Add the staging `/mcp` URL to Claude as a custom connector
      ([Claude's instructions](https://claude.com/docs/connectors/custom/remote-mcp)). The
      consent page names Claude and shows `claude.ai` as the destination.
- [ ] In a chat, ask for your card. `get_my_card` returns "no card yet".
- [ ] Save a card. It reports `active`, and the `cards` row has a `counterpart` and three
      non-null embedding columns.
- [ ] From a second Google account, save a complementary card and search. The first founder
      appears with a reason line. Search again: no new row in `rerank_cache`.
- [ ] Ask to delete your data. The rows are gone and the connector asks you to sign in again.
- [ ] Repeat the connection in ChatGPT's developer mode.

## Choosing the embedding model

`pnpm --filter @adjacent/connector eval` compares configurations on the labelled set (see
DESIGN.md section 7.6). To test a model, point it at any OpenAI-compatible embeddings
endpoint:

```sh
EMBED_BASE_URL=https://…/v1 EMBED_API_KEY=… EMBED_MODEL=… EMBED_DIM=1024 \
ANTHROPIC_API_KEY=… pnpm --filter @adjacent/connector eval
```

A model of a different width works in the evaluation. Using it in the Worker means changing
`EMBED_DIM` in `packages/db/src/schema.ts`, generating a migration, and setting `EMBED_MODEL`.

## Not yet verified anywhere

These paths are covered by tests with stand-ins and have not met the real service:

- **Hyperdrive and postgres.js inside the deployed Worker.** Tests use an in-process Postgres
  in Node. The first staging run is the first real connection. If queries hang or connections
  leak, `openDb` in `apps/connector/src/runtime.ts` is the place to look.
- **Workers AI and the Anthropic API.** The adapters are tested against stand-ins for the
  request and response shapes. The default embedding model name and its 1024 width, and the
  forced-tool request to the Messages API, have not been exercised against the real services.
- **Google's real endpoints.** Tests use a fake Google that signs its own tokens.
- **Claude's and ChatGPT's real OAuth clients**, including whether Claude uses a client
  metadata document or dynamic registration against this server.
- **CPU time per request on the free Workers plan** (10 ms). Sign-in verifies an RSA
  signature; tool calls build JSON schemas. Check the Worker's CPU time metric after a few
  requests and move to the paid plan if requests are being cut off.
- **The CI workflow.** It has never run, because nothing has been pushed.
