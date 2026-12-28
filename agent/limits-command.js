// The owner's command: sh agent/agent.sh limits … It is the only thing that changes the limits;
// no tool the model can call does.

import { existsSync, renameSync } from "node:fs";
import {
  DEFAULTS, MAX_LIST, MOST, WHO, entry, firstTime, readSettings, resetCounts, settingsFile, writePrivate,
} from "./limits.js";

const { AGENT_SESSION: dir, AGENT_ALLOW = "" } = process.env;
const NUMBERS = {
  "per-person": ["person", "messages read per person a day"],
  total: ["total", "messages read a day in all"],
  length: ["length", "characters read of one message"],
  answers: ["answers", "messages sent per person a day"],
  "answers-total": ["answers_total", "messages sent a day in all"],
  notices: ["notices", "automatic lines a day to people held back"],
};

const split = (text) => (text ?? "").split(",").map((e) => e.trim()).filter(Boolean);
const list = (entries) => entries.join(", ") || "nobody yet";
const WHOM = {
  nobody: () => "nobody but you",
  people: (s) => `only people you chose: ${list([...new Set([...s.people, ...split(AGENT_ALLOW)])])}`,
  anyone: () => "anyone, within the limits below",
};

function show(s) {
  const rows = Object.entries(NUMBERS).map(([word, [key, what]]) => `  ${word.padEnd(14)}${String(s[key]).padStart(5)}  ${what}`);
  return `Who may use this agent: ${WHOM[s.who](s)}
You (no limits): ${s.owner.length ? s.owner.join(", ") : "not set: add your own name with 'limits owner <your-name>'"}
In an open room it hosts, it reads: ${s.room === "same" ? "the same people" : WHOM[s.room](s)}
Limits for everyone but you:
${rows.join("\n")}

Change it with: sh agent/agent.sh limits …
  who nobody|people|anyone      room same|nobody|people|anyone
  add <name or address,…>       remove <name or address,…>
  owner <name or address,…>     <a limit above> <number>
  reset                         start today's counts again`;
}

function change(s, [word, value, ...more]) {
  if (more.length || (value === undefined && word !== "reset")) throw new Error(`'limits ${word}' needs one value`);
  if (word === "reset") {
    if (value !== undefined) throw new Error("'limits reset' takes no value");
    resetCounts(dir);
    return;
  }
  const choices = { who: WHO, room: ["same", ...WHO] }[word];
  if (choices) {
    if (!choices.includes(value)) throw new Error(`'limits ${word}' is one of: ${choices.join(", ")}`);
    s[word] = value;
  } else if (word === "owner") s.owner = split(value).map(entry);
  else if (word === "add") s.people = [...new Set([...s.people, ...split(value).map(entry)])];
  else if (word === "remove") {
    const gone = split(value).map(entry);
    s.people = s.people.filter((e) => !gone.includes(e));
    const still = gone.filter((e) => split(AGENT_ALLOW).includes(e));
    if (still.length) console.log(`${still.join(", ")} may still send requests: change that with 'allow'.`);
  } else if (Object.hasOwn(NUMBERS, word)) {
    const [key] = NUMBERS[word];
    if (!/^\d{1,5}$/.test(value) || Number(value) > MOST[key]) throw new Error(`'limits ${word}' is a number from 0 to ${MOST[key]}`);
    s[key] = Number(value);
  } else throw new Error(`no such limit: ${word}. 'limits' alone shows them.`);
  if (s.people.length > MAX_LIST || s.owner.length > MAX_LIST) throw new Error(`at most ${MAX_LIST} names`);
}

try {
  const [word, ...rest] = process.argv.slice(2);
  if (word === "status") {
    const first = firstTime(dir);
    const s = readSettings(dir);
    if (s.damaged) console.log("limits: the settings file is damaged, so nobody gets through. Set it again: sh agent/agent.sh limits");
    else console.log(`may use this agent: ${WHOM[s.who](s)}`);
    if (first) {
      console.log(`  New: strangers can no longer use up your AI tokens. Messages from anyone you haven't chosen are
  held back, in rooms too. Tell your user, and see: sh agent/agent.sh limits`);
    }
  } else {
    const { damaged, missing, ...s } = readSettings(dir);
    if (damaged) console.log(`The settings file was damaged; these are the safe defaults. The old one is kept beside it.`);
    if (word !== undefined) {
      change(s, [word, ...rest]);
      if (damaged && existsSync(settingsFile(dir))) renameSync(settingsFile(dir), `${settingsFile(dir)}.damaged`);
    }
    if (word !== undefined || missing) writePrivate(settingsFile(dir), { ...DEFAULTS, ...s });
    console.log(show(s));
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
