import { useAuthStore } from "../stores/auth.store";

const API_BASE_URL = (import.meta.env.VITE_API_URL || "")
  .trim()
  .replace(/\/+$/, "");

/**
 * Resolves an API path against `VITE_API_URL` (e.g. `https://api.yourdomain.com`)
 * when deployed on Vercel separately from the VPS, or returns the relative path
 * unchanged when running behind the local Vite dev proxy.
 */
export function resolveApiUrl(path: string): string {
  if (!path) return API_BASE_URL;
  if (/^https?:\/\//i.test(path) || !API_BASE_URL) {
    return path;
  }
  const normalized = path.startsWith("/") ? path : `/${path}`;
  return `${API_BASE_URL}${normalized}`;
}

let isRefreshing = false;
let failedQueue: Array<{
  resolve: (value: any) => void;
  reject: (reason: any) => void;
}> = [];

/**
 * The error every failed request throws.
 *
 * The server puts the useful parts of a failure in the body — the status
 * code, the privacy level that blocked a library — and the fetch wrapper used
 * to throw them away. A page could not tell a 403 from a 404, so a private
 * library rendered as an empty one.
 */
export class ApiError extends Error {
  /** The HTTP status, taken from the body when the server sends one. */
  readonly statusCode: number;
  /** The response body, minus the message. */
  readonly details: Record<string, unknown>;
  /** The body's own fields stay addressable: `err.libraryPrivacy`. */
  readonly [key: string]: unknown;

  constructor(
    message: string,
    statusCode: number,
    details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'ApiError';
    this.statusCode = statusCode;
    this.details = details;
    for (const [key, value] of Object.entries(details)) {
      if (key === 'statusCode' || key === 'message') continue;
      ;(this as unknown as Record<string, unknown>)[key] = value
    }
  }
}

const processQueue = (error: any, token: string | null = null) => {
  failedQueue.forEach((prom) => {
    if (error) {
      prom.reject(error);
    } else {
      prom.resolve(token);
    }
  });
  failedQueue = [];
};

/**
 * Universal Fetch wrapper with automatic credentials and silent 401 refresh retry.
 */
export async function apiFetch<T = any>(
  endpoint: string,
  options: RequestInit = {}
): Promise<T> {
  return apiFetchInternal<T>(endpoint, options, false);
}

async function apiFetchInternal<T = any>(
  endpoint: string,
  options: RequestInit = {},
  hasRetried = false
): Promise<T> {
  const headers = new Headers(options.headers || {});

  // If initial auth verification is in flight, await it first before sending request
  // so that endpoints (especially optionalAuth ones) receive the user's token!
  if (
    useAuthStore.getState().isLoading &&
    !endpoint.includes("/auth/login") &&
    !endpoint.includes("/auth/register") &&
    !endpoint.includes("/auth/refresh") &&
    !endpoint.includes("/auth/verify-email") &&
    !endpoint.includes("/auth/reset-password")
  ) {
    try {
      await useAuthStore.getState().checkAuth();
    } catch {
      // Ignore; checkAuth handles setting state to unauthenticated
    }
  }

  // Attach access token from Zustand store if available
  const token = useAuthStore.getState().accessToken;
  if (token && !headers.has("Authorization")) {
    headers.set("Authorization", `Bearer ${token}`);
  }

  if (
    options.body !== undefined &&
    !headers.has("Content-Type") &&
    !(options.body instanceof FormData)
  ) {
    headers.set("Content-Type", "application/json");
  }

  const config: RequestInit = {
    ...options,
    headers,
    credentials: "include", // Essential for httpOnly refresh_token cookie
  };

  const response = await fetch(resolveApiUrl(endpoint), config);

  // If 401 Unauthorized and not already retried / refreshing / logging in
  if (
    response.status === 401 &&
    !hasRetried &&
    !endpoint.includes("/auth/login") &&
    !endpoint.includes("/auth/register") &&
    !endpoint.includes("/auth/refresh")
  ) {
    if (isRefreshing) {
      // Queue requests while refresh is in flight
      return new Promise<T>((resolve, reject) => {
        failedQueue.push({
          resolve: (newToken) => {
            headers.set("Authorization", `Bearer ${newToken}`);
            resolve(apiFetchInternal<T>(endpoint, { ...options, headers }, true));
          },
          reject,
        });
      });
    }

    isRefreshing = true;

    try {
      const refreshRes = await fetch(resolveApiUrl("/api/v1/auth/refresh"), {
        method: "POST",
        credentials: "include",
      });

      if (refreshRes.ok) {
        const data = await refreshRes.json();
        const newAccessToken = data.accessToken;
        useAuthStore.getState().setAccessToken(newAccessToken);

        processQueue(null, newAccessToken);

        // Retry original request at most once with the fresh token
        headers.set("Authorization", `Bearer ${newAccessToken}`);
        return await apiFetchInternal<T>(endpoint, { ...options, headers }, true);
      } else {
        // Refresh failed -> session expired or revoked
        if (useAuthStore.getState().isAuthenticated) {
          useAuthStore.getState().clearAuth();
        }
        processQueue(new Error("Session expired"), null);
        throw new Error("Session expired. Please log in again.");
      }
    } catch (refreshErr) {
      if (useAuthStore.getState().isAuthenticated) {
        useAuthStore.getState().clearAuth();
      }
      processQueue(refreshErr, null);
      throw refreshErr;
    } finally {
      isRefreshing = false;
    }
  }

  const contentType = response.headers.get("content-type");
  const isJson = contentType && contentType.includes("application/json");
  const data = isJson ? await response.json() : await response.text();

  if (!response.ok) {
    let message = response.statusText;
    const details: Record<string, unknown> = {};

    if (typeof data === "object" && data !== null) {
      for (const [key, value] of Object.entries(data)) {
        details[key] = value;
      }
      if (typeof data.message === 'string') {
        message = data.message;
        if (data.errors && typeof data.errors === 'object') {
          const detailed = Object.values(data.errors)
            .flat()
            .filter(Boolean)
            .join('; ');
          if (detailed && !message.includes(detailed)) {
            message = `${message} (${detailed})`;
          }
        }
      }
    }

    const statusCode =
      typeof details.statusCode === 'number'
        ? details.statusCode
        : response.status;

    throw new ApiError(
      message || `Request failed with status ${response.status}`,
      statusCode,
      details,
    );
  }

  return data as T;
}

export const api = {
  get: <T = any>(url: string, options?: RequestInit) =>
    apiFetch<T>(url, { ...options, method: "GET" }),
  post: <T = any>(url: string, body?: any, options?: RequestInit) =>
    apiFetch<T>(url, {
      ...options,
      method: "POST",
      body:
        body !== undefined
          ? body instanceof FormData
            ? body
            : JSON.stringify(body)
          : undefined,
    }),
  patch: <T = any>(url: string, body?: any, options?: RequestInit) =>
    apiFetch<T>(url, {
      ...options,
      method: "PATCH",
      body:
        body !== undefined
          ? body instanceof FormData
            ? body
            : JSON.stringify(body)
          : undefined,
    }),
  delete: <T = any>(url: string, body?: any, options?: RequestInit) =>
    apiFetch<T>(url, {
      ...options,
      method: "DELETE",
      body:
        body !== undefined
          ? body instanceof FormData
            ? body
            : JSON.stringify(body)
          : undefined,
    }),
};
