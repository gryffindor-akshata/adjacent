# Setup and deployment

What you need to create, in order, to run Adjacent locally and deploy it. Everything here uses
accounts and credentials that you hold. None of it has been run by the author of the code, so
treat the first pass as a verification run and note anything that differs.

Command names are for Wrangler 4. If one has changed, `wrangler <command> --help` shows the
current form.

## Shortcut for staging

After `pnpm install` and `npx wrangler login`, one script does sections 4, 6 and 8 below for
the staging environment: it creates the Cloudflare resources, applies the migrations, writes
the IDs into `wrangler.jsonc`, sets the secrets and deploys.

```sh
./scripts/setup-staging.sh
```

It asks for your `workers.dev` subdomain, the staging database connection string, and the
Google client ID and secret, each typed into a prompt. It can be run again; finished steps
are skipped. It has been exercised only against a stand-in for `wrangler`, so if it stops,
the sections below are the same steps by hand.

## What each credential turns on

The Worker starts with only the Google and consent secrets. Each further credential switches
on one part; without it that part fails closed and says so.

| Missing                       | Effect                                                                          |
| ----------------------------- | ------------------------------------------------------------------------------- |
| `LINK_SECRET`                 | No email links, no `/admin`. Introductions still work through the assistant.    |
| `RESEND_API_KEY`              | Email jobs fail and retry, then land in the dead-letter queue. Nothing is sent. |
| `ACCESS_*` and `ADMIN_EMAILS` | `/admin` returns 404.                                                           |

For a test with friends you want all of them. The admin page matters more than it looks:
nothing on the server reviews cards, so that page is where you see what people published.

There is no model API key. The only model this server calls is the embedding model on
Workers AI, through a binding; matching is judged by each user's own assistant.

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

# Background jobs: a queue and its dead-letter queue per environment.
npx wrangler queues create adjacent-jobs-staging
npx wrangler queues create adjacent-jobs-staging-dlq
npx wrangler queues create adjacent-jobs
npx wrangler queues create adjacent-jobs-dlq
```

Put the printed KV and Hyperdrive IDs into `apps/connector/wrangler.jsonc`, replacing every
`REPLACE_WITH_…`. The queue names already match the file.

In the same file, for staging and production:

- **`MCP_RESOURCE`**: the exact URL clients will connect to, for example
  `https://adjacent-connector-staging.<account>.workers.dev/mcp` or
  `https://mcp.<your-domain>/mcp`. Every token is bound to this URL, its hostname is the only
  custom host the MCP endpoint answers on, and its origin is the base of every link in every
  email. Changing it later signs everyone out and breaks links already sent.
- **`EMAIL_FROM`**: for example `Adjacent <intros@your-domain>`, on the domain you verify with
  Resend in step 5.
- **`ratelimits`**: each `namespace_id` is a number you choose, unique within your account.
  The defaults are fine unless you already use those numbers.

The cron schedules, the `AI` binding and the static pages need no setup.

Whether Queues and the Rate Limiting binding are included in your Workers plan has changed
over time. If `wrangler deploy` refuses either, the error names the plan it needs.

## 5. Email, links and the admin page

**Resend.** Create an account, add and verify your sending domain (it gives you DNS records
for SPF and DKIM), and create an API key limited to sending. Until the domain is verified
Resend only delivers to your own address.

**Admin page (optional for a first test).** In Cloudflare Zero Trust:

1. Add an Access application of type self-hosted for `<your-host>/admin`.
2. Add a policy allowing only your and your cofounder's email addresses.
3. Note the application's **AUD tag** and your **team domain**
   (`<team>.cloudflareaccess.com`).

The Worker checks the Access assertion itself and then checks `ADMIN_EMAILS`, so both lists
must contain you.

## 6. Secrets

```sh
# Repeat each with --env staging and --env production.
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put GOOGLE_CLIENT_SECRET
npx wrangler secret put CONSENT_SECRET      # openssl rand -base64 48
npx wrangler secret put LINK_SECRET         # openssl rand -base64 48 (32 characters minimum)
npx wrangler secret put RESEND_API_KEY
# Admin page:
npx wrangler secret put ACCESS_TEAM_DOMAIN  # <team>.cloudflareaccess.com
npx wrangler secret put ACCESS_AUD          # the Access application's AUD tag
npx wrangler secret put ADMIN_EMAILS        # comma-separated
```

Use different `CONSENT_SECRET` and `LINK_SECRET` values in each environment. Rotating
`LINK_SECRET` invalidates every link already emailed.

The embedding model runs on Workers AI through the `AI` binding; it needs no key.
`wrangler dev` calls the real Workers AI service for it, which requires being logged in.

For local development create `apps/connector/.dev.vars` (already git-ignored) with the same
names, one `NAME=value` per line. Leave `RESEND_API_KEY` out locally unless you want real
email; `LINK_SECRET` alone is enough to exercise the link pages.

## 7. Run locally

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

## 8. Deploy

```sh
pnpm --filter @adjacent/connector deploy:staging
```

## 9. Verify on staging

- [ ] `GET /healthz` returns `ok: true` and `environment: "staging"`.
- [ ] `POST /mcp` without a token returns 401 with a `WWW-Authenticate` header.
- [ ] `GET /.well-known/oauth-authorization-server` lists `/authorize`, `/oauth/token` and
      `/oauth/register`, and `client_id_metadata_document_supported: true`.
- [ ] MCP Inspector completes sign-in against the staging URL.
- [ ] Add the staging `/mcp` URL to Claude as a custom connector
      ([Claude's instructions](https://claude.com/docs/connectors/custom/remote-mcp)). The
      consent page names Claude and shows `claude.ai` as the destination.
- [ ] In a chat, ask for your card. `get_my_card` returns "no card yet".
- [ ] Save a card. The assistant shows you four lines (the card and a "looking for
      profile") before saving. It reports `active`, and the `cards` row has a `counterpart`
      and three non-null embedding columns.
- [ ] From a second Google account, save a complementary card and search. The first founder
      is shown with a reason the assistant wrote. Add an unrelated third card: it is either
      not returned, or returned and left out by the assistant. Note which.
- [ ] Request an introduction from the second account. The first account gets an email with
      the card, the note and two links. Opening a link changes nothing; the button on the page
      does. Both people then get the introduction, each with the other as Reply-To.
- [ ] Open the accept link again: the page says it was already accepted.
- [ ] `/`, `/docs`, `/privacy` and `/terms` load. `/admin` shows the Access login, then the
      page; from an account not in the policy it does not.
- [ ] In the Cloudflare dashboard, the three cron triggers are listed and the dead-letter
      queue is empty.
- [ ] Ask to delete your data. The rows are gone and the connector asks you to sign in again.
- [ ] Repeat the connection in ChatGPT's developer mode.

## Calibrate the matching floors

Two numbers shape matching, and both are absolute similarities whose right value depends on
the embedding model (DESIGN.md sections 7.2 and 7.4):

- **Candidate floor**, off by default (0). Every search returns the top 20 cards by rank and
  the assistant rejects the poor ones. Leave it off for the first test group.
- **Strong floor**, 0.55 by default. Decides who is marked as still waiting for a better
  match and when a new card triggers the new-match email. **This one is a guess and needs
  setting.**

```sh
EMBED_BASE_URL=https://…/v1 EMBED_API_KEY=… EMBED_MODEL=<the Worker's model> \
pnpm --filter @adjacent/connector eval
```

In the sweep at the bottom of the output:

- **Strong floor:** pick the value where `wait|none` is near 100% and `wait|mutual` is low.
- **Candidate floor**, when you want one: pick the highest value whose `recall` is still
  close to the default row. `shown|none` should have dropped well below 20.

Set them as `MATCH_STRONG_FLOOR` and `MATCH_CANDIDATE_FLOOR` under `vars` in
`wrangler.jsonc` for each environment, and redeploy. The evaluation cards are synthetic, so
treat the result as a starting point. Turn the candidate floor on if friends' assistants
show obviously unrelated people.

## Demo founders

An empty network returns no candidates. Before a directory reviewer or the first friends
arrive, seed six fictional founders (three complementary pairs):

```sh
DATABASE_URL="postgres://…" \
EMBED_BASE_URL=https://…/v1 EMBED_API_KEY=… EMBED_MODEL=… \
SEED_INBOX=you@your-domain \
pnpm --filter @adjacent/connector seed
```

- The embedding endpoint must serve **the same model the Worker uses** (`EMBED_MODEL` in
  `wrangler.jsonc`); vectors from different models cannot be compared. Workers AI offers an
  OpenAI-compatible endpoint for its models; check Cloudflare's documentation for its
  current URL.
- With `SEED_INBOX`, demo founders' mail goes to `you+adjacent-demo-<name>@your-domain`, so
  you can accept a reviewer's intro request yourself. Without it, it goes nowhere.
- `seed -- --remove` deletes them. Run `seed` again every few weeks: demo cards expire like
  any other.

## Before a public launch

`pnpm --filter @adjacent/connector prelaunch` lists every placeholder left in the public
pages and `wrangler.jsonc` and fails while any remain. Beyond that:

- Have the privacy policy and terms reviewed. They are drafts written to match the code.
- Publish the Google OAuth consent screen (out of "Testing").
- Work through `SUBMISSION.md` for the Claude and ChatGPT directories.

## Choosing the embedding model

The same `eval` command compares retrieval configurations on the labelled set (DESIGN.md
section 7.6) for any model behind an OpenAI-compatible embeddings endpoint. Add
`EMBED_DIM=…` for a model that is not 1024 wide. Using such a model in the Worker means
changing `EMBED_DIM` in `packages/db/src/schema.ts`, generating a migration, and setting
`EMBED_MODEL`.

## Not yet verified anywhere

These paths are covered by tests with stand-ins and have not met the real service:

- **Hyperdrive and postgres.js inside the deployed Worker.** Tests use an in-process Postgres
  in Node. The first staging run is the first real connection. If queries hang or connections
  leak, `openDb` in `apps/connector/src/runtime.ts` is the place to look.
- **Workers AI.** The adapter is tested against a stand-in for the request and response
  shape. The default embedding model name and its 1024 width have not been exercised against
  the real service.
- **How real assistants follow the tool contract.** Whether Claude and ChatGPT write a
  sensible `looking_for_profile`, show it before saving, and actually filter twenty candidates
  down to the good ones instead of listing them all. No test can cover this; the staging
  checklist asks you to watch for it.
- **Google's real endpoints.** Tests use a fake Google that signs its own tokens.
- **Claude's and ChatGPT's real OAuth clients**, including whether Claude uses a client
  metadata document or dynamic registration against this server.
- **CPU time per request on the free Workers plan** (10 ms). Sign-in verifies an RSA
  signature; tool calls build JSON schemas. Check the Worker's CPU time metric after a few
  requests and move to the paid plan if requests are being cut off.
- **Resend.** The request shape (including the `reply_to` field name and the idempotency
  header) follows Resend's documentation as read, and has not been sent to the real API. If
  the first email fails, the queue's log line shows the status; `src/providers/resend.ts` is
  thirty lines.
- **Queues, cron triggers and the Rate Limiting bindings** as deployed. Tests call the
  handlers directly.
- **Cloudflare Access.** Tests sign their own assertions.
- **KV writes on the free plan** (1,000 a day). Each sign-in and token refresh writes several
  records. Fine for friends; watch it beyond that.
- **Static pages and the Worker on one hostname.** Tests fetch the pages through the assets
  binding, not through a deployed route.
- **The CI workflow.** It has never run, because nothing has been pushed.
