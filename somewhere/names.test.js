// Run with: node --test somewhere/names.test.js
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AGAIN, Names, PER_MINUTE, entryIn, kitWriter, nameFrom, nodeReader } from "./names.js";

const ANN = "a".repeat(64);
const BOB = "b".repeat(64);
const NOW = 1_800_000_000_000;

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), "somewhere-names-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("a name is read as Names writes it, and lookalikes are no names", () => {
  for (const typed of ["jef", " Jef.lez ", "@jef", "lns:jef", "lns://JEF"]) assert.equal(nameFrom(typed), "jef");
  assert.equal(nameFrom("blog.jef"), "blog.jef");
  for (const bad of ["", "a.b.c", "-a", "a-", "a--b", "jéf", "\u212Aim", "a b", "a_b", "x".repeat(33), ".a", null, 5, ["jef"]]) {
    assert.equal(nameFrom(bad), null, String(bad));
  }
});

test("only a fresh, whole answer counts; no answer is never no", () => {
  const answer = (somewhere, more, value) => ({ success: true, value: { texts: { somewhere }, ...value }, ...more });
  assert.equal(entryIn(answer(` ${ANN}\n`), NOW), ANN);
  for (const none of [undefined, "", "abc", 5]) assert.equal(entryIn(answer(none), NOW), null);
  assert.equal(entryIn({ success: true, value: null }, NOW), null);
  assert.equal(entryIn(answer(ANN, {}, { lapsed: true }), NOW), null);
  assert.equal(entryIn({ success: false, busy: true }, NOW), "later");
  assert.equal(entryIn(answer(ANN, { updating: true, read_at: NOW / 1000 - 46 }), NOW), "later");
  assert.equal(entryIn(answer(ANN, { updating: true, read_at: NOW / 1000 - 45 }), NOW), ANN);
  for (const unread of [answer(ANN, { stale: true }), { success: false, error: "x" }, null, "x"]) assert.equal(entryIn(unread, NOW), undefined);
});

test("the node is asked again while it is busy, and its silence is not checked", async (t) => {
  const dir = temp(t);
  const logosctl = join(dir, "logosctl.cjs");
  writeFileSync(logosctl, `#!${process.execPath}
const fs = require("node:fs");
const [, session, ...words] = process.argv.slice(2);
fs.appendFileSync(session + "/calls", words.join(" ") + "\\n");
const count = fs.readFileSync(session + "/calls", "utf8").trim().split("\\n").length;
if (words[3] === "str:silent") process.exit(3);
const said = count < 3 ? { success: false, busy: true } : { success: true, value: { texts: { somewhere: "${ANN}" } } };
console.log(JSON.stringify({ status: "ok", result: JSON.stringify(said) }));
`);
  chmodSync(logosctl, 0o700);
  const read = nodeReader({ logosctl, session: dir, pauseMs: 5 });
  assert.equal(await read("ann"), ANN);
  assert.equal(readFileSync(join(dir, "calls"), "utf8"), "call names resolve str:ann\n".repeat(3));
  assert.equal(await read("silent"), undefined);
  assert.equal(await nodeReader({ logosctl: "/nowhere", session: dir })("ann"), undefined);
});

test("a name read once isn't read again for ten minutes, and an earlier key is known as such", async (t) => {
  const file = join(temp(t), "names.json");
  let now = NOW;
  let owner = ANN;
  let reads = 0;
  const make = () => new Names({ file, now: () => now, read: async () => ((reads += 1), owner) });
  const names = make();
  assert.deepEqual(names.says(ANN, "ann"), { name: null, note: "not_checked" });
  assert.deepEqual(names.says(ANN, null), { name: null, note: "none" });
  await Promise.all([names.resolve("ann"), names.resolve("ann")]);
  assert.deepEqual(names.says(ANN, "ann"), { name: "ann" });
  assert.deepEqual(names.says(BOB, "ann"), { name: null, note: "none" });
  now += AGAIN - 1;
  await names.resolve("ann");
  assert.equal(reads, 1);
  now += 1;
  owner = BOB;
  await names.resolve("ann");
  assert.equal(reads, 2);
  assert.deepEqual(names.says(ANN, "ann"), { name: null, note: "earlier_key" });
  const again = make();
  await again.resolve("ann");
  assert.deepEqual(again.says(ANN, "ann"), { name: null, note: "earlier_key" }, "also after a restart");
  owner = undefined;
  now += AGAIN;
  await again.resolve("ann");
  assert.deepEqual(again.says(BOB, "ann"), { name: null, note: "not_checked" });
});

test("strangers' names are read slowly, one at a time, and one that was typed goes first", async (t) => {
  let now = NOW;
  const order = [];
  let running = 0;
  const names = new Names({
    file: join(temp(t), "names.json"), now: () => now,
    read: async (name) => {
      assert.equal((running += 1), 1);
      await new Promise((done) => setTimeout(done, 1));
      running -= 1;
      order.push(name);
      return null;
    },
  });
  t.after(() => names.close());
  const began = Date.now();
  await names.check(Array.from({ length: 100 }, (_, i) => `n${i}`), 200);
  assert.ok(Date.now() - began < 2000);
  assert.equal(order.length, PER_MINUTE);
  const typed = names.resolve("typed", { first: true });
  now += 60_000;
  await typed;
  assert.equal(order[PER_MINUTE], "typed");
  const last = names.resolve("n50");
  names.close();
  await last; // nobody is left waiting
});

test("a name whose entry isn't on the chain yet is read again soon, then ever later", async (t) => {
  let now = NOW;
  let said = null;
  let reads = 0;
  const names = new Names({ file: join(temp(t), "names.json"), now: () => now, read: async () => ((reads += 1), said) });
  const after = async (minutes) => ((now += minutes * 60_000), await names.resolve("ann"), reads);
  assert.equal(await after(0), 1);
  assert.equal(await after(0.9), 1);
  assert.equal(await after(0.1), 2);
  assert.equal(await after(1), 2);
  assert.equal(await after(1), 3);
  for (let i = 0; i < 6; i += 1) await after(10);
  assert.equal(await after(9.9), 9, "never sooner than ten minutes after a few misses");
  said = ANN;
  await after(0.1);
  assert.deepEqual(names.says(ANN, "ann"), { name: "ann" });
  assert.equal(await after(9.9), 10);
});

test("the kit's tool gets the kit's own wallet, and its last line on failure", async (t) => {
  const home = temp(t);
  assert.equal(kitWriter(home), null);
  const bin = join(home, "home/.local/bin");
  mkdirSync(bin, { recursive: true });
  const tool = join(bin, "names");
  writeFileSync(tool, `#!/bin/sh\necho "$@ $HOME $LEE_WALLET_HOME_DIR \${LEE_WALLET_PASSWORD-unset}" > ${home}/ran\n[ "$2" = ann ] || { echo first; echo "not yours" >&2; exit 1; }\n`, { mode: 0o700 });
  const put = kitWriter(home);
  await put("ann", ANN);
  assert.equal(readFileSync(join(home, "ran"), "utf8").trim(),
    `profile ann --set somewhere=${ANN} ${home}/home ${home}/home/.config/logos-names/lez-0.4.1/wallet unset`);
  await assert.rejects(put("bob", ANN), /wasn't changed: not yours/);
});
