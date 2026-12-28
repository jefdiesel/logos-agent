// The agent's requests and answers, read from its Names messages each time. Nothing is kept
// here: what was asked, answered or already sent is whatever the message store says.

import { isValidName, normalizeName } from "../resolver/names.js";
import { CLOCK_SKEW_MS, MAX_LIFE_MS, MAX_TEXT, PREFIX, decode, encode, isId, isLive, newId } from "./format.js";
import { ENOUGH_TODAY, Held, NOT_CHOSEN, UNPROVEN } from "./limits.js";
import { NoReply } from "./node.js";

/** Well under one messaging pass (100 messages in 10 minutes), and a stop for two agents in a loop. */
export const SEND_LIMIT = 30;
export const SEND_WINDOW_MS = 10 * 60 * 1000;

const ADDRESS = /^[0-9a-f]{64}$/;
const DAY_MS = 24 * 3600 * 1000;
/** Conversations with people the owner didn't list that one call reads at most. */
const MAX_STRANGERS = 50;

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

export function requireName(typed) {
  const name = normalizeName(typed ?? "");
  if (!isValidName(name)) throw new Error(`not a name: ${JSON.stringify(typed)}`);
  return name;
}

/** Sorts one conversation's messages into asks and answers, both ways. */
export function sortMessages(messages) {
  const out = { asksIn: new Map(), asksOut: new Map(), answersIn: new Map(), answersOut: new Map(), unverified: 0 };
  for (const message of messages) {
    const fields = decode(message.text);
    if (!fields) continue;
    const incoming = message.direction === "in";
    // Only a sender proven to hold the name's messaging key counts.
    if (incoming && message.verified !== true) {
      out.unverified += 1;
      continue;
    }
    const entry = { ...fields, ts: message.ts, state: message.state, error: message.error };
    const ask = fields.op === "ask";
    const map = ask ? (incoming ? out.asksIn : out.asksOut) : incoming ? out.answersIn : out.answersOut;
    const key = ask ? fields.id : fields.re;
    // The first one counts, so a repeat can't change it; only our own failed send gives way.
    const had = map.get(key);
    if (!had || (!incoming && had.state === "failed")) map.set(key, entry);
  }
  return out;
}

export class Mailbox {
  /**
   * `allow`: the names whose requests this agent sees. `limits`: who gets through and how much (see
   * limits.js); the tools always set it, and without it everything passes.
   */
  constructor(call, { allow = [], limits = null, now = Date.now, pollMs = 2000 } = {}) {
    this.call = call;
    this.allow = new Set(allow.map(requireName));
    this.limits = limits;
    this.checked = new Map();
    this.known = new Set();
    this.now = now;
    this.pollMs = pollMs;
    this.sending = Promise.resolve();
  }

  /** Whether this name may send requests: the owner always may. */
  #mayAsk(name) {
    return this.allow.has(name) || Boolean(this.limits?.person({ name }).owner);
  }

  /** Who the proven sender of a conversation's messages is, by name where the owner listed one. */
  #whoIs({ name, address, id }, rows) {
    const key = address ?? (id?.startsWith("k:") ? id.slice(2) : null);
    // Someone listed by name may also write from the bare address of that name.
    const names = this.limits.names();
    const known = key && names.findLast((n) => rows.some((r) => r.name === n && r.address === key));
    return this.limits.person({ name: known || name || null, address: key });
  }

  /** Looks each listed name up once, so that its very first message can be verified. */
  async #knowAllowed() {
    const problems = [];
    for (const name of new Set([...this.allow, ...(this.limits?.names() ?? [])])) {
      if (this.known.has(name)) continue;
      try {
        const { address_changed: changed } = await this.call("msg_start", name);
        // Names keeps the address it first saw; a new one is for a person to accept, not an agent.
        if (changed) problems.push(`${name}'s messaging address changed: accept the new one before its requests count`);
        else this.known.add(name);
      } catch (error) {
        problems.push(`${name}: ${error.message}`);
      }
    }
    return problems;
  }

  async #conversation(name) {
    const list = await this.call("msg_conversations");
    if (!list.some((c) => c.id === `d:${name}`)) return sortMessages([]);
    return sortMessages((await this.call("msg_read", `d:${name}`)).messages);
  }

  async status() {
    const problems = await this.#knowAllowed();
    const s = await this.call("msg_status");
    return {
      name: s.main_name,
      messages_on: s.turned_on,
      online: s.state === "online",
      state: s.state,
      messaging_pass: s.rln?.text ?? null,
      may_ask_me: [...this.allow],
      ...(this.limits && { limits: this.limits.view() }),
      problems: s.error ? [s.error, ...problems] : problems,
    };
  }

  /** Open requests from allowed names, oldest first, and who else tried. */
  async inbox({ again = false } = {}) {
    const problems = await this.#knowAllowed();
    await this.call("msg_status");
    const requests = [];
    const notAllowed = [];
    const held = new Held();
    let unverified = 0;
    let strangers = 0;
    const rows = await this.call("msg_conversations");
    for (const row of rows) {
      const { id, name } = row;
      if (!name) continue;
      // Reading a conversation takes time: a crowd of strangers can't make this take for ever.
      if (this.limits && !this.#mayAsk(name) && (strangers += 1) > MAX_STRANGERS) continue;
      const box = sortMessages((await this.call("msg_read", id)).messages);
      const now = this.now();
      const open = [...box.asksIn.values()].filter(
        (ask) => isLive(ask, ask.ts, now) && !(box.answersOut.has(ask.id) && box.answersOut.get(ask.id).state !== "failed"),
      );
      unverified += box.unverified;
      if (!this.#mayAsk(name)) {
        if (open.length && notAllowed.length < 10) notAllowed.push(name);
        continue;
      }
      let entries = open;
      if (this.limits) {
        const person = this.#whoIs(row, rows);
        const items = open.map((ask) => ({ id: `ask/${name}/${ask.id}`, person, text: ask.body, ask }));
        const { shown, read } = this.limits.sift(items, { last: 50, again, held });
        entries = [
          ...shown.map(({ ask, text, cut }) => ({ ...ask, body: text, cut })),
          ...read.map(({ ask }) => ({ ...ask, body: undefined, read: true })),
        ];
      }
      for (const ask of entries) {
        requests.push({
          request: `${name}/${ask.id}`,
          from: name,
          sent: new Date(ask.ts).toISOString(),
          answer_before: new Date(ask.exp).toISOString(),
          cid: ask.cid,
          ...(ask.read && { already_read: true }),
          ...(ask.cut && { cut: ask.cut }),
          untrustedContent: ask.body,
        });
      }
    }
    requests.sort((a, b) => a.sent.localeCompare(b.sent));
    return { requests, ignored_unverified: unverified, ignored_not_allowed: notAllowed, held_back: held.view(), problems };
  }

  async ask({ to, body, cid, minutes = 60 }) {
    const name = requireName(to);
    const life = Number(minutes) * 60_000;
    if (!(life >= 60_000 && life <= MAX_LIFE_MS)) throw new Error("minutes must be from 1 to 10080 (7 days)");
    const id = newId();
    const sent = await this.#send(name, { op: "ask", id, exp: Math.floor(this.now() + life), body, cid });
    return { request: `${name}/${id}`, ...sent };
  }

  async answer({ request, ok, body, cid }) {
    const { name, id } = splitRequest(request);
    if (typeof ok !== "boolean") throw new Error("ok must be true or false");
    if (!this.#mayAsk(name)) throw new Error(`${name} isn't on this agent's list of names that may ask it`);
    return this.#send(name, { op: ok ? "done" : "failed", id: newId(), re: id, body, cid }, (box) => {
      const ask = box.asksIn.get(id);
      if (!ask) throw new Error("no such request from that name");
      if (!isLive(ask, ask.ts, this.now())) throw new Error("that request has expired");
      const had = box.answersOut.get(id);
      if (had && had.state !== "failed") throw new Error("that request was already answered");
    });
  }

  /** The answer to a request this agent sent; waits up to `waitSeconds` for it. */
  async result({ request, waitSeconds = 0 }) {
    const { name, id } = splitRequest(request);
    const until = this.now() + Math.min(Math.max(Number(waitSeconds) || 0, 0), 50) * 1000;
    for (;;) {
      await this.call("msg_status"); // moves the node along: sends what waits, takes what came
      const box = await this.#conversation(name);
      const ask = box.asksOut.get(id);
      if (!ask) throw new Error("this agent sent no such request");
      const answer = box.answersIn.get(id);
      if (answer) {
        let said = { text: answer.body };
        if (this.limits) {
          // Whoever was asked may answer that once; the daily limits and the length still hold.
          const rows = await this.call("msg_conversations");
          const person = this.#whoIs(rows.find((r) => r.name === name) ?? { name }, rows);
          const item = { id: `answer/${name}/${answer.id}`, person, text: answer.body };
          [said] = this.limits.sift([item], { last: 1, again: true, asked: true }).shown;
          if (!said) return { state: "held_back", from: name, why: "over the daily limit; it is kept for tomorrow" };
        }
        return {
          state: answer.op,
          from: name,
          answered: new Date(answer.ts).toISOString(),
          cid: answer.cid,
          ...(said.cut && { cut: said.cut }),
          untrustedContent: said.text,
        };
      }
      const now = this.now();
      if (ask.state === "failed") return { state: "not_sent", error: ask.error };
      if (ask.exp <= now) return { state: "expired" };
      if (now >= until) return { state: ask.state === "sent" ? "waiting_for_answer" : "sending" };
      await sleep(Math.min(this.pollMs, until - now));
    }
  }

  /** Ordinary messages, from people or agents: the newest conversation first, each oldest first. */
  async messages({ last = 20, with: only, again = false } = {}) {
    if (this.limits) return this.#limitedMessages({ last, only, again });
    await this.call("msg_status"); // moves the node along: takes what came
    const count = Math.min(Math.max(Math.trunc(Number(last)) || 20, 1), 100);
    const list = await this.call("msg_conversations");
    const chats = [];
    for (const { id, name } of list.sort((a, b) => b.last_activity_ms - a.last_activity_ms)) {
      const plain = (await this.call("msg_read", id)).messages.filter((m) => !m.text?.startsWith(PREFIX));
      if (!plain.length) continue;
      chats.push({
        with: name ?? id.replace(/^[dk]:/, ""),
        needs_answer: plain.at(-1).direction === "in",
        messages: plain.slice(-count).map((m) => ({
          at: new Date(m.ts).toISOString(),
          from: m.direction === "in" ? "them" : "me",
          // Without the proof, anyone may have written it under that name.
          ...(m.direction === "in" ? { proven_sender: m.verified === true } : { state: m.state }),
          untrustedContent: m.text,
        })),
      });
    }
    return { chats };
  }

  /** The same, with only what the owner's limits let through. */
  async #limitedMessages({ last, only, again }) {
    const problems = await this.#knowAllowed();
    await this.call("msg_status");
    const count = Math.min(Math.max(Math.trunc(Number(last)) || 20, 1), 100);
    const wanted = only === undefined ? null : ADDRESS.test(only) ? only : requireName(only);
    const rows = await this.call("msg_conversations");
    const held = new Held();
    const now = this.now(); // the sender sets the time on a message: never later than now
    const chats = [];
    const quiet = [];
    let strangers = 0;
    for (const row of rows.toSorted((a, b) => b.last_activity_ms - a.last_activity_ms)) {
      const partner = row.name ?? row.id.replace(/^[dk]:/, "");
      if (wanted && partner !== wanted) continue;
      const person = this.#whoIs(row, rows);
      if (!this.limits.lets(person) && !wanted) {
        // Nothing here gets through, so counting is enough, and the module has counted already.
        const unproven = Math.min(row.unverified_count ?? 0, row.unread ?? 0);
        if (row.unread !== undefined) {
          held.add(UNPROVEN, unproven, "unproven sender");
          held.add(person, row.unread - unproven, "not chosen by the owner");
          continue;
        }
      }
      if (!person.listed && (strangers += 1) > MAX_STRANGERS) {
        held.add(UNPROVEN, row.unread ?? 1, "too many conversations at once");
        continue;
      }
      const plain = (await this.call("msg_read", row.id)).messages.filter((m) => !m.text?.startsWith(PREFIX));
      const items = plain.map((m) => ({
        id: `message/${row.id}/${m.id ?? JSON.stringify([m.ts, m.text])}`,
        mine: m.direction === "out",
        person: m.verified === true ? person : UNPROVEN,
        text: m.text,
        m,
      }));
      const { shown, read } = this.limits.sift(items, { last: count, again, held });
      const needsAnswer = items.findLast((i) => i.mine || this.limits.lets(i.person))?.mine === false;
      if (!shown.some((i) => !i.mine) && !again) {
        if (read.length) quiet.push({ with: partner, needs_answer: needsAnswer });
        continue;
      }
      if (!shown.length) continue;
      chats.push({
        with: partner,
        needs_answer: needsAnswer,
        ...(read.length && { already_read: read.length }),
        messages: shown.map(({ m, text, cut }) => ({
          at: new Date(Math.min(m.ts, now)).toISOString(),
          from: m.direction === "in" ? "them" : "me",
          ...(m.direction === "in" ? { proven_sender: m.verified === true } : { state: m.state }),
          ...(cut && { cut }),
          untrustedContent: text,
        })),
      });
    }
    return { chats, nothing_new_from: quiet.length ? quiet.slice(0, 20) : undefined, held_back: held.view(), problems };
  }

  /**
   * One polite line, without the model, to people whose messages are held back: once a day each,
   * and only so many a day. Never to a sender who isn't proven: that could be anyone's name.
   */
  async tellHeld() {
    if (!this.limits?.mayTell()) return;
    const { state } = await this.call("msg_status");
    if (state !== "online") return;
    const now = this.now();
    const today = Math.floor(now / DAY_MS) * DAY_MS;
    const rows = await this.call("msg_conversations");
    if (this.checked.size > 2000) this.checked.clear();
    let looked = 0;
    for (const row of rows) {
      if (row.last_activity_ms < today || this.checked.get(row.id) === row.last_activity_ms) continue;
      const person = this.#whoIs(row, rows);
      if (person.owner) continue;
      if (!this.limits.mayTell()) return;
      if ((looked += 1) > MAX_STRANGERS) return; // the rest next time
      this.checked.set(row.id, row.last_activity_ms);
      const { messages } = await this.call("msg_read", row.id);
      const wrote = messages.some(({ direction, verified, ts, text }) =>
        direction === "in" && verified === true && ts >= today && ts <= now + CLOCK_SKEW_MS &&
        // Another agent's own line, or an answer to something asked here, needs no reply.
        ![NOT_CHOSEN, ENOUGH_TODAY].includes(text) && !["done", "failed"].includes(decode(text)?.op));
      if (!wrote) continue;
      const line = !this.limits.lets(person) ? NOT_CHOSEN : this.limits.isFull(person) ? ENOUGH_TODAY : null;
      if (!line) {
        this.checked.delete(row.id); // may still reach today's limit
        continue;
      }
      const run = this.sending.then(async () => {
        await this.#underLimit();
        // Written down before it goes out, so a crash can't send it twice.
        if (this.limits.tell(person)) await this.call("msg_send", row.name ?? row.id.replace(/^[dk]:/, ""), line);
      });
      this.sending = run.catch(() => {});
      await this.sending;
    }
  }

  /** Takes one message off today's allowance for `to`, or refuses. Returns what gives it back. */
  async #reserve(to) {
    if (!this.limits) return () => {};
    let rows = await this.call("msg_conversations");
    const find = () => rows.find((r) => r.name === to || r.id === `k:${to}`);
    if (!find() && !ADDRESS.test(to)) {
      await this.call("msg_start", to); // a first message: learn the name's address
      rows = await this.call("msg_conversations");
    }
    return this.limits.reserve(this.#whoIs(find() ?? (ADDRESS.test(to) ? { address: to } : { name: to }), rows));
  }

  /** What to know about the reply, when it won't get through. */
  #replyNote(to) {
    if (!this.limits) return {};
    const person = this.limits.person(ADDRESS.test(to) ? { address: to } : { name: to });
    if (this.limits.lets(person)) return {};
    return { note: `An ordinary message back will be held back: your user hasn't chosen ${to}.` };
  }

  /** An ordinary message to a name, or to the address of someone who wrote without one. */
  async send({ to, text }) {
    const who = ADDRESS.test(to ?? "") ? to : requireName(to);
    if (!text?.trim()) throw new Error("there is nothing to say");
    if (text.length > MAX_TEXT) throw new Error(`at most ${MAX_TEXT} characters`);
    if (text.startsWith(PREFIX)) throw new Error("use agent_ask or agent_answer for requests");
    const run = this.sending.then(async () => {
      await this.#underLimit();
      const giveBack = await this.#reserve(who);
      try {
        return { to: who, state: (await this.call("msg_send", who, text)).message.state, ...this.#replyNote(who) };
      } catch (error) {
        // No reply from the node: it may have gone out, so it stays counted.
        if (!(error instanceof NoReply)) giveBack();
        throw error;
      }
    });
    this.sending = run.catch(() => {});
    return run;
  }

  /** One send at a time, so that the checks and the limit hold when calls overlap. */
  #send(name, fields, check = () => {}) {
    const run = this.sending.then(async () => {
      const text = encode(fields);
      check(await this.#conversation(name));
      await this.#underLimit();
      const giveBack = await this.#reserve(name);
      let state;
      try {
        state = (await this.call("msg_send", name, text)).message.state;
      } catch (error) {
        if (!(error instanceof NoReply)) {
          giveBack();
          throw error;
        }
        // logosctl can lose the reply to a call that worked: the message store says which it was.
        const box = await this.#conversation(name);
        const kept = fields.op === "ask" ? box.asksOut.get(fields.id) : box.answersOut.get(fields.re);
        if (kept?.id !== fields.id) throw new Error(`not sent: ${error.message}`);
        state = kept.state;
      }
      return { state };
    });
    this.sending = run.catch(() => {});
    return run;
  }

  async #underLimit() {
    const since = this.now() - SEND_WINDOW_MS;
    let sent = 0;
    for (const { id, last_activity_ms: last } of await this.call("msg_conversations")) {
      if (last < since) continue;
      const { messages } = await this.call("msg_read", id);
      sent += messages.filter((m) => m.direction === "out" && m.ts >= since).length;
    }
    if (sent >= SEND_LIMIT) throw new Error(`send limit reached: ${SEND_LIMIT} messages in 10 minutes. Try again later.`);
  }
}

function splitRequest(request) {
  const [name, id, more] = String(request ?? "").split("/");
  if (more !== undefined || !isId(id)) throw new Error("request must look like name/id, as ask or inbox gave it");
  return { name: requireName(name), id };
}
