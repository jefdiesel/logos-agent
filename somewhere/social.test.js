// Ordinary social interactions, done with the seven commands. Run with: node --test somewhere/social.test.js
//
// The word in brackets is the row's category in COVERAGE.md:
//   [as is]      works with the seven as SPEC.md describes them
//   [agreement]  works only when both sides agree what the payload says; the agreement is in the test
//   [can't]      the test passes by showing the failure
// GUESS marks what SPEC.md leaves open about the peer.
import assert from "node:assert/strict";
import {
  createCipheriv, createDecipheriv, createHash, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes,
} from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { memoryNet } from "./net.js";
import { Peer } from "./peer.js";
import { OP, PUBLIC, decode, encode, newKeys } from "./wire.js";

/** Waits for something to become true: the network delivers later, and has no "all delivered" signal. */
async function until(check, what) {
  const end = Date.now() + 3000;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) assert.fail(`never happened: ${what}`);
    await sleep(5);
  }
}

/** Before saying something did NOT arrive, give it time to. */
const settle = () => sleep(100);

/** One network. `person()` runs a Peer; `outsider()` is a bare connection that follows no rules. */
async function world(t) {
  const network = memoryNet();
  const dir = await mkdtemp(join(tmpdir(), "somewhere-social-"));
  const open = [];
  // Every event gets its own time, so "the newest" is never a tie.
  let clock = Date.now();
  t.after(async () => {
    for (const each of open) await each.close();
    await rm(dir, { recursive: true, force: true });
  });
  return {
    async person() {
      const keys = newKeys();
      const net = await network.join();
      // GUESS: `now` is a function giving Unix milliseconds, and `file` need not exist yet.
      const peer = await Peer.open({ net, keys, file: join(dir, `${keys.address}.json`), now: () => ++clock });
      open.push(peer);
      return { peer, keys, address: keys.address };
    },
    async outsider(...topics) {
      const net = await network.join();
      open.push(net);
      const heard = [];
      net.onMessage((bytes) => heard.push(bytes));
      for (const topic of topics) await net.subscribe(topic);
      return {
        heard,
        texts: () => heard.map(decode).filter((e) => e?.op === OP.SEND).map((e) => e.text),
        replay: (bytes, topic) => net.publish(topic, bytes),
        /** Signs with any key and publishes, without a Peer's manners. */
        async say(event, keys) {
          const { id, bytes } = encode({ at: ++clock, ...event }, keys);
          await net.publish(event.to, bytes);
          return id;
        },
      };
    },
  };
}

// GUESS: events() gives decoded events, as `decode` does, without the dropped and muted ones.
const seen = async (who) => [...(await who.peer.events({ last: 1000 }))];
const find = async (who, id) => (await seen(who)).find((e) => e.id === id);
const arrives = (who, id) => until(() => find(who, id), `event ${id} arriving`);

// GUESS: followers(), following() and alive() name full addresses. The container is left open here.
const lists = (value, address) =>
  JSON.stringify(value instanceof Map || value instanceof Set ? [...value] : value).includes(address);

/** `follower` follows `followed`, and both know it. */
async function follow(follower, followed) {
  await follower.peer.sub(followed.address);
  await until(async () => lists(await followed.peer.followers(), follower.address), "the follow being noted");
}

// Most agreements below are one idea: the text is JSON with a `kind`. The event has no such field.
const kind = (name, more = {}) => JSON.stringify({ kind: name, ...more });
function read(event) {
  try {
    const value = JSON.parse(event.text);
    return typeof value?.kind === "string" ? value : null;
  } catch {
    return null;
  }
}
const ofKind = (events, name) => events.map((event) => ({ event, body: read(event) })).filter((x) => x.body?.kind === name);
const newest = (items) => items.sort((a, b) => b.event.at - a.event.at)[0];

// ---- Posting ----

test("[as is] public post", async (t) => {
  const w = await world(t);
  const [alice, bob] = [await w.person(), await w.person()];
  const id = await alice.peer.send({ to: PUBLIC, text: "Good morning" });
  const post = await arrives(bob, id);
  assert.equal(post.text, "Good morning");
  assert.equal(post.from, alice.address);
});

test("[as is] reply and thread", async (t) => {
  const w = await world(t);
  const [alice, bob, carol] = [await w.person(), await w.person(), await w.person()];
  const post = await alice.peer.send({ to: PUBLIC, text: "Where do we eat?" });
  await arrives(bob, post);
  const reply = await bob.peer.send({ to: PUBLIC, parent: post, text: "The noodle place" });
  await arrives(alice, reply);
  const second = await alice.peer.send({ to: PUBLIC, parent: reply, text: "Eight o'clock" });

  // Carol said nothing, and can still put the thread together, last reply first.
  await arrives(carol, second);
  const thread = [];
  for (let id = second; thread.length < 3; id = thread.at(-1).parent) thread.push(await arrives(carol, id));
  assert.deepEqual(thread.map((e) => e.text), ["Eight o'clock", "The noodle place", "Where do we eat?"]);
});

/** Who likes a post: one like a person, however often they press it. */
const likes = async (who, id) => new Set(ofKind(await seen(who), "like").filter((x) => x.event.parent === id).map((x) => x.event.from));

test("[agreement] like", async (t) => {
  const w = await world(t);
  const [alice, bob, carol] = [await w.person(), await w.person(), await w.person()];
  const post = await alice.peer.send({ to: PUBLIC, text: "I passed my exam" });
  await arrives(bob, post);
  await bob.peer.send({ to: PUBLIC, parent: post, text: kind("like") });
  const again = await bob.peer.send({ to: PUBLIC, parent: post, text: kind("like") });
  await arrives(carol, again);
  await until(async () => (await likes(alice, post)).size === 1, "Alice seeing the like");
  assert.deepEqual([...(await likes(carol, post))], [bob.address]);

  // To a reader that hasn't heard of the agreement, a like is a reply with odd text.
  const plain = await find(carol, again);
  assert.equal(plain.op, OP.SEND);
  assert.equal(plain.text, '{"kind":"like"}');
});

test("[agreement] unlike", async (t) => {
  const w = await world(t);
  const [alice, bob] = [await w.person(), await w.person()];
  const post = await alice.peer.send({ to: PUBLIC, text: "I passed my exam" });
  await arrives(bob, post);
  const like = await bob.peer.send({ to: PUBLIC, parent: post, text: kind("like") });
  await until(async () => (await likes(alice, post)).size === 1, "the like");
  await bob.peer.drop(like);
  await until(async () => (await likes(alice, post)).size === 0, "the like going away");
});

test("[agreement] repost", async (t) => {
  const w = await world(t);
  const [alice, bob, carol] = [await w.person(), await w.person(), await w.person()];
  await follow(bob, alice);
  await follow(carol, bob);
  const post = await alice.peer.send({ to: alice.address, text: "The bridge is open again" });
  await arrives(bob, post);
  const repost = await bob.peer.send({ to: bob.address, parent: post, text: kind("repost") });

  // Carol follows only Bob: she has the repost but not the post, and asks Bob for it.
  assert.equal(read(await arrives(carol, repost)).kind, "repost");
  assert.equal(await find(carol, post), undefined);
  const original = await carol.peer.get(post, { from: bob.address, timeoutMs: 2000 });
  assert.equal(original.text, "The bridge is open again");
  assert.equal(original.from, alice.address, "Bob passed it on; Alice's signature still shows it is hers");
});

test("[agreement] quote", async (t) => {
  const w = await world(t);
  const [alice, bob, carol] = [await w.person(), await w.person(), await w.person()];
  const post = await alice.peer.send({ to: PUBLIC, text: "Tabs are better" });
  await arrives(bob, post);
  // Not in `parent`: that would make it a reply in Alice's thread.
  const quote = await bob.peer.send({ to: PUBLIC, text: kind("quote", { of: post, say: "Bold claim" }) });
  const got = await arrives(carol, quote);
  assert.equal(got.parent, PUBLIC, "it starts its own thread"); // zeros, the same 32 bytes as PUBLIC
  assert.equal(read(got).say, "Bold claim");
  assert.equal((await arrives(carol, read(got).of)).text, "Tabs are better");
});

/** The text a reader should show: the author's newest edit, or the original. */
async function current(who, id) {
  const post = await find(who, id);
  const edits = ofKind(await seen(who), "edit").filter((x) => x.event.parent === id && x.event.from === post.from);
  return newest(edits)?.body.text ?? post.text;
}

test("[agreement] edit", async (t) => {
  const w = await world(t);
  const [alice, bob, mallory] = [await w.person(), await w.person(), await w.person()];
  const post = await alice.peer.send({ to: PUBLIC, text: "See you Tusday" });
  await arrives(mallory, post);
  await alice.peer.send({ to: PUBLIC, parent: post, text: kind("edit", { text: "See you Tuesday" }) });
  const forged = await mallory.peer.send({ to: PUBLIC, parent: post, text: kind("edit", { text: "Never mind" }) });
  await arrives(bob, forged);
  await until(async () => (await current(bob, post)) === "See you Tuesday", "Bob seeing the edit");
  assert.equal((await find(bob, post)).text, "See you Tusday", "the first version is still there to read");
});

test("[as is] delete, as a request", async (t) => {
  const w = await world(t);
  const [alice, bob] = [await w.person(), await w.person()];
  const post = await alice.peer.send({ to: PUBLIC, text: "Oops" });
  await arrives(bob, post);
  await alice.peer.drop(post);
  await until(async () => !(await find(bob, post)), "Bob's copy going away");
});

test("[can't] delete for certain", async (t) => {
  const w = await world(t);
  const [alice, bob] = [await w.person(), await w.person()];
  const archive = await w.outsider(PUBLIC);
  const post = await alice.peer.send({ to: PUBLIC, text: "Oops" });
  await arrives(bob, post);
  await until(() => archive.texts().includes("Oops"), "the archive hearing it");
  await alice.peer.drop(post);
  await until(async () => !(await find(bob, post)), "Bob's copy going away");

  // Someone who ignores the DROP still holds a copy with Alice's valid signature.
  const copy = archive.heard.find((bytes) => decode(bytes)?.id === post);
  assert.equal(decode(copy).from, alice.address);
  // A person who joins later never heard the DROP, so the post is back for them.
  const dana = await w.person();
  await archive.replay(copy, PUBLIC);
  assert.equal((await arrives(dana, post)).text, "Oops");
});

test("[agreement] mention", async (t) => {
  const w = await world(t);
  const [alice, bob, carol] = [await w.person(), await w.person(), await w.person()];
  await follow(carol, alice);
  const post = await alice.peer.send({ to: alice.address, text: `Lunch with @${bob.address}` });
  await arrives(carol, post);
  await settle();
  assert.equal(await find(bob, post), undefined, "an event has one recipient, so Bob isn't told");

  // The agreement: @address in the text names a person, and that person is sent a pointer.
  const notice = await alice.peer.send({ to: bob.address, parent: post, text: kind("mention") });
  const got = await arrives(bob, notice);
  assert.equal(read(got).kind, "mention");
  const full = await bob.peer.get(got.parent, { from: got.from, timeoutMs: 2000 });
  assert.ok(full.text.includes(`@${bob.address}`));
});

// ---- Following ----

test("[as is] follow", async (t) => {
  const w = await world(t);
  const [alice, bob] = [await w.person(), await w.person()];
  await follow(bob, alice);
  assert.ok(lists(await bob.peer.following(), alice.address));
  const post = await alice.peer.send({ to: alice.address, text: "For my followers" });
  assert.equal((await arrives(bob, post)).text, "For my followers");
});

test("[as is] unfollow", async (t) => {
  const w = await world(t);
  const [alice, bob] = [await w.person(), await w.person()];
  await follow(bob, alice);
  await bob.peer.unsub(alice.address);
  await until(async () => !lists(await alice.peer.followers(), bob.address), "Alice noting it");
  assert.ok(!lists(await bob.peer.following(), alice.address));
  const post = await alice.peer.send({ to: alice.address, text: "For my followers" });
  await settle();
  assert.equal(await find(bob, post), undefined);
});

test("[as is] list of the followers who told you", async (t) => {
  const w = await world(t);
  const [alice, bob, carol] = [await w.person(), await w.person(), await w.person()];
  await follow(bob, alice);
  await follow(carol, alice);
  const followers = await alice.peer.followers();
  assert.ok(lists(followers, bob.address) && lists(followers, carol.address));
});

test("[can't] complete list of followers", async (t) => {
  const w = await world(t);
  const [alice, bob] = [await w.person(), await w.person()];
  await follow(bob, alice);
  // Reading a topic needs no SUB. SUB only says that you do.
  const quiet = await w.outsider(alice.address);
  await alice.peer.send({ to: alice.address, text: "For my followers" });
  await until(() => quiet.texts().includes("For my followers"), "the quiet reader hearing it");
  const followers = await alice.peer.followers();
  assert.equal([...(followers.keys?.() ?? followers)].length, 1, "Alice knows of Bob only"); // GUESS: an array, Set or Map
});

// ---- Messages ----

test("[as is] direct message", async (t) => {
  const w = await world(t);
  const [alice, bob] = [await w.person(), await w.person()];
  const id = await alice.peer.send({ to: bob.address, text: "Are you free tonight?" });
  const got = await arrives(bob, id);
  assert.equal(got.text, "Are you free tonight?");
  assert.equal(got.to, bob.address);
});

/** Encrypts with a key both sides can work out from their own secret and the other's public key. */
const agreed = (mine, theirs) => {
  const shared = diffieHellman({ privateKey: mine, publicKey: createPublicKey({ key: { kty: "OKP", crv: "X25519", x: theirs }, format: "jwk" }) });
  return Buffer.from(hkdfSync("sha256", shared, "", "somewhere-social-test", 32));
};

test("[agreement] private direct message", async (t) => {
  const w = await world(t);
  const [alice, bob, follower] = [await w.person(), await w.person(), await w.person()];
  const eve = await w.outsider(bob.address);
  await follow(follower, bob);

  // As they are, a direct message is readable by anyone who listens on the topic.
  const open = await alice.peer.send({ to: bob.address, text: "My door code is 4711" });
  await until(() => eve.texts().includes("My door code is 4711"), "Eve reading it");
  // Bob's feed is only what he sends himself, so his followers aren't shown it. That is manners, not a lock.
  await arrives(bob, open);
  await settle();
  assert.equal(await find(follower, open), undefined);

  // The agreement: everyone posts an encryption key, and private text is sealed with it.
  const [a, b] = [generateKeyPairSync("x25519"), generateKeyPairSync("x25519")];
  const half = (pair) => pair.publicKey.export({ format: "jwk" }).x;
  const aKey = await alice.peer.send({ to: PUBLIC, text: kind("sealing-key", { x: half(a) }) });
  const bKey = await bob.peer.send({ to: PUBLIC, text: kind("sealing-key", { x: half(b) }) });
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", agreed(a.privateKey, read(await arrives(alice, bKey)).x), nonce);
  const box = Buffer.concat([cipher.update("The new code is 0815"), cipher.final(), cipher.getAuthTag()]);
  const id = await alice.peer.send({
    to: bob.address, text: kind("sealed", { nonce: nonce.toString("base64"), box: box.toString("base64") }),
  });

  const got = read(await arrives(bob, id));
  const sealed = Buffer.from(got.box, "base64");
  const open2 = createDecipheriv("aes-256-gcm", agreed(b.privateKey, read(await arrives(bob, aKey)).x), Buffer.from(got.nonce, "base64"));
  open2.setAuthTag(sealed.subarray(-16));
  assert.equal(Buffer.concat([open2.update(sealed.subarray(0, -16)), open2.final()]).toString(), "The new code is 0815");

  // Eve can't read the text any more. The header still tells her who wrote to whom, and when.
  const heard = await until(() => eve.heard.map(decode).find((e) => e?.id === id), "Eve hearing the sealed one");
  assert.ok(!heard.text.includes("0815"));
  assert.deepEqual([heard.from, heard.to], [alice.address, bob.address]);
});

test("[agreement] group chat", async (t) => {
  const w = await world(t);
  const [alice, bob, carol] = [await w.person(), await w.person(), await w.person()];
  // A fresh address can't be the room: what others send to an address one follows isn't shown.
  const shared = newKeys().address;
  await alice.peer.sub(shared);
  const unseen = await bob.peer.send({ to: shared, text: "Anyone here?" });
  await settle();
  assert.equal(await find(alice, unseen), undefined);

  // The agreement: a room is a list of members, and each message goes to every one of them.
  const room = { id: randomBytes(8).toString("hex"), members: [alice.address, bob.address, carol.address] };
  for (const guest of [bob, carol]) {
    const invitation = await alice.peer.send({ to: guest.address, text: kind("invite", { room }) });
    assert.deepEqual(read(await arrives(guest, invitation)).room, room);
  }
  const say = async (who, text) => {
    for (const to of room.members.filter((m) => m !== who.address)) {
      await who.peer.send({ to, text: kind("room", { room: room.id, text }) });
    }
  };
  const said = async (who) => ofKind(await seen(who), "room").filter((x) => x.body.room === room.id).map((x) => x.body.text);
  await say(bob, "Hello both");
  for (const member of [alice, carol]) await until(async () => (await said(member)).includes("Hello both"), "a member hearing it");

  // It travels in the open: listening to one member is enough to read the room.
  const eve = await w.outsider(alice.address);
  await say(carol, "Just us here");
  await until(() => eve.texts().some((text) => text.includes("Just us here")), "Eve reading the room");
});

test("[as is] seeing that a direct message was delivered", async (t) => {
  const w = await world(t);
  const [alice, bob] = [await w.person(), await w.person()];
  const id = await alice.peer.send({ to: bob.address, text: "Did you get this?" });
  // GUESS: delivered(id) is true after the ACK and false before it.
  await until(() => alice.peer.delivered(id), "the ACK");

  const post = await alice.peer.send({ to: PUBLIC, text: "Did anyone get this?" });
  await arrives(bob, post);
  await settle();
  assert.ok(!(await alice.peer.delivered(post)), "a public post is never acknowledged");
});

test("[agreement] seeing that a message was read", async (t) => {
  const w = await world(t);
  const [alice, bob] = [await w.person(), await w.person()];
  const id = await alice.peer.send({ to: bob.address, text: "Read this" });
  await until(() => alice.peer.delivered(id), "the ACK");
  const wasRead = async () => ofKind(await seen(alice), "read").some((x) => x.event.parent === id && x.event.from === bob.address);
  // The ACK came from Bob's program. Bob himself hasn't looked yet.
  assert.equal(await wasRead(), false);
  await bob.peer.send({ to: alice.address, parent: id, text: kind("read") });
  await until(wasRead, "the read receipt");
});

test("[as is] presence", async (t) => {
  const w = await world(t);
  const [alice, bob] = [await w.person(), await w.person()];
  assert.ok(!lists(await alice.peer.alive(), bob.address));
  await bob.peer.nop(PUBLIC);
  await until(async () => lists(await alice.peer.alive(), bob.address), "Alice noting that Bob is there");
});

// ---- Who you are ----

const profile = async (who, address) => newest(ofKind(await seen(who), "profile").filter((x) => x.event.from === address))?.body;

test("[agreement] profile name and picture", async (t) => {
  const w = await world(t);
  const [alice, bob, mallory] = [await w.person(), await w.person(), await w.person()];
  const picture = randomBytes(1500).toString("base64"); // small enough for one event
  await alice.peer.send({ to: PUBLIC, text: kind("profile", { name: "Alise", picture }) });
  await alice.peer.send({ to: PUBLIC, text: kind("profile", { name: "Alice", picture }) });
  await until(async () => (await profile(bob, alice.address))?.name === "Alice", "the newer name");
  assert.equal((await profile(bob, alice.address)).picture, picture);

  // Nothing makes a name yours: another key can use the same one.
  await mallory.peer.send({ to: PUBLIC, text: kind("profile", { name: "Alice" }) });
  await until(async () => (await profile(bob, mallory.address))?.name === "Alice", "a second Alice");
});

/** The address that speaks for `address` now: named by the old key, or by a backup the old key had named. */
async function movedTo(who, address) {
  const events = await seen(who);
  const backup = newest(ofKind(events, "backup").filter((x) => x.event.from === address))?.body.address;
  const moves = ofKind(events, "moved").filter((x) => x.body.of === address && [address, backup].includes(x.event.from));
  return newest(moves)?.body.to ?? address;
}

test("[agreement] change your key", async (t) => {
  const w = await world(t);
  const [old, fresh, bob, mallory] = [await w.person(), await w.person(), await w.person(), await w.person()];
  await mallory.peer.send({ to: PUBLIC, text: kind("moved", { of: old.address, to: mallory.address }) });
  await old.peer.send({ to: PUBLIC, text: kind("moved", { of: old.address, to: fresh.address }) });
  await until(async () => (await movedTo(bob, old.address)) === fresh.address, "Bob learning the new key");
  await follow(bob, fresh);
});

test("[agreement] lost key, with a backup key named beforehand", async (t) => {
  const w = await world(t);
  const [old, backup, fresh, bob] = [await w.person(), await w.person(), await w.person(), await w.person()];
  const named = await old.peer.send({ to: PUBLIC, text: kind("backup", { address: backup.address }) });
  await arrives(bob, named);
  // From here on the old key is gone.
  await backup.peer.send({ to: PUBLIC, text: kind("moved", { of: old.address, to: fresh.address }) });
  await until(async () => (await movedTo(bob, old.address)) === fresh.address, "Bob learning the new key");
});

test("[can't] lost key, with nothing arranged beforehand", async (t) => {
  const w = await world(t);
  const [old, fresh, bob, mallory] = [await w.person(), await w.person(), await w.person(), await w.person()];
  const post = await old.peer.send({ to: PUBLIC, text: "My old post" });
  await arrives(bob, post);
  const claim = "I lost my key, this is me now";
  const ids = [await fresh.peer.send({ to: PUBLIC, text: claim }), await mallory.peer.send({ to: PUBLIC, text: claim })];
  // The true claim and the false one differ in nothing Bob could check.
  const [a, b] = [await arrives(bob, ids[0]), await arrives(bob, ids[1])];
  assert.deepEqual([a.text, a.op, a.to, a.parent], [b.text, b.op, b.to, b.parent]);
  // And the new key has no say over the old posts.
  const wire = await w.outsider();
  const drop = await wire.say({ op: OP.DROP, to: PUBLIC, parent: post }, fresh.keys);
  assert.ok(drop);
  await settle();
  assert.equal((await find(bob, post)).text, "My old post");
});

// ---- Unwanted people and posts ----

test("[as is] mute", async (t) => {
  const w = await world(t);
  const [alice, bob, carol] = [await w.person(), await w.person(), await w.person()];
  await alice.peer.mute(carol.address);
  const noise = await carol.peer.send({ to: PUBLIC, text: "Buy now" });
  await arrives(bob, noise);
  await settle();
  // GUESS: a muted person's later events stay out of events(). It is Alice's own choice: Bob still sees them.
  assert.equal(await find(alice, noise), undefined);
});

test("[can't] block someone from reading or reaching you", async (t) => {
  const w = await world(t);
  const [alice, carol, carolAgain] = [await w.person(), await w.person(), await w.person()];
  await alice.peer.mute(carol.address);
  const post = await alice.peer.send({ to: PUBLIC, text: "Not for Carol" });
  assert.equal((await arrives(carol, post)).text, "Not for Carol", "she reads on");
  // A new key costs nothing, so she also writes on.
  const id = await carolAgain.peer.send({ to: alice.address, text: "It's me, Carol" });
  assert.equal((await arrives(alice, id)).text, "It's me, Carol");
});

test("[agreement] report a post, and moderators' labels", async (t) => {
  const w = await world(t);
  const [alice, moderator, spammer] = [await w.person(), await w.person(), await w.person()];
  const post = await spammer.peer.send({ to: PUBLIC, text: "Buy now" });
  await arrives(alice, post);
  const report = await alice.peer.send({ to: moderator.address, parent: post, text: kind("report", { reason: "spam" }) });
  const got = await arrives(moderator, report);
  assert.equal(read(got).reason, "spam");
  await moderator.peer.send({ to: PUBLIC, parent: got.parent, text: kind("label", { value: "spam" }) });

  // A reader hides what is labelled by moderators they picked, and only by those.
  const shows = async (who, picked) => {
    const labelled = ofKind(await seen(who), "label").filter((x) => picked.includes(x.event.from)).map((x) => x.event.parent);
    return (await seen(who)).some((e) => e.id === post && !labelled.includes(post));
  };
  await until(async () => !(await shows(alice, [moderator.address])), "the label taking effect");
  assert.equal(await shows(alice, []), true);
});

test("[can't] take someone's post down for everyone", async (t) => {
  const w = await world(t);
  const [bob, moderator, spammer] = [await w.person(), await w.person(), await w.person()];
  const post = await spammer.peer.send({ to: PUBLIC, text: "Buy now" });
  await arrives(bob, post);
  const wire = await w.outsider();
  await wire.say({ op: OP.DROP, to: PUBLIC, parent: post }, moderator.keys);
  await settle();
  assert.equal((await find(bob, post)).text, "Buy now", "a DROP counts only from the post's author");
});

// ---- Finding things ----

test("[agreement] search", async (t) => {
  const w = await world(t);
  const [alice, index] = [await w.person(), await w.person()];
  const post = await alice.peer.send({ to: PUBLIC, text: "A recipe for plum cake" });
  await arrives(index, post);

  // GET takes an id, not a word. So: ask a person who offers search, and get ids back.
  const dana = await w.person();
  const question = await dana.peer.send({ to: index.address, text: kind("find", { word: "plum" }) });
  const { word } = read(await arrives(index, question));
  const ids = (await seen(index)).filter((e) => !read(e) && e.text?.includes(word)).map((e) => e.id);
  const answer = await index.peer.send({ to: dana.address, parent: question, text: kind("found", { ids }) });
  const found = read(await arrives(dana, answer)).ids;
  assert.deepEqual(found, [post]);
  const got = await dana.peer.get(found[0], { from: index.address, timeoutMs: 2000 });
  assert.equal(got.text, "A recipe for plum cake");
});

test("[agreement] reading history from before you joined", async (t) => {
  const w = await world(t);
  const [alice, bob] = [await w.person(), await w.person()];
  const old = [];
  for (const text of ["Day one", "Day two"]) old.push(await alice.peer.send({ to: alice.address, text }));
  for (const id of old) await arrives(alice, id); // GUESS: a peer keeps, and shows itself, what it sent
  await settle(); // so nothing is still on its way when Bob starts to listen
  await follow(bob, alice);
  await settle();
  assert.equal(await find(bob, old[0]), undefined, "following doesn't bring the past");

  // GET would bring it, but Bob knows no id. The agreement: ask for the newest ids, and get a list.
  const question = await bob.peer.send({ to: alice.address, text: kind("history") });
  await arrives(alice, question);
  const mine = (await seen(alice)).filter((e) => e.from === alice.address && e.to === alice.address).map((e) => e.id);
  const answer = await alice.peer.send({ to: bob.address, parent: question, text: kind("ids", { ids: mine }) });
  const texts = [];
  for (const id of read(await arrives(bob, answer)).ids) {
    texts.push((await bob.peer.get(id, { from: alice.address, timeoutMs: 2000 })).text);
  }
  assert.deepEqual(texts.sort(), ["Day one", "Day two"]);
});

test("[agreement] picture larger than one payload", async (t) => {
  const w = await world(t);
  const [alice, bob] = [await w.person(), await w.person()];
  const picture = randomBytes(10_000);
  const fits = () => {
    try {
      return decode(encode({ op: OP.SEND, to: PUBLIC, payload: picture, at: Date.now() }, alice.keys).bytes) !== null;
    } catch {
      return false;
    }
  };
  assert.equal(fits(), false, "one event can't carry it");

  // The agreement: numbered pieces, then a list of their ids in order with the whole picture's hash.
  // As text, because Peer.send takes only text: that makes the picture a third bigger.
  const pieces = [];
  for (const data of picture.toString("base64").match(/.{1,3000}/g)) {
    pieces.push(await alice.peer.send({ to: PUBLIC, text: kind("piece", { data }) }));
  }
  const sha256 = createHash("sha256").update(picture).digest("hex");
  const list = await alice.peer.send({ to: PUBLIC, text: kind("picture", { pieces, sha256 }) });

  const got = read(await arrives(bob, list));
  let data = "";
  for (const id of got.pieces) data += read(await arrives(bob, id)).data;
  const whole = Buffer.from(data, "base64");
  assert.equal(createHash("sha256").update(whole).digest("hex"), got.sha256);
  assert.ok(whole.equals(picture));
});
