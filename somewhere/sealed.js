// A message only one person can read: invitations and new room keys come so, on one's own address.
// The first byte says 2, then a key made for this one message, a nonce, and the encrypted event.

import { createDecipheriv, createHash, createPrivateKey, createPublicKey, diffieHellman, hkdfSync } from "node:crypto";
import { unpadded } from "./net.js";
import { OP, PUBLIC, decode } from "./wire.js";

const MARK = 2;
const LENGTH = 4333;
/** Node takes raw X25519 keys only inside these fixed DER wrappings. */
const SECRET_DER = Buffer.from("302e020100300506032b656e04220420", "hex");
const KEY_DER = Buffer.from("302a300506032b656e032100", "hex");

export const isSealed = (frame) => frame.length === LENGTH && frame[0] === MARK;

/** The X25519 pair that belongs to an Ed25519 secret, as everyone else works it out from the address. */
function exchangeKeys(secret) {
  const half = createHash("sha512").update(Buffer.from(secret, "hex")).digest().subarray(0, 32);
  const privateKey = createPrivateKey({ key: Buffer.concat([SECRET_DER, half]), format: "der", type: "pkcs8" });
  return { privateKey, raw: createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(KEY_DER.length) };
}

/** The event sealed to the owner of `keys`, or null for anything that isn't whole, theirs and signed. */
export function openSealed(keys, frame) {
  if (!isSealed(frame)) return null;
  const once = frame.subarray(1, 33);
  let plain;
  try {
    const mine = exchangeKeys(keys.secret);
    const publicKey = createPublicKey({ key: Buffer.concat([KEY_DER, once]), format: "der", type: "spki" });
    const shared = diffieHellman({ privateKey: mine.privateKey, publicKey });
    const key = Buffer.from(hkdfSync("sha256", shared, Buffer.concat([once, mine.raw]), "somewhere-seal-v1", 32));
    const decipher = createDecipheriv("chacha20-poly1305", key, frame.subarray(33, 45), { authTagLength: 16 });
    decipher.setAAD(Buffer.concat([frame.subarray(0, 33), Buffer.from(keys.address, "hex")]));
    decipher.setAuthTag(frame.subarray(-16));
    plain = Buffer.concat([decipher.update(frame.subarray(45, -16)), decipher.final()]);
  } catch {
    return null;
  }
  const event = decode(unpadded(plain));
  const isMine = event?.op === OP.SEND && event.to === keys.address && event.parent === PUBLIC && event.from !== keys.address;
  return isMine ? event : null;
}
