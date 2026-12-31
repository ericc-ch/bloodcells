// bc-net-shim.js — Minimal Web-API wrapper for Bloodcells E2EE multiplayer.
// Modeled directly on anomalyco/bleed's `web/host/bd-net-shim.js`.
// All framing, room capability derivation, compression, and color logic live in Blood WASM (`bc_sync`).

function copyU8(src) {
  if (src instanceof Uint8Array) return new Uint8Array(src);
  if (ArrayBuffer.isView(src)) return new Uint8Array(src.buffer, src.byteOffset, src.byteLength).slice();
  return new Uint8Array(src || 0).slice();
}

function getSubtle() {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error("WebCrypto (crypto.subtle) is unavailable");
  return subtle;
}

export function createNetShim({ onBcMsg, onWsOpen, onWsMsg, onWsClose } = {}) {
  let bc = null;
  const sockets = new Map();
  const keys = new Map();

  function bcClose() {
    if (!bc) return;
    const ch = bc;
    bc = null;
    ch.onmessage = null;
    try { ch.close(); } catch {}
  }

  function bcOpen(name) {
    bcClose();
    if (typeof BroadcastChannel !== "function") return false;
    try {
      const ch = new BroadcastChannel(String(name));
      ch.onmessage = (ev) => {
        if (bc === ch && (ev.data instanceof ArrayBuffer || ArrayBuffer.isView(ev.data))) {
          onBcMsg?.(copyU8(ev.data));
        }
      };
      bc = ch;
      return true;
    } catch {
      return false;
    }
  }

  function bcSend(u8) {
    if (!bc) return false;
    try {
      bc.postMessage(copyU8(u8));
      return true;
    } catch {
      return false;
    }
  }

  function wsClose(id, code = 1000, reason = "") {
    const ws = sockets.get(id);
    if (!ws) return;
    sockets.delete(id);
    ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
    try {
      ws.close(code, reason);
    } catch {
      try { ws.close(); } catch {}
    }
  }

  function wsOpen(id, url) {
    wsClose(id);
    if (typeof WebSocket !== "function") return false;
    let ws;
    try {
      ws = new WebSocket(String(url));
    } catch {
      return false;
    }
    ws.binaryType = "arraybuffer";
    sockets.set(id, ws);
    ws.onopen = () => {
      if (sockets.get(id) === ws) onWsOpen?.(id);
    };
    ws.onmessage = (ev) => {
      if (sockets.get(id) !== ws) return;
      if (typeof ev.data === "string") onWsMsg?.(id, ev.data);
      else if (ev.data instanceof ArrayBuffer) onWsMsg?.(id, new Uint8Array(ev.data));
      else if (typeof Blob !== "undefined" && ev.data instanceof Blob) {
        ev.data
          .arrayBuffer()
          .then((b) => {
            if (sockets.get(id) === ws) onWsMsg?.(id, new Uint8Array(b));
          })
          .catch(() => {});
      }
    };
    ws.onclose = (ev) => {
      if (sockets.get(id) !== ws) return;
      sockets.delete(id);
      onWsClose?.(id, ev?.code ?? 1006, ev?.reason ?? "");
    };
    ws.onerror = () => {};
    return true;
  }

  function wsSendText(id, str) {
    const ws = sockets.get(id);
    if (!ws || ws.readyState !== 1) return false;
    try {
      ws.send(String(str));
      return true;
    } catch {
      return false;
    }
  }

  function wsSendBin(id, u8) {
    const ws = sockets.get(id);
    if (!ws || ws.readyState !== 1) return false;
    try {
      ws.send(copyU8(u8));
      return true;
    } catch {
      return false;
    }
  }

  async function aesImport(keyId, raw32) {
    const raw = copyU8(raw32);
    if (raw.byteLength !== 32) {
      raw.fill(0);
      throw new Error(`AES-256 key must be 32 bytes, got ${raw.byteLength}`);
    }
    try {
      const key = await getSubtle().importKey(
        "raw",
        raw,
        { name: "AES-GCM", length: 256 },
        false,
        ["encrypt", "decrypt"],
      );
      keys.set(keyId, key);
    } finally {
      raw.fill(0);
    }
  }

  async function aesOp(mode, keyId, iv12, aad, data) {
    const key = keys.get(keyId);
    if (!key) throw new Error(`Unknown AES key: ${keyId}`);
    const alg = { name: "AES-GCM", iv: copyU8(iv12), additionalData: copyU8(aad), tagLength: 128 };
    return new Uint8Array(await getSubtle()[mode](alg, key, copyU8(data)));
  }

  const aesEncrypt = (keyId, iv12, aad, plain) => aesOp("encrypt", keyId, iv12, aad, plain);
  const aesDecrypt = (keyId, iv12, aad, cipher) => aesOp("decrypt", keyId, iv12, aad, cipher);
  const aesDrop = (keyId) => keys.delete(keyId);

  function destroy() {
    bcClose();
    for (const id of Array.from(sockets.keys())) wsClose(id);
    keys.clear();
  }

  return {
    bcOpen,
    bcSend,
    bcClose,
    wsOpen,
    wsSendText,
    wsSendBin,
    wsClose,
    aesImport,
    aesEncrypt,
    aesDecrypt,
    aesDrop,
    destroy,
  };
}
