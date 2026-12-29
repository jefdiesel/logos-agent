// A tiny in-memory network with the methods of net.js, for the tests of the peer and the CLI.
// It also remembers everything published, so that a test can count messages and play them back.

import { createCipheriv, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes } from "node:crypto";
import { padded } from "./net.js";
import { encode, OP } from "./wire.js";

const P = 2n ** 255n - 19n;
const powerOf = (base, exponent) => {
  let out = 1n;
  for (let b = base % P, e = exponent; e > 0n; e >>= 1n, b = (b * b) % P) if (e & 1n) out = (out * b) % P;
  return out;
};
const numberOf = (bytes) => BigInt(`0x${Buffer.from(bytes).reverse().toString("hex")}`);

/** An address as an X25519 key: (1 + y) / (1 - y). */
function exchangeOf(address) {
  const y = numberOf(Buffer.from(address, "hex")) & (2n ** 255n - 1n);
  const u = ((1n + y) * powerOf(P + 1n - y, P - 2n)) % P;
  return Buffer.from(u.toString(16).padStart(64, "0"), "hex").reverse();
}

/** A note sealed to one person, as the app sends `welcome` and `invite`. The kit itself never sends any. */
export function sealTo(to, note, keys, at, more = {}) {
  const { bytes } = encode({ op: OP.SEND, to, text: JSON.stringify(note), at, ...more }, keys);
  const pair = generateKeyPairSync("x25519");
  const once = pair.publicKey.export({ format: "der", type: "spki" }).subarray(12);
  const theirs = exchangeOf(to);
  const publicKey = createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b656e032100", "hex"), theirs]), format: "der", type: "spki" });
  const shared = diffieHellman({ privateKey: pair.privateKey, publicKey });
  const key = Buffer.from(hkdfSync("sha256", shared, Buffer.concat([once, theirs]), "somewhere-seal-v1", 32));
  const [head, nonce] = [Buffer.concat([Buffer.from([2]), once]), randomBytes(12)];
  const cipher = createCipheriv("chacha20-poly1305", key, nonce, { authTagLength: 16 });
  cipher.setAAD(Buffer.concat([head, Buffer.from(to, "hex")]));
  return Buffer.concat([head, nonce, cipher.update(padded(bytes)), cipher.final(), cipher.getAuthTag()]);
}

export function standInNet() {
  const joined = new Set();
  const published = [];
  let busy = 0;
  return {
    published,
    /** Resolves once nothing is on its way and nothing more was said in answer. */
    async quiet() {
      for (let calm = 0; calm < 10; calm += 1) { // on a busy computer a file takes a while to write
        const before = published.length;
        await new Promise((done) => setTimeout(done, 5));
        if (busy || published.length !== before) calm = -1;
      }
    },
    join() {
      const topics = new Set();
      const listeners = [];
      const me = { topics, hear: (bytes, topic) => topics.has(topic) && listeners.forEach((fn) => fn(bytes, topic)) };
      joined.add(me);
      const net = {
        topics,
        failing: false,
        subscribe: async (topic) => void topics.add(topic),
        unsubscribe: async (topic) => void topics.delete(topic),
        async publish(topic, bytes) {
          if (net.failing) throw new Error("the network is away");
          published.push({ topic, bytes: Buffer.from(bytes) });
          busy += 1;
          setImmediate(() => {
            for (const each of [...joined]) each.hear(Buffer.from(bytes), topic);
            busy -= 1;
          });
        },
        past: async (topic) => published.filter((one) => one.topic === topic).map((one) => Buffer.from(one.bytes)),
        onMessage: (fn) => void listeners.push(fn),
        close: async () => void joined.delete(me),
      };
      return net;
    },
  };
}
