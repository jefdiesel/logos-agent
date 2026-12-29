// Who may change an open room, and how it is now: the owner's rules, and what mods did since (`act`).
// An agent is never an owner or a mod here, it only follows. Every note comes from somebody else, so one
// with a single wrong field counts for nothing.

import { PUBLIC } from "./wire.js";

const HEX32 = /^[0-9a-f]{64}$/;
const MINUTE = 60_000;
const MAX_MODS = 10;
const MAX_OUT = 40;
/** So many acts of one mod count within ten minutes, and so many of one mod are kept until the owner's rules have them. */
const ACTS_AT_ONCE = 30;
const ACTS_WITHIN = 10 * MINUTE;
const ACTS_KEPT = 60;
/** Acts of people who are no mods as far as is known here: the note that names them may still come. */
const ODD_EACH = 30;
const ODD_ACTS = 150;
/** An act dated later than this counts for nothing: it would beat whatever the owner does next. */
const ACT_AHEAD = 5 * MINUTE;
const RULES_AHEAD = 10 * MINUTE;

/** The number of every conversation of two, which is no room. */
export const PAIR = "02".repeat(32);
export const isId = (value) => typeof value === "string" && HEX32.test(value) && value !== PUBLIC;
export const isRoom = (value) => isId(value) && value !== PAIR;

/** What draws nothing, hides text or changes its direction, and all white space. */
const GAPS = /[\s\0-\x1f\x7f-\x9f\u00ad\u034f\u061c\u115f\u1160\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\u2800\u3164\ufeff\uffa0\ufff9-\ufffb\u{e0000}-\u{e007f}]+/gu;

/** Somebody's words on one line, or null when they are no text or longer than `most` characters. */
export function lineOf(value, most) {
  if (typeof value !== "string" || !value.isWellFormed() || [...value].length > most) return null;
  return value.replace(GAPS, " ").trim();
}
export const titleOf = (value) => lineOf(value, 60) || null;
export const aboutOf = (value) => lineOf(value, 200);

/** An address as rules and acts write it: 43 characters, and only the one spelling. */
export const shortId = (address) => Buffer.from(address, "hex").toString("base64url");
function addressIn(text) {
  if (typeof text !== "string" || !/^[\w-]{43}$/.test(text)) return null;
  const address = Buffer.from(text, "base64url").toString("hex");
  return isId(address) && shortId(address) === text ? address : null;
}
function addressesIn(list, most) {
  if (!Array.isArray(list) || list.length > most) return null;
  const all = list.map(addressIn);
  return all.includes(null) ? null : [...new Set(all)];
}

const isShut = (door) => (door === "invited" ? true : door === "open" ? false : null);

/** The rules in a note `owner` said at this time, or null. */
export function rulesIn(said, { owner, at, now }) {
  if (at > now + RULES_AHEAD || !Number.isSafeInteger(said.n) || said.n < 1) return null;
  const [title, about, shut] = [titleOf(said.title), aboutOf(said.about), isShut(said.door)];
  const [mods, out] = [addressesIn(said.mods, MAX_MODS), addressesIn(said.out, MAX_OUT)];
  const banner = said.banner ?? null; // not shown here, but rules with a wrong one are none for anybody else either
  if (title === null || about === null || shut === null || !mods || !out) return null;
  if (banner !== null && !(typeof banner === "string" && HEX32.test(banner))) return null;
  const gone = out.filter((who) => who !== owner);
  return { n: said.n, at, heard: now, title, about, shut, mods: mods.filter((who) => who !== owner && !gone.includes(who)), out: gone };
}

const ABOUT_SOMEONE = ["mod", "unmod", "remove", "restore", "invited"];

/** What an act does: `{ do, who }` or `{ do, value }`, or null. */
function deedIn(said) {
  const what = said.do;
  if (ABOUT_SOMEONE.includes(what)) {
    const who = addressIn(said.who);
    return who && { do: what, who };
  }
  const value = what === "title" ? titleOf(said.value) : what === "about" ? aboutOf(said.value) : what === "door" ? isShut(said.value)
    : what === "banner" && (said.value === "" || (typeof said.value === "string" && HEX32.test(said.value))) ? said.value : null;
  return value === null ? null : { do: what, value };
}

/** Whether `from` may do this now. The one place that says who may do what. */
function may(state, owner, from, { do: what, who }) {
  const mod = state.mods.find((one) => one.who === from);
  if (!mod || who === owner) return false;
  const isMod = state.mods.some((one) => one.who === who);
  // Made a mod by another mod: no naming of more until the owner's rules say so, or one could make a chain of them.
  if (what === "mod") return mod.byRules && !isMod && !state.out.includes(who) && state.mods.length < MAX_MODS;
  if (what === "unmod") return who === from;
  if (what === "remove") return !isMod;
  return true;
}

function apply(state, { at, deed: { do: what, who, value } }) {
  if (what === "title" || what === "about") state[what] = value;
  if (what === "door") {
    if (value && !state.shut) state.shutAt = at;
    state.shut = value;
  }
  if (what === "mod") state.mods.push({ who, byRules: false });
  if (what === "unmod" || what === "remove") state.mods = state.mods.filter((one) => one.who !== who);
  if (["remove", "restore", "invited"].includes(what)) state.out = state.out.filter((one) => one !== who);
  if (what === "remove") state.out = [...state.out, who].slice(-MAX_OUT);
}

/** Later than the rules by its own time and by when it was heard, or one kept back could undo what the owner decided since. */
const isAfter = (act, rules) => act.at > rules.at && Math.min(act.at, act.heard) > Math.min(rules.at, rules.heard);

/** The powers in one room: what is known of them, and `now`, how the room is by that (null while no rules are known). */
export class Powers {
  /** `kept`: what `toJSON` gave. */
  constructor({ owner, me }, { rules = null, acts = [], acted = [] } = {}, letInAt = 0) {
    Object.assign(this, { owner, me, rules, acts, acted, now: null });
    this.refresh(letInAt);
  }

  toJSON() {
    return { rules: this.rules, acts: this.acts, acted: this.acted };
  }

  isOut(who) {
    return this.now?.out.includes(who) ?? false;
  }

  isMod(who) {
    return this.now?.mods.some((one) => one.who === who) ?? false;
  }

  /** Works out how the room is. `letInAt`: when the owner last let me in; being put out before that is over. */
  refresh(letInAt) {
    if (!this.rules) return;
    const { at, title, about, shut, mods, out } = this.rules;
    const isBack = at <= letInAt;
    const state = {
      title, about, shut, shutAt: shut ? at : 0, mods: mods.map((who) => ({ who, byRules: true })),
      out: out.filter((who) => !(isBack && who === this.me)), outAt: at, waits: false,
    };
    for (const act of this.acts) {
      const isOver = act.deed.do === "remove" && act.deed.who === this.me && act.at <= letInAt;
      if (isOver || !may(state, this.owner, act.from, act.deed)) continue;
      apply(state, act);
      state.waits = true;
      if (act.deed.do === "remove" && act.deed.who === this.me) state.outAt = act.at;
    }
    this.now = state;
  }

  /** The owner's rules: the highest `n` counts, of two with one `n` the later. Whether they were taken. */
  hearRules(event, said, now, letInAt) {
    if (event.from !== this.owner) return false;
    const rules = rulesIn(said, { owner: this.owner, at: event.at, now });
    const had = this.rules;
    if (!rules || (had && (rules.n < had.n || (rules.n === had.n && rules.at <= had.at)))) return false;
    this.rules = rules;
    this.acts = this.acts.filter((act) => isAfter(act, rules));
    this.refresh(letInAt);
    return true;
  }

  /** What somebody did. It is kept when it may count, now or once its sender is known to be a mod. */
  hearAct({ id, from, at }, said, now, letInAt) {
    const deed = deedIn(said);
    const act = { id, from, at, heard: now, deed };
    if (!deed || from === this.owner || at > now + ACT_AHEAD || this.acts.some((one) => one.id === id)) return false;
    if (this.rules && !isAfter(act, this.rules)) return false;
    const theirs = this.acts.filter((one) => one.from === from).length;
    if (this.isMod(from)) {
      const when = Math.min(at, now);
      const lately = this.acted.filter((one) => one.who === from && Math.abs(one.at - when) < ACTS_WITHIN).length;
      if (theirs >= ACTS_KEPT || lately >= ACTS_AT_ONCE) return false;
      this.acted = [...this.acted, { who: from, at: when }].slice(-2 * MAX_MODS * ACTS_AT_ONCE);
    } else {
      if (theirs >= ODD_EACH) return false;
      const odd = this.acts.filter((one) => !this.isMod(one.from));
      if (odd.length >= ODD_ACTS) {
        const oldest = odd.reduce((a, b) => (b.heard < a.heard ? b : a));
        this.acts = this.acts.filter((one) => one !== oldest);
      }
    }
    // By their own time and then by id, so that everybody has them in the same order.
    this.acts = [...this.acts, act].sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1));
    this.refresh(letInAt);
    return true;
  }
}
