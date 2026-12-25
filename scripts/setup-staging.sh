#!/usr/bin/env bash
# One-time setup and deploy of the staging environment.
#
#   ./scripts/setup-staging.sh
#
# Run it from your own terminal, logged in with `npx wrangler login`. It creates
# the Cloudflare resources, applies the database migrations, writes the resource
# IDs into apps/connector/wrangler.jsonc, sets the secrets and deploys.
#
# Safe to run again: each step is skipped when its result already exists.
# Secrets are typed into prompts or generated here. They are never printed,
# written to a file, or passed on a command line you would find in history.
#
# NOT YET RUN AGAINST A REAL ACCOUNT. If a step cannot read an ID from
# wrangler's output it shows you the output and asks you to paste the ID.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP="$ROOT/apps/connector"
CONFIG="$APP/wrangler.jsonc"
ENV_NAME="staging"
WORKER="adjacent-connector-staging"
export WRANGLER_SEND_METRICS=false

say()  { printf '\n\033[1m%s\033[0m\n' "$*"; }
note() { printf '  %s\n' "$*"; }
die()  { printf '\n\033[31mStopped: %s\033[0m\n' "$*" >&2; exit 1; }
wr()   { (cd "$APP" && npx --no-install wrangler "$@"); }

# Replaces one exact string in wrangler.jsonc. Fails loudly if it is not there.
patch_config() {
  node -e '
    const fs = require("fs");
    const [file, from, to] = process.argv.slice(1);
    const text = fs.readFileSync(file, "utf8");
    if (!text.includes(from)) { console.error("not found in config: " + from); process.exit(1); }
    fs.writeFileSync(file, text.replace(from, to));
  ' "$CONFIG" "$1" "$2"
}

# First 32-character hex ID in the text on stdin.
first_id() { grep -oE '[0-9a-f]{32}' | head -n 1 || true; }
# Hyperdrive IDs may be printed with or without dashes.
first_uuid() { grep -oE '[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}' | head -n 1 || true; }

ask_id() { # ask_id "<what>" "<wrangler output>"
  printf '%s\n' "$2" >&2
  printf '\nI could not read the %s ID from the output above. Paste it here: ' "$1" >&2
  local value; read -r value
  [ -n "$value" ] || die "no ID given"
  printf '%s' "$value"
}

say "1. Checking tools"
command -v node >/dev/null || die "node is not installed (need 22 or later)"
command -v pnpm >/dev/null || die "pnpm is not installed: npm install -g pnpm"
[ -d "$ROOT/node_modules" ] || (cd "$ROOT" && pnpm install)
wr whoami >/dev/null 2>&1 || die "not logged in to Cloudflare: cd apps/connector && npx wrangler login"
note "Logged in to Cloudflare."

say "2. Your workers.dev subdomain"
if grep -q 'https://staging.example.invalid/mcp' "$CONFIG"; then
  note "Cloudflare dashboard > Workers & Pages shows it as <subdomain>.workers.dev."
  printf '  Subdomain (the part before .workers.dev): '
  read -r SUBDOMAIN
  SUBDOMAIN="${SUBDOMAIN%.workers.dev}"
  [[ "$SUBDOMAIN" =~ ^[a-z0-9-]+$ ]] || die "that does not look like a subdomain"
  BASE="https://$WORKER.$SUBDOMAIN.workers.dev"
  patch_config 'https://staging.example.invalid/mcp' "$BASE/mcp"
else
  BASE="$(grep -oE "https://$WORKER\.[a-z0-9-]+\.workers\.dev" "$CONFIG" | head -n 1)"
  [ -n "$BASE" ] || die "MCP_RESOURCE for staging was changed by hand; set BASE in this script"
fi
note "Staging address: $BASE"

say "3. Sign-in storage (KV)"
if grep -q 'REPLACE_WITH_STAGING_KV_ID' "$CONFIG"; then
  OUT="$(wr kv namespace create OAUTH_KV --env "$ENV_NAME" 2>&1)" || { printf '%s\n' "$OUT"; die "could not create the KV namespace"; }
  KV_ID="$(printf '%s' "$OUT" | first_id)"
  [ -n "$KV_ID" ] || KV_ID="$(ask_id "KV namespace" "$OUT")"
  patch_config 'REPLACE_WITH_STAGING_KV_ID' "$KV_ID"
  note "Created."
else
  note "Already configured."
fi

say "4. Background job queues"
for QUEUE in adjacent-jobs-staging adjacent-jobs-staging-dlq; do
  if OUT="$(wr queues create "$QUEUE" 2>&1)"; then
    note "Created $QUEUE."
  elif printf '%s' "$OUT" | grep -qiE 'already (exists|taken)|11009'; then
    note "$QUEUE already exists."
  else
    printf '%s\n' "$OUT"
    die "could not create queue $QUEUE. If the message is about your plan, Queues need the Workers Paid plan on this account."
  fi
done

say "5. Database"
if grep -q 'REPLACE_WITH_STAGING_HYPERDRIVE_ID' "$CONFIG"; then
  note "In Neon: Connect > branch 'staging' > connection pooling OFF > copy the string."
  printf '  Paste the staging connection string (it will not be shown): '
  read -rs DATABASE_URL; printf '\n'
  [[ "$DATABASE_URL" =~ ^postgres(ql)?:// ]] || die "that does not start with postgres:// or postgresql://"
  note "Creating tables..."
  (cd "$ROOT" && DATABASE_URL="$DATABASE_URL" pnpm --filter @adjacent/db migrate) || die "migrations failed"
  note "Connecting Cloudflare to the database..."
  # The string is passed in the environment of this one process, not on a visible command line.
  OUT="$(cd "$APP" && CONNECTION="$DATABASE_URL" node -e '
    const { spawnSync } = require("child_process");
    const r = spawnSync("npx", ["--no-install", "wrangler", "hyperdrive", "create", "adjacent-staging",
      "--connection-string=" + process.env.CONNECTION], { encoding: "utf8" });
    process.stdout.write((r.stdout || "") + (r.stderr || ""));
    process.exit(r.status ?? 1);
  ' 2>&1)" || { printf '%s\n' "$OUT" | sed -E 's#postgres(ql)?://[^ "]+#postgres://[hidden]#g'; die "could not create the Hyperdrive config"; }
  unset DATABASE_URL
  SAFE_OUT="$(printf '%s' "$OUT" | sed -E 's#postgres(ql)?://[^ "]+#postgres://[hidden]#g')"
  HD_ID="$(printf '%s' "$SAFE_OUT" | first_uuid)"
  [ -n "$HD_ID" ] || HD_ID="$(ask_id "Hyperdrive" "$SAFE_OUT")"
  patch_config 'REPLACE_WITH_STAGING_HYPERDRIVE_ID' "$HD_ID"
  note "Done."
else
  note "Already configured. (Migrations were not re-run; to apply new ones:"
  note " DATABASE_URL=... pnpm --filter @adjacent/db migrate)"
fi

say "6. First deploy"
wr deploy --env "$ENV_NAME" || die "deploy failed"

say "7. Google sign-in"
note "In Google Cloud Console > Google Auth Platform > Clients > Create client:"
note "  Application type:        Web application"
note "  Authorized redirect URI: $BASE/callback"
note "Create it, then come back with the client ID and client secret."
EXISTING="$(wr secret list --env "$ENV_NAME" 2>/dev/null || true)"
has_secret() { printf '%s' "$EXISTING" | grep -q "\"$1\""; }

put_typed() { # put_typed NAME "<prompt>"
  if has_secret "$1"; then note "$1 is already set."; return; fi
  local value
  printf '  %s (will not be shown): ' "$2"
  read -rs value; printf '\n'
  [ -n "$value" ] || die "$1 was empty"
  printf '%s' "$value" | wr secret put "$1" --env "$ENV_NAME" >/dev/null || die "could not set $1"
  note "$1 set."
}
put_random() { # put_random NAME
  if has_secret "$1"; then note "$1 is already set."; return; fi
  node -e 'process.stdout.write(require("crypto").randomBytes(48).toString("base64"))' \
    | wr secret put "$1" --env "$ENV_NAME" >/dev/null || die "could not set $1"
  note "$1 generated and set."
}
put_typed GOOGLE_CLIENT_ID "Google client ID"
put_typed GOOGLE_CLIENT_SECRET "Google client secret"
put_random CONSENT_SECRET
put_random LINK_SECRET

say "8. Check"
sleep 5
if HEALTH="$(curl -fsS "$BASE/healthz" 2>&1)"; then
  note "$HEALTH"
else
  note "Could not reach $BASE/healthz yet: $HEALTH"
  note "A brand-new workers.dev address can take a minute. Try: curl $BASE/healthz"
fi

say "Done"
note "Connector address to add in Claude or ChatGPT:  $BASE/mcp"
note "wrangler.jsonc now holds your staging IDs. Commit it:"
note "  git add apps/connector/wrangler.jsonc && git commit -m 'Staging resource IDs' && git push"
note "Email is not set up (no RESEND_API_KEY): introductions work through the assistant only."
