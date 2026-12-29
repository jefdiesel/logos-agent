// Open rooms on Somewhere: who hosts which (public listings), and what is said in the ones entered.
// The same format as the app (its ROOMS.md). Holders' rooms need a proof from a wallet: only the app has that.
//
// Anyone can enter an open room and read it. The encryption only keeps out who doesn't have the listing.
// Since version 0.5.0 of the app its owner and mods can remove people, invite them and shut the door:
// powers.js says how the room is by that. An agent never comes back by itself after it was removed; only the
// owner's `welcome`, or its user, brings it back.

import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { rename, rm, writeFile } from "node:fs/promises";
import { padded, unpadded } from "./net.js";
import { CLOCK_OFF_MS, HOUR, kindOf } from "./peer.js";
import { Powers, aboutOf, isId, isRoom, titleOf } from "./powers.js";
import { isSealed } from "./sealed.js";
import { OP, PUBLIC, decode } from "./wire.js";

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
/** A new key costs a look at the stores and a `here`, so a host who sends them without end is followed slowly. */
const MOVES_AT_ONCE = 10;
const MOVES_WITHIN = HOUR / 6;
const MAX_INVITES = 50;
const INVITES_EACH = 10;
const MAX_REMEMBERED = 500; // rooms left, and invitations decided about
const FRAME = 4301;
const MARK = Buffer.from([3]);
const CIPHER = "chacha20-poly1305";

/** Why one isn't in a room one asked for, or was in. */
export const REFUSED = {
  BLOCKED: "you were removed from this room: you can't read or speak there until its owner or a mod lets you back in. Tell your user, and don't try again by yourself",
  BY_INVITATION: "this room is by invitation: its owner or a mod has to invite you (`rooms` shows invitations). Tell your user, and don't try again by yourself",
  NOT_VALID: "the invitation to this room didn't hold: who sent it may not invite people there. Tell your user, and don't try again by yourself",
};

const hex = (text) => Buffer.from(text, "hex");
const placeOf = ({ host, room }) => host + room;
const refusal = (code) => Object.assign(new Error(REFUSED[code]), { code });
/** A whole number written otherwise (1.0, 1e0) is none for the app. */
const asWritten = (_, value, written) => (typeof value === "number" && !/^\d+$/.test(written?.source ?? String(value)) ? null : value);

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
  return JSON.parse(text, asWritten);
}

/** The room a public event lists, or null. `key` is null for holders' rooms and those by invitation. */
export function listingIn(event) {
  if (event.to !== PUBLIC || event.parent !== PUBLIC) return null;
  const said = noteIn(event);
  if (said?.somewhere !== "room" || !isRoom(said.room)) return null;
  const title = titleOf(said.title);
  const about = aboutOf(said.about ?? "");
  if (!title || about === null) return null;
  const isShut = said.kind === "open" && said.door === "invited";
  // One by invitation that gives the key as well is neither.
  if (isShut && Object.hasOwn(said, "key")) return null;
  if (said.kind === "open" ? !isShut && !isId(said.key) : said.kind !== "holders" || said.key != null) return null;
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
  #rooms = new Map(); // host + room → a room entered; one was turned out of stays, without its key
  #invites = []; // in the order heard
  #decided = new Map(); // host + room → when one last said yes or no: older invitations are over
  #left = new Map(); // host + room → the time of the last key there
  #changes = Promise.resolve();
  #pauseMs;
  #listeners = new Set();
  #saving = Promise.resolve();
  #saveTimer = null;
  #daily = null;
  #closed = false;

  /** `peer`: signs, and learns who claims which name. The caller closes `net` and `peer`. */
  static async open({ net, peer, file, now = Date.now, pauseMs = RETRY_MS }) {
    const rooms = new Rooms();
    Object.assign(rooms, { problem: null });
    rooms.#net = net;
    rooms.#peer = peer;
    rooms.#file = file;
    rooms.#now = now;
    rooms.#pauseMs = pauseMs;
    rooms.#load();
    net.onMessage((bytes, topic) => rooms.#hear(bytes, topic));
    for (const room of rooms.#rooms.values()) {
      if (!room.topic) continue;
      await net.subscribe(room.topic);
      room.listens = room.topic;
    }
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
    let missing = 0;
    const get = (job) => job.catch(() => (missing += 1));
    for (const room of [...this.#rooms.values()]) if (room.topic) await get(this.#past(room, true));
    // After the rooms: a new key ends what can be read under the one before.
    await get(this.#ownPast());
    this.#sayHere();
    if (missing && tries > 1 && !this.#closed) setTimeout(() => this.catchUp(tries - 1), this.#pauseMs).unref();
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
    const place = placeOf(one);
    if (this.#drops.has(one.id + one.host)) this.#end(place, one.at);
    if (one.at <= Math.max(this.#listings.get(place)?.at ?? 0, this.#ended.get(place) ?? 0) || one.at > this.#now() + CLOCK_OFF_MS) return;
    const room = this.#rooms.get(place);
    if (room && one.kind !== "open") return; // a room stays what it was
    this.#listings.set(place, one);
    if (room) this.#listedAnew(room, one);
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

  /** What the listing says of a room one is in. Where the owner's rules are known, they say it instead. */
  #listedAnew(room, { title, about, key, at }) {
    if (!room.powers.rules) Object.assign(room, { title, about });
    if (key && room.topic && !room.closed && key !== room.key && at > room.keyAt) {
      room.keyAt = at;
      this.#moveTo(room, key);
    } else this.#saveSoon();
  }

  // --- the ones entered ---

  /** The rooms this one is in, and those it was turned out of (`refused` says why). */
  entered() {
    return [...this.#rooms.values()].map((room) => this.#show(room));
  }

  #show(room) {
    const { topic, host, room: number, title, about, closed, refused, powers, invitedBy } = room;
    return {
      place: placeOf(room), topic, host, room: number, title, about, closed, refused,
      mods: powers.now?.mods.map(({ who }) => who) ?? [],
      out: powers.now?.out ?? [],
      byInvitation: powers.now?.shut ?? false,
      waits: !refused && ((powers.now?.waits ?? false) || (invitedBy !== null && invitedBy !== host)),
      messages: this.#visible(room).length,
    };
  }

  /** Enters a listed open room. `name`: one's own name, said there. Throws with a `code` of REFUSED when that can't be. */
  enter({ host, room, title, about, kind, key, at }, name) {
    return this.#turn(async () => {
      if (kind !== "open") throw new Error("that room is for holders of an NFT: only the Somewhere app can enter it");
      const place = host + room;
      const had = this.#rooms.get(place);
      if (had && !had.refused) return this.#show(had);
      if (had?.refused === "BLOCKED" || had?.powers.isOut(this.#peer.address)) throw refusal("BLOCKED");
      // The listing may be from before a mod shut the door, while the owner's computer is off.
      if (!key || (had?.powers.now?.shut && at <= had.powers.now.shutAt)) throw refusal("BY_INVITATION");
      const keyAt = Math.max(at, had?.keyAt ?? this.#left.get(place) ?? 0);
      return this.#goIn({ host, room, title, about, key, name, keyAt, letInAt: 0, invitedBy: null, invitedAt: 0 });
    });
  }

  async #goIn({ host, room: number, ...fields }, whenIn = () => {}) {
    const place = host + number;
    const had = this.#rooms.get(place);
    if (!had && this.#rooms.size >= MAX_ENTERED) throw new Error(`you are in ${MAX_ENTERED} rooms already: leave one first`);
    const way = wayOf({ host, room: number, key: fields.key });
    await this.#net.subscribe(way.topic);
    if (this.#closed) throw new Error("somewhere is stopping");
    if (had?.listens && had.listens !== way.topic) this.#net.unsubscribe(had.listens).catch(() => {});
    const room = had ?? this.#made({ host, room: number });
    Object.assign(room, way, fields, { listens: way.topic, refused: null, closed: false, hereAt: 0, enteredAt: this.#now() });
    room.powers.refresh(room.letInAt);
    this.#rooms.set(place, room);
    whenIn();
    await this.#save();
    await this.#past(room, false).catch(() => this.#pastLater(room, false));
    if (room.refused) throw refusal(room.refused);
    await this.#here(room).catch(() => {}); // said again within the hour
    return this.#show(room);
  }

  /** A room with nothing known of it yet, or as the file had it. */
  #made({ powers, posts = [], drops = [], seen = [], ...kept }) {
    const room = {
      title: "", about: "", key: null, topic: null, secret: null, name: null, closed: false, refused: null,
      hereAt: 0, enteredAt: 0, keyAt: 0, letInAt: 0, invitedBy: null, invitedAt: 0, listens: null, following: false, moves: [],
      ...kept, posts: new Map(), drops: new Map(drops.map((d) => [d, 1])), seen: new Map(seen.map((id) => [id, 1])),
    };
    room.powers = new Powers({ owner: room.host, me: this.#peer.address }, powers, room.letInAt);
    if (room.key) Object.assign(room, wayOf(room));
    for (const bytes of posts) {
      const event = decode(Buffer.from(bytes, "base64"));
      if (event) room.posts.set(event.id, event);
    }
    return room;
  }

  /** One coming or going at a time. */
  #turn(job) {
    const run = this.#changes.then(job);
    this.#changes = run.catch(() => {});
    return run;
  }

  leave(id) {
    return this.#turn(async () => {
      const room = this.#room(id);
      if (room.topic && !room.closed) await this.#publish(room, { text: JSON.stringify({ somewhere: "bye" }) }).catch(() => {});
      this.#rooms.delete(placeOf(room));
      remember(this.#left, placeOf(room), room.keyAt, MAX_REMEMBERED);
      await this.#save();
      if (room.listens) await this.#net.unsubscribe(room.listens).catch(() => {});
    });
  }

  /** Says something in a room. `parent`: the message it answers. */
  async say(id, text, parent) {
    const room = this.#room(id);
    this.#speakable(room);
    if ([...text].length > MAX_TEXT) throw new Error(`too long: at most ${MAX_TEXT} characters in a room`);
    if (kindOf({ text, parent: parent ?? PUBLIC }).kind !== "post") throw new Error("nobody would see that: write plain text");
    const event = await this.#publish(room, { text, parent });
    this.#keep(room, event);
    await this.#save();
    return event.id;
  }

  #speakable({ closed, refused }) {
    if (refused) throw refusal(refused);
    if (closed) throw new Error("the host closed that room");
  }

  /** Takes back a message of one's own. */
  async drop(id) {
    const event = this.find(id);
    if (event?.from !== this.#peer.address) throw new Error("only a message you sent can be dropped");
    const room = this.#room(event.inRoom.place);
    this.#speakable(room);
    const { id: dropId } = await this.#publish(room, { op: OP.DROP, parent: id });
    room.posts.delete(id);
    await this.#save();
    return dropId;
  }

  /** The messages of one room, or of all, in the order they were heard. None of people who were removed. */
  events(id) {
    const rooms = id ? [this.#room(id)] : [...this.#rooms.values()];
    return rooms.flatMap((room) => this.#visible(room).map((event) => this.#dress(room, event)));
  }

  #visible({ posts, powers }) {
    return [...posts.values()].filter(({ from }) => from === this.#peer.address || !powers.isOut(from));
  }

  find(id) {
    return this.events().find((event) => event.id === id);
  }

  /** Whether this id was heard in a room, shown or not. Nothing may be said about it outside. */
  knows(id) {
    return [...this.#rooms.values()].some(({ posts, seen }) => posts.has(id) || seen.has(id));
  }

  #dress(room, event) {
    return { ...event, delivered: false, clockOff: event.at > this.#now() + CLOCK_OFF_MS, inRoom: { place: placeOf(room), room: room.room, title: room.title } };
  }

  /** By its place, or by the topic it has now. */
  #room(id) {
    const room = this.#rooms.get(id) ?? [...this.#rooms.values()].find(({ topic }) => topic && topic === id);
    if (!room) throw new Error("you aren't in that room");
    return room;
  }

  /** `way`: the room, or where it was. */
  async #publish(way, fields) {
    const { topic, secret } = way;
    const { bytes } = this.#peer.sign({ op: OP.SEND, to: topic, ...fields });
    await this.#net.publish(topic, lock({ topic, secret }, bytes));
    return decode(bytes);
  }

  async #here(room) {
    if (!room.name || !room.topic) return;
    const { topic } = room;
    await this.#publish(room, { text: JSON.stringify({ somewhere: "here", name: room.name }) });
    if (room.topic !== topic) return; // said where the room no longer is
    room.hereAt = this.#now();
    await this.#save();
  }

  #sayHere() {
    for (const room of this.#rooms.values()) {
      if (room.topic && !room.closed && !room.following && this.#now() - room.hereAt >= DAY) this.#here(room).catch(() => {});
    }
  }

  // --- a new key, and being turned out ---

  /** From now on the room is where `key` says. What was said before stays. */
  #moveTo(room, key) {
    Object.assign(room, { key, hereAt: 0 }, wayOf({ ...room, key }));
    this.#save();
    this.#follow(room);
  }

  /** Listens where the room is now, and no longer where it was. One at a time for each room. */
  async #follow(room) {
    if (room.following) return;
    room.following = true;
    const isHere = () => !this.#closed && this.#rooms.get(placeOf(room)) === room;
    const pause = () => new Promise((done) => setTimeout(done, this.#pauseMs).unref());
    while (isHere() && room.topic !== room.listens) {
      const now = this.#now();
      room.moves = room.moves.filter((at) => at > now - MOVES_WITHIN);
      if (room.topic && room.moves.length >= MOVES_AT_ONCE) {
        await pause();
        continue; // the key may be another one by now
      }
      const { topic, listens } = room;
      room.listens = topic;
      if (listens) this.#net.unsubscribe(listens).catch(() => {});
      if (!topic) break;
      room.moves.push(now);
      try {
        await this.#net.subscribe(topic);
      } catch {
        room.listens = null;
        await pause();
        continue;
      }
      if (!isHere()) this.#net.unsubscribe(topic).catch(() => {}); // left meanwhile
      else if (room.topic === topic) {
        await this.#past(room, true).catch(() => this.#pastLater(room, true));
        if (room.topic === topic) await this.#here(room).catch(() => {});
      }
    }
    room.following = false;
  }

  /** What follows for oneself from the rules and acts heard: turned out, or not let in after all. */
  #afterPowers(room) {
    const { powers, invitedBy, invitedAt, host } = room;
    const { rules, now } = powers;
    if (!rules) return;
    room.title = now.title;
    room.about = now.about;
    if (!room.topic || room.closed) return;
    if (powers.isOut(this.#peer.address)) {
      room.keyAt = Math.max(room.keyAt, now.outAt);
      return this.#turnedOut(room, invitedBy ? "NOT_VALID" : "BLOCKED");
    }
    if (invitedBy) {
      // Rules from before the invitation may not know yet who sent it.
      if (invitedBy === host || rules.mods.includes(invitedBy)) room.invitedBy = null;
      else if (rules.at > invitedAt) return this.#turnedOut(room, "NOT_VALID");
    }
    // Came in by a listing from before a mod shut the door, while the owner's computer is off.
    const isLate = !room.letInAt && now.shutAt < room.enteredAt;
    if (now.shut && isLate) this.#turnedOut(room, "BY_INVITATION");
  }

  /** Out of a room, without its key. Nothing is said there any more, but a `bye` where one may still speak. */
  #turnedOut(room, refused) {
    if (!room.powers.isOut(this.#peer.address)) this.#publish(room, { text: JSON.stringify({ somewhere: "bye" }) }).catch(() => {});
    Object.assign(room, { refused, key: null, topic: null, secret: null, invitedBy: null });
    this.#save();
    this.#follow(room);
  }

  /** What was sealed to this one's own address: a new key from the owner of a room, or an invitation. */
  #hearSealed(frame) {
    const event = this.#peer.unseal(frame);
    const said = event && event.at <= this.#now() + CLOCK_OFF_MS ? noteIn(event) : null;
    if (said?.somewhere === "welcome") this.#welcomed(event, said);
    if (said?.somewhere === "invite") this.#invited(event, said);
  }

  /** It counts only for a room one is in or was turned out of, and only when it is later than the key one has. */
  #welcomed({ from, at }, { room: number, key }) {
    if (!isRoom(number) || !isId(key)) return;
    const place = from + number;
    // Only one from after the invitation: the stores give the older ones again at every start.
    for (const invite of this.#invites) if (placeOf(invite) === place && at > Math.max(invite.at, invite.keyAt)) Object.assign(invite, { key, keyAt: at });
    this.#saveSoon();
    const room = this.#rooms.get(place);
    if (!room || room.closed || at <= room.keyAt) return;
    Object.assign(room, { keyAt: at, letInAt: at, refused: null });
    room.powers.refresh(at);
    if (key !== room.key) this.#moveTo(room, key);
    else this.#save();
  }

  // --- invitations ---

  /** It waits here until its user says yes or no. Nothing is listened to or sent for it. */
  #invited({ from, at }, said) {
    const now = this.#now();
    const { host, room, key, name } = said;
    const title = titleOf(said.title);
    if (this.#peer.isMuted(from) || at <= now - LISTED_FOR || !isId(host) || host === this.#peer.address || !isRoom(room) || !isId(key) || !title) return;
    const place = host + room;
    if (at <= (this.#decided.get(place) ?? 0) || this.#listings.get(place)?.kind === "holders") return;
    const had = this.#rooms.get(place);
    if (had?.closed) return;
    // Only those who can have a newer key may move somebody who is in.
    if (had?.topic && (had.key === key || !(from === host || had.powers.isMod(from)))) return;
    this.#peer.learnName(from, name, at);
    const one = { host, room, from, key, title, at, heard: now, keyAt: 0 };
    const i = this.#invites.findIndex((x) => x.from === from && placeOf(x) === place);
    if (i >= 0) {
      const old = this.#invites[i];
      if (old.at >= at) return;
      // Its place in line stays, and a key the owner sent since.
      this.#invites[i] = { ...one, heard: old.heard, ...(old.keyAt > at && { key: old.key, keyAt: old.keyAt }) };
    } else if (this.#hasPlace(one, (x) => x.from === from, INVITES_EACH) && this.#hasPlace(one, () => true, MAX_INVITES)) this.#invites.push(one);
    this.#saveSoon();
  }

  /** Lets the oldest of those go when there are `most`. False: the new one is older still. */
  #hasPlace(one, isOfThose, most) {
    const time = ({ at, heard }) => Math.min(at, heard);
    const those = this.#invites.filter(isOfThose);
    if (those.length < most) return true;
    const oldest = those.reduce((a, b) => (time(b) < time(a) ? b : a));
    if (time(oldest) >= time(one)) return false;
    this.#invites = this.#invites.filter((x) => x !== oldest);
    return true;
  }

  /** The invitations that wait. `isShown(from)`: whose; of several to one room the owner's own, or else the first heard. */
  invites(isShown = () => true) {
    const now = this.#now();
    this.#invites = this.#invites.filter((one) => Math.min(one.at, one.heard) > now - LISTED_FOR && this.#rooms.get(placeOf(one))?.key !== one.key);
    const shown = new Map();
    for (const one of this.#invites) {
      const place = placeOf(one);
      if (this.#peer.isMuted(one.from) || !isShown(one.from)) continue;
      if (!shown.has(place) || one.from === one.host) shown.set(place, { place, ...one });
    }
    return [...shown.values()];
  }

  #decide({ place, at }) {
    remember(this.#decided, place, Math.max(this.#now(), at), MAX_REMEMBERED);
    this.#invites = this.#invites.filter((one) => placeOf(one) !== place);
  }

  /** Goes in with an invitation that `invites` gave. Throws with a `code` of REFUSED when it doesn't hold. */
  accept(invite, name) {
    return this.#turn(() => {
      const { place, host, room, from, key, title, at, keyAt } = invite;
      if (!this.#invites.some((one) => placeOf(one) === place && one.from === from)) throw new Error("that invitation is gone");
      const had = this.#rooms.get(place);
      return this.#goIn({
        host, room, key, name, title: had?.title ?? title, about: had?.about ?? "",
        invitedBy: from, invitedAt: at, letInAt: Math.max(at, keyAt), keyAt: Math.max(keyAt, had?.keyAt ?? this.#left.get(place) ?? 0),
      }, () => this.#decide(invite));
    });
  }

  async decline(invite) {
    this.#decide(invite);
    await this.#save();
  }

  // --- what is heard ---

  /** `tell`: whether what is new counts as just said. */
  async #past(room, tell) {
    const { topic, secret } = room;
    const events = (await this.#net.past(topic, { pages: 4 })).map((frame) => unlock({ topic, secret }, frame)).filter(Boolean);
    if (this.#closed) return;
    events.sort((a, b) => a.at - b.at);
    // Rules and acts first: whose words count, and whether one is still in, depends on all of them.
    const isPower = (event) => ["rules", "act"].includes(noteIn(event)?.somewhere);
    const [powers, rest] = [events.filter(isPower), events.filter((event) => !isPower(event))];
    if (powers.map((event) => this.#hearInside(room, event, tell)).includes(true)) this.#afterPowers(room);
    if (!room.refused) for (const event of rest) this.#hearInside(room, event, tell);
  }

  /** Once more in a while, after nobody answered. */
  #pastLater(room, tell) {
    const { topic } = room;
    setTimeout(() => {
      if (!this.#closed && topic && room.topic === topic) this.#past(room, tell).catch(() => {});
    }, this.#pauseMs).unref();
  }

  async #ownPast() {
    const frames = await this.#net.past(this.#peer.address, { since: this.#now() - LISTED_FOR });
    for (const frame of frames) if (!this.#closed && isSealed(frame)) this.#hearSealed(frame);
  }

  #hear(bytes, topic) {
    if (this.#closed) return;
    if (topic === PUBLIC) return this.#hearPublic(bytes);
    if (topic === this.#peer.address) return isSealed(bytes) && this.#hearSealed(bytes);
    const room = [...this.#rooms.values()].find((one) => one.topic === topic);
    const event = room && unlock(room, bytes);
    if (event && this.#hearInside(room, event, true)) this.#afterPowers(room);
  }

  /** Whether it changed how the room is. */
  #hearInside(room, event, tell) {
    const { id, from, parent, text } = event;
    const note = noteIn(event);
    // These look for themselves whether they are new: one dated too far ahead now may count when it comes again.
    if (note && parent === PUBLIC && note.somewhere === "rules") return this.#took(room.powers.hearRules(event, note, this.#now(), room.letInAt));
    if (note && parent === PUBLIC && note.somewhere === "act") return this.#took(room.powers.hearAct(event, note, this.#now(), room.letInAt));
    // Muting hides somebody's words. What an owner or mod does still counts, above and below.
    if (room.seen.has(id) || room.posts.has(id) || (!note && this.#peer.isMuted(from))) return false;
    remember(room.seen, id, 1, MAX_SEEN);
    this.#saveSoon();
    if (event.op === OP.DROP) {
      if (room.posts.get(parent)?.from === from) room.posts.delete(parent);
      remember(room.drops, parent + from, 1, MAX_SEEN);
      return false;
    }
    if (note) {
      if (note.somewhere === "here" && !room.powers.isOut(from)) this.#peer.learn(event);
      if (note.somewhere === "closed" && from === room.host) room.closed = true;
      return false;
    }
    if (room.drops.has(id + from) || !text?.trim() || [...text].length > MAX_TEXT) return false;
    // Not kept either, so that it doesn't show once they are let back in.
    if (from !== this.#peer.address && room.powers.isOut(from)) return false;
    this.#keep(room, event);
    if (tell && from !== this.#peer.address) for (const fn of this.#listeners) fn(this.#dress(room, event));
    return false;
  }

  #took(isNew) {
    if (isNew) this.#saveSoon();
    return isNew;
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
    for (const one of kept.rooms) {
      // From before the kit knew owners' rules: `here` once more, so that an owner who changed the key sends the new one.
      // Listings from before the last one count for nothing: a stranger could play back one with an old key.
      if (!one.powers) Object.assign(one, { keyAt: one.hereAt, hereAt: 0 });
      const room = this.#made(one);
      this.#rooms.set(placeOf(room), room);
    }
    this.#invites = kept.invites ?? [];
    this.#decided = new Map(kept.decided);
    this.#left = new Map(kept.left);
  }

  #save() {
    this.#saving = this.#saving.then(async () => {
      const rooms = [...this.#rooms.values()].map(({ topic, secret, listens, following, moves, posts, drops, seen, ...one }) => ({
        ...one, posts: [...posts.values()].map(({ bytes }) => bytes.toString("base64")), drops: [...drops.keys()], seen: [...seen.keys()],
      }));
      const all = { rooms, invites: this.#invites, decided: [...this.#decided], left: [...this.#left] };
      try {
        await rm(`${this.#file}.new`, { force: true }); // a leftover would keep its own file mode
        await writeFile(`${this.#file}.new`, JSON.stringify(all), { mode: 0o600 });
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
