import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { limitsCommand } from "../somewhere/limits.js";
import { settingsFile } from "./limits.js";

test("whom the owner chose for the agent counts on Somewhere, and nobody when the file is damaged", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "shared-"));
  const home = mkdtempSync(join(tmpdir(), "shared-"));
  t.after(() => [dir, home].forEach((d) => rmSync(d, { recursive: true })));
  const share = () => {
    execFileSync("node", [join(import.meta.dirname, "limits-shared.js"), home], { env: { ...process.env, AGENT_SESSION: dir } });
    const { who, owner, people, total } = limitsCommand(home, []);
    return { who, owner, people, total };
  };
  assert.deepEqual(share(), { who: "people", owner: [], people: [], total: 40 });
  limitsCommand(home, ["total", "7"]);
  const chosen = (s) => writeFileSync(settingsFile(dir), JSON.stringify(s));
  chosen({ who: "anyone", owner: ["jane"], people: ["alice", "bob"] });
  assert.deepEqual(share(), { who: "anyone", owner: ["jane"], people: ["alice", "bob"], total: 7 });
  chosen({ who: "people", owner: [], people: ["bob", "carol"] });
  assert.deepEqual(share(), { who: "people", owner: [], people: ["bob", "carol"], total: 7 });
  writeFileSync(settingsFile(dir), "{");
  assert.equal(share().who, "nobody");
});
