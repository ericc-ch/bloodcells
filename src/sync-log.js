// Versions every change to the workbook, so that people editing together end up with the same sheet.
//
// Each cell value, cell format, cell style, sheet name, sheet deletion, the tab order and the document
// name has a version: a Lamport clock plus the id of whoever wrote it. The highest version wins, whatever
// order changes arrive in. That works for single operations and for whole snapshots, which is what lets
// somebody catch up after a dropped connection without overwriting anything.
//
// What a sheet contained when it was created has no versions. It never changes under the same sheet id.

/** Payloads: see `keysOf`. The order of this list is the wire format. */
export const OP_TYPES = Object.freeze({
  EDIT_CELLS: "edit_cells", // { cells: [key, raw or ""][], formats: [key, format or null][], styles: [key, style or null][], rowCount }
  ADD_SHEET: "add_sheet", // { sheet }
  RENAME_SHEET: "rename_sheet", // { name }
  DELETE_SHEET: "delete_sheet", // {}
  ORDER_SHEETS: "order_sheets", // { order: sheetId[] }
  RENAME_DOC: "rename_doc", // { name }
});

const OP_TYPE_LIST = Object.values(OP_TYPES);
const BCS1_MAGIC = [0x42, 0x43, 0x53, 0x31]; // "BCS1"
const BCS1_VERSION = 2;
const HEADER_BYTES = 10; // magic, version (u16), count (u32)
const RECORD_BYTES = 15; // clock (u32), sheet id (u32), type (u8), client id length (u16), payload length (u32)

const textEnc = new TextEncoder();
const textDec = new TextDecoder("utf-8", { ignoreBOM: true });

export const cellKey = (sheetId, cell) => `cell:${sheetId}:${cell}`;
export const formatKey = (sheetId, cell) => `format:${sheetId}:${cell}`;
export const styleKey = (sheetId, cell) => `style:${sheetId}:${cell}`;
export const nameKey = (sheetId) => `name:${sheetId}`;
export const deletedKey = (sheetId) => `deleted:${sheetId}`;
export const ORDER_KEY = "order";
export const DOC_KEY = "doc";

function isNewer(a, b) {
  if (!b) return true;
  if (a.clock !== b.clock) return a.clock > b.clock;
  return a.clientId > b.clientId;
}

/** The version keys an operation writes. Adding a sheet writes none, because a new sheet has a new id. */
function keysOf({ type, sheetId, payload }) {
  switch (type) {
    case OP_TYPES.EDIT_CELLS:
      return [
        ...payload.cells.map(([k]) => cellKey(sheetId, k)),
        ...payload.formats.map(([k]) => formatKey(sheetId, k)),
        ...payload.styles.map(([k]) => styleKey(sheetId, k)),
      ];
    case OP_TYPES.RENAME_SHEET:
      return [nameKey(sheetId)];
    case OP_TYPES.DELETE_SHEET:
      return [deletedKey(sheetId)];
    case OP_TYPES.ORDER_SHEETS:
      return [ORDER_KEY];
    case OP_TYPES.RENAME_DOC:
      return [DOC_KEY];
    default:
      return [];
  }
}

export function encodeOpsBinary(ops) {
  const parts = ops.map((op) => ({
    op,
    client: textEnc.encode(op.clientId),
    payload: textEnc.encode(JSON.stringify(op.payload)),
  }));
  const size = parts.reduce((n, p) => n + RECORD_BYTES + p.client.byteLength + p.payload.byteLength, HEADER_BYTES);
  const out = new Uint8Array(size);
  const dv = new DataView(out.buffer);
  out.set(BCS1_MAGIC);
  dv.setUint16(4, BCS1_VERSION, true);
  dv.setUint32(6, parts.length, true);

  let p = HEADER_BYTES;
  for (const { op, client, payload } of parts) {
    dv.setUint32(p, op.clock, true);
    dv.setUint32(p + 4, op.sheetId, true);
    dv.setUint8(p + 8, OP_TYPE_LIST.indexOf(op.type));
    dv.setUint16(p + 9, client.byteLength, true);
    dv.setUint32(p + 11, payload.byteLength, true);
    p += RECORD_BYTES;
    out.set(client, p);
    p += client.byteLength;
    out.set(payload, p);
    p += payload.byteLength;
  }
  return out;
}

export function decodeOpsBinary(u8) {
  if (u8.byteLength < HEADER_BYTES || BCS1_MAGIC.some((b, i) => u8[i] !== b)) {
    throw new Error("Not a BCS1 message");
  }
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const version = dv.getUint16(4, true);
  if (version !== BCS1_VERSION) throw new Error(`Unsupported BCS1 version ${version}`);
  const count = dv.getUint32(6, true);
  const ops = [];
  let p = HEADER_BYTES;
  for (let i = 0; i < count; i++) {
    const clock = dv.getUint32(p, true);
    const sheetId = dv.getUint32(p + 4, true);
    const type = OP_TYPE_LIST[dv.getUint8(p + 8)];
    const clientLen = dv.getUint16(p + 9, true);
    const payloadLen = dv.getUint32(p + 11, true);
    p += RECORD_BYTES;
    const clientId = textDec.decode(u8.subarray(p, p + clientLen));
    p += clientLen;
    const payload = JSON.parse(textDec.decode(u8.subarray(p, p + payloadLen)));
    p += payloadLen;
    ops.push({ clock, clientId, sheetId, type, payload });
  }
  return ops;
}

export function createSyncLog({ clientId = crypto.randomUUID().slice(0, 13) } = {}) {
  let clock = 0;
  const versions = new Map(); // key -> { clock, clientId }
  const subscribers = new Set();

  /** Records the version if it beats the one we have. */
  const take = (key, version) => {
    if (!isNewer(version, versions.get(key))) return false;
    versions.set(key, version);
    return true;
  };

  return {
    get clock() {
      return clock;
    },

    /** Versions a change made here and hands it to the subscribers. */
    recordLocal(sheetId, type, payload) {
      clock += 1;
      const op = { clock, clientId, sheetId, type, payload };
      const version = { clock, clientId };
      for (const key of keysOf(op)) versions.set(key, version);
      for (const fn of subscribers) fn(op);
      return op;
    },

    /** Returns the part of somebody else's operation that is newer than what we have, or null. */
    acceptRemote(op) {
      clock = Math.max(clock, op.clock);
      const version = { clock: op.clock, clientId: op.clientId };
      const { sheetId, type, payload } = op;
      if (type === OP_TYPES.ADD_SHEET) return versions.has(deletedKey(sheetId)) ? null : op;
      if (type === OP_TYPES.EDIT_CELLS) {
        const cells = payload.cells.filter(([k]) => take(cellKey(sheetId, k), version));
        const formats = payload.formats.filter(([k]) => take(formatKey(sheetId, k), version));
        const styles = payload.styles.filter(([k]) => take(styleKey(sheetId, k), version));
        if (!cells.length && !formats.length && !styles.length) return null;
        return { ...op, payload: { ...payload, cells, formats, styles } };
      }
      return keysOf(op).every((key) => take(key, version)) ? op : null;
    },

    /** Takes over every version in a snapshot that is newer than ours, and returns those keys. */
    mergeVersions(remoteClock, remoteVersions) {
      clock = Math.max(clock, remoteClock);
      return Object.entries(remoteVersions)
        .filter(([key, version]) => take(key, version))
        .map(([key]) => key);
    },

    isDeleted(sheetId) {
      return versions.has(deletedKey(sheetId));
    },

    subscribe(fn) {
      subscribers.add(fn);
      return () => subscribers.delete(fn);
    },

    getVersions() {
      return Object.fromEntries(versions);
    },

    reset(nextClock = 0, nextVersions = {}) {
      clock = nextClock;
      versions.clear();
      for (const [key, version] of Object.entries(nextVersions)) versions.set(key, version);
    },
  };
}
