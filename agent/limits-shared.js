// Whom the owner chose for this agent (`agent.sh limits`) counts on Somewhere as well: this copies who,
// owner and people there. Somewhere keeps its own daily numbers.

import { readSettings } from "./limits.js";
import { limitsCommand } from "../somewhere/limits.js";

const home = process.argv[2];
const { who, owner, people, damaged } = readSettings(process.env.AGENT_SESSION);
const has = limitsCommand(home, ["who", damaged ? "nobody" : who]);
limitsCommand(home, ["owner", owner.length ? owner.join(",") : "--none"]);
const gone = has.people.filter((one) => !people.includes(one));
if (gone.length) limitsCommand(home, ["remove", gone.join(",")]);
if (people.length) limitsCommand(home, ["add", people.join(",")]);
