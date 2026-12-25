// Secrets and runtime-provided bindings that `wrangler types` cannot see in
// wrangler.jsonc. Set the secrets with `wrangler secret put` (see SETUP.md).
interface SecretsAndInjected {
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  /** 32+ random characters. Signs the "consent remembered" cookie. */
  CONSENT_SECRET: string;
  /** Optional overrides for the matching floors (see MatchingConfig). Plain vars, not secrets. */
  MATCH_CANDIDATE_FLOOR?: string;
  MATCH_STRONG_FLOOR?: string;
  /** Signs links in emails. 32+ random characters. Without it no email can be rendered. */
  LINK_SECRET?: string;
  /** Email delivery. Without it email jobs fail and dead-letter. */
  RESEND_API_KEY?: string;
  /** Admin pages. All three must be set, or /admin does not exist. See SETUP.md. */
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  ADMIN_EMAILS?: string;
  /** Injected by OAuthProvider into the default handler's env. */
  OAUTH_PROVIDER: import("@cloudflare/workers-oauth-provider").OAuthHelpers;
}

// The generated types declare both a global Env and Cloudflare.Env; extend both.
interface Env extends SecretsAndInjected {}
declare namespace Cloudflare {
  interface Env extends SecretsAndInjected {}
}
