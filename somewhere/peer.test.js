// Run with: node --test somewhere/peer.test.js
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AUTOMATIC_WINDOW, GROUPS, HOUR, MAX_AUTOMATIC, MAX_AUTOMATIC_EACH, MAX_EARLY_DROPS, MAX_FOLLOWERS, MINUTE, Peer } from "./peer.js";
import { standInNet } from "./stand-in.js";
import { OP, PUBLIC, decode, encode, newKeys } from "./wire.js";

const START = 1_800_000_000_000;

function world(t) {
  const network = standInNet();
  const dir = mkdtempSync(join(tmpdir(), "somewhere-peer-"));
  const peers = [];
  const clock = { now: START };
  t.after(async () => {
    for (const peer of peers) await peer.close();
    rmSync(dir, { recursive: true });
  });
  const raw = network.join();
  const w = {
    clock,
    network,
    quiet: network.quiet,
    /** Opens a peer, or the same one again after `close()`. */
    async person(keys = newKeys()) {
      const net = network.join();
      const file = join(dir, `${keys.address.slice(0, 16)}.json`);
      const peer = await Peer.open({ net, keys, file, now: () => clock.now });
      peers.push(peer);
      const heard = [];
      peer.on((event) => heard.push(event));
      return { peer, keys, net, file, heard, address: keys.address, texts: () => peer.events().map((e) => e.text) };
    },
    /** Publishes any event with any key, without a peer's manners. */
    say(event, keys, topic = event.to) {
      const made = encode({ at: clock.now, ...event }, keys);
      return raw.publish(topic, made.bytes).then(() => made);
    },
    play: (bytes, topic) => raw.publish(topic, bytes),
    /** What was published so far with this command. */
    said: (op, topic) =>
      network.published.filter((p) => (!topic || p.topic === topic) && decode(p.bytes)?.op === op).map((p) => decode(p.bytes)),
  };
  return w;
}

test("a message to a person is kept, shown and acknowledged once; an ACK gets no ACK", async (t) => {
  const w = world(t);
  const [ann, bob] = [await w.person(), await w.person()];
  const id = await ann.peer.send({ to: bob.address, text: "hi" });
  await w.quiet();
  assert.equal(bob.heard.length, 1);
  assert.equal(bob.heard[0].text, "hi");
  assert.equal(ann.heard.length, 0, "one's own events aren't news");
  assert.equal(ann.peer.delivered(id), true);
  await bob.peer.send({ to: ann.address, parent: id, text: "hi back" });
  await w.quiet();
  assert.equal(w.said(OP.ACK).length, 2);
});

test("nothing else is acknowledged: PUBLIC, a feed, a message to oneself, a muted sender", async (t) => {
  const w = world(t);
  const [ann, bob] = [await w.person(), await w.person()];
  await bob.peer.sub(ann.address);
  await ann.peer.send({ to: PUBLIC, text: "all" });
  await ann.peer.send({ to: ann.address, text: "feed" });
  await w.quiet();
  assert.deepEqual(bob.texts(), ["all", "feed"]);
  await bob.peer.mute(ann.address);
  await ann.peer.send({ to: bob.address, text: "muted" });
  await w.quiet();
  assert.deepEqual(bob.texts(), []);
  assert.equal(w.said(OP.ACK).length, 0);
});

test("one person gets 10 messages by itself in ten minutes, ACKs and answers together, and others still get theirs", async (t) => {
  const w = world(t);
  const ann = await w.person();
  const posts = [];
  for (let i = 0; i < 6; i += 1) posts.push(await ann.peer.send({ text: `post ${i}` }));
  const [stranger, other] = [newKeys(), newKeys()];
  const to = (keys) => w.network.published.filter((p) => p.topic === keys.address).length;
  for (const post of posts) await w.say({ op: OP.GET, to: PUBLIC, parent: post }, stranger);
  for (let i = 0; i < 100; i += 1) await w.say({ op: OP.SEND, to: ann.address, text: `${i}` }, stranger);
  await w.quiet();
  assert.equal(to(stranger), MAX_AUTOMATIC_EACH);
  assert.equal(ann.heard.length, 100, "all are still kept");
  await w.say({ op: OP.SEND, to: ann.address, text: "hello" }, other);
  await w.quiet();
  assert.equal(to(other), 1);
  w.clock.now += AUTOMATIC_WINDOW - 1;
  await w.say({ op: OP.SEND, to: ann.address, text: "too early" }, stranger);
  await w.quiet();
  assert.equal(to(stranger), MAX_AUTOMATIC_EACH);
  w.clock.now += 1;
  await w.say({ op: OP.SEND, to: ann.address, text: "later" }, stranger);
  await w.quiet();
  assert.equal(to(stranger), MAX_AUTOMATIC_EACH + 1);
});

test("everyone together gets 40 in ten minutes, ACKs and answers", async (t) => {
  const w = world(t);
  const ann = await w.person();
  const post = await ann.peer.send({ text: "post" });
  for (let i = 0; i < MAX_AUTOMATIC; i += 1) {
    await w.say({ op: OP.GET, to: PUBLIC, parent: post }, newKeys());
    await w.say({ op: OP.SEND, to: ann.address, text: "hi" }, newKeys());
  }
  await w.quiet();
  assert.equal(w.said(OP.ACK).length + w.said(OP.SEND).filter((e) => e.id === post).length - 1, MAX_AUTOMATIC);
});

test("three groups: a stranger's flood takes only strangers' places, and following moves someone's events", async (t) => {
  const w = world(t);
  const ann = await w.person();
  const [friend, loud, stranger] = [newKeys(), newKeys(), newKeys()];
  await ann.peer.sub(friend.address);
  const count = (keys) => ann.peer.events().filter((e) => e.from === keys.address).length;
  let said = 0;
  const flood = async (keys, many) => {
    for (let i = 0; i < many; i += 1) await w.say({ op: OP.SEND, to: PUBLIC, text: `${(said += 1)}` }, keys);
    await w.quiet();
  };
  await flood(stranger, 1);
  await flood(friend, GROUPS.followed.each + 5);
  said = 0;
  await flood(loud, GROUPS.strangers.each + 5);
  assert.deepEqual([friend, loud, stranger].map(count), [500, 200, 1]);
  assert.equal(ann.peer.events().find((e) => e.from === loud.address).text, "6", "the one heard first goes first");

  await ann.peer.sub(loud.address);
  await flood(loud, 100);
  assert.equal(count(loud), 300);
  const order = ann.peer.events().map((e) => e.id);
  await ann.peer.unsub(friend.address);
  await ann.peer.unsub(loud.address);
  assert.deepEqual([friend, loud, stranger].map(count), [200, 200, 1]);
  const left = ann.peer.events().map((e) => e.id);
  assert.deepEqual(left, order.filter((id) => left.includes(id)), "still in the order heard");

  ann.net.failing = true;
  await assert.rejects(ann.peer.sub(loud.address), /away/);
  ann.net.failing = false;
  await flood(loud, 10);
  assert.equal(count(loud), 200, "a follow that failed leaves them a stranger");
  await ann.peer.close();
  const again = await w.person(ann.keys);
  assert.deepEqual(again.peer.events().map((e) => e.id), ann.peer.events().map((e) => e.id));
});

test("one's name is said to everyone and on one's own feed, at most once an hour, and kept", async (t) => {
  const w = world(t);
  const [ann, bob] = [await w.person(), await w.person()];
  assert.equal(await ann.peer.sayName(), false);
  await ann.peer.setName("ann");
  await assert.rejects(ann.peer.setName("Ann!"), /isn't an LNS name/);
  assert.equal(await ann.peer.sayName(), true);
  await w.quiet();
  assert.deepEqual(w.said(OP.SEND).map((e) => [e.to, e.text]), [PUBLIC, ann.address].map((to) => [to, '{"somewhere":"profile","name":"ann"}']));
  assert.equal(bob.peer.claim(ann.address), "ann");
  await ann.peer.close();
  await bob.peer.close();
  const [ann2, bob2] = [await w.person(ann.keys), await w.person(bob.keys)];
  assert.equal(bob2.peer.claim(ann.address), "ann");
  w.clock.now += HOUR - 1;
  assert.equal(await ann2.peer.sayName(), false);
  w.clock.now += 1;
  assert.equal(await ann2.peer.sayName(), true);
  assert.equal(ann2.peer.events().length, 2, "the earlier ones make room");
  const old = w.network.published[0].bytes;
  w.clock.now += 10;
  await w.say({ op: OP.SEND, to: PUBLIC, text: '{"somewhere":"profile","name":"annie"}' }, ann.keys);
  await w.play(old, PUBLIC);
  await w.quiet();
  assert.equal(bob2.peer.claim(ann.address), "annie", "an old claim played back changes nothing");
});

test("only the person it was sent to can say a message arrived", async (t) => {
  const w = world(t);
  const [ann, bob] = [await w.person(), newKeys()];
  const id = await ann.peer.send({ to: bob.address, text: "hi" });
  await w.say({ op: OP.ACK, to: ann.address, parent: id }, newKeys());
  await w.quiet();
  assert.equal(ann.peer.delivered(id), false);
  await w.say({ op: OP.ACK, to: ann.address, parent: id }, bob);
  await w.quiet();
  assert.equal(ann.peer.delivered(id), true);
});

test("GET gives the original signed bytes on the asker's topic, once a minute for each asker and id", async (t) => {
  const w = world(t);
  const ann = await w.person();
  const [one, two] = [newKeys(), newKeys()];
  const post = await ann.peer.send({ text: "post" });
  const original = w.network.published[0].bytes;
  const ask = async (keys) => {
    await w.say({ op: OP.GET, to: ann.address, parent: post }, keys);
    await w.quiet();
    w.clock.now += 1; // the same words a moment later are another event
    return w.network.published.filter((p) => p.topic === keys.address);
  };
  const first = await ask(one);
  assert.equal(first.length, 1);
  assert.ok(first[0].bytes.equals(original));
  assert.equal((await ask(one)).length, 1);
  assert.equal((await ask(two)).length, 1, "someone else has a minute of their own");
  w.clock.now = START + MINUTE - 1;
  assert.equal((await ask(one)).length, 1);
  w.clock.now = START + MINUTE;
  assert.equal((await ask(one)).length, 2);
});

test("a GET played back later isn't answered again; one meant for another person never is", async (t) => {
  const w = world(t);
  const [ann, bob] = [await w.person(), await w.person()];
  await bob.peer.sub(ann.address);
  const post = await ann.peer.send({ to: ann.address, text: "post" });
  await w.quiet();
  const asker = newKeys();
  const { bytes } = await w.say({ op: OP.GET, to: ann.address, parent: post }, asker);
  await w.quiet();
  assert.equal(w.said(OP.SEND, asker.address).length, 1, "Ann answered, Bob only overheard it");
  w.clock.now += 2 * MINUTE;
  await w.play(bytes, ann.address);
  await w.quiet();
  assert.equal(w.said(OP.SEND, asker.address).length, 1);
});

test("get finds an event here, or fetches it, or gives null", async (t) => {
  const w = world(t);
  const ann = await w.person();
  const post = await ann.peer.send({ text: "early post" });
  await w.quiet();
  const bob = await w.person();
  assert.equal(bob.texts().length, 0);
  assert.equal((await bob.peer.get(post)).text, "early post");
  const said = w.network.published.length;
  assert.equal((await bob.peer.get(post)).text, "early post");
  assert.equal(w.network.published.length, said, "the second time it was already here");
  assert.equal(await bob.peer.get("a".repeat(64), { timeoutMs: 20 }), null);
  await assert.rejects(bob.peer.get("nonsense"), /64 lowercase hex/);
  bob.net.failing = true;
  await assert.rejects(bob.peer.get("b".repeat(64)), /away/);
});

test("an event for elsewhere that wasn't asked for is ignored", async (t) => {
  const w = world(t);
  const ann = await w.person();
  const { bytes } = await w.say({ op: OP.SEND, to: newKeys().address, text: "pushed" }, newKeys());
  await w.play(bytes, ann.address);
  await w.play(bytes, PUBLIC);
  await w.quiet();
  assert.deepEqual(ann.texts(), []);
});

test("DROP works only for the event's own sender", async (t) => {
  const w = world(t);
  const [ann, bob] = [await w.person(), await w.person()];
  const id = await ann.peer.send({ text: "mine" });
  await w.quiet();
  await w.say({ op: OP.DROP, to: PUBLIC, parent: id }, newKeys());
  await w.quiet();
  assert.deepEqual([ann.texts(), bob.texts()], [["mine"], ["mine"]]);
  await assert.rejects(bob.peer.drop(id), /only an event you sent/);
  await ann.peer.drop(id);
  await w.quiet();
  assert.deepEqual([ann.texts(), bob.texts()], [[], []]);
});

test("a dropped event never comes back by replay or GET; a GET gets the author's DROP, also for a latecomer", async (t) => {
  const w = world(t);
  const [ann, bob] = [await w.person(), await w.person()];
  const id = await ann.peer.send({ text: "oops" });
  const original = w.network.published[0].bytes;
  await w.quiet();
  await ann.peer.drop(id);
  await w.quiet();
  const drop = w.network.published.find((p) => decode(p.bytes).op === OP.DROP).bytes;
  await w.play(original, PUBLIC);
  await w.quiet();
  assert.deepEqual([ann.texts(), bob.texts()], [[], []]);
  assert.equal(await bob.peer.get(id), null);

  // The author may be away: Bob hands her DROP on, exactly as she signed it.
  await ann.peer.close();
  const late = await w.person();
  assert.equal(await late.peer.get(id, { from: bob.address, timeoutMs: 50 }), null);
  const answers = w.network.published.filter((p) => p.topic === late.address);
  assert.equal(answers.length, 1);
  assert.ok(answers[0].bytes.equals(drop));
  await w.play(original, PUBLIC);
  await w.quiet();
  assert.deepEqual(late.texts(), []);
});

test("a DROP before its event counts for its author, and does nothing from anyone else", async (t) => {
  const w = world(t);
  const ann = await w.person();
  const [author, stranger] = [newKeys(), newKeys()];
  const gone = encode({ op: OP.SEND, to: PUBLIC, text: "gone", at: START }, author);
  const stays = encode({ op: OP.SEND, to: PUBLIC, text: "stays", at: START }, author);
  await w.say({ op: OP.DROP, to: PUBLIC, parent: gone.id }, stranger);
  await w.say({ op: OP.DROP, to: PUBLIC, parent: gone.id }, author);
  await w.say({ op: OP.DROP, to: PUBLIC, parent: stays.id }, stranger);
  await w.quiet();
  // Nobody can tell yet whose event it is, so such a DROP isn't handed on.
  const asker = newKeys();
  await w.say({ op: OP.GET, to: ann.address, parent: stays.id }, asker);
  await w.play(gone.bytes, PUBLIC);
  await w.play(stays.bytes, PUBLIC);
  await w.quiet();
  assert.deepEqual(ann.texts(), ["stays"]);
  assert.equal(w.said(OP.DROP, asker.address).length, 0);
  await w.say({ op: OP.GET, to: ann.address, parent: gone.id }, asker);
  await w.quiet();
  assert.equal(w.said(OP.DROP, asker.address)[0].from, author.address);
});

test("a false DROP can't answer someone's get", async (t) => {
  const w = world(t);
  const ann = await w.person();
  const event = encode({ op: OP.SEND, to: PUBLIC, text: "real", at: START }, newKeys());
  const answer = ann.peer.get(event.id, { timeoutMs: 1000 });
  await w.say({ op: OP.DROP, to: PUBLIC, parent: event.id }, newKeys(), ann.address);
  await w.quiet();
  await w.play(event.bytes, ann.address);
  assert.equal((await answer).text, "real");
});

test("a drop or a message that couldn't be sent leaves things as they were", async (t) => {
  const w = world(t);
  const [ann, bob] = [await w.person(), await w.person()];
  const id = await ann.peer.send({ text: "post" });
  ann.net.failing = true;
  await assert.rejects(ann.peer.drop(id), /away/);
  await assert.rejects(ann.peer.send({ text: "lost" }), /away/);
  await assert.rejects(ann.peer.sub(bob.address), /away/);
  assert.deepEqual(ann.texts(), ["post"]);
  assert.deepEqual(ann.peer.following(), []);
  assert.equal(ann.net.topics.has(bob.address), false);
  ann.net.failing = false;
  await ann.peer.drop(id);
  assert.deepEqual(ann.texts(), []);
});

test("a duplicate is handled once", async (t) => {
  const w = world(t);
  const ann = await w.person();
  const { bytes } = await w.say({ op: OP.SEND, to: ann.address, text: "once" }, newKeys());
  for (let i = 0; i < 5; i += 1) await w.play(bytes, ann.address);
  await w.quiet();
  assert.equal(ann.heard.length, 1);
  assert.equal(ann.peer.events().length, 1);
  assert.equal(w.said(OP.ACK).length, 1);
});

test("the same words twice are two events, even within one millisecond", async (t) => {
  const w = world(t);
  const ann = await w.person();
  assert.notEqual(await ann.peer.send({ text: "yes" }), await ann.peer.send({ text: "yes" }));
  assert.equal(ann.peer.events().length, 2);
});

test("following: the feed is only its owner's posts, and an old SUB played back changes nothing", async (t) => {
  const w = world(t);
  const [ann, bob] = [await w.person(), await w.person()];
  await bob.peer.sub(ann.address);
  await ann.peer.send({ to: ann.address, text: "news" });
  await w.say({ op: OP.SEND, to: ann.address, text: "for Ann" }, newKeys());
  await w.quiet();
  assert.deepEqual(ann.peer.followers(), [bob.address]);
  assert.deepEqual(bob.texts(), ["news"]);
  assert.deepEqual(ann.texts(), ["news", "for Ann"]);
  assert.equal(bob.heard.length, 1);

  await bob.peer.unsub(ann.address);
  await w.quiet();
  await w.play(w.network.published[0].bytes, ann.address);
  await ann.peer.send({ to: ann.address, text: "more news" });
  await w.quiet();
  assert.deepEqual(ann.peer.followers(), []);
  assert.deepEqual(bob.peer.following(), []);
  assert.deepEqual(bob.texts(), ["news"]);
  await assert.rejects(bob.peer.unsub(ann.address), /not following/);
  await assert.rejects(bob.peer.sub(PUBLIC), /always hears/);
  await assert.rejects(bob.peer.sub(bob.address), /your own/);
});

test("events whose parent or recipient doesn't fit the command are ignored, and so is rubbish", async (t) => {
  const w = world(t);
  const ann = await w.person();
  const [keys, parent] = [newKeys(), "a".repeat(64)];
  await w.say({ op: OP.NOP, to: PUBLIC, parent }, keys);
  await w.say({ op: OP.SUB, to: ann.address, parent }, keys);
  await w.say({ op: OP.GET, to: PUBLIC }, keys);
  await w.say({ op: OP.DROP, to: PUBLIC }, keys);
  await w.say({ op: OP.ACK, to: ann.address }, keys);
  await w.play(Buffer.from("rubbish"), PUBLIC);
  await w.play(Buffer.alloc(0), ann.address);
  await w.quiet();
  assert.deepEqual([ann.peer.alive(), ann.peer.followers(), ann.peer.events()], [[], [], []]);
  await w.say({ op: OP.NOP, to: PUBLIC }, keys);
  await w.quiet();
  assert.deepEqual(ann.peer.alive(), [keys.address]);
});

test("an event from the future is kept and marked; what a caller does to it changes nothing here", async (t) => {
  const w = world(t);
  const ann = await w.person();
  const keys = newKeys();
  await w.say({ op: OP.SEND, to: PUBLIC, text: "fine", at: START + 10 * MINUTE }, keys);
  await w.say({ op: OP.SEND, to: PUBLIC, text: "off", at: START + 10 * MINUTE + 1 }, keys);
  await w.quiet();
  assert.deepEqual(ann.peer.events().map((e) => e.clockOff), [false, true]);
  ann.peer.events()[0].bytes.fill(0);
  assert.notEqual(ann.peer.events()[0].bytes[0], 0);
  assert.deepEqual(ann.peer.events({ last: 1 }).map((e) => e.text), ["off"]);
  assert.deepEqual(ann.peer.events({ address: ann.address }), []);
});

test("a listener that fails doesn't stop the peer", async (t) => {
  const w = world(t);
  const ann = await w.person();
  ann.peer.on(() => {
    throw new Error("mistake");
  });
  await w.say({ op: OP.SEND, to: PUBLIC, text: "one" }, newKeys());
  await w.say({ op: OP.SEND, to: PUBLIC, text: "two" }, newKeys());
  await w.quiet();
  assert.deepEqual(ann.texts(), ["one", "two"]);
});

test("everything survives a restart: events, follows, drops early and late, mutes, deliveries, who was handled", async (t) => {
  const w = world(t);
  const [ann, bob, dan] = [await w.person(), await w.person(), await w.person()];
  const author = newKeys();
  await ann.peer.sub(bob.address);
  await dan.peer.sub(ann.address);
  const kept = await ann.peer.send({ to: bob.address, text: "to Bob" });
  const oops = await ann.peer.send({ text: "oops" });
  const heard = await w.say({ op: OP.SEND, to: ann.address, text: "to Ann" }, author);
  const theirs = await w.say({ op: OP.SEND, to: PUBLIC, text: "theirs" }, author);
  const early = encode({ op: OP.SEND, to: PUBLIC, text: "early", at: START }, author);
  await w.say({ op: OP.DROP, to: PUBLIC, parent: early.id }, author);
  await w.say({ op: OP.NOP, to: PUBLIC }, author);
  await w.quiet();
  await w.say({ op: OP.DROP, to: PUBLIC, parent: theirs.id }, author);
  await ann.peer.drop(oops);
  await ann.peer.mute(dan.address);
  await w.quiet();
  const original = w.network.published.find((p) => decode(p.bytes).id === oops).bytes;
  await ann.peer.close();
  await ann.net.close();
  assert.equal(statSync(ann.file).mode & 0o777, 0o600);
  assert.ok(!readFileSync(ann.file, "utf8").includes(ann.keys.secret));

  const again = await w.person(ann.keys);
  assert.deepEqual(again.texts(), ["to Bob", "to Ann"]);
  assert.equal(again.peer.delivered(kept), true);
  assert.deepEqual(again.peer.following(), [bob.address]);
  assert.deepEqual(again.peer.followers(), [dan.address]);
  assert.deepEqual(again.peer.alive(), [author.address]);
  const acks = w.said(OP.ACK).length;
  await w.play(original, PUBLIC);
  await w.play(early.bytes, PUBLIC);
  await w.play(theirs.bytes, PUBLIC);
  await w.play(heard.bytes, ann.address);
  await dan.peer.send({ text: "muted" });
  await bob.peer.send({ to: bob.address, text: "Bob's news" });
  await w.quiet();
  assert.deepEqual(again.texts(), ["to Bob", "to Ann", "Bob's news"]);
  assert.equal(again.heard.length, 1);
  assert.equal(w.said(OP.ACK).length, acks);
  const asker = newKeys();
  await w.say({ op: OP.GET, to: ann.address, parent: oops }, asker);
  await w.quiet();
  assert.equal(w.said(OP.DROP, asker.address).length, 1);
});

test("what others send is saved by itself, without a close", async (t) => {
  const w = world(t);
  const ann = await w.person();
  await w.say({ op: OP.SEND, to: PUBLIC, text: "saved" }, newKeys());
  for (let i = 0; ; i += 1) {
    await new Promise((done) => setTimeout(done, 100));
    try {
      if (JSON.parse(readFileSync(ann.file, "utf8")).events.length === 1) break;
    } catch {
      assert.ok(i < 50, "never saved");
    }
  }
});

test("a broken file, or one of another key, stops the start and isn't written over", async (t) => {
  const w = world(t);
  const [ann, net] = [await w.person(), w.network.join()];
  await ann.peer.send({ text: "post" });
  await ann.peer.close();
  await assert.rejects(Peer.open({ net, keys: newKeys(), file: ann.file }), /another key/);
  writeFileSync(ann.file, "{");
  await assert.rejects(Peer.open({ net, keys: ann.keys, file: ann.file }), /can't read/);
  assert.equal(readFileSync(ann.file, "utf8"), "{");
});

test("a flood by strangers with every command pushes out none of one's own, and the file stays bounded", async (t) => {
  const w = world(t);
  const [ann, friend] = [await w.person(), await w.person()];
  await friend.peer.sub(ann.address);
  const old = await ann.peer.send({ text: "my first" });
  const oops = await ann.peer.send({ text: "oops" });
  const original = w.network.published.find((p) => decode(p.bytes).id === oops).bytes;
  await ann.peer.drop(oops);
  await w.quiet();
  await friend.peer.close();

  const strangers = Array.from({ length: 50 }, newKeys);
  const by = (i) => strangers[i % strangers.length];
  const extra = 100;
  const first = encode({ op: OP.SEND, to: PUBLIC, text: "0", at: START }, by(0));
  for (let i = 0; i < GROUPS.strangers.max + extra; i += 1) await w.say({ op: OP.SEND, to: PUBLIC, text: `${i}` }, by(i));
  for (let i = 0; i < MAX_EARLY_DROPS + extra; i += 1) {
    await w.say({ op: OP.DROP, to: PUBLIC, parent: i.toString(16).padStart(64, "a") }, by(i));
  }
  for (const keys of strangers) {
    await w.say({ op: OP.SUB, to: ann.address }, keys);
    await w.say({ op: OP.NOP, to: PUBLIC }, keys);
    await w.say({ op: OP.ACK, to: ann.address, parent: old }, keys);
    await w.say({ op: OP.GET, to: PUBLIC, parent: "b".repeat(64) }, keys);
  }
  await w.quiet();
  await w.play(first.bytes, PUBLIC); // pushed out long ago, and still not news
  await w.play(original, PUBLIC);
  await w.quiet();

  const events = ann.peer.events();
  assert.equal(events.length, GROUPS.strangers.max + 1);
  assert.equal(events[0].id, old);
  assert.ok(!events.some((e) => e.id === first.id), "it took nobody's place either");
  assert.equal(ann.heard.length, GROUPS.strangers.max + extra);
  assert.ok(ann.peer.followers().includes(friend.address));
  await ann.peer.close();
  const kept = JSON.parse(readFileSync(ann.file, "utf8"));
  assert.equal(kept.events.length, GROUPS.strangers.max + 1);
  assert.equal(kept.earlyDrops.length, MAX_EARLY_DROPS);
  assert.equal(kept.myDrops.length, 1);
});

test("a full list of followers keeps those it has; only someone who left gives way", async (t) => {
  const w = world(t);
  const ann = await w.person();
  await ann.peer.close();
  const [early, left] = [newKeys(), newKeys()];
  const kept = JSON.parse(readFileSync(ann.file, "utf8"));
  kept.followers = [[early.address, { at: 1, on: true }], [left.address, { at: 1, on: true }]];
  for (let i = 2; i < MAX_FOLLOWERS; i += 1) kept.followers.push([i.toString(16).padStart(64, "0"), { at: 1, on: true }]);
  writeFileSync(ann.file, JSON.stringify(kept));
  const again = await w.person(ann.keys);
  const [one, two] = [newKeys(), newKeys()];
  await w.say({ op: OP.SUB, to: ann.address }, one);
  await w.quiet();
  assert.ok(!again.peer.followers().includes(one.address));
  await w.say({ op: OP.UNSUB, to: ann.address }, left);
  await w.say({ op: OP.SUB, to: ann.address }, two);
  await w.quiet();
  assert.ok(again.peer.followers().includes(two.address));
  assert.ok(again.peer.followers().includes(early.address));
});

test("one's own events stay at the newest thousand, and old ones played back don't push those out", async (t) => {
  const w = world(t);
  const ann = await w.person();
  await ann.peer.send({ text: "oldest" });
  const { bytes } = w.network.published[0];
  // Sent from another device with the same key, which is quicker than a thousand saves.
  for (let i = 1; i < GROUPS.own.max; i += 1) await w.say({ op: OP.SEND, to: PUBLIC, text: `${i}` }, ann.keys);
  await w.quiet();
  await ann.peer.send({ text: "newest" });
  await w.play(bytes, PUBLIC);
  await w.quiet();
  const texts = ann.texts();
  assert.equal(texts.length, GROUPS.own.max);
  assert.deepEqual([texts[0], texts.at(-1)], ["1", "newest"]);
});

test("after close nothing is heard or sent, and a waiting get ends", async (t) => {
  const w = world(t);
  const ann = await w.person();
  const waiting = ann.peer.get("a".repeat(64), { timeoutMs: 60_000 });
  await w.quiet();
  await ann.peer.close();
  assert.equal(await waiting, null);
  await assert.rejects(ann.peer.send({ text: "late" }), /closed/);
  await w.say({ op: OP.SEND, to: PUBLIC, text: "late" }, newKeys());
  await w.quiet();
  assert.deepEqual(ann.texts(), []);
});
