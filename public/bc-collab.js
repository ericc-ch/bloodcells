// bc-collab.js — E2EE Live Room & Snapshot Coordinator for Bloodcells.
// Uses pure-Blood `bc_sync` in `bloodcells.wasm` for SHA-256 room capability derivation,
// BCER/BCR2 envelopes, BCZ1 raw DEFLATE compression, #s=bcz1_ snapshots, and WCAG-AA peer colors.
// Uses `bc-net-shim.js` strictly as the thin Web-API syscall boundary (WebSocket, BroadcastChannel, AES-256-GCM).

import { createNetShim } from "./bc-net-shim.js";
import { encodeOpsBinary, decodeOpsBinary } from "./sync-log.js";

const SYNC_OP = {
  DERIVE_ROOM: 1,
  VERIFY_CAP: 2,
  DEFLATE_B64: 3,
  INFLATE_B64: 4,
  PACK_AAD: 5,
  PACK_FRAME: 6,
  UNPACK_FRAME: 7,
  PACK_BCR2: 8,
  UNPACK_BCR2: 9,
  PEER_COLOR: 10,
  DEFLATE_RAW: 11,
  INFLATE_RAW: 12,
  READ: 13,
  INIT: 14,
  CLOSE: 15,
};

export const RELAY_KIND = Object.freeze({ SYNC: 1, SIGNAL: 2, CURSOR: 3 });

// Inner encrypted protocol message tags (inside BCR2 plaintext)
const MSG_HELLO = 1;
const MSG_OPS = 2;
const MSG_SNAPSHOT_REQ = 3;
const MSG_SNAPSHOT = 4;
const MSG_PRESENCE = 5;
const MSG_BYE = 6;

const PEER_STALE_MS = 15_000;
const PRESENCE_HEARTBEAT_MS = 10_000;
const RECONNECT_BASE_MS = 500;
const RECONNECT_MAX_MS = 15_000;
const MAX_PENDING_OPS = 4096;

const textEnc = new TextEncoder();
const textDec = new TextDecoder("utf-8", { ignoreBOM: true });

function toB64Url(u8) {
  let bin = "";
  for (let i = 0; i < u8.length; i++) bin += String.fromCharCode(u8[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64Url(s) {
  const clean = String(s || "").trim();
  if (!clean || clean.length % 4 === 1 || !/^[A-Za-z0-9_-]+$/.test(clean)) return null;
  const pad = clean.length % 4 === 0 ? "" : "=".repeat(4 - (clean.length % 4));
  try {
    const bin = atob(clean.replace(/-/g, "+").replace(/_/g, "/") + pad);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

function randomPeerIdU64() {
  const buf = new Uint32Array(2);
  crypto.getRandomValues(buf);
  const v = (BigInt(buf[1]) << 32n) | BigInt(buf[0]);
  return v === 0n ? 1n : v;
}

function writeU64Le(view, off, val) {
  const bi = BigInt(val);
  view.setUint32(off, Number(bi & 0xffffffffn), true);
  view.setUint32(off + 4, Number((bi >> 32n) & 0xffffffffn), true);
}

function readU64Le(view, off) {
  return (BigInt(view.getUint32(off + 4, true)) << 32n) | BigInt(view.getUint32(off, true));
}

function wrapInner(tag, bytes) {
  const out = new Uint8Array(1 + bytes.byteLength);
  out[0] = tag;
  if (bytes.byteLength) out.set(bytes, 1);
  return out;
}

export class BloodSyncBridge {
  constructor(exports) {
    this.ex = exports;
    this.handle = exports.bc_sync(SYNC_OP.INIT, 0n, 0, 0, 0, 0, 0);
    this.inCap = 16384;
    this.inPtr = exports.blood_alloc(this.inCap, 16) >>> 0;
    this.outCap = 16384;
    this.outPtr = exports.blood_alloc(this.outCap, 16) >>> 0;
  }

  ensureIn(size) {
    if (size <= this.inCap) return;
    if (this.inPtr) this.ex.blood_free(this.inPtr, this.inCap);
    this.inCap = Math.max(size, this.inCap * 2);
    this.inPtr = this.ex.blood_alloc(this.inCap, 16) >>> 0;
  }

  ensureOut(size) {
    if (size <= this.outCap) return;
    if (this.outPtr) this.ex.blood_free(this.outPtr, this.outCap);
    this.outCap = Math.max(size, this.outCap * 2);
    this.outPtr = this.ex.blood_alloc(this.outCap, 16) >>> 0;
  }

  call(op, payload = new Uint8Array(0)) {
    const src = payload instanceof Uint8Array ? payload : new Uint8Array(payload);
    this.ensureIn(Math.max(1, src.byteLength));
    if (src.byteLength > 0) {
      new Uint8Array(this.ex.memory.buffer, this.inPtr, src.byteLength).set(src);
    }
    let n = Number(this.ex.bc_sync(op, this.handle, 0, this.inPtr, src.byteLength, this.outPtr, this.outCap));
    if (n > this.outCap) {
      this.ensureOut(n);
      n = Number(this.ex.bc_sync(SYNC_OP.READ, this.handle, 0, this.inPtr, 0, this.outPtr, this.outCap));
    }
    if (n <= 0) return new Uint8Array(0);
    return new Uint8Array(this.ex.memory.buffer, this.outPtr, n).slice();
  }

  deriveRoom(keyBytes32) {
    const out = this.call(SYNC_OP.DERIVE_ROOM, keyBytes32);
    if (!out.byteLength) return null;
    const s = textDec.decode(out);
    const parts = s.split("\x1f");
    if (parts.length !== 2) return null;
    return { roomId: parts[0], capHex: parts[1] };
  }

  verifyCap(roomId, capHex) {
    const out = this.call(SYNC_OP.VERIFY_CAP, textEnc.encode(`${roomId}\x1f${capHex}`));
    return out.byteLength === 1 && out[0] === 1;
  }

  deflateB64(rawBytes) {
    const out = this.call(SYNC_OP.DEFLATE_B64, rawBytes);
    return out.byteLength ? textDec.decode(out) : "";
  }

  inflateB64(token) {
    return this.call(SYNC_OP.INFLATE_B64, textEnc.encode(String(token || "")));
  }

  deflateRaw(rawBytes) {
    return this.call(SYNC_OP.DEFLATE_RAW, rawBytes);
  }

  inflateRaw(bcz1Bytes) {
    return this.call(SYNC_OP.INFLATE_RAW, bcz1Bytes);
  }

  packAad(senderPeer, kind, roomId) {
    const ridBytes = textEnc.encode(roomId);
    const inp = new Uint8Array(9 + ridBytes.byteLength);
    writeU64Le(new DataView(inp.buffer), 0, senderPeer);
    inp[8] = kind;
    inp.set(ridBytes, 9);
    return this.call(SYNC_OP.PACK_AAD, inp);
  }

  packFrame(senderPeer, kind, iv12, ciphertext) {
    const inp = new Uint8Array(21 + ciphertext.byteLength);
    writeU64Le(new DataView(inp.buffer), 0, senderPeer);
    inp[8] = kind;
    inp.set(iv12.subarray(0, 12), 9);
    inp.set(ciphertext, 21);
    return this.call(SYNC_OP.PACK_FRAME, inp);
  }

  unpackFrame(frameBytes) {
    const out = this.call(SYNC_OP.UNPACK_FRAME, frameBytes);
    if (out.byteLength < 25) return null;
    const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
    const senderPeer = readU64Le(dv, 0);
    const kind = out[8];
    const iv = out.subarray(9, 21);
    const ciphertext = out.subarray(21);
    return { senderPeer, kind, iv, ciphertext };
  }

  packBcr2(epoch, seq, inner) {
    const inp = new Uint8Array(16 + inner.byteLength);
    const dv = new DataView(inp.buffer);
    writeU64Le(dv, 0, epoch);
    writeU64Le(dv, 8, seq);
    inp.set(inner, 16);
    return this.call(SYNC_OP.PACK_BCR2, inp);
  }

  unpackBcr2(plain) {
    const out = this.call(SYNC_OP.UNPACK_BCR2, plain);
    if (out.byteLength < 16) return null;
    const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
    return { epoch: readU64Le(dv, 0), seq: readU64Le(dv, 8), inner: out.subarray(16) };
  }

  peerColor(peerIdU64) {
    const inp = new Uint8Array(8);
    writeU64Le(new DataView(inp.buffer), 0, peerIdU64);
    const out = this.call(SYNC_OP.PEER_COLOR, inp);
    return out.byteLength ? textDec.decode(out) : "#2f6fd6";
  }
}

export function parseRoomHash(hashStr = window.location.hash) {
  const h = String(hashStr || "").replace(/^#/, "");
  if (!h.includes("room=") || !h.includes("key=")) return null;
  const params = new URLSearchParams(h);
  const roomId = (params.get("room") || "").trim();
  const keyB64 = (params.get("key") || "").trim();
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(roomId)) return null;
  const keyBytes = fromB64Url(keyB64);
  if (!keyBytes || keyBytes.byteLength !== 32) return null;
  return { roomId, keyB64, keyBytes };
}

export function parseSnapshotHash(hashStr = window.location.hash) {
  const h = String(hashStr || "").replace(/^#/, "");
  if (!h.startsWith("s=") && !h.includes("&s=")) return "";
  const params = new URLSearchParams(h);
  const token = (params.get("s") || "").trim();
  return token.startsWith("bcz1_") ? token : "";
}

export class BloodcellsCollab {
  constructor(engine) {
    this.engine = engine;
    this.syncBridge = null;
    this.peerId = randomPeerIdU64();
    this.peerHex = this.peerId.toString(16).padStart(16, "0");
    this.peerColor = "#2f6fd6";
    this.displayName = this._loadDisplayName();
    this.roomId = "";
    this.keyB64 = "";
    this.capHex = "";
    this.keyId = 0;
    this.wsId = 0;
    this.wsOpen = false;
    this.wsAuthed = false;
    this.status = "local"; // local | connecting | connected | reconnecting | offline
    this.relayPeerCount = 0;
    this.isCreator = false;
    this.hasJoinedOnce = false;
    this.txEpoch = randomPeerIdU64();
    this.txSeq = { 1: 0n, 2: 0n, 3: 0n };
    this.rxReplay = new Map(); // `${peerHex}:${kind}` -> { epoch, maxSeq }
    this.peers = new Map(); // peerHex -> { peerHex, name, color, sheetId, sheetName, activeCell, selLabel, editing, lastSeenMs }
    this.pendingOps = [];
    this.lastPresenceSig = "";
    this.reconnectAttempts = 0;
    this.reconnectTimer = null;
    this.heartbeatTimer = null;
    this.pruneTimer = null;
    this._unsubOps = null;
    this._nextKeyId = 1;
    this._nextWsId = 1;
    this.lastSentFrameKind = 0;

    this.net = createNetShim({
      onBcMsg: (bytes) => this._handleIncomingFrame(bytes, "bc"),
      onWsOpen: (id) => {
        if (id !== this.wsId) return;
        this.wsOpen = true;
        this.wsAuthed = false;
        this.net.wsSendText(id, JSON.stringify({ type: "auth", cap: this.capHex }));
      },
      onWsMsg: (id, data) => {
        if (id !== this.wsId) return;
        if (typeof data === "string") {
          this._handleWsControl(data);
        } else {
          this._handleIncomingFrame(data, "ws");
        }
      },
      onWsClose: (id) => {
        if (id !== this.wsId) return;
        this.wsOpen = false;
        this.wsAuthed = false;
        if (this.roomId) {
          this.status = "reconnecting";
          this._notifyUi();
          this._scheduleReconnect();
        }
      },
    });
  }

  _loadDisplayName() {
    try {
      const saved = localStorage.getItem("bc-peer-name");
      if (saved && saved.trim()) return saved.trim().slice(0, 28);
    } catch {}
    const suffix = this.peerHex.slice(-4).toUpperCase();
    return `Guest ${suffix}`;
  }

  setDisplayName(name) {
    const clean = String(name || "").replace(/[\x1c-\x1f]/g, "").trim().slice(0, 28);
    this.displayName = clean || `Guest ${this.peerHex.slice(-4).toUpperCase()}`;
    try { localStorage.setItem("bc-peer-name", this.displayName); } catch {}
    if (this.roomId) {
      this.sendPresence(true);
      this._notifyUi();
    }
  }

  attachWasmExports(exports) {
    if (this.syncBridge || !exports?.bc_sync) return;
    this.syncBridge = new BloodSyncBridge(exports);
    this.peerColor = this.syncBridge.peerColor(this.peerId);
    this._notifyUi();
  }

  async ensureBridge() {
    if (this.syncBridge) return this.syncBridge;
    const calc = await this.engine.calcBridgePromise;
    if (calc?.ex?.bc_sync) this.attachWasmExports(calc.ex);
    if (!this.syncBridge) throw new Error("Blood WASM bc_sync bridge unavailable");
    return this.syncBridge;
  }

  getShareLink() {
    if (!this.roomId || !this.keyB64) return window.location.href;
    const base = `${window.location.origin}${window.location.pathname}${window.location.search}`;
    return `${base}#room=${encodeURIComponent(this.roomId)}&key=${this.keyB64}`;
  }

  async encodeSnapshotLink() {
    const bridge = await this.ensureBridge();
    const snapJson = JSON.stringify(this.engine.exportSnapshot());
    const token = bridge.deflateB64(textEnc.encode(snapJson));
    if (!token) throw new Error("Snapshot compression failed");
    const base = `${window.location.origin}${window.location.pathname}${window.location.search}`;
    return `${base}#s=${token}`;
  }

  async loadSnapshotFromHash(hashStr = window.location.hash) {
    const token = parseSnapshotHash(hashStr);
    if (!token) return false;
    const bridge = await this.ensureBridge();
    const raw = bridge.inflateB64(token);
    if (!raw.byteLength) return false;
    try {
      const snap = JSON.parse(textDec.decode(raw));
      const ok = this.engine.importSnapshot(snap);
      if (ok) this.engine.showToast("Loaded workbook snapshot from link");
      return ok;
    } catch {
      return false;
    }
  }

  async startNewRoom() {
    if (this.roomId) return this.getShareLink();
    const keyBytes = new Uint8Array(32);
    crypto.getRandomValues(keyBytes);
    const bridge = await this.ensureBridge();
    const derived = bridge.deriveRoom(keyBytes);
    if (!derived) throw new Error("Failed to derive room credentials");
    const keyB64 = toB64Url(keyBytes);
    await this._enterRoom(derived.roomId, keyB64, keyBytes, derived.capHex, true);
    keyBytes.fill(0);
    return this.getShareLink();
  }

  async joinFromHash(hashStr = window.location.hash) {
    const link = parseRoomHash(hashStr);
    if (!link) return false;
    const bridge = await this.ensureBridge();
    const derived = bridge.deriveRoom(link.keyBytes);
    if (!derived || !bridge.verifyCap(link.roomId, derived.capHex) || derived.roomId !== link.roomId) {
      link.keyBytes.fill(0);
      this.engine.showToast("Invalid room link");
      return false;
    }
    await this._enterRoom(link.roomId, link.keyB64, link.keyBytes, derived.capHex, false);
    link.keyBytes.fill(0);
    return true;
  }

  async _enterRoom(roomId, keyB64, keyBytes, capHex, isCreator) {
    this.leaveRoom({ updateUrl: false });
    this.roomId = roomId;
    this.keyB64 = keyB64;
    this.capHex = capHex;
    this.isCreator = isCreator;
    this.hasJoinedOnce = false;
    this.status = "connecting";
    this.txEpoch = randomPeerIdU64();
    this.txSeq = { 1: 0n, 2: 0n, 3: 0n };
    this.rxReplay.clear();
    this.peers.clear();
    this.pendingOps = [];
    this.lastPresenceSig = "";
    this.reconnectAttempts = 0;

    const kid = this._nextKeyId++;
    this.keyId = kid;
    await this.net.aesImport(kid, keyBytes);

    try {
      const targetUrl = this.getShareLink();
      if (window.location.href !== targetUrl) {
        window.history.replaceState(null, "", targetUrl);
      }
    } catch {}

    // Subscribe to local ops so every committed mutation queues/broadcasts live
    this._unsubOps = this.engine.subscribeOps((op) => this._onLocalOp(op));

    // Also mirror over BroadcastChannel for instant same-browser multi-tab sync
    this.net.bcOpen(`bloodcells:${roomId}`);

    this._startTimers();
    this._openSocket();
    this._notifyUi();
  }

  leaveRoom({ updateUrl = true } = {}) {
    if (!this.roomId && !this.wsId) return;
    if (this.roomId && this.wsAuthed && this.keyId) {
      // Best-effort encrypted bye frame
      this._sendEncrypted(RELAY_KIND.CURSOR, wrapInner(MSG_BYE, new Uint8Array(0))).catch(() => {});
    }
    if (this._unsubOps) {
      this._unsubOps();
      this._unsubOps = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this._stopTimers();
    if (this.wsId) {
      this.net.wsClose(this.wsId, 1000, "leave");
      this.wsId = 0;
    }
    this.net.bcClose();
    if (this.keyId) {
      this.net.aesDrop(this.keyId);
      this.keyId = 0;
    }
    this.wsOpen = false;
    this.wsAuthed = false;
    this.roomId = "";
    this.keyB64 = "";
    this.capHex = "";
    this.status = "local";
    this.relayPeerCount = 0;
    this.peers.clear();
    this.pendingOps = [];
    this.rxReplay.clear();
    if (updateUrl && parseRoomHash(window.location.hash)) {
      try {
        window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
      } catch {}
    }
    this.engine.render();
    this._notifyUi();
  }

  _buildWsUrl() {
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    return `${proto}//${window.location.host}/ws/room/${encodeURIComponent(this.roomId)}`;
  }

  _openSocket() {
    if (!this.roomId) return;
    const id = this._nextWsId++;
    this.wsId = id;
    this.wsOpen = false;
    this.wsAuthed = false;
    this.net.wsOpen(id, this._buildWsUrl());
  }

  _scheduleReconnect() {
    if (!this.roomId || this.reconnectTimer) return;
    const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * Math.pow(1.6, this.reconnectAttempts));
    this.reconnectAttempts = Math.min(this.reconnectAttempts + 1, 12);
    const jitter = Math.round(delay * (0.85 + Math.random() * 0.3));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.roomId && !this.wsOpen) this._openSocket();
    }, jitter);
  }

  _startTimers() {
    this._stopTimers();
    this.heartbeatTimer = setInterval(() => {
      if (this.roomId && this.wsAuthed) this.sendPresence(true);
    }, PRESENCE_HEARTBEAT_MS);
    this.pruneTimer = setInterval(() => {
      if (!this.peers.size) return;
      const now = performance.now();
      let changed = false;
      for (const [k, p] of this.peers) {
        if (now - p.lastSeenMs > PEER_STALE_MS) {
          this.peers.delete(k);
          changed = true;
        }
      }
      if (changed) {
        this.engine.render();
        this._notifyUi();
      }
    }, 3000);
  }

  _stopTimers() {
    if (this.heartbeatTimer) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = null; }
    if (this.pruneTimer) { clearInterval(this.pruneTimer); this.pruneTimer = null; }
  }

  _handleWsControl(raw) {
    let msg = null;
    try { msg = JSON.parse(raw); } catch { return; }
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "authed") {
      this.wsAuthed = true;
      this.status = "connected";
      this.reconnectAttempts = 0;
      this.relayPeerCount = Number(msg.peers) || 1;
      const isReconnect = this.hasJoinedOnce;
      this.hasJoinedOnce = true;

      // Bleed rule: flush offline edits BEFORE sending HELLO so remote snapshots merge cleanly.
      if (this.pendingOps.length > 0) {
        const batch = this.pendingOps.splice(0, this.pendingOps.length);
        this._sendOpsNow(batch);
      }

      const hello = {
        peer: this.peerHex,
        name: this.displayName,
        color: this.peerColor,
        clock: this.engine.getSyncLog().clock,
        isReconnect,
      };
      this._sendEncrypted(RELAY_KIND.SYNC, wrapInner(MSG_HELLO, textEnc.encode(JSON.stringify(hello))));

      // Fresh joiner requests an authoritative encrypted snapshot from any live peer.
      if (!this.isCreator && !isReconnect) {
        this._sendEncrypted(RELAY_KIND.SYNC, wrapInner(MSG_SNAPSHOT_REQ, new Uint8Array(0)));
      }
      this.sendPresence(true);
      this._notifyUi();
    } else if (msg.type === "peers") {
      this.relayPeerCount = Number(msg.peers) || 1;
      this._notifyUi();
    } else if (msg.type === "error") {
      this.engine.showToast(`Room error: ${msg.error || "rejected"}`);
    }
  }

  _onLocalOp(op) {
    if (!this.roomId) return;
    if (this.wsAuthed) {
      this._sendOpsNow([op]);
    } else {
      this.pendingOps.push(op);
      if (this.pendingOps.length > MAX_PENDING_OPS) {
        this.pendingOps.splice(0, this.pendingOps.length - MAX_PENDING_OPS);
      }
    }
  }

  _sendOpsNow(ops) {
    if (!ops.length || !this.syncBridge) return;
    const raw = encodeOpsBinary(ops);
    const comp = this.syncBridge.deflateRaw(raw);
    const inner = wrapInner(MSG_OPS, comp.byteLength ? comp : raw);
    this._sendEncrypted(RELAY_KIND.SYNC, inner);
  }

  sendPresence(force = false) {
    if (!this.roomId) return;
    const sh = this.engine.sheet;
    if (!sh) return;
    const bounds = this.engine.getSelectionBounds(sh);
    const payload = {
      peer: this.peerHex,
      name: this.displayName,
      color: this.peerColor,
      sheetId: sh.id,
      sheetName: sh.name,
      activeCell: sh.activeCell,
      sel: bounds.isRange ? [bounds.c0, bounds.r0, bounds.c1, bounds.r1] : null,
      selLabel: bounds.label,
      editing: this.engine.editingCell === sh.activeCell,
    };
    const sig = JSON.stringify(payload);
    if (!force && sig === this.lastPresenceSig) return;
    this.lastPresenceSig = sig;
    this._sendEncrypted(RELAY_KIND.CURSOR, wrapInner(MSG_PRESENCE, textEnc.encode(sig)));
  }

  async _sendEncrypted(kind, innerBytes) {
    if (!this.roomId || !this.keyId || !this.syncBridge) return;
    try {
      const seq = (this.txSeq[kind] || 0n) + 1n;
      this.txSeq[kind] = seq;
      const wrapped = this.syncBridge.packBcr2(this.txEpoch, seq, innerBytes);
      const iv = new Uint8Array(12);
      crypto.getRandomValues(iv);
      const aad = this.syncBridge.packAad(this.peerId, kind, this.roomId);
      const ct = await this.net.aesEncrypt(this.keyId, iv, aad, wrapped);
      const frame = this.syncBridge.packFrame(this.peerId, kind, iv, ct);
      if (!frame.byteLength) return;
      this.lastSentFrameKind = kind;
      if (this.wsAuthed && this.wsId) this.net.wsSendBin(this.wsId, frame);
      this.net.bcSend(frame);
    } catch {}
  }

  _checkReplay(senderHex, kind, epoch, seq) {
    const k = `${senderHex}:${kind}`;
    const prev = this.rxReplay.get(k);
    if (!prev || epoch !== prev.epoch) {
      this.rxReplay.set(k, { epoch, maxSeq: seq });
      return true;
    }
    if (seq <= prev.maxSeq) return false;
    prev.maxSeq = seq;
    return true;
  }

  async _handleIncomingFrame(frameBytes, source) {
    if (!this.roomId || !this.keyId || !this.syncBridge) return;
    const unpacked = this.syncBridge.unpackFrame(frameBytes);
    if (!unpacked) return;
    if (unpacked.senderPeer === this.peerId) return;
    try {
      const aad = this.syncBridge.packAad(unpacked.senderPeer, unpacked.kind, this.roomId);
      const plain = await this.net.aesDecrypt(this.keyId, unpacked.iv, aad, unpacked.ciphertext);
      const bcr2 = this.syncBridge.unpackBcr2(plain);
      if (!bcr2 || !bcr2.inner.byteLength) return;
      const senderHex = unpacked.senderPeer.toString(16).padStart(16, "0");
      if (source === "ws" && !this._checkReplay(senderHex, unpacked.kind, bcr2.epoch, bcr2.seq)) {
        return;
      }
      this._dispatchInner(senderHex, unpacked.senderPeer, bcr2.inner[0], bcr2.inner.subarray(1));
    } catch {
      // Failed GCM auth tag or malformed envelope — silently drop.
    }
  }

  _dispatchInner(senderHex, senderU64, tag, body) {
    switch (tag) {
      case MSG_HELLO: {
        try {
          const info = JSON.parse(textDec.decode(body));
          this._upsertPeer(senderHex, senderU64, {
            name: info.name,
            color: info.color,
          });
          // Send our presence back immediately so the joiner sees us on the canvas.
          this.sendPresence(true);
        } catch {}
        break;
      }
      case MSG_SNAPSHOT_REQ: {
        // Respond with full raw snapshot (never computed cache values!) compressed via Blood WASM BCZ1.
        try {
          const snapJson = JSON.stringify(this.engine.exportSnapshot());
          const comp = this.syncBridge.deflateRaw(textEnc.encode(snapJson));
          if (comp.byteLength) {
            this._sendEncrypted(RELAY_KIND.SYNC, wrapInner(MSG_SNAPSHOT, comp));
          }
        } catch {}
        break;
      }
      case MSG_SNAPSHOT: {
        if (this.isCreator) return; // Don't overwrite the room creator's doc with an older joiner snapshot
        try {
          const raw = this.syncBridge.inflateRaw(body);
          if (!raw.byteLength) return;
          const snap = JSON.parse(textDec.decode(raw));
          if (this.engine.syncLog.size === 0 || (snap.clock || 0) >= this.engine.syncLog.clock) {
            this.engine.importSnapshot(snap);
          }
        } catch {}
        break;
      }
      case MSG_OPS: {
        try {
          const isBcz =
            body.byteLength >= 8 && body[0] === 0x42 && body[1] === 0x43 && body[2] === 0x5a && body[3] === 0x31;
          const raw = isBcz ? this.syncBridge.inflateRaw(body) : body;
          if (!raw.byteLength) return;
          const ops = decodeOpsBinary(raw);
          if (ops.length) this.engine.applyRemoteOps(ops);
        } catch {}
        break;
      }
      case MSG_PRESENCE: {
        try {
          const p = JSON.parse(textDec.decode(body));
          this._upsertPeer(senderHex, senderU64, p);
        } catch {}
        break;
      }
      case MSG_BYE: {
        if (this.peers.delete(senderHex)) {
          this.engine.render();
          this._notifyUi();
        }
        break;
      }
      default:
        break;
    }
  }

  _upsertPeer(senderHex, senderU64, patch) {
    const prev = this.peers.get(senderHex) || {
      peerHex: senderHex,
      name: `Guest ${senderHex.slice(-4).toUpperCase()}`,
      color: this.syncBridge ? this.syncBridge.peerColor(senderU64) : "#2f6fd6",
      sheetId: 0,
      sheetName: "",
      activeCell: "",
      sel: null,
      selLabel: "",
      editing: false,
      lastSeenMs: 0,
    };
    const next = {
      ...prev,
      name: patch.name ? String(patch.name).replace(/[\x1c-\x1f]/g, "").slice(0, 28) : prev.name,
      color: typeof patch.color === "string" && /^#[0-9a-fA-F]{6}$/.test(patch.color) ? patch.color : prev.color,
      sheetId: patch.sheetId ?? prev.sheetId,
      sheetName: patch.sheetName ?? prev.sheetName,
      activeCell: patch.activeCell ?? prev.activeCell,
      sel: patch.sel !== undefined ? patch.sel : prev.sel,
      selLabel: patch.selLabel ?? prev.selLabel,
      editing: patch.editing !== undefined ? !!patch.editing : prev.editing,
      lastSeenMs: performance.now(),
    };
    this.peers.set(senderHex, next);
    this.engine.render();
    this._notifyUi();
  }

  getActiveSheetPeers(sheet) {
    if (!sheet || !this.peers.size) return [];
    const out = [];
    for (const p of this.peers.values()) {
      if ((p.sheetId && p.sheetId === sheet.id) || (p.sheetName && p.sheetName === sheet.name)) {
        out.push(p);
      }
    }
    return out;
  }

  getUiSummary() {
    const list = Array.from(this.peers.values());
    const totalCount = this.roomId ? Math.max(this.relayPeerCount, list.length + 1) : 0;
    const avatarParts = [];
    const peerRows = [];
    const tabDots = [];

    if (this.roomId) {
      const selfInit = (this.displayName || "Y").trim().charAt(0).toUpperCase() || "Y";
      peerRows.push(
        `${this.peerHex}\x1c${this.peerColor}\x1c${this.displayName} (you)\x1c${this.engine.sheet?.activeCell || ""}`,
      );
      for (const p of list.slice(0, 6)) {
        const init = (p.name || "?").trim().charAt(0).toUpperCase() || "?";
        avatarParts.push(`${p.peerHex}\x1c${p.color}\x1c${p.name}\x1c${init}`);
      }
      for (const p of list) {
        peerRows.push(`${p.peerHex}\x1c${p.color}\x1c${p.name}\x1c${p.sheetName ? `${p.sheetName}!` : ""}${p.selLabel || p.activeCell}`);
        if (p.sheetName && p.sheetName !== this.engine.sheet?.name) {
          tabDots.push(`${p.sheetName}\x1c${p.color}`);
        }
      }
      if (!avatarParts.length && this.status === "connected") {
        // Show self dot subtly when alone in a live room so the user knows the room is active
        avatarParts.push(`${this.peerHex}\x1c${this.peerColor}\x1c${this.displayName} (you)\x1c${selfInit}`);
      }
    }

    return {
      status: this.status,
      roomId: this.roomId,
      peerCount: String(totalCount),
      peerAvatars: avatarParts.join("\x1e"),
      peerList: peerRows.join("\x1e"),
      peerTabs: tabDots.join("\x1e"),
      displayName: this.displayName,
      shareLink: this.roomId ? this.getShareLink() : "",
    };
  }

  _notifyUi() {
    this.engine.syncToBlood();
  }
}
