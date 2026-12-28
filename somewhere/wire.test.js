import assert from "node:assert/strict";
import { createHash, createPrivateKey, createPublicKey, randomBytes, sign, verify } from "node:crypto";
import { test } from "node:test";

import * as wire from "./wire.js";
import { OP, PUBLIC, decode, encode, keysFrom, newKeys } from "./wire.js";

// The published seed of RFC 8032, test 1: a key everyone knows, for tests only.
const SEED = "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60";
const ADDRESS = "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a";
const keys = keysFrom(SEED);
const other = newKeys();
const PARENT = "ab".repeat(32);
const AT = 1_798_416_000_123;

const spki = (raw) =>
  createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), raw]), format: "der", type: "spki" });

// Builds events apart from encode, so that a wrong field can still carry a good signature.
function raw(change = {}) {
  const f = { version: 1, op: 1, flags: 1, at: BigInt(AT), from: ADDRESS, to: PUBLIC, parent: PUBLIC, payload: "hello", ...change };
  const payload = Buffer.from(f.payload);
  const head = Buffer.alloc(16);
  head[0] = f.version;
  head[1] = f.op;
  head.writeUInt16LE(f.flags, 2);
  head.writeUInt32LE(f.length ?? payload.length, 4);
  head.writeBigUInt64LE(f.at, 8);
  const signed = Buffer.concat([head, ...[f.from, f.to, f.parent].map((hex) => Buffer.from(hex, "hex"))]);
  const id = createHash("sha256").update(Buffer.concat([Buffer.from("somewhere-v1"), signed, payload])).digest();
  const key = createPrivateKey({
    key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(SEED, "hex")]),
    format: "der",
    type: "pkcs8",
  });
  const signature = f.signature ?? sign(null, id, key);
  return { id, signature, bytes: Buffer.concat([signed, signature, payload]) };
}

test("the exports are the ones in the spec", () => {
  assert.deepEqual(Object.keys(wire).sort(), ["OP", "PUBLIC", "decode", "encode", "keysFrom", "newKeys"]);
  assert.deepEqual({ ...OP }, { NOP: 0, SEND: 1, SUB: 2, UNSUB: 3, GET: 4, ACK: 5, DROP: 6 });
  assert.equal(PUBLIC, "0".repeat(64));
});

test("keys: a secret gives its address, and new ones differ", () => {
  assert.deepEqual(keys, { address: ADDRESS, secret: SEED });
  assert.deepEqual(keysFrom(other.secret), other);
  assert.notEqual(newKeys().secret, newKeys().secret);
  for (const bad of [undefined, "", SEED.toUpperCase(), SEED.slice(2), `${SEED}\n`]) assert.throws(() => keysFrom(bad), /64 lowercase hex/);
});

for (const [name, op] of Object.entries(OP)) {
  test(`round trip: ${name}`, () => {
    const { id, bytes } = encode({ op, to: other.address, parent: PARENT, text: `${name} é 🌍`, at: AT }, keys);
    const payload = Buffer.from(`${name} é 🌍`);
    assert.deepEqual(decode(bytes), { id, op, from: ADDRESS, to: other.address, parent: PARENT, text: `${name} é 🌍`, payload, at: AT, bytes });
    const empty = decode(encode({ op, to: PUBLIC }, keys).bytes);
    assert.deepEqual([empty.op, empty.to, empty.parent, empty.text, empty.payload.length], [op, PUBLIC, PUBLIC, null, 0]);
  });
}

test("payload bytes come back unchanged and are not called text", () => {
  const payload = Uint8Array.from([0xff, 0, 0xfe, 0x41]);
  const event = decode(encode({ op: OP.SEND, to: PUBLIC, payload }, keys).bytes);
  assert.equal(event.text, null);
  const none = decode(encode({ op: OP.SEND, to: PUBLIC, parent: null, text: null, payload }, keys).bytes);
  assert.deepEqual([none.parent, none.text, none.payload.length], [PUBLIC, null, 4]);
  assert.deepEqual([...event.payload], [...payload]);
});

test("text comes back exactly, a leading byte order mark and empty text too", () => {
  for (const text of ["\ufeffhi", "", "a\0b\r\n"]) assert.equal(decode(encode({ op: OP.SEND, to: PUBLIC, text }, keys).bytes).text, text);
});

test("the header is 176 bytes with every field at its offset", () => {
  const at = 0x0102030405_06; // each byte different, so a wrong order shows
  const { id, bytes } = encode({ op: OP.ACK, to: other.address, parent: PARENT, text: "x".repeat(0x102), at }, keys);
  assert.equal(bytes.length, 176 + 0x102);
  const hex = (from, to) => bytes.subarray(from, to).toString("hex");
  assert.equal(hex(0, 1), "01");
  assert.equal(hex(1, 2), "05");
  assert.equal(hex(2, 4), "0100");
  assert.equal(hex(4, 8), "02010000");
  assert.equal(hex(8, 16), "0605040302010000");
  assert.equal(hex(16, 48), ADDRESS);
  assert.equal(hex(48, 80), other.address);
  assert.equal(hex(80, 112), PARENT);
  assert.ok(verify(null, Buffer.from(id, "hex"), spki(Buffer.from(ADDRESS, "hex")), bytes.subarray(112, 176)));
  assert.equal(bytes.toString("utf8", 176), "x".repeat(0x102));
  assert.equal(encode({ op: OP.NOP, to: PUBLIC }, keys).bytes.length, 176);
});

test("the fixed vector, for other implementations to compare", () => {
  // SEND to PUBLIC, no parent, text "hello", at 1798416000123, signed by the RFC 8032 seed above.
  const id = "c84980591bc132dc7ea31ada2af8b2160b6217f8149d0b46d2be624c70b7b6f6";
  const signature =
    "fbe27e22bf1bed8cc0cc22229b784cafd5ef5055157f54f055852713133636d154439edb688e4b0128d03094bedf0b83e2978ff60626cc191784f4bdea6d3c0e";
  const made = encode({ op: OP.SEND, to: PUBLIC, text: "hello", at: AT }, keys);
  assert.equal(made.id, id);
  assert.equal(made.bytes.toString("hex", 112, 176), signature);
  const apart = raw();
  assert.equal(apart.id.toString("hex"), id);
  assert.deepEqual(apart.bytes, made.bytes);
});

test("any flipped bit in any byte makes it null", () => {
  const { bytes } = encode({ op: OP.SEND, to: other.address, parent: PARENT, text: "hello", at: AT }, keys);
  for (let i = 0; i < bytes.length; i += 1) {
    for (const mask of [1, 2, 4, 8, 16, 32, 64, 128, 0xff]) {
      const bad = Buffer.from(bytes);
      bad[i] ^= mask;
      assert.equal(decode(bad), null, `byte ${i}, mask ${mask}`);
    }
  }
});

test("truncated and over-long input is null", () => {
  const { bytes } = encode({ op: OP.SEND, to: PUBLIC, text: "hello" }, keys);
  for (let n = 0; n < bytes.length; n += 1) assert.equal(decode(bytes.subarray(0, n)), null);
  for (const extra of [1, 100, 5000]) assert.equal(decode(Buffer.concat([bytes, Buffer.alloc(extra)])), null);
});

test("wrong fields are null even when the signature is good", () => {
  assert.ok(decode(raw().bytes));
  const bad = [
    { version: 0 }, { version: 2 }, { op: 7 }, { op: 255 },
    { flags: 2 }, { flags: 3 }, { flags: 0x101 }, { flags: 0x8000 },
    { length: 0 }, { length: 4 }, { length: 6 }, { length: 0xffffffff },
    { payload: "x".repeat(4097) },
    { payload: Buffer.from([0xff]) }, { payload: Buffer.from([0xc3]) }, { payload: Buffer.from([0xed, 0xa0, 0x80]) }, { payload: Buffer.from([0xc0, 0x80]) },
    { at: 8_640_000_000_000_001n }, { at: 2n ** 64n - 1n },
  ];
  for (const change of bad) {
    const { id, signature, bytes } = raw(change);
    assert.ok(verify(null, id, spki(Buffer.from(ADDRESS, "hex")), signature));
    assert.equal(decode(bytes), null, String(Object.entries(change)).slice(0, 60));
  }
  assert.equal(decode(raw({ flags: 0, payload: Buffer.from([0xff]) }).bytes).text, null);
});

test("random bytes and things that aren't bytes are null, never an error", () => {
  for (let i = 0; i < 3000; i += 1) {
    const bytes = randomBytes(Math.floor(Math.random() * 4400));
    assert.equal(decode(bytes), null);
    // The same with a sound start, so that the later checks are reached as well.
    if (bytes.length < 176) continue;
    Buffer.from([1, i % 7, i % 2, 0]).copy(bytes);
    bytes.writeUInt32LE(bytes.length - 176, 4);
    bytes.writeBigUInt64LE(BigInt(AT), 8);
    assert.equal(decode(bytes), null);
  }
  for (const odd of [undefined, null, 5, "", "a".repeat(200), {}, [], { length: 176 }, new ArrayBuffer(176), new Uint16Array(176)]) {
    assert.equal(decode(odd), null);
  }
});

test("times stay exact to the millisecond", () => {
  for (const at of [0, 1, 999, 2 ** 32 - 1, 2 ** 32, 2 ** 32 + 1, AT, AT + 1, 8.64e15 - 1, 8.64e15]) {
    assert.equal(decode(encode({ op: OP.NOP, to: PUBLIC, at }, keys).bytes).at, at);
  }
  const before = Date.now();
  const { at } = decode(encode({ op: OP.NOP, to: PUBLIC }, keys).bytes);
  assert.ok(at >= before && at <= Date.now());
});

test("encode takes 4096 bytes and refuses more, counting bytes and not characters", () => {
  const send = (rest) => encode({ op: OP.SEND, to: PUBLIC, ...rest }, keys);
  assert.equal(decode(send({ text: "x".repeat(4096) }).bytes).text.length, 4096);
  assert.equal(decode(send({ payload: Buffer.alloc(4096) }).bytes).payload.length, 4096);
  assert.throws(() => send({ text: "x".repeat(4097) }), /too long by 1 bytes/);
  assert.throws(() => send({ payload: Buffer.alloc(5000) }), /too long by 904 bytes/);
  assert.throws(() => send({ text: "é".repeat(2049) }), /too long by 2 bytes/);
});

test("encode refuses wrong input with a plain message", () => {
  const good = { op: OP.SEND, to: PUBLIC, text: "hi" };
  for (const to of [undefined, null, "", "alice", "a".repeat(63), "a".repeat(65), "A".repeat(64), "g".repeat(64), `${PUBLIC}\n`]) {
    assert.throws(() => encode({ ...good, to }, keys), /to must be an address/);
  }
  for (const parent of ["", "xyz", "A".repeat(64)]) assert.throws(() => encode({ ...good, parent }, keys), /parent must be an event id/);
  for (const op of [undefined, -1, 7, 1.5, "1", "SEND"]) assert.throws(() => encode({ ...good, op }, keys), /op must be one of the seven/);
  for (const at of [-1, 1.5, NaN, Infinity, "5", 8.64e15 + 1]) assert.throws(() => encode({ ...good, at }, keys), /whole Unix milliseconds/);
  assert.throws(() => encode({ ...good, text: "\ud83c" }, keys), /whole characters/);
  assert.throws(() => encode({ ...good, text: 5 }, keys), /whole characters/);
  assert.throws(() => encode({ ...good, payload: Buffer.alloc(1) }, keys), /not both/);
  assert.throws(() => encode({ op: OP.SEND, to: PUBLIC, payload: "hi" }, keys), /must be bytes/);
  assert.throws(() => encode(good), /secret must be/);
  assert.throws(() => encode(good, { address: other.address, secret: SEED }), /doesn't belong/);
});

test("changing the caller's buffer afterwards doesn't change the event", () => {
  const { bytes } = encode({ op: OP.SEND, to: PUBLIC, text: "hello" }, keys);
  const event = decode(bytes);
  bytes.fill(0);
  assert.ok(decode(event.bytes));
  assert.equal(event.payload.toString(), "hello");
});

test("keys of small order, for which one signature fits many events, are refused", () => {
  const P = 2n ** 255n - 19n;
  const y8 = 0x05fc536d880238b13933c6d305acdfd5f098eff289f4c345b027b2c28f95e826n;
  const little = (n) => Buffer.from(n.toString(16).padStart(64, "0"), "hex").reverse();
  // R is the neutral point and S is zero: no secret went into this.
  const signature = Buffer.concat([little(1n), Buffer.alloc(32)]);
  // The last two are 0 and 1 again, written as y + P.
  for (const y of [0n, 1n, P - 1n, y8, P - y8, P, P + 1n]) {
    for (const sign of [0n, 1n]) {
      const key = little(y | (sign << 255n));
      let fits = 0;
      for (let i = 0; i < 400; i += 1) {
        const { id, bytes } = raw({ from: key.toString("hex"), at: BigInt(AT + i), signature });
        if (!verify(null, id, spki(key), signature)) continue;
        fits += 1;
        assert.equal(decode(bytes), null);
      }
      // Node itself says yes, so the refusal above is ours.
      assert.ok(fits > 1, `y ${y}, sign ${sign}: ${fits}`);
    }
  }
});
