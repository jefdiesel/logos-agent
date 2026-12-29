// One person or agent on the network: keeps what it hears, answers what the spec says to answer,
// and remembers it all in one file. See SPEC.md for the seven commands and their rules.

import { readFileSync } from "node:fs";
import { rename, rm, writeFile } from "node:fs/promises";
import { nameFrom } from "./names.js";
import { openSealed } from "./sealed.js";
import { OP, PUBLIC, decode, encode } from "./wire.js";

/**
 * 5000 events in all, in three groups that never take from each other, and in each a most for one
 * person. So strangers push out neither one's own events nor those of people followed.
 * The one heard first goes first: the time on an event is only what its sender claims.
 */
export const GROUPS = {
  own: { max: 1000, each: 1000 },
  followed: { max: 2000, each: 500 },
  strangers: { max: 2000, each: 200 },
};
/** Ids already handled: far more than the events kept, so that an old one played back isn't new. */
export const MAX_HANDLED = 20_000;
/** DROPs by others of events that were here. One's own are all kept: only one's own key adds to them. */
export const MAX_DROPS = 10_000;
/** DROPs for events never seen here. Anyone can invent those, so they have a room of their own. */
export const MAX_EARLY_DROPS = 5000;
/** Ids asked for that may still get a late answer. */
const MAX_WANTED = 100;
export const MAX_FOLLOWERS = 5000;
export const MAX_ALIVE = 1000;
export const MINUTE = 60_000;
/**
 * ACKs and answers to GETs together, in all and for one person. The network allows a node a fixed
 * number of messages, and strangers must not be able to spend it.
 */
export const MAX_AUTOMATIC = 40;
export const MAX_AUTOMATIC_EACH = 10;
export const AUTOMATIC_WINDOW = 10 * MINUTE;
export const CLOCK_OFF_MS = 10 * MINUTE;
/** One says one's name at most this often. */
export const HOUR = 60 * MINUTE;
const MAX_CLAIMS = 2000;

const NO_PARENT = PUBLIC; // the same 64 zeros
const HEX32 = /^[0-9a-f]{64}$/;
const HEADER = 176;
const SAVE_EVERY_MS = 1000;

/**
 * What a SEND's text is, by the agreements in the app's APP.md: "post", "like", "repost", "profile" or
 * "here" (with `name`), or "note" for one this version doesn't know, which nobody needs to see.
 */
export function kindOf({ text, parent }) {
  if (!text?.trimStart().startsWith("{")) return { kind: "post" };
  let said;
  try {
    said = JSON.parse(text);
  } catch {
    return { kind: "post" };
  }
  if (!Object.hasOwn(said, "somewhere")) return { kind: "post" };
  const kind = said.somewhere;
  if (["profile", "here"].includes(kind) && nameFrom(said.name)) return { kind, name: nameFrom(said.name) };
  return { kind: ["like", "repost"].includes(kind) && parent !== NO_PARENT ? kind : "note" };
}

/** Whether parent and recipient are what the table in SPEC.md says for this command. */
function fits({ op, to, parent }) {
  if (op === OP.SEND) return true;
  if (op === OP.NOP) return parent === NO_PARENT;
  if (op === OP.SUB || op === OP.UNSUB) return parent === NO_PARENT && to !== PUBLIC;
  if (op === OP.ACK) return parent !== NO_PARENT && to !== PUBLIC;
  return parent !== NO_PARENT;
}

export class Peer {
  #net;
  #keys;
  #file;
  #now;
  // Each: id → { event, delivered, order }, in the order heard.
  #mine = new Map();
  #followed = new Map();
  #strangers = new Map();
  #handled = new Map(); // ids of others' SENDs, and of GETs answered
  #myDrops = new Map(); // id → the DROP's bytes
  #theirDrops = new Map();
  #earlyDrops = new Map(); // id + sender → the DROP, until the event shows whether that sender may drop it
  #following = new Set();
  #followers = new Map(); // address → { at, on }
  #alive = new Map(); // address → time
  #muted = new Set();
  #claims = new Map(); // address → { name, at }: what they say their name is, checked by nobody here
  #name = null; // one's own
  #nameSaid = 0;
  #wanted = new Map(); // id → the get() calls waiting for it
  #answered = new Map(); // asker + id → when
  #sent = []; // { at, to }: what went out by itself
  #listeners = new Set();
  #order = 0;
  #lastAt = 0;
  #closed = false;
  #changes = Promise.resolve();
  #automatic = Promise.resolve();
  #unsaved = false;
  #saving = null;
  #saveTimer = null;
  /** Why the last save failed, or null. */
  problem = null;

  /** `file`: where everything is kept. The caller opened `net`, so the caller closes it. */
  static async open({ net, keys, file, now = Date.now }) {
    const peer = new Peer();
    peer.#net = net;
    peer.#keys = keys;
    peer.#file = file;
    peer.#now = now;
    peer.#load();
    net.onMessage((bytes, topic) => peer.#hear(bytes, topic));
    for (const topic of [PUBLIC, keys.address, ...peer.#following]) await net.subscribe(topic);
    return peer;
  }

  get address() {
    return this.#keys.address;
  }

  // --- what one does ---

  async nop(to = PUBLIC) {
    const { id, bytes } = this.#make({ op: OP.NOP, to });
    await this.#net.publish(to, bytes);
    return id;
  }

  async send({ to = PUBLIC, parent, text }) {
    const { id, bytes } = this.#make({ op: OP.SEND, to, parent, text });
    // Kept first: the ACK can be here before publish returns.
    this.#store(decode(bytes));
    try {
      await this.#net.publish(to, bytes);
    } catch (error) {
      this.#mine.delete(id);
      throw error;
    }
    await this.#save();
    return id;
  }

  /** The LNS name this peer says it has. */
  get name() {
    return this.#name;
  }

  async setName(name) {
    this.#usable();
    if (nameFrom(name) !== name) throw new Error("that isn't an LNS name");
    this.#name = name;
    await this.#save();
  }

  /** Says one's name to everyone and on one's own feed, at most once an hour. Whether it did. */
  async sayName() {
    this.#usable();
    const now = this.#now();
    if (!this.#name || (this.#nameSaid && now - this.#nameSaid < HOUR)) return false;
    const before = this.#nameSaid;
    this.#nameSaid = now;
    const text = JSON.stringify({ somewhere: "profile", name: this.#name });
    try {
      await this.send({ to: PUBLIC, text });
    } catch (error) {
      this.#nameSaid = before;
      throw error;
    }
    await this.send({ to: this.address, text });
    return true;
  }

  /** The name someone says they have, or null. Anyone can claim any name: see names.js. */
  claim(address) {
    return address === this.address ? this.#name : (this.#claims.get(address)?.name ?? null);
  }

  /** Follows an address. Following it already is fine: the SUB goes out again, in case it was lost. */
  sub(address) {
    return this.#turn(async () => {
      this.#followable(address);
      const { id, bytes } = this.#make({ op: OP.SUB, to: address });
      const already = this.#following.has(address);
      await this.#net.subscribe(address);
      this.#following.add(address);
      this.#regroup(address);
      try {
        await this.#net.publish(address, bytes);
      } catch (error) {
        if (!already) {
          this.#following.delete(address);
          this.#regroup(address);
          await this.#net.unsubscribe(address).catch(() => {});
        }
        throw error;
      }
      await this.#save();
      return id;
    });
  }

  unsub(address) {
    return this.#turn(async () => {
      this.#followable(address);
      if (!this.#following.has(address)) throw new Error("not following that address");
      const { id, bytes } = this.#make({ op: OP.UNSUB, to: address });
      await this.#net.publish(address, bytes);
      this.#following.delete(address);
      this.#regroup(address);
      await this.#save();
      await this.#net.unsubscribe(address);
      return id;
    });
  }

  /** The event with this id: from here, or else asked of `from`. Null when it is dropped or nobody has it. */
  async get(id, { from = PUBLIC, timeoutMs = 10_000 } = {}) {
    if (!HEX32.test(id) || id === NO_PARENT) throw new Error("an event id is 64 lowercase hex characters");
    const { bytes } = this.#make({ op: OP.GET, to: from, parent: id });
    const held = this.#find(id);
    if (held) return this.#show(held);
    if (this.#myDrops.has(id) || this.#theirDrops.has(id)) return null;
    let waiter;
    const answer = new Promise((resolve) => {
      // The id stays wanted after this, so an answer that comes late is still kept for next time.
      const timer = setTimeout(() => waiter(null), timeoutMs);
      waiter = (event) => {
        clearTimeout(timer);
        this.#wanted.get(id)?.delete(waiter);
        resolve(event);
      };
    });
    if (!this.#wanted.has(id)) this.#wanted.set(id, new Set());
    this.#wanted.get(id).add(waiter);
    if (this.#wanted.size > MAX_WANTED) {
      const [oldest] = [...this.#wanted].find(([, waiters]) => !waiters.size) ?? [];
      this.#wanted.delete(oldest);
    }
    try {
      await this.#net.publish(from, bytes);
    } catch (error) {
      waiter(null);
      throw error;
    }
    return answer;
  }

  /** Takes back an event of one's own. */
  async drop(id) {
    const held = this.#mine.get(id);
    if (!held) throw new Error("only an event you sent, and that is still kept here, can be dropped");
    const { id: dropId, bytes } = this.#make({ op: OP.DROP, to: held.event.to, parent: id });
    this.#myDrops.set(id, bytes); // from here on no GET gets the event
    try {
      await this.#net.publish(held.event.to, bytes);
    } catch (error) {
      if (this.#mine.has(id)) this.#myDrops.delete(id); // still there, so it can be tried again
      throw error;
    }
    this.#mine.delete(id);
    await this.#save();
    return dropId;
  }

  /** Hides someone here, and keeps nothing more from them. Nobody is told. */
  async mute(address, on = true) {
    this.#usable();
    if (!HEX32.test(address)) throw new Error("an address is 64 lowercase hex characters");
    if (on) this.#muted.add(address);
    else this.#muted.delete(address);
    await this.#save();
  }

  isMuted(address) {
    return this.#muted.has(address);
  }

  /** A signed event that goes out some other way than from here: in a room. */
  sign(fields) {
    return this.#make(fields);
  }

  /** The name said in a public event heard late, or in a room (a `here`), counts as claimed too. */
  learn(event) {
    if (event.from !== this.address && !this.#muted.has(event.from)) this.#claimed(event);
  }

  /** The same for a name said in some other note, as in an invitation. */
  learnName(from, typed, at) {
    const name = nameFrom(typed);
    if (name && from !== this.address && !this.#muted.has(from)) this.#claimedName(from, name, at);
  }

  /** The event in a frame sealed to this one's own key, or null. */
  unseal(frame) {
    return openSealed(this.#keys, frame);
  }

  /** Calls `fn` with each new event from someone else. Returns a function that stops it. */
  on(fn) {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  }

  // --- what one knows ---

  /** Events in the order they were heard, one's own too. `address`: only those sent to that address. */
  events({ last = Infinity, address } = {}) {
    const all = this.#inOrder().filter(({ event }) => this.#isShown(event) && (address === undefined || event.to === address));
    return all.slice(Math.max(all.length - last, 0)).map((held) => this.#show(held));
  }

  followers() {
    return [...this.#followers].filter(([, { on }]) => on).map(([address]) => address);
  }

  following() {
    return [...this.#following];
  }

  /** Whether the person an event was sent to has said it arrived. */
  delivered(id) {
    return this.#mine.get(id)?.delivered ?? false;
  }

  /** The addresses that sent a NOP, the latest first. */
  alive() {
    return [...this.#alive].sort((a, b) => b[1] - a[1]).map(([address]) => address);
  }

  async close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#listeners.clear();
    for (const waiters of this.#wanted.values()) for (const waiter of [...waiters]) waiter(null);
    clearTimeout(this.#saveTimer);
    await this.#save();
  }

  // --- what is heard ---

  #hear(bytes, topic) {
    if (this.#closed) return;
    const event = decode(bytes);
    if (!event || !fits(event)) return;
    if (topic !== PUBLIC && topic !== this.address && !this.#following.has(topic)) return;
    // What was sent elsewhere belongs here only as the answer to one's own GET: the event, or its DROP.
    const about = event.op === OP.SEND ? event.id : event.op === OP.DROP ? event.parent : null;
    const asked = topic === this.address && this.#wanted.has(about);
    if (event.to !== topic && !asked) return;
    if (event.op === OP.SEND) return this.#keep(event, asked);
    if (event.op === OP.DROP) return this.#drop(event);
    if (event.from === this.address) return;
    if (event.op === OP.NOP) return this.#sawAlive(event);
    // The rest is for whom it is addressed to; a follower of theirs only overhears it.
    if (event.op === OP.GET && event.to === PUBLIC) return this.#answer(event);
    if (event.to !== this.address) return;
    if (event.op === OP.GET) this.#answer(event);
    else if (event.op === OP.ACK) this.#acked(event);
    else this.#subbed(event);
  }

  #keep(event, asked) {
    if (this.#isDropped(event)) return this.#settle(event.id, null);
    const held = this.#find(event.id);
    if (held) return this.#settle(event.id, held);
    if (asked) this.#settle(event.id, { event, delivered: false });
    else if (!this.#isShown(event)) return;
    // One's own old events, played back by a stranger, must not push out newer ones.
    const own = event.from === this.address;
    if (own && this.#mine.size >= GROUPS.own.max) return;
    const again = this.#handled.has(event.id);
    if (again && !asked) return;
    const kept = this.#store(event);
    this.#saveSoon();
    if (own || again) return;
    remember(this.#handled, event.id, 1, MAX_HANDLED);
    this.#claimed(event);
    if (!this.#isShown(event)) return;
    if (event.to === this.address) this.#acknowledge(event);
    for (const fn of this.#listeners) {
      try {
        fn(this.#show(kept));
      } catch {
        // One listener's mistake must not stop the receiver.
      }
    }
  }

  #claimed(event) {
    const { kind, name } = kindOf(event);
    if (["profile", "here"].includes(kind)) this.#claimedName(event.from, name, event.at);
  }

  #claimedName(from, name, at) {
    if (at > this.#now() + CLOCK_OFF_MS || this.#claims.get(from)?.at >= at) return;
    if (this.#claims.size >= MAX_CLAIMS && !this.#claims.has(from)) {
      const oldest = [...this.#claims.keys()].find((address) => !this.#following.has(address));
      if (!oldest) return;
      this.#claims.delete(oldest);
    }
    this.#claims.delete(from);
    this.#claims.set(from, { name, at });
  }

  #acknowledge({ id, from }) {
    if (!this.#mayAnswer(from)) return;
    this.#byItself(async () => {
      // An ACK says it is kept here, so it has to be true after a crash as well.
      await this.#save();
      await this.#net.publish(from, this.#make({ op: OP.ACK, to: from, parent: id }).bytes);
    });
  }

  #acked({ from, parent }) {
    const held = this.#mine.get(parent);
    // Anyone can write an ACK: only the person it was sent to can say it arrived.
    if (held?.event.to !== from || held.delivered) return;
    held.delivered = true;
    this.#saveSoon();
  }

  #answer({ id, from, parent }) {
    if (this.#muted.has(from) || this.#handled.has(id) || !this.#answerFor(parent)) return;
    const now = this.#now();
    for (const [key, at] of this.#answered) if (at <= now - MINUTE) this.#answered.delete(key);
    if (this.#answered.has(from + parent) || !this.#mayAnswer(from)) return;
    this.#answered.set(from + parent, now);
    remember(this.#handled, id, 1, MAX_HANDLED);
    this.#saveSoon();
    this.#byItself(async () => {
      // Looked up only now: it may have been dropped while this waited its turn.
      const bytes = this.#answerFor(parent);
      if (bytes) await this.#net.publish(from, Buffer.from(bytes));
    });
  }

  /** The original bytes of an event, or of its author's DROP. A DROP nobody could check yet isn't passed on. */
  #answerFor(id) {
    return this.#myDrops.get(id) ?? this.#theirDrops.get(id) ?? this.#find(id)?.event.bytes;
  }

  #drop(drop) {
    const { from, to, parent: id } = drop;
    const held = this.#find(id);
    if (held && (held.event.from !== from || held.event.to !== to)) return;
    if (from === this.address) {
      if (!this.#myDrops.has(id)) this.#myDrops.set(id, drop.bytes);
    } else if (held) remember(this.#theirDrops, id, drop.bytes, MAX_DROPS);
    else if (!this.#theirDrops.has(id)) remember(this.#earlyDrops, id + from, drop, MAX_EARLY_DROPS);
    else return;
    if (held) this.#groupOf(held.event)[0].delete(id);
    this.#saveSoon();
  }

  /** Also moves an early DROP to the others once its event shows that it was the author's. */
  #isDropped({ id, from, to }) {
    if (from === this.address) return this.#myDrops.has(id);
    if (this.#theirDrops.has(id)) return true;
    const early = this.#earlyDrops.get(id + from);
    if (!early) return false;
    this.#earlyDrops.delete(id + from);
    this.#saveSoon();
    if (early.to !== to) return false;
    remember(this.#theirDrops, id, early.bytes, MAX_DROPS);
    return true;
  }

  #subbed({ op, from, at }) {
    const had = this.#followers.get(from);
    // The latest one counts, so an old SUB played back can't bring a follower back.
    if (had && had.at >= at) return;
    if (!had && this.#followers.size >= MAX_FOLLOWERS) {
      // A flood can't push out real followers: only someone who already left gives way.
      const gone = [...this.#followers].find(([, { on }]) => !on);
      if (!gone) return;
      this.#followers.delete(gone[0]);
    }
    this.#followers.set(from, { at, on: op === OP.SUB });
    this.#saveSoon();
  }

  #sawAlive({ from, at }) {
    // The claimed time but never the future, so that an old NOP played back says nothing new.
    const when = Math.max(Math.min(at, this.#now()), this.#alive.get(from) ?? 0);
    remember(this.#alive, from, when, MAX_ALIVE);
    this.#saveSoon();
  }

  // --- helpers ---

  #usable() {
    if (this.#closed) throw new Error("this peer is closed");
  }

  #followable(address) {
    if (!HEX32.test(address)) throw new Error("an address is 64 lowercase hex characters");
    if (address === PUBLIC) throw new Error("everyone always hears PUBLIC");
    if (address === this.address) throw new Error("that is your own address: you always hear it");
  }

  /** Never the same time twice: equal words need different ids, and an UNSUB must come after its SUB. */
  #make(fields) {
    this.#usable();
    this.#lastAt = Math.max(this.#now(), this.#lastAt + 1);
    return encode({ ...fields, at: this.#lastAt }, this.#keys);
  }

  /** One change to what is followed at a time. */
  #turn(job) {
    const run = this.#changes.then(job);
    this.#changes = run.catch(() => {});
    return run;
  }

  /** Messages nobody here asked for go out one by one; one that fails is left, never tried again. */
  #byItself(job) {
    this.#automatic = this.#automatic.then(() => (this.#closed ? null : job())).catch(() => {});
  }

  /** Whether one more message may go to this person by itself; counts it if so. */
  #mayAnswer(to) {
    const now = this.#now();
    this.#sent = this.#sent.filter(({ at }) => at > now - AUTOMATIC_WINDOW);
    if (this.#sent.length >= MAX_AUTOMATIC) return false;
    if (this.#sent.filter((one) => one.to === to).length >= MAX_AUTOMATIC_EACH) return false;
    this.#sent.push({ at: now, to });
    return true;
  }

  #find(id) {
    return this.#mine.get(id) ?? this.#followed.get(id) ?? this.#strangers.get(id);
  }

  /** Where an event is kept, and that group's limits. */
  #groupOf({ from }) {
    if (from === this.address) return [this.#mine, GROUPS.own];
    return this.#following.has(from) ? [this.#followed, GROUPS.followed] : [this.#strangers, GROUPS.strangers];
  }

  #inOrder() {
    return [...this.#mine.values(), ...this.#followed.values(), ...this.#strangers.values()].sort((a, b) => a.order - b.order);
  }

  /** What someone sends to a third person is for that person, even when one follows them. */
  #isShown({ from, to }) {
    return !this.#muted.has(from) && (to === PUBLIC || to === this.address || from === this.address || from === to);
  }

  #store(event, delivered = false) {
    const [group] = this.#groupOf(event);
    if (group === this.#mine && kindOf(event).kind === "profile") {
      // One's own earlier ones say nothing any more, and would fill the group. The two of one hour stay.
      for (const [id, { event: old }] of group) {
        if (old.to === event.to && old.at < event.at && kindOf(old).kind === "profile") group.delete(id);
      }
    }
    const held = { event, delivered, order: ++this.#order };
    group.set(event.id, held);
    this.#makeRoom(event.from);
    return held;
  }

  /** Lets the oldest go where this person's events are kept: first their own, then anyone's there. */
  #makeRoom(from) {
    const [group, { max, each }] = this.#groupOf({ from });
    const theirs = [];
    for (const [id, { event }] of group) if (event.from === from) theirs.push(id);
    const gone = theirs.slice(0, Math.max(theirs.length - each, 0));
    for (const id of gone) group.delete(id);
    for (const id of group.keys()) {
      if (group.size <= max) break;
      group.delete(id);
      gone.push(id);
    }
    // Moved to the newest place, so that it isn't new again when somebody plays it back.
    if (group !== this.#mine) for (const id of gone) remember(this.#handled, id, 1, MAX_HANDLED);
  }

  /** Moves someone's events to where they belong now that one follows them, or no longer does. */
  #regroup(address) {
    const [to] = this.#groupOf({ from: address });
    const from = to === this.#followed ? this.#strangers : this.#followed;
    const moved = [...from].filter(([, { event }]) => event.from === address);
    if (!moved.length) return;
    for (const [id] of moved) from.delete(id);
    const all = [...to, ...moved].sort(([, a], [, b]) => a.order - b.order);
    to.clear();
    for (const [id, held] of all) to.set(id, held);
    this.#makeRoom(address);
  }

  /** A copy, so that nothing done to it changes what a GET gives out. */
  #show({ event, delivered }) {
    const bytes = Buffer.from(event.bytes);
    return {
      ...event,
      bytes,
      payload: bytes.subarray(HEADER),
      delivered,
      clockOff: event.at > this.#now() + CLOCK_OFF_MS,
    };
  }

  #settle(id, held) {
    const waiters = this.#wanted.get(id);
    this.#wanted.delete(id);
    for (const waiter of waiters ?? []) waiter(held && this.#show(held));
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
    if (kept?.address !== this.address) throw new Error(`${this.#file} belongs to another key`);
    const read = (text) => decode(Buffer.from(text, "base64"));
    const drops = (list) => list.map(read).filter((drop) => drop?.op === OP.DROP);
    this.#following = new Set(kept.following);
    this.#followers = new Map(kept.followers);
    this.#alive = new Map(kept.alive);
    this.#muted = new Set(kept.muted);
    // Not in files from before names.
    this.#claims = new Map(kept.claims);
    this.#name = kept.name ?? null;
    this.#nameSaid = kept.nameSaid ?? 0;
    this.#handled = new Map(kept.handled.map((id) => [id, 1]));
    this.#myDrops = new Map(drops(kept.myDrops).map((drop) => [drop.parent, drop.bytes]));
    this.#theirDrops = new Map(drops(kept.theirDrops).map((drop) => [drop.parent, drop.bytes]));
    this.#earlyDrops = new Map(drops(kept.earlyDrops).map((drop) => [drop.parent + drop.from, drop]));
    for (const { bytes, delivered } of kept.events) {
      const event = read(bytes);
      if (event?.op === OP.SEND && !this.#isDropped(event)) this.#store(event, delivered);
    }
  }

  async #write() {
    const text = (bytes) => bytes.toString("base64");
    const kept = JSON.stringify({
      address: this.address,
      following: [...this.#following],
      followers: [...this.#followers],
      alive: [...this.#alive],
      muted: [...this.#muted],
      claims: [...this.#claims],
      name: this.#name,
      nameSaid: this.#nameSaid,
      handled: [...this.#handled.keys()],
      myDrops: [...this.#myDrops.values()].map(text),
      theirDrops: [...this.#theirDrops.values()].map(text),
      earlyDrops: [...this.#earlyDrops.values()].map((drop) => text(drop.bytes)),
      events: this.#inOrder().map(({ event, delivered }) => ({ bytes: text(event.bytes), delivered })),
    });
    await rm(`${this.#file}.new`, { force: true }); // a leftover would keep its own file mode
    await writeFile(`${this.#file}.new`, kept, { mode: 0o600 });
    await rename(`${this.#file}.new`, this.#file);
  }

  /** Resolves once everything up to now is in the file. A failure is told in `problem`: what was sent stays sent. */
  #save() {
    this.#unsaved = true;
    this.#saving ??= (async () => {
      await null; // so that this promise is in place before it can be cleared
      while (this.#unsaved) {
        this.#unsaved = false;
        try {
          await this.#write();
          this.problem = null;
        } catch (error) {
          this.problem = `can't save: ${error.message}`;
        }
      }
      this.#saving = null;
    })();
    return this.#saving;
  }

  /** For what others send: at most one write a second, however much comes in. */
  #saveSoon() {
    if (this.#closed || this.#saveTimer) return;
    this.#saveTimer = setTimeout(() => {
      this.#saveTimer = null;
      this.#save();
    }, SAVE_EVERY_MS).unref();
  }
}

/** Puts an entry in the newest place of a map that keeps only its newest `max`. */
function remember(map, key, value, max) {
  map.delete(key);
  map.set(key, value);
  if (map.size > max) map.delete(map.keys().next().value);
}
