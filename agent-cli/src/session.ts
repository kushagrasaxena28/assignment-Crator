// Owns the CLI process's single JWT: fetches it, caches it, and refreshes it transparently.
// This is what lets a long-running interactive session survive past the token's ~20 minute
// expiry (docs/04-auth-and-middleware.md) without the conversation breaking — callers just ask
// for "a valid token" and get either the cached one or a freshly-fetched one, never an expired
// one.

const BACKEND_URL = process.env.BACKEND_URL ?? "http://localhost:8000";
const AGENT_ID = process.env.AGENT_ID;

// Refresh this long before actual expiry, so a curl call started right before the deadline
// never gets handed a token that expires mid-flight.
const REFRESH_MARGIN_MS = 60_000;

export interface CachedToken {
  token: string;
  expiresAt: number; // epoch ms
}

let cached: CachedToken | null = null;
let inFlight: Promise<CachedToken> | null = null;

async function fetchNewToken(): Promise<CachedToken> {
  if (!AGENT_ID) {
    throw new Error("AGENT_ID env var is not set — cannot establish a session.");
  }
  const res = await fetch(`${BACKEND_URL}/api/auth/token/`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ agent_id: AGENT_ID }),
  });
  const body: any = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`Token request failed: ${res.status} ${JSON.stringify(body)}`);
  }
  return { token: body.token, expiresAt: new Date(body.expires_at).getTime() };
}

/**
 * Returns a currently-valid token: the cached one if it's still comfortably unexpired, or a
 * freshly-fetched one otherwise. Pass `forceRefresh: true` after receiving a 401 from the
 * backend (the previous token was rejected for some reason even though our clock thought it
 * was still valid). Concurrent callers share a single in-flight fetch rather than each firing
 * their own request against the backend.
 */
export async function getValidToken(opts: { forceRefresh?: boolean } = {}): Promise<CachedToken> {
  const isStale = !cached || Date.now() > cached.expiresAt - REFRESH_MARGIN_MS;
  if (!opts.forceRefresh && !isStale) {
    return cached!;
  }
  if (!inFlight) {
    inFlight = fetchNewToken().finally(() => {
      inFlight = null;
    });
  }
  cached = await inFlight;
  return cached;
}

export function getBackendUrl() {
  return BACKEND_URL;
}
