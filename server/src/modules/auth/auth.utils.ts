import { randomUUID } from "crypto";
import type { FastifyReply } from "fastify";

export const ACCESS_TOKEN_TTL_SEC = parseInt(
  process.env.ACCESS_TOKEN_TTL_SEC || "900",
  10
); // 15 minutes
export const REFRESH_TOKEN_TTL_SEC = parseInt(
  process.env.REFRESH_TOKEN_TTL_SEC || "604800",
  10
); // 7 days

export const REFRESH_COOKIE_NAME = "refresh_token";

const isProduction = process.env.NODE_ENV === "production";

function resolveRefreshCookieSameSite(): "lax" | "none" {
  const raw = process.env.COOKIE_SAME_SITE?.trim().toLowerCase();
  return raw === "none" ? "none" : "lax";
}

function resolveRefreshCookieDomain(): string | undefined {
  const raw = process.env.COOKIE_DOMAIN?.trim();
  return raw ? raw : undefined;
}

/**
 * Resolves the primary frontend origin when CLIENT_URL holds a comma-separated
 * CORS allowlist (email links, OAuth callback redirects).
 */
export function getPrimaryClientUrl(): string {
  const first = (process.env.CLIENT_URL || "http://localhost:5173")
    .split(",")[0]
    ?.trim()
    .replace(/\/+$/, "");
  return first || "http://localhost:5173";
}

/**
 * Returns standard secure cookie configuration for the refresh token.
 */
export function getRefreshCookieOptions() {
  const sameSite = resolveRefreshCookieSameSite();
  const domain = resolveRefreshCookieDomain();
  return {
    path: "/api/v1/auth",
    httpOnly: true,
    // Browsers reject SameSite=None cookies without Secure=true.
    secure: isProduction || sameSite === "none",
    sameSite,
    ...(domain ? { domain } : {}),
    maxAge: REFRESH_TOKEN_TTL_SEC,
  };
}

/**
 * Attaches the refresh token cookie to the response.
 */
export function setRefreshTokenCookie(
  reply: FastifyReply,
  refreshToken: string
): void {
  reply.setCookie(
    REFRESH_COOKIE_NAME,
    refreshToken,
    getRefreshCookieOptions()
  );
}

/**
 * Clears the refresh token cookie upon logout.
 */
export function clearRefreshTokenCookie(reply: FastifyReply): void {
  const sameSite = resolveRefreshCookieSameSite();
  const domain = resolveRefreshCookieDomain();
  reply.clearCookie(REFRESH_COOKIE_NAME, {
    path: "/api/v1/auth",
    httpOnly: true,
    secure: isProduction || sameSite === "none",
    sameSite,
    ...(domain ? { domain } : {}),
  });
}

/**
 * Generates cryptographic UUIDs for token families and unique JTIs.
 */
export function generateTokenIdentifiers(): { familyId: string; jti: string } {
  return {
    familyId: randomUUID(),
    jti: randomUUID(),
  };
}

export interface GoogleUserInfo {
  sub: string;
  email: string;
  emailVerified: boolean;
  name: string;
  picture?: string;
}

/**
 * Verifies a Google ID token using Google's tokeninfo endpoint.
 * Highly portable, standard Fetch API compatible with both Node.js and Bun.
 */
export async function verifyGoogleIdToken(
  idToken: string
): Promise<GoogleUserInfo | null> {
  try {
    let cleanToken = idToken.trim();

    // If idToken is a JSON string (e.g. from browser FedCM containing { id_token: "..." }), extract the actual JWT
    if (cleanToken.startsWith("{")) {
      try {
        const parsed = JSON.parse(cleanToken);
        if (parsed.id_token && typeof parsed.id_token === "string") {
          cleanToken = parsed.id_token.trim();
        } else if (parsed.token && typeof parsed.token === "string") {
          cleanToken = parsed.token.trim();
        }
      } catch {
        // Fall back to cleanToken as-is
      }
    }

    const res = await fetch(
      `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(
        cleanToken
      )}`,
      { signal: AbortSignal.timeout(5000) }
    );

    if (!res.ok) {
      return null;
    }

    const payload = (await res.json()) as Record<string, any>;

    const clientId = process.env.GOOGLE_CLIENT_ID;
    const allowDevBypass = !isProduction && clientId === "dev_google_client_id";
    if (!allowDevBypass && (!clientId || payload.aud !== clientId)) {
      return null;
    }

    const isEmailVerified =
      payload.email_verified === "true" || payload.email_verified === true;
    if (!isEmailVerified || !payload.email || !payload.sub) {
      return null;
    }

    return {
      sub: payload.sub,
      email: payload.email,
      emailVerified: isEmailVerified,
      name: payload.name || payload.email.split("@")[0],
      picture: payload.picture,
    };
  } catch {
    return null;
  }
}

/**
 * Exchanges Google OAuth authorization code for tokens.
 */
export async function exchangeGoogleCodeForTokens(
  code: string
): Promise<{ idToken: string; accessToken: string } | null> {
  try {
    const params = new URLSearchParams({
      code,
      client_id: process.env.GOOGLE_CLIENT_ID || "",
      client_secret: process.env.GOOGLE_CLIENT_SECRET || "",
      redirect_uri:
        process.env.GOOGLE_REDIRECT_URI ||
        "http://localhost:4000/api/v1/auth/google/callback",
      grant_type: "authorization_code",
    });

    const res = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: params.toString(),
      signal: AbortSignal.timeout(5000),
    });

    if (!res.ok) {
      return null;
    }

    const data = (await res.json()) as Record<string, any>;
    return {
      idToken: data.id_token,
      accessToken: data.access_token,
    };
  } catch {
    return null;
  }
}
