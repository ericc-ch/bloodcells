// Bloodcells Sync-Ready Operation Log (`BCS1` wire format + Lamport LWW)
// Pure ES module — zero React, zero network dependencies.
//
// Future `blood-web` `pkg/sync` integration (~20 lines of glue):
//   const unsub = engine.subscribeOps((op) => transport.send(encodeOpsBinary([op])));
//   transport.onMessage((bytes) => engine.applyRemoteOps(decodeOpsBinary(bytes)));
//   transport.onJoin(() => transport.sendSnapshot(engine.exportSnapshot()));

export const OP_TYPES = Object.freeze({
  SET_CELL: "set_cell",
  SET_CELLS_BATCH: "set_cells_batch",
  SET_FORMAT: "set_format",
  SET_STYLE: "set_style",
  ADD_SHEET: "add_sheet",
  RENAME_SHEET: "rename_sheet",
  DELETE_SHEET: "delete_sheet",
  DUPLICATE_SHEET: "duplicate_sheet",
  MOVE_SHEET: "move_sheet",
  IMPORT_CSV: "import_csv",
  SORT_ROWS: "sort_rows",
});

const OP_TYPE_LIST = Object.values(OP_TYPES);
const OP_TYPE_TO_ID = new Map(OP_TYPE_LIST.map((t, i) => [t, i + 1]));
const OP_ID_TO_TYPE = new Map(OP_TYPE_LIST.map((t, i) => [i + 1, t]));

const BCS1_MAGIC = [0x42, 0x43, 0x53, 0x31]; // "BCS1"
const BCS1_VERSION = 1;

const textEnc = new TextEncoder();
const textDec = new TextDecoder("utf-8", { ignoreBOM: true });

export function compareVersions(a, b) {
  const ac = a?.clock ?? 0;
  const bc = b?.clock ?? 0;
  if (ac !== bc) return ac - bc;
  const ai = String(a?.clientId ?? "");
  const bi = String(b?.clientId ?? "");
  if (ai === bi) return 0;
  return ai < bi ? -1 : 1;
}

export function generateClientId() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID().slice(0, 12);
  }
  return `bc-${Math.random().toString(36).slice(2, 10)}`;
}

export function encodeOpsBinary(ops) {
  const parts = [];
  let totalBytes = 8; // magic(4) + version(u16) + count(u16? -> actually u32 at offset 4? Keep: magic(4) + ver(u16) + flags(u16) + count(u32) = 12)
  totalBytes = 12;

  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    const typeId = OP_TYPE_TO_ID.get(op.type) || 0;
    const cidBytes = textEnc.encode(String(op.clientId || ""));
    const shBytes = textEnc.encode(String(op.sheetName || ""));
    const keyBytes = textEnc.encode(String(op.lwwKey || ""));
    const payloadBytes = textEnc.encode(JSON.stringify(op.payload ?? null));
    // seq(u32) + clock(u32) + sheetId(u32) + typeId(u8) + cidLen(u16) + shLen(u16) + keyLen(u16) + payloadLen(u32)
    const recLen = 4 + 4 + 4 + 1 + 2 + 2 + 2 + 4 + cidBytes.byteLength + shBytes.byteLength + keyBytes.byteLength + payloadBytes.byteLength;
    parts.push({ op, typeId, cidBytes, shBytes, keyBytes, payloadBytes });
    totalBytes += recLen;
  }

  const out = new Uint8Array(totalBytes);
  const dv = new DataView(out.buffer);
  out[0] = BCS1_MAGIC[0];
  out[1] = BCS1_MAGIC[1];
  out[2] = BCS1_MAGIC[2];
  out[3] = BCS1_MAGIC[3];
  dv.setUint16(4, BCS1_VERSION, true);
  dv.setUint16(6, 0, true);
  dv.setUint32(8, parts.length, true);

  let p = 12;
  for (let i = 0; i < parts.length; i++) {
    const { op, typeId, cidBytes, shBytes, keyBytes, payloadBytes } = parts[i];
    dv.setUint32(p, op.seq >>> 0, true); p += 4;
    dv.setUint32(p, op.clock >>> 0, true); p += 4;
    dv.setUint32(p, (op.sheetId ?? 0) >>> 0, true); p += 4;
    out[p++] = typeId & 0xff;
    dv.setUint16(p, cidBytes.byteLength, true); p += 2;
    dv.setUint16(p, shBytes.byteLength, true); p += 2;
    dv.setUint16(p, keyBytes.byteLength, true); p += 2;
    dv.setUint32(p, payloadBytes.byteLength, true); p += 4;
    if (cidBytes.byteLength) { out.set(cidBytes, p); p += cidBytes.byteLength; }
    if (shBytes.byteLength) { out.set(shBytes, p); p += shBytes.byteLength; }
    if (keyBytes.byteLength) { out.set(keyBytes, p); p += keyBytes.byteLength; }
    if (payloadBytes.byteLength) { out.set(payloadBytes, p); p += payloadBytes.byteLength; }
  }
  return out;
}

export function decodeOpsBinary(u8) {
  if (!(u8 instanceof Uint8Array) || u8.byteLength < 12) return [];
  if (
    u8[0] !== BCS1_MAGIC[0] ||
    u8[1] !== BCS1_MAGIC[1] ||
    u8[2] !== BCS1_MAGIC[2] ||
    u8[3] !== BCS1_MAGIC[3]
  ) {
    throw new Error("Invalid BCS1 magic header");
  }
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const ver = dv.getUint16(4, true);
  if (ver !== BCS1_VERSION) throw new Error(`Unsupported BCS1 version ${ver}`);
  const count = dv.getUint32(8, true);
  const ops = [];
  let p = 12;
  for (let i = 0; i < count && p + 23 <= u8.byteLength; i++) {
    const seq = dv.getUint32(p, true); p += 4;
    const clock = dv.getUint32(p, true); p += 4;
    const sheetId = dv.getUint32(p, true); p += 4;
    const typeId = u8[p++];
    const cidLen = dv.getUint16(p, true); p += 2;
    const shLen = dv.getUint16(p, true); p += 2;
    const keyLen = dv.getUint16(p, true); p += 2;
    const payloadLen = dv.getUint32(p, true); p += 4;
    if (p + cidLen + shLen + keyLen + payloadLen > u8.byteLength) break;
    const clientId = textDec.decode(u8.subarray(p, p + cidLen)); p += cidLen;
    const sheetName = textDec.decode(u8.subarray(p, p + shLen)); p += shLen;
    const lwwKey = textDec.decode(u8.subarray(p, p + keyLen)); p += keyLen;
    const payloadStr = textDec.decode(u8.subarray(p, p + payloadLen)); p += payloadLen;
    const type = OP_ID_TO_TYPE.get(typeId) || "";
    let payload = null;
    try { payload = JSON.parse(payloadStr); } catch {}
    ops.push({ seq, clock, clientId, sheetId, sheetName, type, lwwKey, payload, remote: true });
  }
  return ops;
}

function lwwKeyFor(sheetId, sheetName, type, payload) {
  const scope = sheetId ? String(sheetId) : String(sheetName || "");
  if (type === OP_TYPES.SET_CELL && payload?.cell) return `cell:${scope}:${payload.cell}`;
  if (type === OP_TYPES.SET_FORMAT && payload?.cell) return `fmt:${scope}:${payload.cell}`;
  if (type === OP_TYPES.SET_STYLE && payload?.cell) return `sty:${scope}:${payload.cell}`;
  if (type === OP_TYPES.RENAME_SHEET) return `sheet-name:${payload?.sheetId ?? scope}`;
  if (type === OP_TYPES.DELETE_SHEET) return `sheet-alive:${payload?.sheetId ?? scope}`;
  if (type === OP_TYPES.MOVE_SHEET) return `sheet-order`;
  return "";
}

export function createSyncLog({ clientId = generateClientId(), maxOps = 10000 } = {}) {
  let clock = 0;
  let seq = 0;
  const ops = [];
  const lww = new Map(); // lwwKey -> { clock, clientId }
  const subscribers = new Set();

  const trim = () => {
    if (ops.length > maxOps) ops.splice(0, ops.length - maxOps);
  };

  const notify = (op) => {
    for (const fn of subscribers) {
      try { fn(op); } catch (err) { console.error("sync-log subscriber error:", err); }
    }
  };

  return {
    get clientId() { return clientId; },
    get clock() { return clock; },
    get seq() { return seq; },
    get size() { return ops.length; },

    recordLocal(sheetId, sheetName, type, payload) {
      clock += 1;
      seq += 1;
      const key = lwwKeyFor(sheetId ?? 0, sheetName, type, payload);
      const op = {
        seq,
        clock,
        clientId,
        sheetId: sheetId ?? 0,
        sheetName: sheetName || "",
        type,
        lwwKey: key,
        payload,
      };
      if (key) lww.set(key, { clock: op.clock, clientId: op.clientId });
      ops.push(op);
      trim();
      notify(op);
      return op;
    },

    acceptRemote(op) {
      if (!op || !op.type) return { applied: false, op };
      const incomingClock = Number(op.clock) || 0;
      const incomingClient = String(op.clientId || "");
      const key = op.lwwKey || lwwKeyFor(op.sheetId ?? 0, op.sheetName, op.type, op.payload);
      if (key) {
        const prev = lww.get(key);
        if (prev && compareVersions({ clock: incomingClock, clientId: incomingClient }, prev) <= 0) {
          // Stale or tied-lost remote mutation; advance Lamport clock only.
          clock = Math.max(clock, incomingClock);
          return { applied: false, op };
        }
        lww.set(key, { clock: incomingClock, clientId: incomingClient });
      }
      clock = Math.max(clock, incomingClock) + 1;
      seq += 1;
      const stored = {
        seq,
        clock: incomingClock,
        clientId: incomingClient,
        sheetId: op.sheetId ?? 0,
        sheetName: op.sheetName || "",
        type: op.type,
        lwwKey: key,
        payload: op.payload,
        remote: true,
      };
      ops.push(stored);
      trim();
      return { applied: true, op: stored };
    },

    subscribe(fn) {
      subscribers.add(fn);
      return () => subscribers.delete(fn);
    },

    getOps(sinceSeq = 0) {
      if (!sinceSeq) return ops.slice();
      return ops.filter((o) => o.seq > sinceSeq);
    },

    getVersionMap() {
      return Object.fromEntries(lww.entries());
    },

    reset({ nextClock = 0, versionMap = null } = {}) {
      clock = nextClock;
      seq = 0;
      ops.length = 0;
      lww.clear();
      if (versionMap) {
        for (const [k, v] of Object.entries(versionMap)) lww.set(k, v);
      }
    },

    encodeBinary(list = ops) {
      return encodeOpsBinary(list);
    },

    decodeBinary(u8) {
      return decodeOpsBinary(u8);
    },
  };
}
