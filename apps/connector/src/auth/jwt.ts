/**
 * RS256 JWT verification against a published key set (JWKS). Used for
 * Google's ID tokens and for Cloudflare Access assertions on the admin pages.
 * The algorithm is pinned: the token never gets to choose it.
 */

type Jwk = JsonWebKey & { kid?: string };
type KeyCache = { keys: Map<string, CryptoKey>; fetchedAt: number };

// Per-isolate cache of signing keys, by key-set URL. Providers rotate keys
// every few days to weeks.
const caches = new Map<string, KeyCache>();
const KEY_CACHE_MS = 60 * 60 * 1000;
const KEY_REFETCH_MIN_MS = 30 * 1000;

export function fromBase64Url(value: string): Uint8Array<ArrayBuffer> {
  const padded = value
    .replaceAll("-", "+")
    .replaceAll("_", "/")
    .padEnd(Math.ceil(value.length / 4) * 4, "=");
  return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
}

async function signingKey(
  fetcher: typeof fetch,
  jwksUrl: string,
  kid: string,
  now: number,
): Promise<CryptoKey | undefined> {
  const cache = caches.get(jwksUrl);
  const fresh = cache && now - cache.fetchedAt < KEY_CACHE_MS;
  const cached = cache?.keys.get(kid);
  if (fresh && cached) return cached;
  // An unknown key ID triggers a refetch, but not more than once per 30
  // seconds, so forged tokens cannot make us hammer the provider.
  if (cache && !cached && now - cache.fetchedAt < KEY_REFETCH_MIN_MS) return undefined;

  const response = await fetcher(jwksUrl);
  if (!response.ok) return cached;
  const { keys } = (await response.json()) as { keys: Jwk[] };
  const imported = new Map<string, CryptoKey>();
  for (const jwk of keys) {
    if (!jwk.kid || jwk.kty !== "RSA") continue;
    imported.set(
      jwk.kid,
      await crypto.subtle.importKey(
        "jwk",
        jwk,
        { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
        false,
        ["verify"],
      ),
    );
  }
  caches.set(jwksUrl, { keys: imported, fetchedAt: now });
  return imported.get(kid);
}

/** Test hook: forget cached signing keys. */
export function resetJwksCache(): void {
  caches.clear();
}

/**
 * Returns the claims if the token is a well-formed RS256 JWT signed by a key
 * in the set and inside its validity window, otherwise null. Issuer, audience
 * and anything else are the caller's to check.
 */
export async function verifyRs256(
  fetcher: typeof fetch,
  token: string,
  options: { jwksUrl: string; now: Date },
): Promise<Record<string, unknown> | null> {
  const [headerPart, payloadPart, signaturePart, ...rest] = token.split(".");
  if (!headerPart || !payloadPart || !signaturePart || rest.length > 0) return null;

  let header: { alg?: string; kid?: string };
  let claims: Record<string, unknown>;
  let signature: Uint8Array<ArrayBuffer>;
  try {
    header = JSON.parse(new TextDecoder().decode(fromBase64Url(headerPart)));
    claims = JSON.parse(new TextDecoder().decode(fromBase64Url(payloadPart)));
    signature = fromBase64Url(signaturePart);
  } catch {
    return null;
  }
  if (header.alg !== "RS256" || typeof header.kid !== "string") return null;

  const nowMs = options.now.getTime();
  const key = await signingKey(fetcher, options.jwksUrl, header.kid, nowMs);
  if (!key) return null;
  const signed = new TextEncoder().encode(`${headerPart}.${payloadPart}`);
  if (!(await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, signature, signed))) return null;

  const nowSeconds = nowMs / 1000;
  const skew = 60;
  if (typeof claims.exp !== "number" || claims.exp < nowSeconds - skew) return null;
  if (typeof claims.iat === "number" && claims.iat > nowSeconds + skew) return null;
  if (typeof claims.nbf === "number" && claims.nbf > nowSeconds + skew) return null;
  return claims;
}
