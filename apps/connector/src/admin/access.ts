import { verifyRs256 } from "../auth/jwt";

export type AccessConfig = {
  /** For example "yourteam.cloudflareaccess.com". */
  teamDomain: string;
  /** The Access application's audience tag. */
  audience: string;
  /** Lower-cased addresses allowed to use the admin pages. */
  admins: string[];
};

export function accessConfig(env: {
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  ADMIN_EMAILS?: string;
}): AccessConfig | null {
  const admins = (env.ADMIN_EMAILS ?? "")
    .split(",")
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean);
  if (!env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD || admins.length === 0) return null;
  return { teamDomain: env.ACCESS_TEAM_DOMAIN, audience: env.ACCESS_AUD, admins };
}

/**
 * Cloudflare Access sits in front of /admin and adds a signed assertion to
 * every request it lets through. Verifying it here, and checking the email
 * against our own list, means a misconfigured or removed Access policy fails
 * closed instead of exposing the pages.
 */
export async function adminFromRequest(
  request: Request,
  config: AccessConfig,
  fetcher: typeof fetch,
  now: Date,
): Promise<string | null> {
  const assertion = request.headers.get("cf-access-jwt-assertion");
  if (!assertion) return null;
  const claims = await verifyRs256(fetcher, assertion, {
    jwksUrl: `https://${config.teamDomain}/cdn-cgi/access/certs`,
    now,
  });
  if (!claims) return null;
  if (claims.iss !== `https://${config.teamDomain}`) return null;
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!audiences.includes(config.audience)) return null;
  const email = typeof claims.email === "string" ? claims.email.toLowerCase() : "";
  return config.admins.includes(email) ? email : null;
}
