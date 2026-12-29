// Open rooms on Somewhere: who hosts which (public listings), and what is said in the ones entered.
// The same format as the app (its ROOMS.md). Holders' rooms need a proof from a wallet: only the app has that.
//
// Anyone can enter an open room and read it. The encryption only keeps out who doesn't have the listing.

import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { rename, rm, writeFile } from "node:fs/promises";
import { padded, unpadded } from "./net.js";
import { CLOCK_OFF_MS, HOUR, kindOf } from "./peer.js";
import { OP, PUBLIC, decode } from "./wire.js";

const HEX32 = /^[0-9a-f]{64}$/;
const DAY = 24 * HOUR;
const LISTED_FOR = 7 * DAY;
const PER_HOST = 5;
const MAX_LISTINGS = 200;
const MAX_DROPS = 1000;
const MAX_ENTERED = 20;
const MAX_POSTS = 300; // kept in one room
const MAX_SEEN = 3000; // ids in one room that aren't new when they come again
export const MAX_TEXT = 2000;
const RETRY_MS = 60_000;
const FRAME = 4301;
const MARK = Buffer.from([3]);
const CIPHER = "chacha20-poly1305";

const isId = (value) => typeof value === "string" && HEX32.test(value) && value !== PUBLIC;
const hex = (text) => Buffer.from(text, "hex");
const line = (text) => text.replace(/\s+/g, " ").trim();

/** Where a room is on the network, and the key to what is said there. */
export function wayOf({ host, room, key, kind = "open" }) {
  const tail = Buffer.concat([Buffer.from([kind === "open" ? 1 : 2]), hex(host), hex(room)]);
  const part = (label) => Buffer.from(hkdfSync("sha256", hex(key), Buffer.alloc(0), Buffer.concat([Buffer.from(label), tail]), 32));
  return { topic: part("somewhere-room-topic-v2").toString("hex"), secret: part("somewhere-room-message-v2") };
}

/** A signed event as it travels in a room: always the same length. */
export function lock({ topic, secret }, bytes, nonce = randomBytes(12)) {
  const cipher = createCipheriv(CIPHER, secret, nonce, { authTagLength: 16 });
  cipher.setAAD(Buffer.concat([MARK, hex(topic)]));
  return Buffer.concat([MARK, nonce, cipher.update(padded(bytes)), cipher.final(), cipher.getAuthTag()]);
}

/** The event in a frame, or null when it isn't one of this room's. */
export function unlock({ topic, secret }, frame) {
  if (frame.length !== FRAME || frame[0] !== MARK[0]) return null;
  let plain;
  try {
    const decipher = createDecipheriv(CIPHER, secret, frame.subarray(1, 13), { authTagLength: 16 });
    decipher.setAAD(Buffer.concat([MARK, hex(topic)]));
    decipher.setAuthTag(frame.subarray(-16));
    plain = Buffer.concat([decipher.update(frame.subarray(13, -16)), decipher.final()]);
  } catch {
    return null;
  }
  const event = decode(unpadded(plain));
  return event?.to === topic && [OP.SEND, OP.DROP].includes(event.op) ? event : null;
}

/** What a note says (JSON with `somewhere`), or null for anything else. */
function noteIn({ op, text }) {
  if (op !== OP.SEND || kindOf({ text, parent: PUBLIC }).kind === "post") return null;
  return JSON.parse(text);
}

/** The room a public event lists, or null. */
export function listingIn(event) {
  if (event.to !== PUBLIC || event.parent !== PUBLIC) return null;
  const said = noteIn(event);
  if (said?.somewhere !== "room" || !isId(said.room)) return null;
  const words = (value, most) => (typeof value === "string" && [...value].length <= most ? line(value) : null);
  const title = words(said.title, 60);
  const about = words(said.about ?? "", 200);
  if (!title || about === null) return null;
  if (said.kind === "open" ? !isId(said.key) : said.kind !== "holders" || said.key != null) return null;
  return { host: event.from, room: said.room, title, about, kind: said.kind, key: said.key ?? null, at: event.at, id: event.id };
}

function remember(map, key, value, most) {
  map.delete(key);
  map.set(key, value);
  if (map.size > most) map.delete(map.keys().next().value);
}

export class Rooms {
  #net;
  #peer;
  #file;
  #now;
  #listings = new Map(); // host + room → what the host said last
  #ended = new Map(); // host + room → the time up to which its listings were taken back
  #drops = new Map(); // id + host of a public DROP, until what it is about is heard
  #wanted = null; // the host whose listings must not be pushed out now
  #publicPast = null;
  #rooms = new Map(); // topic → a room entered
  #listeners = new Set();
  #saving = Promise.resolve();
  #saveTimer = null;
  #daily = null;
  #closed = false;

  /** `peer`: signs, and learns who claims which name. The caller closes `net` and `peer`. */
  static async open({ net, peer, file, now = Date.now }) {
    const rooms = new Rooms();
    Object.assign(rooms, { problem: null });
    rooms.#net = net;
    rooms.#peer = peer;
    rooms.#file = file;
    rooms.#now = now;
    rooms.#load();
    net.onMessage((bytes, topic) => rooms.#hear(bytes, topic));
    for (const topic of rooms.#rooms.keys()) await net.subscribe(topic);
    rooms.#daily = setInterval(() => rooms.#sayHere(), HOUR);
    rooms.#daily.unref();
    return rooms;
  }

  /** Calls `fn` with each new message of someone else in a room. */
  on(fn) {
    this.#listeners.add(fn);
  }

  /** Hears what was said while this wasn't running. A node that has just started may need a few tries. */
  async catchUp(tries = 10) {
    const missing = [];
    for (const room of this.#rooms.values()) await this.#past(room, true).catch(() => missing.push(room));
    if (missing.length && tries > 1 && !this.#closed) setTimeout(() => this.catchUp(tries - 1), RETRY_MS).unref();
  }

  // --- the rooms there are ---

  /** Asks the network's stores for the listings of the last day, once: later ones are heard. */
  async look(host = null) {
    this.#wanted = host;
    // Not again for a while, unless it failed. A host lists its room once a day.
    this.#publicPast ??= this.#net.past(PUBLIC, { since: this.#now() - DAY - HOUR }).then(
      (messages) => messages.forEach((bytes) => this.#hearPublic(bytes)),
      (error) => {
        this.#publicPast = null;
        throw error;
      },
    );
    await this.#publicPast;
  }

  /** The rooms listed now, the newest first. */
  listed(host) {
    const now = this.#now();
    const count = new Map();
    return [...this.#listings.values()]
      .filter((one) => (!host || one.host === host) && one.at > now - LISTED_FOR && one.at <= now + CLOCK_OFF_MS)
      .sort((a, b) => b.at - a.at)
      .filter((one) => {
        count.set(one.host, (count.get(one.host) ?? 0) + 1);
        return count.get(one.host) <= PER_HOST;
      });
  }

  #hearPublic(bytes) {
    const event = decode(bytes);
    if (event?.to !== PUBLIC) return;
    if (event.op === OP.DROP) {
      const about = [...this.#listings].find(([, one]) => one.id === event.parent && one.host === event.from);
      if (about) this.#end(about[0], about[1].at);
      else remember(this.#drops, event.parent + event.from, 1, MAX_DROPS);
      return;
    }
    if (event.op !== OP.SEND) return;
    this.#peer.learn(event);
    const one = listingIn(event);
    if (!one) return;
    const place = one.host + one.room;
    if (this.#drops.has(one.id + one.host)) this.#end(place, one.at);
    if (one.at <= Math.max(this.#listings.get(place)?.at ?? 0, this.#ended.get(place) ?? 0)) return;
    this.#listings.set(place, one);
    while (this.#listings.size > MAX_LISTINGS) {
      const safe = (host) => host === this.#wanted || this.#peer.following().includes(host);
      const oldest = [...this.#listings].filter(([, { host }]) => !safe(host)).sort(([, a], [, b]) => a.at - b.at)[0];
      if (!oldest) break;
      this.#listings.delete(oldest[0]);
    }
  }

  /** The listings of a room up to this time don't count any more. */
  #end(place, at) {
    remember(this.#ended, place, Math.max(at, this.#ended.get(place) ?? 0), MAX_DROPS);
    if (this.#listings.get(place)?.at <= at) this.#listings.delete(place);
  }

  // --- the ones entered ---

  /** The rooms this one is in. */
  entered() {
    return [...this.#rooms.values()].map((room) => this.#show(room));
  }

  #show({ topic, host, room, title, about, closed, posts }) {
    return { topic, host, room, title, about, closed, messages: posts.size };
  }

  /** Enters a listed open room. `name`: one's own name, said there. */
  async enter({ host, room, title, about, kind, key }, name) {
    if (kind !== "open") throw new Error("that room is for holders of an NFT: only the Somewhere app can enter it");
    const way = wayOf({ host, room, key });
    const had = this.#rooms.get(way.topic);
    if (had) return this.#show(had);
    if (this.#rooms.size >= MAX_ENTERED) throw new Error(`you are in ${MAX_ENTERED} rooms already: leave one first`);
    const entered = { ...way, host, room, title, about, key, name, hereAt: 0, closed: false, posts: new Map(), drops: new Map(), seen: new Map() };
    this.#rooms.set(way.topic, entered);
    try {
      await this.#net.subscribe(way.topic);
    } catch (error) {
      this.#rooms.delete(way.topic);
      throw error;
    }
    await this.#save();
    await this.#past(entered, false).catch(() => {});
    await this.#here(entered).catch(() => {}); // said again within the hour
    return this.#show(entered);
  }

  async leave(topic) {
    const room = this.#room(topic);
    if (!room.closed) await this.#publish(room, { text: JSON.stringify({ somewhere: "bye" }) }).catch(() => {});
    this.#rooms.delete(topic);
    await this.#save();
    await this.#net.unsubscribe(topic).catch(() => {});
  }

  /** Says something in a room. `parent`: the message it answers. */
  async say(topic, text, parent) {
    const room = this.#room(topic);
    if (room.closed) throw new Error("the host closed that room");
    if ([...text].length > MAX_TEXT) throw new Error(`too long: at most ${MAX_TEXT} characters in a room`);
    if (kindOf({ text, parent: parent ?? PUBLIC }).kind !== "post") throw new Error("nobody would see that: write plain text");
    const event = await this.#publish(room, { text, parent });
    this.#keep(room, event);
    await this.#save();
    return event.id;
  }

  /** Takes back a message of one's own. */
  async drop(id) {
    const event = this.find(id);
    if (event?.from !== this.#peer.address) throw new Error("only a message you sent can be dropped");
    const room = this.#room(event.to);
    const { id: dropId } = await this.#publish(room, { op: OP.DROP, parent: id });
    room.posts.delete(id);
    await this.#save();
    return dropId;
  }

  /** The messages of one room, or of all, in the order they were heard. */
  events(topic) {
    const rooms = topic ? [this.#room(topic)] : [...this.#rooms.values()];
    return rooms.flatMap((room) => [...room.posts.values()].map((event) => this.#dress(room, event)));
  }

  find(id) {
    return this.events().find((event) => event.id === id);
  }

  #dress({ room, title }, event) {
    return { ...event, delivered: false, clockOff: event.at > this.#now() + CLOCK_OFF_MS, inRoom: { room, title } };
  }

  #room(topic) {
    const room = this.#rooms.get(topic);
    if (!room) throw new Error("you aren't in that room");
    return room;
  }

  async #publish(room, fields) {
    const { bytes } = this.#peer.sign({ op: OP.SEND, to: room.topic, ...fields });
    await this.#net.publish(room.topic, lock(room, bytes));
    return decode(bytes);
  }

  async #here(room) {
    if (!room.name) return;
    await this.#publish(room, { text: JSON.stringify({ somewhere: "here", name: room.name }) });
    room.hereAt = this.#now();
    await this.#save();
  }

  #sayHere() {
    for (const room of this.#rooms.values()) {
      if (!room.closed && this.#now() - room.hereAt >= DAY) this.#here(room).catch(() => {});
    }
  }

  /** `tell`: whether what is new counts as just said. */
  async #past(room, tell) {
    const events = (await this.#net.past(room.topic, { pages: 4 })).map((frame) => unlock(room, frame)).filter(Boolean);
    for (const event of events.sort((a, b) => a.at - b.at)) this.#hearInside(room, event, tell);
  }

  #hear(bytes, topic) {
    if (this.#closed) return;
    if (topic === PUBLIC) return this.#hearPublic(bytes);
    const room = this.#rooms.get(topic);
    const event = room && unlock(room, bytes);
    if (event) this.#hearInside(room, event, true);
  }

  #hearInside(room, event, tell) {
    const { id, from, parent, text } = event;
    if (room.seen.has(id) || room.posts.has(id) || this.#peer.isMuted(from)) return;
    remember(room.seen, id, 1, MAX_SEEN);
    this.#saveSoon();
    if (event.op === OP.DROP) {
      if (room.posts.get(parent)?.from === from) room.posts.delete(parent);
      remember(room.drops, parent + from, 1, MAX_SEEN);
      return;
    }
    const note = noteIn(event);
    if (note) {
      if (note.somewhere === "here") this.#peer.learn(event);
      if (note.somewhere === "closed" && from === room.host) room.closed = true;
      return;
    }
    if (room.drops.has(id + from) || !text?.trim() || [...text].length > MAX_TEXT) return;
    this.#keep(room, event);
    if (tell && from !== this.#peer.address) for (const fn of this.#listeners) fn(this.#dress(room, event));
  }

  #keep(room, event) {
    remember(room.seen, event.id, 1, MAX_SEEN);
    remember(room.posts, event.id, event, MAX_POSTS);
  }

  // --- the file ---

  #load() {
    let kept;
    try {
      kept = JSON.parse(readFileSync(this.#file, "utf8"));
    } catch (error) {
      if (error.code === "ENOENT") return;
      throw new Error(`can't read ${this.#file}: ${error.message}`);
    }
    for (const { posts, drops, seen, ...one } of kept.rooms) {
      const room = { ...one, ...wayOf(one), drops: new Map(drops.map((d) => [d, 1])), seen: new Map(seen.map((id) => [id, 1])), posts: new Map() };
      for (const bytes of posts) {
        const event = decode(Buffer.from(bytes, "base64"));
        if (event) room.posts.set(event.id, event);
      }
      this.#rooms.set(room.topic, room);
    }
  }

  #save() {
    this.#saving = this.#saving.then(async () => {
      const rooms = [...this.#rooms.values()].map(({ topic, secret, posts, drops, seen, ...one }) => ({
        ...one, posts: [...posts.values()].map(({ bytes }) => bytes.toString("base64")), drops: [...drops.keys()], seen: [...seen.keys()],
      }));
      try {
        await rm(`${this.#file}.new`, { force: true }); // a leftover would keep its own file mode
        await writeFile(`${this.#file}.new`, JSON.stringify({ rooms }), { mode: 0o600 });
        await rename(`${this.#file}.new`, this.#file);
        this.problem = null;
      } catch (error) {
        this.problem = `can't save the rooms: ${error.message}`;
      }
    });
    return this.#saving;
  }

  #saveSoon() {
    if (this.#closed || this.#saveTimer) return;
    this.#saveTimer = setTimeout(() => {
      this.#saveTimer = null;
      this.#save();
    }, 1000).unref();
  }

  async close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#listeners.clear();
    clearInterval(this.#daily);
    clearTimeout(this.#saveTimer);
    await this.#save();
  }
}
