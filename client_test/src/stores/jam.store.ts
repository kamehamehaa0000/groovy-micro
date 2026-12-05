import { create } from "zustand";
import { useAuthStore } from "./auth.store";
import { usePlayerStore } from "./player.store";
import type {
  JamMember,
  JamRoomMeta,
  JamSyncStatus,
  JamTrack,
  RoomPrivacy,
  ServerMessage,
} from "../types/jam";
import type { PlayerTrack } from "../types/player";

function getWsUrl(): string {
  if (import.meta.env.VITE_JAM_WS_URL) {
    return import.meta.env.VITE_JAM_WS_URL;
  }
  const isSecure = window.location.protocol === "https:";
  const protocol = isSecure ? "wss:" : "ws:";
  if (import.meta.env.PROD) {
    const apiUrl = (import.meta.env.VITE_API_URL || "").trim().replace(/\/+$/, "");
    if (apiUrl) {
      const wsOrigin = apiUrl.replace(/^https:\/\//i, "wss://").replace(/^http:\/\//i, "ws://");
      return `${wsOrigin}/jam/ws`;
    }
    return `${protocol}//${window.location.host}/jam/ws`;
  }
  const host = window.location.hostname || "localhost";
  return `${protocol}//${host}:4001/jam/ws`;
}

function isTokenExpiredOrExpiring(token: string | null): boolean {
  if (!token) return true;
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return true;
    const base64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), "=");
    const payload = JSON.parse(atob(padded)) as { exp?: number };
    if (typeof payload.exp !== "number") return false;
    return payload.exp * 1000 <= Date.now() + 10_000;
  } catch {
    return true;
  }
}

interface JamStoreState {
  ws: WebSocket | null;
  isConnected: boolean;
  activeRoom: JamRoomMeta | null;
  isHost: boolean;
  members: JamMember[];
  jamQueue: JamTrack[];
  syncStatus: JamSyncStatus;
  clockOffsetMs: number;
  rttMs: number;
  errorMessage: string | null;
  isModalOpen: boolean;
  needsGesture: boolean;

  // Actions
  openModal: () => void;
  closeModal: () => void;
  connect: () => Promise<WebSocket>;
  disconnect: () => void;
  syncClock: () => Promise<void>;
  reconnectActiveRoom: () => Promise<void>;

  createRoom: (privacy?: RoomPrivacy, allowGuestQueue?: boolean) => Promise<string>;
  joinRoom: (roomCode: string) => Promise<void>;
  leaveRoom: () => void;

  // Host Playback Broadcasts
  broadcastPlay: (positionMs: number) => void;
  broadcastPause: (positionMs: number) => void;
  broadcastSeek: (positionMs: number) => void;
  broadcastTrackChange: (track: JamTrack, positionMs?: number) => void;
  transferHost: (newHostUserId: string) => void;

  // Queue Operations
  addToJamQueue: (track: JamTrack) => void;
  removeFromJamQueue: (index: number) => void;
  reorderJamQueue: (fromIndex: number, toIndex: number) => void;

  // Internal setters
  setSyncStatus: (status: JamSyncStatus) => void;
  setNeedsGesture: (needsGesture: boolean) => void;
  _handleServerMessage: (msg: ServerMessage) => void;
}

let syncInterval: ReturnType<typeof setInterval> | null = null;
let connectingPromise: Promise<WebSocket> | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectAttempts = 0;
let intentionalDisconnect = false;
const MAX_RECONNECT_ATTEMPTS = 5;

export const useJamStore = create<JamStoreState>((set, get) => ({
  ws: null,
  isConnected: false,
  activeRoom: null,
  isHost: false,
  members: [],
  jamQueue: [],
  syncStatus: "disconnected",
  clockOffsetMs: 0,
  rttMs: 0,
  errorMessage: null,
  isModalOpen: false,
  needsGesture: false,

  openModal: () => set({ isModalOpen: true }),
  closeModal: () => set({ isModalOpen: false, errorMessage: null }),

  setSyncStatus: (syncStatus) => set({ syncStatus }),
  setNeedsGesture: (needsGesture) => set({ needsGesture }),

  connect: async () => {
    intentionalDisconnect = false;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }

    const existingWs = get().ws;
    if (existingWs && existingWs.readyState === WebSocket.OPEN) {
      return existingWs;
    }
    if (connectingPromise) {
      return connectingPromise;
    }

    if (isTokenExpiredOrExpiring(useAuthStore.getState().accessToken)) {
      await useAuthStore.getState().checkAuth().catch(() => {});
    }

    const token = useAuthStore.getState().accessToken;
    const user = useAuthStore.getState().user;

    if (!token) {
      throw new Error("Please sign in to connect to Live Jam.");
    }

    const baseWsUrl = getWsUrl();

    connectingPromise = new Promise<WebSocket>((resolve, reject) => {
      let settled = false;
      let authTimeout: ReturnType<typeof setTimeout> | null = null;
      const ws = new WebSocket(baseWsUrl);

      const failConnect = (err: Error) => {
        if (!settled) {
          settled = true;
          clearTimeout(connTimeout);
          if (authTimeout) clearTimeout(authTimeout);
          connectingPromise = null;
          reject(err);
        }
      };

      const connTimeout = setTimeout(() => {
        try {
          ws.close();
        } catch {}
        failConnect(new Error("Live Jam connection timed out."));
      }, 8000);

      ws.onopen = () => {
        set({ ws, isConnected: true, errorMessage: null });

        authTimeout = setTimeout(() => {
          try {
            ws.close();
          } catch {}
          failConnect(new Error("Live Jam authentication timed out."));
        }, 4000);

        const authHandler = (event: MessageEvent) => {
          try {
            const data = JSON.parse(event.data.toString());
            if (data.type === "AUTH_SUCCESS" || data.type === "ROOM_STATE") {
              if (authTimeout) clearTimeout(authTimeout);
              ws.removeEventListener("message", authHandler);
              reconnectAttempts = 0;

              get().syncClock();
              if (syncInterval) clearInterval(syncInterval);
              syncInterval = setInterval(() => {
                if (get().isConnected) get().syncClock();
              }, 45000);

              if (!settled) {
                settled = true;
                clearTimeout(connTimeout);
                connectingPromise = null;
                resolve(ws);
              }
            } else if (data.type === "ERROR" && data.code === "UNAUTHORIZED") {
              ws.removeEventListener("message", authHandler);
              failConnect(new Error(data.message || "Unauthorized session"));
            }
          } catch {
            // ignore
          }
        };

        ws.addEventListener("message", authHandler);
        ws.send(
          JSON.stringify({
            type: "AUTH_HANDSHAKE",
            token,
            displayName: user?.displayName,
            avatarUrl: user?.avatarUrl ?? null,
          })
        );
      };

      ws.onerror = () => {
        set({ isConnected: false, syncStatus: "disconnected" });
        failConnect(new Error("Failed to connect to Live Jam server."));
      };

      ws.onclose = (event) => {
        set({
          ws: null,
          isConnected: false,
          syncStatus: "disconnected",
        });
        if (syncInterval) {
          clearInterval(syncInterval);
          syncInterval = null;
        }
        if (!settled) {
          failConnect(new Error(event.reason || "Live Jam connection closed."));
          return;
        }

        const roomCode = get().activeRoom?.roomCode;
        if (
          !intentionalDisconnect &&
          roomCode &&
          reconnectAttempts < MAX_RECONNECT_ATTEMPTS &&
          !reconnectTimer
        ) {
          const delayMs = Math.min(15_000, 1000 * 2 ** reconnectAttempts);
          reconnectAttempts += 1;
          set({ syncStatus: "syncing" });
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            if (intentionalDisconnect) return;
            const latestRoom = get().activeRoom?.roomCode;
            if (!latestRoom) return;
            void get()
              .joinRoom(latestRoom)
              .catch(() => {});
          }, delayMs);
        }
      };

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data.toString()) as ServerMessage;
          get()._handleServerMessage(msg);
        } catch (err) {
          console.error("[JamWS] Failed to parse message:", err);
        }
      };
    });

    return connectingPromise;
  },

  disconnect: () => {
    intentionalDisconnect = true;
    reconnectAttempts = 0;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    const ws = get().ws;
    if (ws) ws.close();
    if (syncInterval) {
      clearInterval(syncInterval);
      syncInterval = null;
    }
    set({
      ws: null,
      isConnected: false,
      activeRoom: null,
      isHost: false,
      members: [],
      jamQueue: [],
      syncStatus: "disconnected",
    });
  },

  syncClock: async () => {
    const ws = get().ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;

    // Send 3 fast pings and average offset
    const offsets: number[] = [];
    const rtts: number[] = [];

    const sendPing = () =>
      new Promise<void>((resolve) => {
        if (ws.readyState !== WebSocket.OPEN) {
          resolve();
          return;
        }
        const t1 = Date.now();
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(pingTimeout);
          ws.removeEventListener("message", handler);
          resolve();
        };

        const pingTimeout = setTimeout(finish, 3000);

        const handler = (event: MessageEvent) => {
          try {
            const data = JSON.parse(event.data.toString());
            if (data.type === "SYNC_PONG" && data.clientSendTime === t1) {
              const t4 = Date.now();
              const t2 = data.serverRecvTime;
              const t3 = data.serverSendTime;

              const rtt = t4 - t1 - (t3 - t2);
              const offset = (t2 - t1 + (t3 - t4)) / 2;

              rtts.push(rtt);
              offsets.push(offset);
              finish();
            }
          } catch {
            finish();
          }
        };

        ws.addEventListener("message", handler);
        try {
          ws.send(JSON.stringify({ type: "SYNC_PING", clientSendTime: t1 }));
        } catch {
          finish();
        }
      });

    await sendPing();
    await new Promise((r) => setTimeout(r, 50));
    await sendPing();
    await new Promise((r) => setTimeout(r, 50));
    await sendPing();

    if (offsets.length > 0) {
      const avgOffset = offsets.reduce((a, b) => a + b, 0) / offsets.length;
      const avgRtt = rtts.reduce((a, b) => a + b, 0) / rtts.length;
      set({ clockOffsetMs: avgOffset, rttMs: avgRtt, syncStatus: "synced" });
    }
  },

  reconnectActiveRoom: async () => {
    try {
      const savedCode = localStorage.getItem("groovy:jam:active_room_code");
      if (!savedCode) return;

      const current = get().activeRoom;
      if (current && current.roomCode.toUpperCase() === savedCode.toUpperCase()) {
        return;
      }

      await get().joinRoom(savedCode);
    } catch (err) {
      console.warn("[JamStore] Failed to reconnect active room, clearing saved session:", err);
      try {
        localStorage.removeItem("groovy:jam:active_room_code");
      } catch {}
    }
  },

  createRoom: async (privacy = "FRIENDS_ONLY", allowGuestQueue = true) => {
    const ws = await get().connect();
    const currentTrack = usePlayerStore.getState().currentTrack;
    const currentTime = usePlayerStore.getState().currentTime;

    let initialTrack: JamTrack | undefined;
    if (currentTrack) {
      initialTrack = {
        id: currentTrack.id,
        title: currentTrack.title,
        duration: currentTrack.durationSeconds || 0,
        artworkUrl: currentTrack.coverImageUrl,
        artistId: currentTrack.artistId,
        artistName: currentTrack.artistName,
        artistSlug: currentTrack.artistSlug,
        albumId: currentTrack.albumId,
        albumTitle: currentTrack.albumTitle,
        albumSlug: currentTrack.albumSlug,
        audioUrl: currentTrack.audioUrl,
        hlsManifestUrl: currentTrack.hlsManifestUrl,
        rawAudioKey: currentTrack.rawAudioKey,
      };
    }

    return new Promise<string>((resolve, reject) => {
      let settled = false;
      const timeoutTimer = setTimeout(() => {
        if (!settled) {
          settled = true;
          ws.removeEventListener("message", handler);
          reject(new Error("Live Jam creation timed out. Please try again."));
        }
      }, 8000);

      const handler = (event: MessageEvent) => {
        try {
          const msg = JSON.parse(event.data.toString());
          if (msg.type === "ROOM_STATE") {
            if (!settled) {
              settled = true;
              clearTimeout(timeoutTimer);
              ws.removeEventListener("message", handler);
              try {
                localStorage.setItem("groovy:jam:active_room_code", msg.room.roomCode);
              } catch {}
              resolve(msg.room.roomCode);
            }
          } else if (msg.type === "ERROR") {
            if (!settled) {
              settled = true;
              clearTimeout(timeoutTimer);
              ws.removeEventListener("message", handler);
              reject(new Error(msg.message || "Failed to create room"));
            }
          }
        } catch {
          // ignore
        }
      };

      ws.addEventListener("message", handler);
      try {
        ws.send(
          JSON.stringify({
            type: "ROOM_CREATE",
            privacy,
            allowGuestQueue,
            initialTrack,
            initialPositionMs: Math.floor(currentTime * 1000),
          })
        );
      } catch (err) {
        clearTimeout(timeoutTimer);
        ws.removeEventListener("message", handler);
        reject(err);
      }
    });
  },

  joinRoom: async (roomCode: string) => {
    const code = roomCode.toUpperCase().trim();
    const { activeRoom, ws: currentWs } = get();

    if (activeRoom && activeRoom.roomCode.toUpperCase() === code && currentWs?.readyState === WebSocket.OPEN) {
      return;
    }

    const ws = await get().connect();

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const timeoutTimer = setTimeout(() => {
        if (!settled) {
          settled = true;
          ws.removeEventListener("message", handler);
          reject(new Error("Joining Live Jam timed out."));
        }
      }, 8000);

      const handler = (event: MessageEvent) => {
        try {
          const msg = JSON.parse(event.data.toString());
          if (msg.type === "ROOM_STATE") {
            if (!settled) {
              settled = true;
              clearTimeout(timeoutTimer);
              ws.removeEventListener("message", handler);
              try {
                localStorage.setItem("groovy:jam:active_room_code", code);
              } catch {}
              resolve();
            }
          } else if (msg.type === "ERROR") {
            if (!settled) {
              settled = true;
              clearTimeout(timeoutTimer);
              ws.removeEventListener("message", handler);
              try {
                localStorage.removeItem("groovy:jam:active_room_code");
              } catch {}
              reject(new Error(msg.message || "Failed to join room"));
            }
          }
        } catch {
          // ignore
        }
      };

      ws.addEventListener("message", handler);
      try {
        ws.send(JSON.stringify({ type: "ROOM_JOIN", roomCode: code }));
      } catch (err) {
        clearTimeout(timeoutTimer);
        ws.removeEventListener("message", handler);
        reject(err);
      }
    });
  },

  leaveRoom: () => {
    reconnectAttempts = 0;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    const ws = get().ws;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "ROOM_LEAVE" }));
    }
    try {
      localStorage.removeItem("groovy:jam:active_room_code");
    } catch {}
    set({
      activeRoom: null,
      isHost: false,
      members: [],
      jamQueue: [],
      syncStatus: "disconnected",
      needsGesture: false,
    });
  },

  broadcastPlay: (positionMs: number) => {
    const { ws, isHost, activeRoom } = get();
    if (!ws || ws.readyState !== WebSocket.OPEN || !isHost || !activeRoom) return;
    ws.send(JSON.stringify({ type: "HOST_PLAY", positionMs }));
  },

  broadcastPause: (positionMs: number) => {
    const { ws, isHost, activeRoom } = get();
    if (!ws || ws.readyState !== WebSocket.OPEN || !isHost || !activeRoom) return;
    ws.send(JSON.stringify({ type: "HOST_PAUSE", positionMs }));
  },

  broadcastSeek: (positionMs: number) => {
    const { ws, isHost, activeRoom } = get();
    if (!ws || ws.readyState !== WebSocket.OPEN || !isHost || !activeRoom) return;
    ws.send(JSON.stringify({ type: "HOST_SEEK", positionMs }));
  },

  broadcastTrackChange: (track: JamTrack, positionMs = 0) => {
    const { ws, isHost, activeRoom } = get();
    if (!ws || ws.readyState !== WebSocket.OPEN || !isHost || !activeRoom) return;
    ws.send(JSON.stringify({ type: "HOST_CHANGE_TRACK", track, positionMs }));
  },

  transferHost: (newHostUserId: string) => {
    const { ws, isHost, activeRoom } = get();
    if (!ws || ws.readyState !== WebSocket.OPEN || !isHost || !activeRoom) return;
    ws.send(JSON.stringify({ type: "HOST_TRANSFER", newHostUserId }));
  },

  addToJamQueue: (track: JamTrack) => {
    const { ws, activeRoom } = get();
    if (!ws || ws.readyState !== WebSocket.OPEN || !activeRoom) return;
    ws.send(JSON.stringify({ type: "QUEUE_ADD", track }));
  },

  removeFromJamQueue: (index: number) => {
    const { ws, activeRoom } = get();
    if (!ws || ws.readyState !== WebSocket.OPEN || !activeRoom) return;
    ws.send(JSON.stringify({ type: "QUEUE_REMOVE", index }));
  },

  reorderJamQueue: (fromIndex: number, toIndex: number) => {
    const { ws, activeRoom, isHost } = get();
    if (!ws || ws.readyState !== WebSocket.OPEN || !activeRoom || !isHost) return;
    ws.send(JSON.stringify({ type: "QUEUE_REORDER", fromIndex, toIndex }));
  },

  _handleServerMessage: (msg: ServerMessage) => {
    const currentUser = useAuthStore.getState().user;

    switch (msg.type) {
      case "ROOM_STATE": {
        const isHost = msg.room.hostId === currentUser?.id;
        set({
          activeRoom: msg.room,
          members: msg.members,
          jamQueue: msg.queue,
          isHost,
          syncStatus: "synced",
        });

        // Persist active room code for seamless reload recovery
        try {
          localStorage.setItem("groovy:jam:active_room_code", msg.room.roomCode);
        } catch {}

        // Both Host and Listener authoritatively adopt the room's track and position
        if (msg.room.currentTrack) {
          const track = msg.room.currentTrack;
          const playerTrack: PlayerTrack = {
            id: track.id,
            title: track.title,
            artistId: track.artistId || "",
            artistName: track.artistName || "Unknown Artist",
            artistSlug: track.artistSlug,
            albumId: track.albumId,
            albumTitle: track.albumTitle,
            albumSlug: track.albumSlug,
            durationSeconds: track.duration,
            coverImageUrl: track.artworkUrl ?? undefined,
            audioUrl: track.audioUrl,
            hlsManifestUrl: track.hlsManifestUrl,
            rawAudioKey: track.rawAudioKey,
          };

          const clockOffset = get().clockOffsetMs;
          const nowServer = Date.now() + clockOffset;
          const isPlaying = msg.room.playbackState === "PLAYING";
          const targetSeconds = isPlaying
            ? Math.max(0, (msg.room.anchorPositionMs + (nowServer - msg.room.anchorServerTime)) / 1000)
            : Math.max(0, msg.room.anchorPositionMs / 1000);

          // Authoritatively synchronize player store without triggering outbound broadcast
          usePlayerStore.getState().syncJamPlayback(
            playerTrack,
            targetSeconds,
            isPlaying ? "playing" : "paused"
          );
        }
        break;
      }

      case "MEMBER_JOINED": {
        set((state) => {
          const exists = state.members.some((m) => m.userId === msg.member.userId);
          if (exists) return state;
          return { members: [...state.members, msg.member] };
        });
        break;
      }

      case "MEMBER_LEFT": {
        set((state) => ({
          members: state.members.filter((m) => m.userId !== msg.userId),
        }));
        break;
      }

      case "HOST_TRANSFER": {
        const isNowHost = msg.newHostId === currentUser?.id;
        set((state) => ({
          isHost: isNowHost,
          activeRoom: state.activeRoom
            ? {
                ...state.activeRoom,
                hostId: msg.newHostId,
                hostName: msg.newHostName,
              }
            : null,
          members: state.members.map((m) => ({
            ...m,
            role: m.userId === msg.newHostId ? "HOST" : "LISTENER",
          })),
        }));
        break;
      }

      case "PLAYBACK_STATE_UPDATE": {
        const { isHost } = get();

        set((state) => ({
          activeRoom: state.activeRoom
            ? {
                ...state.activeRoom,
                playbackState: msg.playbackState,
                anchorPositionMs: msg.anchorPositionMs,
                anchorServerTime: msg.anchorServerTime,
                currentTrack:
                  msg.currentTrack !== undefined
                    ? msg.currentTrack
                    : state.activeRoom.currentTrack,
              }
            : null,
        }));

        // If user is a Listener, react to host's playback action:
        if (!isHost) {
          const activeTrack = msg.currentTrack || get().activeRoom?.currentTrack;
          const isPlaying = msg.playbackState === "PLAYING";
          const clockOffset = get().clockOffsetMs;
          const nowServer = Date.now() + clockOffset;
          const targetSeconds = isPlaying
            ? Math.max(0, (msg.anchorPositionMs + (nowServer - msg.anchorServerTime)) / 1000)
            : Math.max(0, msg.anchorPositionMs / 1000);

          if (activeTrack) {
            const playerTrack: PlayerTrack = {
              id: activeTrack.id,
              title: activeTrack.title,
              artistId: activeTrack.artistId || "",
              artistName: activeTrack.artistName || "Unknown Artist",
              artistSlug: activeTrack.artistSlug,
              albumId: activeTrack.albumId,
              albumTitle: activeTrack.albumTitle,
              albumSlug: activeTrack.albumSlug,
              durationSeconds: activeTrack.duration,
              coverImageUrl: activeTrack.artworkUrl ?? undefined,
              audioUrl: activeTrack.audioUrl,
              hlsManifestUrl: activeTrack.hlsManifestUrl,
              rawAudioKey: activeTrack.rawAudioKey,
            };

            usePlayerStore.getState().syncJamPlayback(
              playerTrack,
              targetSeconds,
              isPlaying ? "playing" : "paused"
            );
          }
        }
        break;
      }

      case "QUEUE_UPDATED": {
        set({ jamQueue: msg.queue });
        break;
      }

      case "ROOM_CLOSED": {
        try {
          localStorage.removeItem("groovy:jam:active_room_code");
        } catch {}
        set({
          activeRoom: null,
          isHost: false,
          members: [],
          jamQueue: [],
          syncStatus: "disconnected",
          errorMessage: msg.reason || "Room has closed",
          needsGesture: false,
        });
        break;
      }

      case "ERROR": {
        set({ errorMessage: msg.message });
        break;
      }
    }
  },
}));
