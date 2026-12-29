// Run with: node --test somewhere/net.test.js
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { memoryNet, openNet } from "./net.js";

const ANN = "a".repeat(64);
const BOB = "b".repeat(64);
const topic = (address) => `/somewhere-test/1/${address}/bin`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const everyByte = (size) => Uint8Array.from({ length: size }, (_, i) => i);

async function until(what, ready) {
  for (let i = 0; i < 500; i++) {
    if (ready()) return;
    await sleep(10);
  }
  assert.fail(`never happened: ${what}`);
}

/** Stands in for logosctl. The session folder holds its calls, its events and how it should misbehave. */
const FAKE = `#!${process.execPath}
const fs = require("node:fs");
const [, session, command, target, method, ...args] = process.argv.slice(2);
const file = (name) => session + "/" + name;
const mode = (name) => fs.existsSync(file(name));
const answer = (result) => console.log(JSON.stringify({ method, module: target, result, status: "ok" }));
fs.appendFileSync(file("calls"), JSON.stringify([command, method, ...args]) + "\\n");
if (command === "watch") {
  if (mode("nowatch")) { console.error("no daemon is running"); process.exit(1); }
  let at = fs.statSync(file("events")).size;
  fs.writeFileSync(file("watching"), "");
  setInterval(() => {
    if (mode("die")) { fs.rmSync(file("die")); process.exit(1); }
    const all = fs.readFileSync(file("events"));
    if (all.length > at) process.stdout.write(all.subarray(at));
    at = all.length;
  }, 5);
} else if (method === "send" && mode("hang")) {
  setInterval(() => {}, 1000);
} else if (method === "send" && mode("jam")) {
  console.log(JSON.stringify({ status: "error", code: "RPC_FAILED", message: "call to 'delivery_module.send' timed out after 20000ms" }));
  process.exit(3);
} else if (method === "send" && mode("refuse")) {
  answer({ error: null, success: false, value: null });
} else if (method === "subscribe" && mode("nosub")) {
  answer({ error: "no node", success: false, value: null });
} else if (method === "send") {
  const hash = "0xsend" + fs.readFileSync(file("calls"), "utf8").match(/"send"/g).length;
  answer({ error: null, success: true, value: hash });
} else if (method === "storeQuery") {
  const [query, store] = process.argv.slice(7).map((a) => a.replace(/^(str|json):/, ""));
  const pages = JSON.parse(fs.readFileSync(file("stores"), "utf8"))[store];
  const at = Number(JSON.parse(query).paginationCursor ?? 0);
  if (!pages) answer({ error: "no such peer", success: false, value: null });
  else answer({ error: null, success: true, value: JSON.stringify({ statusCode: 200, messages: pages[at], ...(pages[at + 1] && { paginationCursor: String(at + 1) }) }) });
} else answer({ error: null, success: true, value: method === "getConnectionStatus" ? "Connected" : null });
`;

async function node(t, options = {}) {
  const session = mkdtempSync(join(tmpdir(), "somewhere-net-"));
  const logosctl = join(session, "logosctl.cjs");
  writeFileSync(logosctl, FAKE, { mode: 0o700 });
  writeFileSync(join(session, "events"), "");
  const errors = [];
  const n = {
    errors, session,
    open: () => openNet({ logosctl, session, settleMs: 200, retryMs: 20, onError: (e) => errors.push(e.message), ...options }),
    calls: (method) => readFileSync(join(session, "calls"), "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((c) => c[1] === method || c[0] === method),
    set: (name) => writeFileSync(join(session, name), ""),
    has: (name) => existsSync(join(session, name)),
    unset: (name) => rmSync(join(session, name)),
    event: (event, ...args) => appendFileSync(join(session, "events"),
      `${JSON.stringify({ data: Object.fromEntries(args.map((a, i) => [`arg${i}`, a])), event, module: "delivery_module" })}\n`),
    arrive: (hash, address, bytes) => n.event("messageReceived", hash, topic(address), { _bytes: Buffer.from(bytes).toString("base64url") }, "live", 1),
  };
  t.after(() => rmSync(session, { recursive: true, force: true }));
  if (options.fail) return n;
  n.net = n.open();
  t.after(() => n.net.close());
  n.got = [];
  await until("the watch", () => n.has("watching"));
  n.net.onMessage((bytes, address) => n.got.push([Buffer.from(bytes).toString("hex"), address]));
  return n;
}

test("bytes go to the node as base64url on the address's topic, and every byte value survives", async (t) => {
  const n = await node(t);
  const bytes = everyByte(4272);
  await n.net.publish(ANN, bytes);
  const [, , where, what] = n.calls("send")[0];
  assert.equal(where, `str:${topic(ANN)}`);
  const text = JSON.parse(what.slice("json:".length))._bytes;
  assert.match(text, /^[A-Za-z0-9_-]+$/);
  assert.deepEqual(new Uint8Array(Buffer.from(text, "base64url")), bytes);
});

test("a message from the node arrives whole, once, with its address", async (t) => {
  const n = await node(t);
  await n.net.subscribe(ANN);
  assert.deepEqual(n.calls("subscribe")[0].slice(2), [`str:${topic(ANN)}`]);
  const bytes = everyByte(4272);
  for (let i = 0; i < 3; i++) n.arrive("0xaa", ANN, bytes);
  n.arrive("0xbb", ANN, [1]);
  await until("both", () => n.got.length >= 2);
  assert.deepEqual(n.got, [[Buffer.from(bytes).toString("hex"), ANN], ["01", ANN]]);
});

test("other topics, other events and broken lines are passed over", async (t) => {
  const n = await node(t);
  await n.net.subscribe(ANN);
  n.arrive("0x1", BOB, [1]);
  n.event("messageReceived", "0x2", "/logos-chat/1/x/proto", { _bytes: "AQ" });
  n.event("messageReceived", "0x3", topic(ANN), "not bytes");
  n.event("messageReceived", "0x4", topic(ANN));
  n.event("connectionStateChanged", "Connected", 1);
  n.arrive("0x5", ANN, [5]);
  await until("the good one", () => n.got.length);
  assert.deepEqual(n.got, [["05", ANN]]);
});

test("nothing comes after unsubscribe", async (t) => {
  const n = await node(t);
  await n.net.subscribe(ANN);
  await n.net.subscribe(BOB);
  await n.net.unsubscribe(ANN);
  assert.equal(n.calls("unsubscribe").length, 1);
  n.arrive("0x1", ANN, [1]);
  n.arrive("0x2", BOB, [2]);
  await until("bob's", () => n.got.length);
  assert.deepEqual(n.got, [["02", BOB]]);
});

test("a publisher hears its own message once, later, and only where it listens", async (t) => {
  const n = await node(t);
  await n.net.subscribe(ANN);
  const bytes = Uint8Array.of(7);
  const publishing = n.net.publish(ANN, bytes);
  bytes[0] = 9; // the caller's buffer is the caller's again
  await publishing;
  assert.equal(n.got.length, 0);
  // Should a node ever echo it, it is still one message.
  n.arrive("0xsend1", ANN, [7]);
  await n.net.publish(BOB, Uint8Array.of(8));
  await sleep(50);
  assert.deepEqual(n.got, [["07", ANN]]);
});

test("one listener that throws doesn't keep the message from the next", async (t) => {
  const n = await node(t);
  await n.net.subscribe(ANN);
  const more = [];
  n.net.onMessage(() => { throw new Error("broken listener"); });
  n.net.onMessage((bytes) => more.push(bytes[0]));
  n.arrive("0x1", ANN, [1]);
  await until("the second listener", () => more.length);
  assert.deepEqual(n.errors, ["broken listener"]);
});

test("a jammed node is a clear error, and the send isn't repeated", async (t) => {
  const n = await node(t);
  n.set("jam");
  await assert.rejects(n.net.publish(ANN, Uint8Array.of(1)), /no answer to send in 20 s.*jammed.*says: Connected.*may or may not/);
  assert.equal(n.calls("send").length, 1);
});

test("a logosctl that never ends is stopped", async (t) => {
  // It gets its own limit plus five seconds.
  const n = await node(t, { timeoutMs: 100 });
  n.set("hang");
  const started = Date.now();
  await assert.rejects(n.net.publish(ANN, Uint8Array.of(1)), /jammed/);
  assert.ok(Date.now() - started < 8000);
});

test("a refusal without a reason is still an error", async (t) => {
  const n = await node(t);
  n.set("refuse");
  await assert.rejects(n.net.publish(ANN, Uint8Array.of(1)), /refused send: it gave no reason/);
});

test("a refused subscribe rejects and delivers nothing", async (t) => {
  const n = await node(t);
  n.set("nosub");
  await assert.rejects(n.net.subscribe(ANN), /refused subscribe: no node/);
  n.arrive("0x1", ANN, [1]);
  await sleep(50);
  assert.deepEqual(n.got, []);
});

test("a send that fails after it was accepted is reported, someone else's isn't", async (t) => {
  const n = await node(t);
  await n.net.publish(ANN, Uint8Array.of(1));
  n.event("messageError", "0xother", "NotPropagated", "not ours", 1);
  n.event("messageError", "0xsend1", "NotPropagated", "no peers", 1);
  await until("the report", () => n.errors.length);
  assert.deepEqual(n.errors, ["a message did not reach the network: no peers"]);
});

test("a watch that dies is started again, with its topics", async (t) => {
  const n = await node(t);
  await n.net.subscribe(ANN);
  await n.net.subscribe(BOB);
  await n.net.unsubscribe(BOB);
  n.set("die");
  await until("asked again", () => n.calls("subscribe").length === 3);
  assert.deepEqual(n.calls("subscribe")[2].slice(2), [`str:${topic(ANN)}`]);
  assert.equal(n.calls("watch").length, 2);
  assert.match(n.errors[0], /listening to the node stopped/);
  n.arrive("0x9", ANN, [9]);
  await until("the message", () => n.got.length);
});

test("it keeps trying while the node is away", async (t) => {
  const n = await node(t);
  await n.net.subscribe(ANN);
  n.set("nowatch");
  n.set("die");
  await until("three tries", () => n.calls("watch").length >= 4);
  n.unset("nowatch");
  await until("asked again", () => n.calls("subscribe").length === 2);
  n.arrive("0x9", ANN, [9]);
  await until("the message", () => n.got.length);
});

test("topics the node refuses after a restart are asked for again", async (t) => {
  const n = await node(t);
  await n.net.subscribe(ANN);
  n.set("nosub");
  n.set("die");
  await until("a refusal", () => n.errors.some((e) => e.includes("no node")));
  n.unset("nosub");
  const before = n.calls("subscribe").length;
  await until("asked again", () => n.calls("subscribe").length > before);
  assert.equal(n.calls("watch").length, 2);
  n.arrive("0x9", ANN, [9]);
  await until("the message", () => n.got.length);
});

test("openNet answers at once, and without a node the first call says why", async (t) => {
  const n = await node(t, { fail: true });
  n.set("nowatch");
  const net = n.open();
  net.onMessage(() => {});
  await assert.rejects(net.subscribe(ANN), /no daemon is running/);
  await assert.rejects(net.publish(ANN, Uint8Array.of(1)), /no daemon is running/);
  await net.close();
  assert.equal(n.calls("send").length, 0);
  const nowhere = openNet({ logosctl: "/nowhere/logosctl", session: "/nowhere" });
  await assert.rejects(nowhere.subscribe(ANN), /ENOENT/);
  await nowhere.close();
});

test("closing while still opening ends the watch", async (t) => {
  const n = await node(t, { fail: true });
  const net = n.open();
  const early = net.subscribe(ANN);
  await Promise.all([net.close(), assert.rejects(early)]);
  await sleep(100);
  assert.deepEqual(n.errors, []);
});

test("close leaves the node's topics, ends the watch and refuses further use", async (t) => {
  const n = await node(t);
  await n.net.subscribe(ANN);
  await n.net.close();
  await n.net.close();
  assert.equal(n.calls("unsubscribe").length, 1);
  await assert.rejects(n.net.publish(ANN, Uint8Array.of(1)), /closed/);
  await assert.rejects(n.net.subscribe(ANN), /closed/);
  await sleep(100);
  assert.equal(n.calls("watch").length, 1);
  assert.deepEqual(n.errors, []);
});

test("a wrong address or no bytes never reaches the node", async (t) => {
  const n = await node(t);
  for (const bad of ["", "A".repeat(64), `${ANN}0`, "../x"]) await assert.rejects(n.net.subscribe(bad), /64 lowercase hex/);
  await assert.rejects(n.net.publish(ANN, "text"), /takes bytes/);
  assert.equal(n.calls("send").length + n.calls("subscribe").length, 0);
});

/** Two members on one memory network, sending 200 messages; which ones the second got. */
async function lossy(options) {
  const world = memoryNet(options);
  const [ann, bob] = [world.join(), world.join()];
  const got = { ann: [], bob: [] };
  ann.onMessage((bytes) => got.ann.push(bytes[0]));
  bob.onMessage((bytes) => got.bob.push(bytes[0]));
  await ann.subscribe(BOB);
  await bob.subscribe(BOB);
  for (let i = 0; i < 200; i++) await ann.publish(BOB, Uint8Array.of(i));
  await sleep(20);
  return got;
}

test("memory: everyone listening hears it, the publisher too, in order and not before publish returns", async () => {
  const world = memoryNet();
  const [ann, bob, eve] = [world.join(), world.join(), world.join()];
  const got = [];
  for (const [name, net] of Object.entries({ ann, bob, eve })) net.onMessage((bytes, address) => got.push([name, bytes[0], address]));
  await ann.subscribe(BOB);
  await bob.subscribe(BOB);
  await eve.subscribe(ANN);
  const bytes = Uint8Array.of(1);
  await ann.publish(BOB, bytes);
  bytes[0] = 5;
  assert.deepEqual(got, []);
  await ann.publish(BOB, Uint8Array.of(2));
  await sleep(20);
  assert.deepEqual(got, [["ann", 1, BOB], ["bob", 1, BOB], ["ann", 2, BOB], ["bob", 2, BOB]]);
});

test("memory: late, unsubscribed and closed members hear nothing", async () => {
  const world = memoryNet();
  const [ann, bob] = [world.join(), world.join()];
  const got = [];
  bob.onMessage((bytes) => got.push(bytes[0]));
  await ann.publish(BOB, Uint8Array.of(1));
  await bob.subscribe(BOB);
  await sleep(5);
  await ann.publish(BOB, Uint8Array.of(2));
  await sleep(5);
  await bob.unsubscribe(BOB);
  await ann.publish(BOB, Uint8Array.of(3));
  await bob.subscribe(BOB);
  await bob.close();
  await ann.publish(BOB, Uint8Array.of(4));
  await sleep(5);
  assert.deepEqual(got, [2]);
  await assert.rejects(bob.publish(BOB, Uint8Array.of(5)), /closed/);
});

test("memory: receivers can't change each other's bytes", async () => {
  const world = memoryNet();
  const [ann, bob] = [world.join(), world.join()];
  const got = [];
  for (const net of [ann, bob]) {
    await net.subscribe(BOB);
    net.onMessage((bytes) => {
      got.push(bytes[0]);
      bytes[0] = 99;
    });
  }
  await ann.publish(BOB, Uint8Array.of(1));
  await sleep(5);
  assert.deepEqual(got, [1, 1]);
});

test("memory: the same seed loses the same messages, another seed others, your own copy none", async () => {
  const one = await lossy({ drop: 0.3, seed: 7 });
  assert.deepEqual(await lossy({ drop: 0.3, seed: 7 }), one);
  assert.notDeepEqual((await lossy({ drop: 0.3, seed: 8 })).bob, one.bob);
  assert.equal(one.ann.length, 200);
  assert.ok(one.bob.length > 110 && one.bob.length < 170, `${one.bob.length} of 200 arrived`);
  assert.equal((await lossy({ drop: 1 })).bob.length, 0);
  assert.equal((await lossy({})).bob.length, 200);
});

test("events travel padded and arrive as they were", async () => {
  const { padded, unpadded } = await import("./net.js");
  const { encode, decode, newKeys, PUBLIC, OP } = await import("./wire.js");
  const keys = newKeys();
  for (const text of ["hi", "ends in zeros\0\0", "x".repeat(4095), "x".repeat(4096)]) {
    const { bytes } = encode({ op: OP.SEND, to: PUBLIC, text }, keys);
    assert.equal(padded(bytes).length, 176 + 4096);
    assert.deepEqual(unpadded(padded(bytes)), bytes);
    assert.deepEqual(unpadded(bytes), bytes);
    assert.equal(decode(unpadded(padded(bytes))).text, text);
  }
  const { bytes } = encode({ op: OP.SEND, to: PUBLIC, text: "hi" }, keys);
  const dirty = padded(bytes);
  dirty[4000] = 1;
  assert.equal(decode(unpadded(dirty)), null);
  const beyond = padded(bytes);
  beyond.writeUInt32LE(0xffffffff, 4);
  assert.equal(decode(unpadded(beyond)), null);
  assert.deepEqual(unpadded(Buffer.from([1, 2, 0])), Buffer.from([1, 2, 0]));
});

const HOUR = 3_600_000;
/** A message as a store gives it. */
const stored = (hash, address, bytes, hoursAgo = 0) => ({
  messageHash: hash, message: { contentTopic: topic(address), payload: Buffer.from(bytes).toString("base64"), timestamp: (Date.now() - hoursAgo * HOUR) * 1e6 },
});

test("earlier messages come from two stores, page after page, each once; a store that is away is passed over", async (t) => {
  const n = await node(t, { stores: ["a", "gone", "b"] });
  // 0xfb and 0xff give the "+" and "/" of base64.
  const pages = [[stored("1", ANN, [0xfb, 0xff]), stored("2", BOB, [2])], [stored("3", ANN, [3])]];
  writeFileSync(join(n.session, "stores"), JSON.stringify({ a: pages, b: [[stored("3", ANN, [3]), stored("4", ANN, [4])]] }));
  const past = await n.net.past(ANN);
  assert.deepEqual(past.map((b) => b.toString("hex")).sort(), ["03", "04", "fbff"]);
  const asked = n.calls("storeQuery").map((c) => JSON.parse(c[2].slice(4)));
  assert.ok(asked.every((q) => q.contentTopics[0] === topic(ANN) && q.paginationForward === false));
});

test("earlier messages are asked for no further back than wanted, and an empty network says so", async (t) => {
  const n = await node(t, { stores: ["a"] });
  writeFileSync(join(n.session, "stores"), JSON.stringify({ a: [[stored("1", ANN, [1], 30)], [stored("2", ANN, [2], 40)]] }));
  assert.equal((await n.net.past(ANN, { since: Date.now() - 25 * HOUR })).length, 1);
  assert.equal((await n.net.past(ANN, { pages: 1 })).length, 1);
  assert.equal((await n.net.past(ANN)).length, 2);
  writeFileSync(join(n.session, "stores"), "{}");
  await assert.rejects(n.net.past(ANN), /no earlier messages/);
});
