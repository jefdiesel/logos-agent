// Run with: node --test somewhere/rooms.test.js
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Peer } from "./peer.js";
import { MAX_TEXT, Rooms, listingIn, lock, unlock, wayOf } from "./rooms.js";
import { shortId } from "./powers.js";
import { sealTo, standInNet } from "./stand-in.js";
import { OP, PUBLIC, decode, encode, newKeys } from "./wire.js";

const ROOM = "ab".repeat(32);
const KEY = "cd".repeat(32);
const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;

/** A listing by `host`, as the app writes it. */
const list = (host, more = {}, at = NOW) =>
  encode({ op: OP.SEND, to: PUBLIC, at, text: JSON.stringify({ somewhere: "room", room: ROOM, title: "Discord", about: "", kind: "open", key: KEY, ...more }) }, host);

/** One person with rooms, on `network`. `clock.now` can be moved. */
async function person(t, network, clock = { now: NOW }) {
  const home = mkdtempSync(join(tmpdir(), "somewhere-rooms-"));
  const keys = newKeys();
  const now = () => clock.now;
  const start = async () => {
    const net = network.join();
    const peer = await Peer.open({ net, keys, file: join(home, "events.json"), now });
    const rooms = await Rooms.open({ net, peer, file: join(home, "rooms.json"), now, pauseMs: 5 });
    const heard = [];
    rooms.on((event) => heard.push(event.text));
    return { net, peer, rooms, heard, stop: async () => { await rooms.close(); await peer.close(); await net.close(); } };
  };
  const one = { home, keys, start, ...(await start()) };
  t.after(async () => {
    await one.stop();
    rmSync(home, { recursive: true, force: true });
  });
  return one;
}

/** A host with an open room, someone in it, and the way there. */
async function inside(t) {
  const network = standInNet();
  const host = newKeys();
  const outside = network.join();
  const say = async (event, keys = host) => {
    const { id, bytes } = encode({ op: OP.SEND, to: way.topic, at: NOW, ...event }, keys);
    await outside.publish(way.topic, lock(way, bytes));
    await network.quiet();
    return id;
  };
  const way = wayOf({ host: host.address, room: ROOM, key: KEY });
  await outside.publish(PUBLIC, list(host).bytes);
  const ann = await person(t, network);
  await ann.rooms.look();
  const enter = () => ann.rooms.enter(ann.rooms.listed()[0], "ann");
  return { network, outside, host, way, ann, say, enter };
}

test("a frame is the one the app makes, byte for byte", () => {
  // The numbers are for a holders' room, which differs from an open one in one byte.
  const { place, topic, event, nonce, start, end, hash } = JSON.parse(readFileSync(new URL("rooms-vector.json", import.meta.url), "utf8"));
  const way = wayOf(place);
  assert.equal(way.topic, topic);
  const frame = lock(way, Buffer.from(event, "hex"), Buffer.from(nonce, "hex"));
  assert.equal(frame.length, 4301);
  assert.equal(frame.subarray(0, 120).toString("hex"), start);
  assert.equal(frame.subarray(-16).toString("hex"), end);
  assert.equal(createHash("sha256").update(frame).digest("hex"), hash);
  assert.equal(unlock(way, frame).bytes.toString("hex"), event);
});

test("what was changed on the way, or belongs to another room, isn't opened", () => {
  const keys = newKeys();
  const way = wayOf({ host: keys.address, room: ROOM, key: KEY });
  const say = (event) => encode({ op: OP.SEND, to: way.topic, text: "hi", ...event }, keys).bytes;
  const frame = lock(way, say());
  assert.equal(unlock(way, frame).text, "hi");
  for (const at of [0, 1, 12, 13, 200, 4284, 4285, 4300]) {
    const changed = Buffer.from(frame);
    changed[at] ^= 1;
    assert.equal(unlock(way, changed), null, `byte ${at}`);
  }
  for (const bad of [Buffer.alloc(0), frame.subarray(1), Buffer.concat([frame, Buffer.alloc(1)]), Buffer.alloc(4301)]) assert.equal(unlock(way, bad), null);
  assert.equal(unlock(wayOf({ host: keys.address, room: KEY, key: KEY }), frame), null);
  assert.equal(unlock(way, lock(way, say({ to: PUBLIC }))), null, "meant for elsewhere");
  assert.equal(unlock(way, lock(way, say({ op: OP.SUB, text: undefined }))), null, "another command");
});

test("only a whole and proper listing counts", () => {
  const host = newKeys();
  const read = (more) => listingIn(decode(list(host, more).bytes));
  assert.deepEqual([read().title, read().key, read().host], ["Discord", KEY, host.address]);
  assert.equal(read({ title: "  two\n lines " }).title, "two lines");
  assert.equal(read({ kind: "holders", key: undefined }).kind, "holders");
  for (const bad of [
    { title: "" }, { title: "x".repeat(61) }, { title: 5 }, { about: "x".repeat(201) }, { about: 5 }, { room: "ab" }, { room: PUBLIC },
    { key: undefined }, { key: "zz" }, { key: PUBLIC }, { kind: "holders" }, { kind: "other" }, { somewhere: "rooms" },
  ]) assert.equal(read(bad), null, JSON.stringify(bad));
});

test("the newest listing counts, a DROP by its host ends the room, and an old one played back doesn't open it", async (t) => {
  const network = standInNet();
  const [host, other] = [newKeys(), newKeys()];
  const outside = network.join();
  const ann = await person(t, network);
  const say = async (bytes) => { await outside.publish(PUBLIC, bytes); await network.quiet(); };
  const titles = () => ann.rooms.listed().map(({ title }) => title);
  const [first, second] = [list(host), list(host, { title: "Later" }, NOW + 5)];
  await say(second.bytes);
  await say(first.bytes);
  assert.deepEqual(titles(), ["Later"]);
  const drop = (id, keys) => encode({ op: OP.DROP, to: PUBLIC, parent: id, at: NOW + 6 }, keys).bytes;
  await say(drop(second.id, other));
  assert.deepEqual(titles(), ["Later"], "somebody else's DROP does nothing");
  await say(drop(first.id, host));
  assert.deepEqual(titles(), ["Later"], "the one before is dropped at every new listing");
  await say(drop(second.id, host));
  assert.deepEqual(titles(), []);
  await say(first.bytes);
  await say(second.bytes);
  assert.deepEqual(titles(), []);
  // The DROP heard before what it is about, as stores give the newest first.
  const third = list(host, { room: "ef".repeat(32) });
  await say(drop(third.id, host));
  await say(third.bytes);
  assert.deepEqual(titles(), []);
});

test("listings that are old or from the future aren't shown, and at most five of one host", async (t) => {
  const network = standInNet();
  const outside = network.join();
  const clock = { now: NOW };
  const ann = await person(t, network, clock);
  await outside.publish(PUBLIC, list(newKeys(), { title: "future" }, NOW + 11 * 60_000).bytes);
  await outside.publish(PUBLIC, list(newKeys(), { title: "old" }, NOW - 7 * 24 * HOUR).bytes);
  const host = newKeys();
  for (let i = 1; i <= 7; i += 1) await outside.publish(PUBLIC, list(host, { title: `t${i}`, room: `${i}`.repeat(64) }, NOW + i).bytes);
  await network.quiet();
  assert.deepEqual(ann.rooms.listed().map(({ title }) => title), ["t7", "t6", "t5", "t4", "t3"]);
  clock.now += 8 * 24 * HOUR;
  assert.deepEqual(ann.rooms.listed(), []);
});

test("a flood of listings doesn't push out the host one is looking for", async (t) => {
  const { network, outside, host, ann } = await inside(t);
  await ann.rooms.look(host.address);
  for (let i = 0; i < 250; i += 1) await outside.publish(PUBLIC, list(newKeys(), { title: `spam ${i}` }, NOW + 1 + i).bytes);
  await network.quiet();
  assert.equal(ann.rooms.listed().length, 200);
  assert.equal(ann.rooms.listed(host.address).length, 1);
});

test("entering shows what was said before, says one's name, and hears what comes", async (t) => {
  const { network, ann, host, say, enter, way } = await inside(t);
  await say({ text: "gmgm" });
  const room = await enter();
  await network.quiet();
  assert.equal(room.messages, 1);
  assert.deepEqual(ann.heard, [], "what was there already isn't new");
  await say({ text: "hello ann", at: NOW + 1 });
  assert.deepEqual(ann.heard, ["hello ann"]);
  assert.deepEqual(ann.rooms.events(way.topic).map((e) => [e.text, e.from, e.inRoom.title]), [["gmgm", host.address, "Discord"], ["hello ann", host.address, "Discord"]]);
  const frames = network.published.filter(({ topic }) => topic === way.topic);
  assert.ok(frames.every(({ bytes }) => bytes.length === 4301 && !bytes.includes("ann")));
  assert.deepEqual(frames.map(({ bytes }) => unlock(way, bytes).text), ["gmgm", '{"somewhere":"here","name":"ann"}', "hello ann"]);
});

test("one can speak, answer and take back, and nothing of it goes out in public", async (t) => {
  const { network, ann, say, enter, way } = await inside(t);
  const asked = await say({ text: "who are you?" });
  await enter();
  const before = network.published.filter(({ topic }) => topic === PUBLIC).length;
  const id = await ann.rooms.say(way.topic, "I'm ann", asked);
  await network.quiet();
  const last = () => unlock(way, network.published.at(-1).bytes);
  assert.deepEqual([last().id, last().from, last().parent, last().text], [id, ann.keys.address, asked, "I'm ann"]);
  assert.equal(ann.rooms.events().length, 2, "one's own is there once");
  await assert.rejects(ann.rooms.drop(asked), /only a message you sent/);
  await ann.rooms.drop(id);
  assert.deepEqual([last().op, last().parent], [OP.DROP, id]);
  assert.equal(ann.rooms.find(id), undefined);
  assert.equal(network.published.filter(({ topic }) => topic === PUBLIC).length, before);
  await assert.rejects(ann.rooms.say(way.topic, "x".repeat(MAX_TEXT + 1)), /too long/);
  await assert.rejects(ann.rooms.say(way.topic, '{"somewhere":"closed"}'), /plain text/);
});

test("a DROP counts only from the author, also when it comes first; a repeat isn't new", async (t) => {
  const { ann, say, enter, outside, way, network } = await inside(t);
  await enter();
  const [bob, eve] = [newKeys(), newKeys()];
  const id = await say({ text: "bob's" }, bob);
  await say({ op: OP.DROP, parent: id }, eve);
  assert.ok(ann.rooms.find(id));
  await say({ op: OP.DROP, parent: id }, bob);
  assert.equal(ann.rooms.find(id), undefined);
  const again = encode({ op: OP.SEND, to: way.topic, text: "bob's", at: NOW }, bob).bytes;
  await outside.publish(way.topic, lock(way, again));
  const late = encode({ op: OP.SEND, to: way.topic, text: "taken back", at: NOW + 2 }, bob);
  await say({ op: OP.DROP, parent: late.id, at: NOW + 3 }, bob);
  await outside.publish(way.topic, lock(way, late.bytes));
  await network.quiet();
  assert.deepEqual(ann.heard, ["bob's"]);
  assert.deepEqual(ann.rooms.events(), []);
});

test("notes aren't messages; only the host's `closed` closes the room", async (t) => {
  const { ann, say, enter, way } = await inside(t);
  await enter();
  const bob = newKeys();
  await say({ text: '{"somewhere":"here","name":"bob"}' }, bob);
  assert.equal(ann.peer.claim(bob.address), "bob");
  await say({ text: '{"somewhere":"closed"}' }, bob);
  await say({ text: "x".repeat(MAX_TEXT + 1) }, bob);
  await say({ text: "  " }, bob);
  assert.equal(ann.rooms.entered()[0].closed, false);
  await say({ text: '{"somewhere":"closed"}' });
  assert.equal(ann.rooms.entered()[0].closed, true);
  assert.deepEqual(ann.heard, []);
  await assert.rejects(ann.rooms.say(way.topic, "hello?"), /closed/);
});

test("after a restart one is still in the room, and hears what was said meanwhile as new", async (t) => {
  const { network, ann, say, enter } = await inside(t);
  await enter();
  await say({ text: "before" });
  await ann.stop();
  assert.equal(statSync(join(ann.home, "rooms.json")).mode & 0o777, 0o600);
  await say({ text: "meanwhile", at: NOW + 1 });
  Object.assign(ann, await ann.start());
  await ann.rooms.catchUp();
  await network.quiet();
  assert.deepEqual(ann.heard, ["meanwhile"]);
  assert.deepEqual(ann.rooms.events().map(({ text }) => text), ["before", "meanwhile"]);
});

test("leaving says bye and hears no more; a holders' room can't be entered", async (t) => {
  const { network, ann, say, enter, way } = await inside(t);
  await enter();
  await ann.rooms.leave(way.topic);
  assert.equal(unlock(way, network.published.at(-1).bytes).text, '{"somewhere":"bye"}');
  await say({ text: "still there?" });
  assert.deepEqual([ann.heard, ann.rooms.entered()], [[], []]);
  await assert.rejects(ann.rooms.enter({ ...ann.rooms.listed()[0], kind: "holders" }, "ann"), /holders/);
});

// --- owners, mods, new keys and invitations ---

const MINUTE = 60_000;
const DAY = 24 * HOUR;
const KEY2 = "de".repeat(32);
const KEY3 = "ce".repeat(32);

/** A room with ann in it, its owner, a mod and somebody else, and short ways for each to say things. */
async function governed(t) {
  const clock = { now: NOW };
  const network = standInNet();
  const [owner, mod, bob] = [newKeys(), newKeys(), newKeys()];
  const outside = network.join();
  const ann = await person(t, network, clock);
  let n = 0;
  const one = {
    clock, network, owner, mod, bob, ann, place: owner.address + ROOM,
    way: (key = KEY) => wayOf({ host: owner.address, room: ROOM, key }),
    next: () => (clock.now += 1),
    async list(more = {}, keys = owner) {
      const event = list(keys, more, one.next());
      await outside.publish(PUBLIC, event.bytes);
      await network.quiet();
      return event;
    },
    /** Says a text or a note in the room, where `key` leads. */
    async say(words, keys = bob, { key, ...more } = {}) {
      const { topic, secret } = one.way(key);
      const event = encode({ op: OP.SEND, to: topic, at: one.next(), text: typeof words === "string" ? words : JSON.stringify(words), ...more }, keys);
      await outside.publish(topic, lock({ topic, secret }, event.bytes));
      await network.quiet();
      return event.id;
    },
    rulesNote: (more = {}) => ({ somewhere: "rules", n: ++n, title: "Garden", about: "tulips", door: "open", mods: [shortId(mod.address)], out: [], ...more }),
    rules: (more, how) => one.say(one.rulesNote(more), owner, how),
    act: (what, more, keys = mod, how) => one.say({ somewhere: "act", do: what, ...more }, keys, how),
    async seal(note, keys = owner, when = one.next(), more = {}) {
      const frame = sealTo(ann.keys.address, note, keys, when, more);
      await outside.publish(ann.keys.address, frame);
      await network.quiet();
      return frame;
    },
    welcome: (key, keys, when) => one.seal({ somewhere: "welcome", room: ROOM, key }, keys, when),
    invite: (keys = mod, more = {}, when) => one.seal({ somewhere: "invite", host: owner.address, room: ROOM, title: "Garden", name: "molly", key: KEY2, ...more }, keys, when),
    enter: () => ann.rooms.enter(ann.rooms.listed()[0], "ann").then((room) => room, (error) => error.code ?? error.message),
    room: () => ann.rooms.entered()[0],
    texts: () => ann.rooms.events().map(({ text }) => text),
    /** What ann sent there. */
    sent: (key) => network.published.filter(({ topic }) => topic === one.way(key).topic).map(({ bytes }) => unlock(one.way(key), bytes)).filter((e) => e?.from === ann.keys.address).map((e) => e.text),
  };
  await one.list();
  await one.enter();
  return one;
}
/** Waits, on a busy computer longer, until this is so. */
async function until(check) {
  for (let i = 0; i < 400 && !check(); i += 1) await new Promise((done) => setTimeout(done, 10));
}
const about = ({ address }) => ({ who: shortId(address) });
const facts = ({ title, about: line, mods, out, byInvitation, waits }) => [title, line, mods.length, out.length, byInvitation, waits];

test("the owner's rules and a mod's acts say how the room is; the highest number counts", async (t) => {
  const one = await governed(t);
  assert.deepEqual(facts(one.room()), ["Discord", "", 0, 0, false, false]);
  await one.act("title", { value: "Too early" });
  assert.equal(one.room().title, "Discord", "nobody is a mod before there are rules");
  await one.rules();
  assert.deepEqual(facts(one.room()), ["Garden", "tulips", 1, 0, false, false]);
  await one.act("title", { value: " Orchard\n" });
  await one.act("about", { value: "" });
  await one.act("mod", about(one.bob));
  await one.act("door", { value: "invited" });
  assert.deepEqual(facts(one.room()), ["Orchard", "", 2, 0, true, true]);
  await one.rules({ title: "Meadow" });
  assert.deepEqual(facts(one.room()), ["Meadow", "tulips", 1, 0, false, false], "the acts are over");
  await one.rules({ n: 1, title: "Old number" });
  assert.equal(one.room().title, "Meadow");
  await one.list({ title: "Listed" });
  assert.equal(one.room().title, "Meadow", "the rules say it where there are any");
});

test("rules or acts from the wrong person do nothing", async (t) => {
  const one = await governed(t);
  await one.rules();
  const [eve, was] = [newKeys(), facts(one.room())];
  for (const keys of [one.bob, eve, one.mod]) await one.say(one.rulesNote({ title: "Mine", mods: [shortId(keys.address)] }), keys);
  for (const keys of [one.bob, eve]) {
    for (const what of ["remove", "restore", "mod", "unmod", "invited"]) await one.act(what, about(one.mod), keys);
    for (const [what, value] of [["title", "Mine"], ["about", "Mine"], ["door", "invited"]]) await one.act(what, { value }, keys);
    await one.act("remove", about(one.ann.keys), keys);
  }
  // Nor may a mod do this.
  await one.act("remove", about(one.owner));
  await one.act("mod", about(one.owner));
  assert.deepEqual([facts(one.room()), one.room().refused], [was, null]);
  // A mod can't remove another or take their role, but can give back their own.
  await one.rules({ mods: [one.mod, one.bob].map(({ address }) => shortId(address)) });
  await one.act("remove", about(one.bob));
  await one.act("unmod", about(one.bob));
  assert.equal(one.room().mods.length, 2);
  await one.act("unmod", about(one.mod));
  assert.deepEqual(one.room().mods, [one.bob.address]);
});

test("a mod named by a mod can do all but name more, until the owner's rules have them", async (t) => {
  const one = await governed(t);
  const eve = newKeys();
  await one.rules();
  await one.act("mod", about(one.bob));
  await one.act("mod", about(eve), one.bob);
  await one.act("title", { value: "Bob's" }, one.bob);
  assert.deepEqual([one.room().mods, one.room().title], [[one.mod.address, one.bob.address], "Bob's"]);
  await one.rules({ mods: [one.mod, one.bob].map(({ address }) => shortId(address)) });
  await one.act("mod", about(eve), one.bob);
  assert.equal(one.room().mods.length, 3);
  for (let i = 0; i < 9; i += 1) await one.act("mod", about(newKeys()));
  assert.equal(one.room().mods.length, 10, "an eleventh is ignored");
});

test("old rules and acts played back, or dated ahead, change nothing", async (t) => {
  const one = await governed(t);
  await one.rules();
  await one.act("title", { value: "First" });
  await one.act("remove", about(one.bob));
  await one.rules({ title: "Second" });
  const was = facts(one.room());
  const frames = one.network.published.filter(({ topic }) => topic === one.way().topic);
  await one.ann.stop();
  Object.assign(one.ann, await one.ann.start()); // so that nothing is known by its id alone
  for (const { topic, bytes } of [...frames, ...frames.toReversed()]) await one.network.join().publish(topic, bytes);
  await one.network.quiet();
  assert.deepEqual(facts(one.room()), was);
  await one.act("title", { value: "Ahead" }, one.mod, { at: NOW + 6 * MINUTE });
  await one.say(one.rulesNote({ title: "Far ahead" }), one.owner, { at: NOW + 11 * MINUTE });
  await one.act("title", { value: "Before the rules" }, one.mod, { at: NOW });
  assert.deepEqual(facts(one.room()), was);
  // Kept back, and heard only after the owner decided otherwise.
  await one.act("title", { value: "Slightly ahead" }, one.mod, { at: NOW + 4 * MINUTE });
  assert.equal(one.room().title, "Slightly ahead");
  await one.rules({ title: "Owner's answer" });
  assert.equal(one.room().title, "Owner's answer", "a date ahead doesn't beat what the owner did after it was heard");
  one.clock.now += 5 * MINUTE;
  await one.rules({ title: "Third" });
  await one.act("title", { value: "Late" }, one.mod, { at: NOW + 4 * MINUTE });
  assert.equal(one.room().title, "Third");
});

test("damaged and huge notes are ignored, and nothing stops", async (t) => {
  const one = await governed(t);
  await one.rules();
  const was = facts(one.room());
  const many = (count) => Array.from({ length: count }, () => shortId(newKeys().address));
  const id = shortId(one.bob.address);
  for (const more of [
    { title: "" }, { title: 5 }, { title: "x".repeat(61) }, { title: "\u200b" }, { title: "\ud800" }, { about: null }, { about: "x".repeat(201) }, { door: "ajar" }, { door: undefined },
    { mods: "x" }, { mods: many(11) }, { out: many(41) }, { mods: [one.bob.address] }, { mods: [`${id.slice(0, 42)}=`] }, { mods: [`${id}A`] }, { mods: [5] }, { mods: { length: 1 } }, { out: [null] }, { out: [["x"]] },
    { banner: "x" }, { banner: 7 }, { n: 0 }, { n: -1 }, { n: 1.5 }, { n: "60" }, { n: 2 ** 60 }, { n: null },
  ]) await one.say({ ...one.rulesNote({ title: "Broken", n: 60 }), ...more }, one.owner);
  await one.say(JSON.stringify(one.rulesNote({ title: "Broken" })).replace(/"n":(\d+)/, '"n":$1.0'), one.owner);
  // Another spelling of the same bytes.
  const odd = `${id.slice(0, 42)}${"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"["ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_".indexOf(id[42]) + 1]}`;
  await one.say(one.rulesNote({ title: "Broken", mods: [odd] }), one.owner);
  for (const more of [{ do: "title" }, { do: "title", value: "" }, { do: "title", value: {} }, { do: "about", value: null }, { do: "door", value: "" }, { do: "banner" }, { do: "remove" }, { do: "remove", who: one.bob.address }, { do: "remove", who: {} }, { do: "fly", who: id }, { do: null }, { do: ["mod"], who: id }, {}, { do: "__proto__", who: id }]) {
    await one.say({ somewhere: "act", ...more }, one.mod);
  }
  await one.say({ somewhere: ["rules"] }, one.owner);
  await one.say(`{"somewhere":"rules","mods":${"[".repeat(3000)}`, one.owner);
  await one.act("title", { value: "Under something" }, one.mod, { parent: "ab".repeat(32) });
  await one.say(one.rulesNote({ title: "Under something" }), one.owner, { parent: "ab".repeat(32) });
  assert.deepEqual(facts(one.room()), was);
  await one.act("title", { value: "Fine" });
  assert.equal(one.room().title, "Fine");
});

test("thirty acts of one mod in ten minutes count, and strangers' acts can't fill the memory", async (t) => {
  const one = await governed(t);
  await one.rules();
  for (let i = 1; i <= 31; i += 1) await one.act("title", { value: `t${i}` });
  assert.equal(one.room().title, "t30");
  for (let k = 0; k < 6; k += 1) {
    const eve = newKeys();
    for (let i = 0; i < 32; i += 1) await one.act("title", { value: "x" }, eve);
  }
  await one.ann.stop();
  const kept = JSON.parse(readFileSync(join(one.ann.home, "rooms.json"), "utf8")).rooms[0].powers.acts;
  assert.equal(kept.length, 30 + 150);
  const each = Map.groupBy(kept, ({ from }) => from);
  assert.deepEqual([...each.values()].filter((acts) => acts.length > 30), []);
  Object.assign(one.ann, await one.ann.start());
  one.clock.now += 11 * MINUTE;
  await one.act("title", { value: "later" });
  assert.equal(one.room().title, "later");
});

test("somebody removed isn't read any more, the old words neither; what they say meanwhile never shows", async (t) => {
  const one = await governed(t);
  await one.rules();
  const id = await one.say("buy this");
  await one.say("hello", one.mod);
  await one.act("remove", about(one.bob));
  assert.deepEqual([one.texts(), one.room().messages, one.ann.rooms.find(id), one.ann.rooms.knows(id)], [["hello"], 1, undefined, true]);
  await one.say("still here");
  assert.deepEqual(one.ann.heard, ["buy this", "hello"]);
  await one.act("restore", about(one.bob));
  assert.deepEqual(one.texts(), ["buy this", "hello"]);
  await one.say("sorry");
  assert.deepEqual(one.texts(), ["buy this", "hello", "sorry"]);
  await one.rules({ out: [shortId(one.bob.address)] });
  assert.deepEqual(one.texts(), ["hello"]);
});

for (const by of ["a mod", "the owner"]) {
  test(`removed by ${by}: the key is gone, nothing is said, and only the owner's welcome brings one back`, async (t) => {
    const one = await governed(t);
    await one.rules();
    await one.say("before");
    if (by === "a mod") await one.act("remove", about(one.ann.keys));
    else await one.rules({ out: [shortId(one.ann.keys.address)] });
    const { refused, topic } = one.room();
    assert.deepEqual([refused, topic, one.ann.net.topics.has(one.way().topic)], ["BLOCKED", null, false]);
    const published = one.network.published.length;
    await assert.rejects(one.ann.rooms.say(one.place, "why?"), /you were removed/);
    await assert.rejects(one.ann.rooms.drop("ab".repeat(32)), /only a message you sent/);
    assert.equal(await one.enter(), "BLOCKED");
    one.clock.now += 2 * DAY;
    await one.ann.stop();
    const file = readFileSync(join(one.ann.home, "rooms.json"), "utf8");
    assert.ok(!file.includes(KEY), "the key isn't in the file");
    Object.assign(one.ann, await one.ann.start());
    await one.ann.rooms.catchUp();
    await one.list({ key: KEY3 });
    await one.network.quiet();
    assert.deepEqual([one.room().refused, await one.enter()], ["BLOCKED", "BLOCKED"], "a new listing changes nothing");
    assert.equal(one.network.published.length, published + 1, "only that listing was sent since");
    await one.welcome(KEY2, one.mod);
    await one.welcome(KEY2, one.owner, NOW);
    assert.equal(one.room().refused, "BLOCKED", "not from a mod, and no old one");
    await one.welcome(KEY2);
    assert.deepEqual([one.room().refused, one.room().topic], [null, one.way(KEY2).topic]);
    // The act that put it out is still on the list, and is over.
    if (by === "a mod") await one.act("title", { value: "Garden" }, one.mod, { key: KEY2 });
    assert.equal(one.room().refused, null);
    await one.say("welcome back", one.mod, { key: KEY2 });
    await one.ann.rooms.say(one.place, "thanks");
    await one.network.quiet();
    assert.ok(one.texts().includes("welcome back"));
    assert.deepEqual(one.sent(KEY2), ['{"somewhere":"here","name":"ann"}', "thanks"]);
    // The rules that removed one, played back there.
    await one.say({ ...one.rulesNote({ out: [shortId(one.ann.keys.address)] }) }, one.owner, { key: KEY2, at: NOW + 1000 });
    assert.equal(one.room().refused, null);
  });
}

test("a new key from the owner: one reads and speaks there, and no longer where the room was", async (t) => {
  const one = await governed(t);
  await one.rules({ door: "invited" });
  const old = await one.say("under the old one");
  // Said there before ann had the key.
  await one.say("early", one.bob, { key: KEY2 });
  await one.welcome(KEY2);
  assert.deepEqual([...one.ann.net.topics].filter((at) => ![PUBLIC, one.ann.keys.address].includes(at)), [one.way(KEY2).topic]);
  await one.say("nobody hears this");
  await one.say("in the new one", one.bob, { key: KEY2 });
  await one.ann.rooms.say(one.place, "me too", old);
  await one.network.quiet();
  assert.deepEqual(one.texts(), ["under the old one", "early", "in the new one", "me too"]);
  assert.deepEqual(one.ann.heard, ["under the old one", "early", "in the new one"]);
  assert.deepEqual(one.sent(KEY2), ['{"somewhere":"here","name":"ann"}', "me too"]);
  // Opened again: the listing has the next key.
  await one.list({ key: KEY3 });
  assert.equal(one.room().topic, one.way(KEY3).topic);
});

test("a welcome counts only from the owner, later than the last, not from the future, for a room one is in", async (t) => {
  const one = await governed(t);
  await one.rules();
  await one.welcome(KEY2);
  const { topic } = one.room();
  const bad = [
    [KEY3, one.mod], [KEY3, one.bob], [KEY3, one.owner, NOW], [KEY3, one.owner, NOW + 11 * MINUTE], [PUBLIC, one.owner], ["zz", one.owner], [null, one.owner], [{}, one.owner],
  ];
  for (const args of bad) await one.welcome(...args);
  await one.seal({ somewhere: "welcome", room: "ab".repeat(32), key: KEY3 }, newKeys());
  await one.seal({ somewhere: "welcome", room: "02".repeat(32), key: KEY3 });
  await one.seal({ somewhere: "welcome", room: ROOM, key: KEY3 }, one.owner, undefined, { parent: "ab".repeat(32) });
  // An old listing with another key.
  await one.network.join().publish(PUBLIC, list(one.owner, { key: KEY3 }, NOW + 1).bytes);
  await one.network.quiet();
  assert.deepEqual([one.room().topic, one.ann.rooms.entered().length], [topic, 1]);
  await one.ann.rooms.leave(one.place);
  await one.welcome(KEY3);
  assert.deepEqual(one.ann.rooms.entered(), [], "nor after leaving");
});

test("a sealed frame that was changed, or is for somebody else, is nothing", async (t) => {
  const one = await governed(t);
  const note = { somewhere: "welcome", room: ROOM, key: KEY2 };
  const frame = sealTo(one.ann.keys.address, note, one.owner, NOW + 5);
  const open = (bytes) => one.ann.peer.unseal(bytes);
  assert.equal(JSON.parse(open(frame).text).key, KEY2);
  for (const at of [0, 1, 32, 33, 44, 45, 300, 4316, 4317, 4332]) {
    const changed = Buffer.from(frame);
    changed[at] ^= 1;
    assert.equal(open(changed), null, `byte ${at}`);
  }
  for (const bad of [Buffer.alloc(0), frame.subarray(1), Buffer.alloc(4333, 2), Buffer.concat([Buffer.from([2]), Buffer.alloc(4332)])]) assert.equal(open(bad), null);
  assert.equal(open(sealTo(one.bob.address, note, one.owner, NOW)), null);
  assert.equal(open(sealTo(one.ann.keys.address, note, one.ann.keys, NOW)), null, "from oneself");
});

test("off during a new key: the owner's answer waits in the stores, and what was said there is heard", async (t) => {
  const one = await governed(t);
  await one.rules();
  await one.ann.stop();
  await one.act("title", { value: "Meanwhile" });
  await one.welcome(KEY2);
  await one.say("hello?", one.mod, { key: KEY2 });
  Object.assign(one.ann, await one.ann.start());
  await one.ann.rooms.catchUp();
  await one.network.quiet();
  assert.deepEqual([one.room().topic, one.room().title, one.ann.heard], [one.way(KEY2).topic, "Meanwhile", ["hello?"]]);
});

test("a file from version 0.2.2 is read, and `here` is said once more under the key it has", async (t) => {
  const one = await governed(t);
  await one.say("kept");
  await one.ann.stop();
  const file = join(one.ann.home, "rooms.json");
  const [{ host, room, title, about: line, key, name, hereAt, closed, posts, drops, seen }] = JSON.parse(readFileSync(file, "utf8")).rooms;
  writeFileSync(file, JSON.stringify({ rooms: [{ host, room, title, about: line, key, name, hereAt, closed, posts, drops, seen }] }));
  one.clock.now += MINUTE;
  Object.assign(one.ann, await one.ann.start());
  await one.network.join().publish(PUBLIC, list(one.owner, { key: KEY3 }, NOW - HOUR).bytes);
  await one.ann.rooms.catchUp();
  await one.network.quiet();
  assert.equal(one.room().topic, one.way().topic, "an old listing played back moves nobody");
  assert.deepEqual(one.sent(), ['{"somewhere":"here","name":"ann"}', '{"somewhere":"here","name":"ann"}']);
  assert.deepEqual(one.texts(), ["kept"]);
  await one.rules();
  assert.equal(one.room().title, "Garden");
});

test("a network that fails for a moment doesn't lose the new key", async (t) => {
  const one = await governed(t);
  const { subscribe, past } = one.ann.net;
  let fails = 2;
  one.ann.net.subscribe = async (topic) => { if (fails-- > 0) throw new Error("busy"); return subscribe(topic); };
  let silent = 1;
  one.ann.net.past = async (...args) => { if (silent-- > 0) throw new Error("no store answers"); return past(...args); };
  await one.say("early", one.bob, { key: KEY2 });
  await one.welcome(KEY2);
  await until(() => one.texts().length);
  await one.network.quiet();
  assert.deepEqual([one.ann.net.topics.has(one.way(KEY2).topic), one.texts()], [true, ["early"]]);
});

test("an owner who sends keys without end is followed slowly, and ends at the last one", async (t) => {
  const one = await governed(t);
  let last;
  for (let i = 0; i < 40; i += 1) await one.welcome(last = createHash("sha256").update(`key ${i}`).digest("hex"));
  const here = one.network.published.filter(({ topic, bytes }) => topic !== PUBLIC && bytes[0] === 3).length;
  assert.ok(here <= 12, `${here} times`);
  one.clock.now += 11 * MINUTE;
  await until(() => one.ann.net.topics.has(one.way(last).topic));
  await one.network.quiet();
  assert.ok(one.ann.net.topics.has(one.way(last).topic));
});

test("a room by invitation is listed as one, and can't be entered", async (t) => {
  const one = await governed(t);
  await one.ann.rooms.leave(one.place);
  await one.list({ key: undefined, door: "invited" });
  assert.equal(one.ann.rooms.listed()[0].key, null);
  const before = one.network.published.length;
  assert.equal(await one.enter(), "BY_INVITATION");
  assert.deepEqual([one.ann.rooms.entered(), one.network.published.length], [[], before]);
  const read = (more) => listingIn(decode(list(one.owner, more).bytes));
  assert.equal(read({ door: "open" }).key, KEY);
  for (const bad of [{ door: "invited" }, { door: "invited", key: null }, { room: "02".repeat(32) }]) assert.equal(read(bad), null, JSON.stringify(bad));
});

test("a mod shut the door while the owner was off: who comes by the old listing is turned away, and stays so", async (t) => {
  const one = await governed(t);
  await one.rules();
  await one.ann.rooms.leave(one.place);
  await one.act("door", { value: "invited" });
  one.clock.now += MINUTE;
  assert.equal(await one.enter(), "BY_INVITATION");
  assert.deepEqual([one.room().refused, await one.enter()], ["BY_INVITATION", "BY_INVITATION"]);
  assert.equal(one.sent().at(-1), '{"somewhere":"bye"}');
  // The owner opens it again: a later listing.
  one.clock.now += MINUTE;
  await one.rules({}, { key: KEY2 });
  await one.list({ key: KEY2 });
  assert.equal((await one.enter()).refused, null);
});

test("a new key from before the invitation, heard again after a start, doesn't take its place", async (t) => {
  const one = await governed(t);
  await one.rules();
  await one.welcome(KEY3);
  await one.ann.rooms.leave(one.place);
  await one.invite();
  await one.ann.stop();
  Object.assign(one.ann, await one.ann.start());
  await one.ann.rooms.catchUp();
  await one.ann.rooms.accept(one.ann.rooms.invites()[0], "ann");
  assert.equal(one.room().topic, one.way(KEY2).topic);
});

test("an act that shut the door before one came in turns one out, whenever it is heard; the next listing lets in", async (t) => {
  const one = await governed(t);
  await one.rules();
  await one.ann.rooms.leave(one.place);
  const early = one.next();
  await one.list();
  await one.enter();
  await one.act("door", { value: "invited" }, one.mod, { at: early });
  assert.equal(one.room().refused, "BY_INVITATION");
  await one.rules({}, { key: KEY2 });
  await one.list({ key: KEY2 });
  assert.equal((await one.enter()).refused, null);
  await one.act("door", { value: "invited" }, one.mod, { key: KEY2 });
  assert.deepEqual([one.room().refused, one.room().byInvitation], [null, true], "shut while one is in: one stays");
});

test("an invitation waits: nothing is sent or listened to until ann's user says yes", async (t) => {
  const one = await governed(t);
  await one.rules({ door: "invited" });
  await one.rules({ door: "invited" }, { key: KEY2 });
  await one.ann.rooms.leave(one.place);
  const [before, topics] = [one.network.published.length, one.ann.net.topics.size];
  const frame = await one.invite();
  const [invite, ...more] = one.ann.rooms.invites();
  assert.deepEqual([invite.title, invite.from, more.length, one.ann.peer.claim(one.mod.address)], ["Garden", one.mod.address, 0, "molly"]);
  one.clock.now += DAY;
  await one.ann.stop();
  Object.assign(one.ann, await one.ann.start());
  await one.ann.rooms.catchUp();
  assert.deepEqual([one.ann.rooms.invites().length, one.ann.rooms.entered(), one.network.published.length, one.ann.net.topics.size], [1, [], before + 1, topics]);
  await one.ann.rooms.decline(invite);
  await one.ann.stop();
  Object.assign(one.ann, await one.ann.start());
  await one.network.join().publish(one.ann.keys.address, frame);
  await one.network.quiet();
  assert.deepEqual(one.ann.rooms.invites(), [], "no is no, also when it is played back");
  await assert.rejects(one.ann.rooms.accept(invite, "ann"), /gone/);
  await one.invite();
  await one.say("come in", one.mod, { key: KEY2 });
  const room = await one.ann.rooms.accept(one.ann.rooms.invites()[0], "ann");
  assert.deepEqual([room.topic, room.refused, one.texts(), one.ann.rooms.invites()], [one.way(KEY2).topic, null, ["come in"], []]);
  assert.deepEqual(one.sent(KEY2), ['{"somewhere":"here","name":"ann"}']);
});

test("an invitation from somebody who isn't a mod ends with the owner's next rules", async (t) => {
  const one = await governed(t);
  await one.rules();
  await one.ann.rooms.leave(one.place);
  await one.rules({ door: "invited" }, { key: KEY2 });
  await one.invite(one.bob);
  const room = await one.ann.rooms.accept(one.ann.rooms.invites()[0], "ann");
  assert.deepEqual([room.refused, room.waits], [null, true], "the rules there are older than the invitation");
  await one.rules({ door: "invited" }, { key: KEY2 });
  assert.equal(one.room().refused, "NOT_VALID");
  await assert.rejects(one.ann.rooms.say(one.place, "hi"), /didn't hold/);
  // The owner's own always holds, and one from a mod once the rules name them.
  for (const keys of [one.owner, one.mod]) {
    await one.invite(keys);
    await one.ann.rooms.accept(one.ann.rooms.invites()[0], "ann");
    await one.rules({ door: "invited" }, { key: KEY2 });
    assert.deepEqual([one.room().refused, one.room().waits], [null, false]);
    await one.ann.rooms.leave(one.place);
  }
});

test("an invitation lets somebody removed back in, and the owner's later key counts for it", async (t) => {
  const one = await governed(t);
  await one.rules({ out: [shortId(one.ann.keys.address)] });
  assert.equal(one.room().refused, "BLOCKED");
  await one.invite();
  await one.welcome(KEY3, one.bob);
  await one.ann.rooms.accept(one.ann.rooms.invites()[0], "ann");
  assert.deepEqual([one.room().refused, one.room().topic], [null, one.way(KEY2).topic]);
  await one.ann.rooms.leave(one.place);
  await one.invite();
  await one.welcome(KEY3);
  await one.ann.rooms.accept(one.ann.rooms.invites()[0], "ann");
  assert.equal(one.room().topic, one.way(KEY3).topic);
});

test("wrong invitations aren't kept, and at most ten of one person and fifty in all", async (t) => {
  const one = await governed(t);
  await one.rules();
  const other = "ef".repeat(32);
  const invite = (more, keys = one.bob, when) => one.invite(keys, { room: other, ...more }, when);
  for (const more of [
    { title: "" }, { title: "x".repeat(61) }, { title: 5 }, { key: undefined }, { key: PUBLIC }, { room: "x" }, { room: "02".repeat(32) }, { host: PUBLIC }, { host: one.ann.keys.address }, { host: undefined },
  ]) await invite(more);
  await invite({}, one.bob, NOW + 11 * MINUTE);
  await invite({}, one.bob, NOW - 8 * DAY);
  await one.invite(one.bob, { key: KEY3 }); // a room ann is in, from someone who can't have a new key
  assert.deepEqual(one.ann.rooms.invites(), []);
  await one.ann.peer.mute(one.bob.address);
  await invite({});
  assert.deepEqual(one.ann.rooms.invites(), []);
  await one.ann.peer.mute(one.bob.address, false);
  const number = (i) => createHash("sha256").update(`room ${i}`).digest("hex");
  for (let i = 0; i < 12; i += 1) await invite({ room: number(i) });
  assert.deepEqual(one.ann.rooms.invites().map(({ room }) => room), Array.from({ length: 10 }, (_, i) => number(i + 2)), "the oldest went");
  for (let k = 0; k < 6; k += 1) {
    const eve = newKeys();
    for (let i = 0; i < 9; i += 1) await invite({ room: number(`${k} ${i}`) }, eve);
  }
  assert.equal(one.ann.rooms.invites().length, 50);
  one.clock.now += 8 * DAY;
  assert.deepEqual(one.ann.rooms.invites(), [], "over after a week");
});

test("a muted owner's and mod's rules and acts still count; only their words are hidden", async (t) => {
  const one = await governed(t);
  await one.ann.peer.mute(one.owner.address);
  await one.ann.peer.mute(one.mod.address);
  await one.rules();
  await one.act("title", { value: "Quiet" });
  await one.say("words", one.owner);
  assert.deepEqual([one.room().title, one.texts()], ["Quiet", []]);
});
