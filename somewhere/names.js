// Whose name is whose. A name someone claims counts only when the name's own `somewhere` entry on the
// chain is that person's address. The same rules as the app (APP.md), read through the node's Names module.

import { execFile } from "node:child_process";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const ENTRY = "somewhere";
const MINUTE = 60_000;
/** A name is read again no sooner than this. */
export const AGAIN = 10 * MINUTE;
/** A name without an entry sooner, then ever later: somebody new posts seconds before theirs is on the chain. */
const againAfter = ({ said, misses }) => (said ? AGAIN : Math.min(MINUTE * 2 ** (misses - 1), AGAIN));
const GIVE_UP = MINUTE;
const ASK_AGAIN = 2000;
/** Each read costs the computer a key derivation of 64 MB, so strangers' claims are taken slowly. */
export const PER_MINUTE = 12;
const MAX_READ = 500;
const MAX_WAITING = 60;
const MAX_MATCHED = 2000;
const HEX32 = /^[0-9a-f]{64}$/;

const isLabel = (text) => /^[a-z0-9-]{1,32}$/.test(text) && !/^-|-$|--/.test(text);

/** An LNS name as Names writes it, such as jef or blog.jef, or null. Only ASCII is lowered: others look alike. */
export function nameFrom(typed) {
  if (typeof typed !== "string") return null;
  const low = typed.trim().replace(/[A-Z]/g, (letter) => letter.toLowerCase());
  const name = low.replace(/^lns:(\/\/)?/, "").replace(/^@/, "").replace(/\.lez$/, "");
  const labels = name.split(".");
  return labels.length <= 2 && labels.every(isLabel) ? name : null;
}

/** What Names' `resolve` answer says: an address, null for no such entry, undefined for not known, "later" while it is read. */
export function entryIn(answer, now) {
  if (answer?.busy === true) return "later";
  if (answer?.success !== true || answer.stale === true) return undefined;
  // It gives its last read at once and starts a newer one: an old one isn't an answer yet.
  const age = Number.isSafeInteger(answer.read_at) ? now / 1000 - answer.read_at : 0;
  if (answer.updating === true && age > 45) return "later";
  if (answer.value?.lapsed === true) return null; // a name that ran out isn't anyone's
  const said = answer.value?.texts?.[ENTRY];
  const address = typeof said === "string" ? said.trim().toLowerCase() : "";
  return HEX32.test(address) ? address : null;
}

/** Reads names through a node: name → what `entryIn` says, once it is there. */
export function nodeReader({ logosctl, session, now = Date.now, pauseMs = ASK_AGAIN, giveUpMs = GIVE_UP }) {
  const once = (name) => new Promise((resolve) => {
    const argv = ["--config-dir", session, "call", "names", "resolve", `str:${name}`];
    execFile(logosctl, argv, { timeout: 25_000, killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024 }, (_, stdout) => {
      try {
        const { result } = JSON.parse(stdout);
        resolve(entryIn(typeof result === "string" ? JSON.parse(result) : result, now()));
      } catch {
        resolve(undefined); // no answer is "not checked", never "false"
      }
    });
  });
  return async (name) => {
    const until = now() + giveUpMs;
    for (;;) {
      const said = await once(name);
      if (said !== "later") return said;
      if (now() >= until) return undefined;
      await new Promise((done) => setTimeout(done, pauseMs));
    }
  };
}

/** Puts the entry on the agent's own name, with the agent kit's names tool and wallet (agent/agent.sh). */
export function kitWriter(agentHome) {
  const home = join(agentHome, "home");
  const tool = join(home, ".local/bin/names");
  if (!existsSync(tool)) return null;
  const config = join(home, ".config");
  const env = {
    ...process.env, HOME: home, CFFIXED_USER_HOME: home, XDG_CONFIG_HOME: config,
    LEE_WALLET_HOME_DIR: join(config, "logos-names/lez-0.4.1/wallet"),
  };
  delete env.LEE_WALLET_PASSWORD;
  return (name, address) => new Promise((resolve, reject) => {
    execFile(tool, ["profile", name, "--set", `${ENTRY}=${address}`], { env, timeout: 10 * MINUTE }, (error, stdout, stderr) => {
      if (!error) return resolve();
      const why = (stderr || stdout || error.message).trim().split("\n").at(-1);
      reject(new Error(`the name wasn't changed: ${why}`));
    });
  });
}

/** What was read of names, one read at a time. `file` keeps which addresses did match a name once. */
export class Names {
  #read;
  #now;
  #file;
  #entries = new Map(); // name → { said, at }
  #waiting = new Map(); // name → { promise, start }
  #started = [];
  #busy = false;
  #timer = null;
  #closed = false;
  #matched = new Map(); // address → name

  constructor({ read, file, now = Date.now }) {
    this.#read = read;
    this.#file = file;
    this.#now = now;
    try {
      const kept = JSON.parse(readFileSync(file, "utf8"));
      this.#matched = new Map(kept.filter(([a, n]) => HEX32.test(a) && nameFrom(n) === n).slice(-MAX_MATCHED));
    } catch {
      // Only says "an earlier key" instead of "no name": nothing is lost without it.
    }
  }

  /** What the last read of `name` said, without a new one. */
  said(name) {
    return this.#entries.get(name)?.said;
  }

  /**
   * The address on this name, null for none, undefined when it couldn't be read. It is read again after
   * `sooner` ms, or when `againAfter` says. `first`: somebody typed it and waits, so it goes before what strangers claim.
   */
  resolve(name, { first = false, sooner } = {}) {
    const had = this.#entries.get(name);
    if (had && this.#now() - had.at < (sooner ?? againAfter(had))) return Promise.resolve(had.said);
    const waiting = this.#waiting.get(name);
    if (waiting) return waiting.promise;
    if (this.#closed || (!first && this.#waiting.size >= MAX_WAITING)) return Promise.resolve(had?.said);
    let start;
    const promise = new Promise((resolve) => (start = resolve));
    this.#waiting = first ? new Map([[name, { promise, start }], ...this.#waiting]) : this.#waiting.set(name, { promise, start });
    this.#next();
    return promise;
  }

  #next() {
    if (this.#busy || this.#closed || this.#timer) return;
    const [name, { start } = {}] = this.#waiting.entries().next().value ?? [];
    if (!name) return;
    const now = this.#now();
    this.#started = this.#started.filter((at) => now - at < MINUTE);
    if (this.#started.length >= PER_MINUTE) {
      this.#timer = setTimeout(() => {
        this.#timer = null;
        this.#next();
      }, 1000).unref();
      return;
    }
    this.#started.push(now);
    this.#busy = true;
    Promise.resolve().then(() => this.#read(name)).catch(() => undefined).then((said) => {
      const misses = said ? 0 : (this.#entries.get(name)?.misses ?? 0) + 1;
      this.#entries.delete(name);
      this.#entries.set(name, { said, misses, at: this.#now() });
      if (this.#entries.size > MAX_READ) this.#entries.delete(this.#entries.keys().next().value);
      this.#waiting.delete(name);
      this.#busy = false;
      start(said);
      this.#next();
    });
  }

  /** `address`'s name, given the one it claims: `{ name }` once checked, or `{ name: null, note }`. */
  says(address, claim) {
    const before = this.#matched.get(address);
    const name = claim ?? before;
    if (!name) return { name: null, note: "none" };
    const said = this.#entries.get(name)?.said;
    if (said === undefined) return { name: null, note: "not_checked" };
    if (said === address && claim) {
      if (before !== name) {
        this.#matched.delete(address);
        this.#matched.set(address, name);
        if (this.#matched.size > MAX_MATCHED) this.#matched.delete(this.#matched.keys().next().value);
        this.#save();
      }
      return { name };
    }
    return { name: null, note: said && said !== address && before === name ? "earlier_key" : "none" };
  }

  #save() {
    try {
      rmSync(`${this.#file}.new`, { force: true });
      writeFileSync(`${this.#file}.new`, JSON.stringify([...this.#matched]), { mode: 0o600 });
      renameSync(`${this.#file}.new`, this.#file);
    } catch {
      // Not worth stopping for: it is learnt again.
    }
  }

  /** Reads the claimed names, for at most `forMs`; the rest goes on by itself. */
  async check(claims, forMs) {
    const reads = [...new Set(claims.filter(Boolean))].map((name) => this.resolve(name));
    let timer;
    await Promise.race([Promise.all(reads), new Promise((done) => (timer = setTimeout(done, forMs)))]);
    clearTimeout(timer);
  }

  close() {
    this.#closed = true;
    clearTimeout(this.#timer);
    for (const { start } of this.#waiting.values()) start(undefined);
    this.#waiting.clear();
  }
}
