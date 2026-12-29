// Run with: node --test somewhere/rooms.test.js
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Peer } from "./peer.js";
import { MAX_TEXT, Rooms, listingIn, lock, unlock, wayOf } from "./rooms.js";
import { standInNet } from "./stand-in.js";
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
    const rooms = await Rooms.open({ net, peer, file: join(home, "rooms.json"), now });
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
