// One event as bytes: a 176-byte header, then the payload. See SPEC.md for every offset.
// Anyone can put anything on a topic, so decode gives null for what isn't valid and never throws.

import { createHash, createPrivateKey, createPublicKey, randomBytes, sign, verify } from "node:crypto";

export const OP = Object.freeze({ NOP: 0, SEND: 1, SUB: 2, UNSUB: 3, GET: 4, ACK: 5, DROP: 6 });

export const PUBLIC = "0".repeat(64);

const VERSION = 1;
const TEXT_FLAG = 1;
const SIGNED_HEADER = 112;
const HEADER = 176;
const MAX_PAYLOAD = 4096;
/** The latest time a JavaScript Date can hold: a later one would make toISOString throw in a reader. */
const MAX_TIME = 8.64e15;

const HEX32 = /^[0-9a-f]{64}$/;
const isHex32 = (value) => typeof value === "string" && HEX32.test(value);

// Node takes raw Ed25519 keys only inside these fixed DER wrappings.
const SEED_DER = Buffer.from("302e020100300506032b657004220420", "hex");
const KEY_DER = Buffer.from("302a300506032b6570032100", "hex");

const P = 2n ** 255n - 19n;
const Y_ORDER_8 = 0x05fc536d880238b13933c6d305acdfd5f098eff289f4c345b027b2c28f95e826n;
/** The y of every point of order 1, 2, 4 or 8; the sign bit gives the other half of them. */
const SMALL_ORDER_Y = new Set([0n, 1n, P - 1n, Y_ORDER_8, P - Y_ORDER_8]);

/**
 * Node's verify accepts keys of small order, and under those one fixed signature is good for
 * many events, so nobody has to hold a secret. It also accepts a second spelling of some keys.
 */
function isSoundKey(raw) {
  const y = BigInt(`0x${Buffer.from(raw).reverse().toString("hex")}`) & (2n ** 255n - 1n);
  return y < P && !SMALL_ORDER_Y.has(y);
}

const privateKey = (secret) =>
  createPrivateKey({ key: Buffer.concat([SEED_DER, Buffer.from(secret, "hex")]), format: "der", type: "pkcs8" });

const publicKey = (raw) => createPublicKey({ key: Buffer.concat([KEY_DER, raw]), format: "der", type: "spki" });

const idOf = (bytes) =>
  createHash("sha256").update("somewhere-v1").update(bytes.subarray(0, SIGNED_HEADER)).update(bytes.subarray(HEADER)).digest();

/** The keys a secret stands for. The error never repeats the secret. */
export function keysFrom(secret) {
  if (!isHex32(secret)) throw new Error("the secret must be 64 lowercase hex characters");
  const der = createPublicKey(privateKey(secret)).export({ format: "der", type: "spki" });
  return { address: der.subarray(KEY_DER.length).toString("hex"), secret };
}

export const newKeys = () => keysFrom(randomBytes(32).toString("hex"));

function payloadOf(text, payload) {
  if (text != null && payload != null) throw new Error("give text or payload, not both");
  if (text != null) {
    // Half an emoji would silently turn into another character on the way.
    if (typeof text !== "string" || !text.isWellFormed()) throw new Error("text must be a string of whole characters");
    return Buffer.from(text, "utf8");
  }
  if (payload == null) return Buffer.alloc(0);
  if (!(payload instanceof Uint8Array)) throw new Error("payload must be bytes");
  return Buffer.from(payload);
}

/** A signed event, or an error a person can act on. A `parent`, `text` or `payload` of null is the same as none. */
export function encode({ op, to, parent, text, payload, at = Date.now() }, keys) {
  parent ??= PUBLIC;
  if (!Object.values(OP).includes(op)) throw new Error("op must be one of the seven, from 0 to 6");
  if (!isHex32(to)) throw new Error("to must be an address: 64 lowercase hex characters");
  if (!isHex32(parent)) throw new Error("parent must be an event id: 64 lowercase hex characters");
  if (!Number.isInteger(at) || at < 0 || at > MAX_TIME) throw new Error("at must be a time in whole Unix milliseconds");
  const body = payloadOf(text, payload);
  if (body.length > MAX_PAYLOAD) {
    throw new Error(`too long by ${body.length - MAX_PAYLOAD} bytes: at most ${MAX_PAYLOAD} fit in one event`);
  }
  const { address, secret } = keysFrom(keys?.secret);
  if (keys.address !== address) throw new Error("the address doesn't belong to the secret");

  const bytes = Buffer.alloc(HEADER + body.length);
  bytes.writeUInt8(VERSION, 0);
  bytes.writeUInt8(op, 1);
  bytes.writeUInt16LE(text == null ? 0 : TEXT_FLAG, 2);
  bytes.writeUInt32LE(body.length, 4);
  bytes.writeBigUInt64LE(BigInt(at), 8);
  bytes.write(address, 16, "hex");
  bytes.write(to, 48, "hex");
  bytes.write(parent, 80, "hex");
  body.copy(bytes, HEADER);
  const id = idOf(bytes);
  sign(null, id, privateKey(secret)).copy(bytes, SIGNED_HEADER);
  return { id: id.toString("hex"), bytes };
}

/** The event in `bytes`, or null when anything about it isn't valid. */
export function decode(bytes) {
  try {
    return read(bytes);
  } catch {
    return null; // text that isn't UTF-8, or a sender that is no key at all
  }
}

function read(input) {
  if (!(input instanceof Uint8Array) || input.length < HEADER || input.length > HEADER + MAX_PAYLOAD) return null;
  // A copy, so that what was checked can't change afterwards in the caller's buffer.
  const bytes = Buffer.from(input);
  const op = bytes.readUInt8(1);
  const flags = bytes.readUInt16LE(2);
  if (bytes.readUInt8(0) !== VERSION || op > OP.DROP || (flags & ~TEXT_FLAG) !== 0) return null;
  if (bytes.readUInt32LE(4) !== bytes.length - HEADER) return null;
  const at = bytes.readBigUInt64LE(8);
  if (at > BigInt(MAX_TIME)) return null;

  const payload = bytes.subarray(HEADER);
  // ignoreBOM keeps a leading byte order mark, so the text is exactly what was signed.
  const text = flags === TEXT_FLAG ? new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(payload) : null;

  const sender = bytes.subarray(16, 48);
  if (!isSoundKey(sender)) return null;
  const id = idOf(bytes);
  if (!verify(null, id, publicKey(sender), bytes.subarray(SIGNED_HEADER, HEADER))) return null;
  return {
    id: id.toString("hex"),
    op,
    from: sender.toString("hex"),
    to: bytes.toString("hex", 48, 80),
    parent: bytes.toString("hex", 80, 112),
    text,
    payload,
    at: Number(at),
    bytes,
  };
}
