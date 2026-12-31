// Serves the page and passes encrypted messages between the people in a room. It cannot read them, and
// it stores nothing: the workbook lives in the browsers.
import crypto from "node:crypto";
import http from "node:http";
import path from "node:path";
import express from "express";
import { WebSocket, WebSocketServer } from "ws";

const PORT = Number(process.env.PORT) || 3000;
const IS_PROD = process.env.NODE_ENV === "production";
// The public address, set in alchemy.run.ts. Requests for any other host, such as *.fly.dev, are refused, so
// that there is one address and Cloudflare is always in front of it.
const SITE_HOST = process.env.SITE_HOST;

// Blind E2EE relay constants matching bloodcells/sync.blood & anomalyco/bleed
const BCER_MIN_BYTES = 41; // 13-byte header + 12-byte IV + 16-byte GCM tag
const BCER_KIND_SYNC = 1;
const BCER_KIND_SIGNAL = 2;
const BCER_KIND_CURSOR = 3;
const CURSOR_DROP_TX_BYTES = 65_536;
const MAX_FRAME_BYTES = 4 * 1024 * 1024;
// What may wait in memory for one person: four workbooks of the largest size.
const MAX_BACKLOG_BYTES = 4 * MAX_FRAME_BYTES;
const MAX_AUTH_BYTES = 256;
const AUTH_TIMEOUT_MS = 10_000;
const IDLE_TIMEOUT_MS = 120_000;
const MAX_ROOMS = 512;
const MAX_PEERS_PER_ROOM = 64;
const MAX_WS_PER_IP = 64;
const ROOM_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
const CAP_HEX_RE = /^[0-9a-f]{64}$/;

function verifyRoomCap(roomId: string, capHex: string): boolean {
  if (!ROOM_ID_RE.test(roomId) || !CAP_HEX_RE.test(capHex)) return false;
  const expected = crypto
    .createHash("sha256")
    .update(`bloodcells-room-id-v1:${capHex}`)
    .digest()
    .subarray(0, 16)
    .toString("base64url");
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(roomId, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function parseBcerKind(buf: Buffer): number {
  if (buf.length < BCER_MIN_BYTES) return 0;
  if (buf[0] !== 0x42 || buf[1] !== 0x43 || buf[2] !== 0x45 || buf[3] !== 0x52) return 0;
  const kind = buf[12];
  if (kind !== BCER_KIND_SYNC && kind !== BCER_KIND_SIGNAL && kind !== BCER_KIND_CURSOR) return 0;
  return kind;
}

interface RoomState {
  id: string;
  peers: Set<AuthedPeer>;
}

interface AuthedPeer {
  ws: WebSocket;
  roomId: string;
  ip: string;
  authed: boolean;
  lastRxMs: number;
  authTimer: ReturnType<typeof setTimeout> | null;
}

const rooms = new Map<string, RoomState>();
const ipCounts = new Map<string, number>();
const startedAtMs = Date.now();
let cursorsDropped = 0;
let bytesRelayed = 0;

/** Cloudflare puts the visitor's address in a header. Without Cloudflare, in development, there is no header. */
function getClientIp(req: http.IncomingMessage): string {
  const ip = req.headers["cf-connecting-ip"];
  return typeof ip === "string" ? ip : (req.socket.remoteAddress ?? "unknown");
}

function isWrongHost(req: http.IncomingMessage): boolean {
  return SITE_HOST !== undefined && req.headers.host !== SITE_HOST;
}

function sendJson(ws: WebSocket, obj: unknown) {
  if (ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(JSON.stringify(obj));
    } catch {}
  }
}

function broadcastPeerCount(room: RoomState) {
  const msg = JSON.stringify({ type: "peers", peers: room.peers.size });
  for (const peer of room.peers) {
    if (peer.ws.readyState === WebSocket.OPEN) {
      try {
        peer.ws.send(msg);
      } catch {}
    }
  }
}

function attachPeerToRoom(peer: AuthedPeer) {
  let room = rooms.get(peer.roomId);
  if (!room) {
    if (rooms.size >= MAX_ROOMS) return false;
    room = { id: peer.roomId, peers: new Set() };
    rooms.set(peer.roomId, room);
  }
  if (room.peers.size >= MAX_PEERS_PER_ROOM) return false;
  room.peers.add(peer);
  peer.authed = true;
  sendJson(peer.ws, { type: "authed", roomId: room.id, peers: room.peers.size });
  broadcastPeerCount(room);
  return true;
}

function detachPeer(peer: AuthedPeer) {
  if (peer.authTimer) {
    clearTimeout(peer.authTimer);
    peer.authTimer = null;
  }
  const curIp = ipCounts.get(peer.ip) || 0;
  if (curIp <= 1) ipCounts.delete(peer.ip);
  else ipCounts.set(peer.ip, curIp - 1);

  if (!peer.authed) return;
  peer.authed = false;
  const room = rooms.get(peer.roomId);
  if (!room) return;
  room.peers.delete(peer);
  if (room.peers.size === 0) {
    rooms.delete(peer.roomId);
  } else {
    broadcastPeerCount(room);
  }
}

function relayBinaryFrame(sender: AuthedPeer, buf: Buffer, kind: number) {
  const room = rooms.get(sender.roomId);
  if (!room) return;
  for (const peer of room.peers) {
    if (peer === sender || peer.ws.readyState !== WebSocket.OPEN) continue;
    // Match Bleed's backpressure rule: drop ephemeral cursor frames before stalling sync ops.
    if (kind === BCER_KIND_CURSOR && peer.ws.bufferedAmount > CURSOR_DROP_TX_BYTES) {
      cursorsDropped += 1;
      continue;
    }
    // Somebody who does not read what they get would fill the memory. The app reconnects and merges, so a
    // person with a slow connection loses nothing.
    if (peer.ws.bufferedAmount > MAX_BACKLOG_BYTES) {
      peer.ws.terminate();
      continue;
    }
    try {
      peer.ws.send(buf, { binary: true });
      bytesRelayed += buf.length;
    } catch {}
  }
}

async function start() {
  const app = express();
  app.disable("x-powered-by");
  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    next();
  });

  app.get("/api/health", (_req, res) => {
    let peerTotal = 0;
    for (const r of rooms.values()) peerTotal += r.peers.size;
    res.json({
      ok: true,
      rooms: rooms.size,
      peers: peerTotal,
      bytesRelayed,
      cursorsDropped,
      uptimeSec: Math.floor((Date.now() - startedAtMs) / 1000),
    });
  });

  // After the health check, because Fly asks for that by IP address.
  app.use((req, res, next) => {
    if (isWrongHost(req)) res.status(403).send("Forbidden");
    else next();
  });

  const server = http.createServer(app);
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_FRAME_BYTES,
    perMessageDeflate: false,
  });

  const allPeers = new Set<AuthedPeer>();

  server.on("upgrade", (req, socket, head) => {
    if (isWrongHost(req)) {
      socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    let pathname = "";
    try {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      pathname = url.pathname;
    } catch {
      socket.destroy();
      return;
    }

    const match = /^\/ws\/room\/([A-Za-z0-9_-]{16,64})$/.exec(pathname);
    if (!match) {
      socket.destroy();
      return;
    }
    const roomId = match[1];
    const ip = getClientIp(req);
    if ((ipCounts.get(ip) || 0) >= MAX_WS_PER_IP) {
      socket.write("HTTP/1.1 429 Too Many Requests\r\n\r\n");
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      ipCounts.set(ip, (ipCounts.get(ip) || 0) + 1);
      const peer: AuthedPeer = {
        ws,
        roomId,
        ip,
        authed: false,
        lastRxMs: Date.now(),
        authTimer: setTimeout(() => {
          if (!peer.authed) {
            sendJson(ws, { type: "error", error: "auth_timeout" });
            ws.close(1008, "auth_timeout");
          }
        }, AUTH_TIMEOUT_MS),
      };
      allPeers.add(peer);

      ws.on("message", (data, isBinary) => {
        peer.lastRxMs = Date.now();
        if (!peer.authed) {
          if (isBinary) {
            sendJson(ws, { type: "error", error: "unauthorized" });
            ws.close(1008, "unauthorized");
            return;
          }
          const raw = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
          if (raw.length > MAX_AUTH_BYTES) {
            sendJson(ws, { type: "error", error: "unauthorized" });
            ws.close(1008, "unauthorized");
            return;
          }
          let parsed: unknown = null;
          try {
            parsed = JSON.parse(raw.toString("utf8"));
          } catch {
            sendJson(ws, { type: "error", error: "unauthorized" });
            ws.close(1008, "unauthorized");
            return;
          }
          const rec = parsed as { type?: unknown; cap?: unknown } | null;
          if (!rec || rec.type !== "auth" || typeof rec.cap !== "string" || !verifyRoomCap(roomId, rec.cap)) {
            sendJson(ws, { type: "error", error: "unauthorized" });
            ws.close(1008, "unauthorized");
            return;
          }
          if (peer.authTimer) {
            clearTimeout(peer.authTimer);
            peer.authTimer = null;
          }
          if (!attachPeerToRoom(peer)) {
            sendJson(ws, { type: "error", error: "room_full" });
            ws.close(1013, "room_full");
          }
          return;
        }

        if (!isBinary) {
          // Only blind binary BCER frames are relayed after capability auth.
          return;
        }
        const buf = Buffer.isBuffer(data)
          ? data
          : Array.isArray(data)
            ? Buffer.concat(data)
            : Buffer.from(data as ArrayBuffer);
        const kind = parseBcerKind(buf);
        if (!kind) {
          ws.close(1003, "invalid_frame");
          return;
        }
        relayBinaryFrame(peer, buf, kind);
      });

      const cleanup = () => {
        if (!allPeers.has(peer)) return;
        allPeers.delete(peer);
        detachPeer(peer);
      };
      ws.on("close", cleanup);
      ws.on("error", cleanup);
    });
  });

  // Periodic idle eviction
  const idleTimer = setInterval(() => {
    const now = Date.now();
    for (const peer of allPeers) {
      if (now - peer.lastRxMs > IDLE_TIMEOUT_MS) {
        try {
          peer.ws.close(1001, "idle_timeout");
        } catch {}
      }
    }
  }, 30_000);
  idleTimer.unref?.();

  if (!IS_PROD) {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(import.meta.dirname, "dist");
    app.use(
      express.static(distDir, {
        setHeaders(res, filePath) {
          // Names in assets/ contain a hash. Everything else is checked for changes on every visit.
          const hashed = filePath.startsWith(path.join(distDir, "assets") + path.sep);
          res.setHeader("Cache-Control", hashed ? "public, max-age=31536000, immutable" : "no-cache");
        },
      }),
    );
  }

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Received ${signal}, closing Bloodcells server...`);
    clearInterval(idleTimer);
    for (const peer of allPeers) {
      if (peer.authTimer) clearTimeout(peer.authTimer);
      try {
        peer.ws.close(1001, "server_restarting");
      } catch {}
    }
    wss.close();
    server.close(() => process.exit(0));
    const forceTimer = setTimeout(() => process.exit(0), 5_000);
    forceTimer.unref?.();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  server.listen(PORT, "0.0.0.0", () => {
    console.log(`Bloodcells server listening on http://127.0.0.1:${PORT} (E2EE relay at /ws/room/:roomId)`);
  });
}

start().catch((err) => {
  console.error("Failed to start server:", err);
  process.exit(1);
});
