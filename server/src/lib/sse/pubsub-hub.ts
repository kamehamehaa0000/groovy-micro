import type Redis from "ioredis";
import { redis } from "../../db/redis";

type ChannelListener = (message: string) => void;

/**
 * Shared process-wide Redis Pub/Sub dispatcher for SSE endpoints.
 *
 * Replaces per-connection `redis.duplicate()` calls so 100s of concurrent SSE
 * tabs share a single dedicated Redis subscriber connection per backend process.
 */
class SsePubSubHub {
  private subClient: Redis | null = null;
  private connectPromise: Promise<Redis> | null = null;
  private listeners = new Map<string, Set<ChannelListener>>();
  private pendingSubscribes = new Map<string, Promise<void>>();

  private async ensureClient(): Promise<Redis> {
    if (this.subClient) {
      return this.subClient;
    }
    if (this.connectPromise) {
      return this.connectPromise;
    }

    this.connectPromise = (async () => {
      const client = redis.duplicate();

      client.on("error", (err) => {
        console.warn("[SsePubSubHub] Redis subscriber error:", err.message);
      });

      client.on("message", (channel, message) => {
        const channelListeners = this.listeners.get(channel);
        if (!channelListeners || channelListeners.size === 0) return;

        for (const fn of Array.from(channelListeners)) {
          try {
            fn(message);
          } catch (err) {
            console.warn("[SsePubSubHub] Listener callback error:", err);
          }
        }
      });

      client.on("ready", () => {
        const activeChannels = Array.from(this.listeners.keys());
        if (activeChannels.length > 0) {
          client.subscribe(...activeChannels).catch((err) => {
            console.warn("[SsePubSubHub] Resubscribe on reconnect failed:", err);
          });
        }
      });

      this.subClient = client;
      try {
        await client.connect();
      } catch (err) {
        console.warn("[SsePubSubHub] Redis subscriber connect deferred:", err);
      }
      return client;
    })();

    try {
      return await this.connectPromise;
    } finally {
      this.connectPromise = null;
    }
  }

  /**
   * Registers an SSE listener for a Redis Pub/Sub channel and returns a cleanup function.
   */
  async subscribe(channel: string, listener: ChannelListener): Promise<() => void> {
    let channelListeners = this.listeners.get(channel);
    const isFirstListener = !channelListeners || channelListeners.size === 0;
    if (!channelListeners) {
      channelListeners = new Set();
      this.listeners.set(channel, channelListeners);
    }
    channelListeners.add(listener);

    if (isFirstListener) {
      const client = await this.ensureClient();
      // Re-check after awaiting connection in case listener closed immediately
      if (this.listeners.get(channel)?.size) {
        let pending = this.pendingSubscribes.get(channel);
        if (!pending) {
          pending = client
            .subscribe(channel)
            .then(() => undefined)
            .catch((err) => {
              console.error(`[SsePubSubHub] Failed to subscribe to ${channel}:`, err);
            })
            .finally(() => {
              this.pendingSubscribes.delete(channel);
            });
          this.pendingSubscribes.set(channel, pending);
        }
        await pending;
      }
    }

    let cleaned = false;
    return () => {
      if (cleaned) return;
      cleaned = true;

      const currentSet = this.listeners.get(channel);
      if (!currentSet) return;
      currentSet.delete(listener);

      if (currentSet.size === 0) {
        this.listeners.delete(channel);
        const client = this.subClient;
        if (client && !this.listeners.has(channel)) {
          client.unsubscribe(channel).catch(() => {});
        }
      }
    };
  }

  getActiveChannelCount(): number {
    return this.listeners.size;
  }

  hasSubscriberConnection(): boolean {
    return this.subClient !== null;
  }

  async close(): Promise<void> {
    const client = this.subClient;
    this.subClient = null;
    this.connectPromise = null;
    const channels = Array.from(this.listeners.keys());
    this.listeners.clear();
    this.pendingSubscribes.clear();

    if (!client) return;
    if (channels.length > 0) {
      await client.unsubscribe(...channels).catch(() => {});
    }
    await client.quit().catch(() => {});
  }
}

export const ssePubSubHub = new SsePubSubHub();

export async function closeSsePubSubHub(): Promise<void> {
  await ssePubSubHub.close();
}

/**
 * Resolves the strict CORS `Access-Control-Allow-Origin` value for raw SSE streams
 * instead of reflecting arbitrary request `Origin` headers with credentials.
 */
export function resolveSseCorsOrigin(requestOrigin?: string): string {
  const configured = (process.env.CLIENT_URL || "http://localhost:5173")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const fallback = configured[0] || "http://localhost:5173";

  if (requestOrigin && configured.includes(requestOrigin)) {
    return requestOrigin;
  }
  return fallback;
}
