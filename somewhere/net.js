// Carries events between peers: over a Logos node (openNet), or in memory for tests (memoryNet).
// An event is only bytes here; wire.js knows what is in it.

import { execFile, spawn } from "node:child_process";
import { createInterface } from "node:readline";

const PREFIX = "/somewhere-test/1/";
/** The node forgets repeats after a few minutes, so we keep this many message hashes ourselves. */
const REMEMBER = 10_000;

/** The store nodes of `logos.test`, which keep what was said lately. A node doesn't say which ones it has. */
const STORES = [
  "/dns4/node-01.do-ams3.logos.test.status.im/tcp/30303/p2p/16Uiu2HAmN2cCRGr3UWnuvrguHWGPbey2KjCwiCRHE1ELYiPob9uH",
  "/dns4/node-02.do-ams3.logos.test.status.im/tcp/30303/p2p/16Uiu2HAmPafWwkUdmfNmm9agyNaKhHPkwLKRJx2WzP4YxCtZpsGT",
  "/dns4/node-01.gc-us-central1-a.logos.test.status.im/tcp/30303/p2p/16Uiu2HAmF2zynDrd5N4C3feScpojZy7B7guRcqtVhvynTrmUWqcG",
  "/dns4/node-02.gc-us-central1-a.logos.test.status.im/tcp/30303/p2p/16Uiu2HAmNaXL7SXLyAyqAPxpBDayVnD9R9S5AyMZUhoK6C2L5uEc",
  "/dns4/node-01.ac-cn-hongkong-c.logos.test.status.im/tcp/30303/p2p/16Uiu2HAmLMrXFsmuf8vB9hffn9DuKmjeY1uTsCjZwDrVyBtcBB45",
  "/dns4/node-02.ac-cn-hongkong-c.logos.test.status.im/tcp/30303/p2p/16Uiu2HAmUZVardTBhqmmTK6wHUAm3SB66mEv5SdfoKwf2X77wTk9",
];
/** The node does nothing else for anyone while it waits for a store, so not for long. */
const STORE_MS = 5000;
const STORES_ENOUGH = 2;
const STORE_PAGE = 50;

const topicOf = (address) => {
  if (!/^[0-9a-f]{64}$/.test(address)) throw new Error("an address is 64 lowercase hex characters");
  return `${PREFIX}${address}/bin`;
};
const addressOf = (topic) => new RegExp(`^${PREFIX}([0-9a-f]{64})/bin$`).exec(topic)?.[1];

const checkBytes = (bytes) => {
  if (!(bytes instanceof Uint8Array)) throw new Error("publish takes bytes");
};

/** The listeners of one member. One that throws must not keep the message from the others. */
function listeners(onError) {
  const all = new Set();
  return {
    add(fn) {
      all.add(fn);
      return () => all.delete(fn);
    },
    tell(bytes, address) {
      for (const fn of all) {
        try {
          fn(Buffer.from(bytes), address);
        } catch (error) {
          onError(error);
        }
      }
    },
  };
}

const complain = (error) => console.error(`somewhere net: ${error.message}`);

const HEADER = 176;
const FULL = HEADER + 4096;
/** Where an event ends, by its own length field; -1 for anything too short to be one. */
const endOf = (bytes) => (bytes.length < HEADER ? -1 : HEADER + bytes.readUInt32LE(4));

/**
 * An event followed by zeros up to the largest size. The node holds a small message back for 10 to 12
 * seconds and passes a large one on in half a second (measured, Logos problem 80).
 */
export function padded(bytes) {
  return endOf(bytes) === bytes.length && bytes.length < FULL ? Buffer.concat([bytes], FULL) : bytes;
}

/** The event without its zeros. Anything else is left as it came, for the reader to refuse. */
export function unpadded(bytes) {
  const end = endOf(bytes);
  if (end < 0 || end >= bytes.length || bytes.length > FULL) return bytes;
  return bytes.subarray(end).every((byte) => byte === 0) ? bytes.subarray(0, end) : bytes;
}

/**
 * The network through a running node. Use one per node: a node doesn't pass on messages between its
 * own programs, and one program's unsubscribe ends the topic for all of them.
 *
 * `publish` resolves when the node has accepted the message, often seconds before anyone has it.
 * It returns at once; if the node can't be listened to, the first call rejects and says why.
 * What goes wrong later (a message no peer took, a lost watch) goes to `onError`, by default stderr.
 */
export function openNet({
  logosctl, session, stores = STORES, onError = complain, timeoutMs = 20_000, settleMs = 1500, retryMs = 1000,
}) {
  const wanted = new Set();
  const seen = new Set();
  const underway = new Set();
  const heard = listeners(onError);
  let closed = false;
  let watch;
  let retry;
  let wait = retryMs;

  const remember = (set, hash) => {
    set.add(hash);
    if (set.size > REMEMBER) set.delete(set.values().next().value);
  };

  /** One call to the node's delivery module. Never repeated here: a send without an answer may have worked. */
  const call = (method, args, limit = timeoutMs) => new Promise((resolve, reject) => {
    const argv = ["--config-dir", session, "call", "delivery_module", method, ...args];
    const env = { ...process.env, LOGOSCTL_TIMEOUT: String(limit) };
    // logosctl stops by itself at the limit; the longer one here is for when it doesn't.
    execFile(logosctl, argv, { env, timeout: limit + 5000, killSignal: "SIGKILL", maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      let answer;
      try {
        answer = JSON.parse(stdout);
      } catch {}
      if (answer?.result?.success === true) return resolve(answer.result.value);
      // A refusal can come without any reason.
      const said = answer?.result ? answer.result.error || "it gave no reason" : answer?.message || stderr || stdout || error?.message;
      const why = String(said).trim().slice(0, 300);
      const failure = new Error(`the node refused ${method}: ${why}`);
      failure.timedOut = Boolean(error?.killed) || /timed? ?out/i.test(why);
      if (failure.timedOut) failure.message = `the node gave no answer to ${method} in ${limit / 1000} s`;
      reject(failure);
    });
  });

  const onLine = (line) => {
    // The node's other traffic comes past too, in long lines: look before parsing.
    const received = line.includes('"messageReceived"');
    if (received ? !line.includes(PREFIX) : !/"message(Sent|Error)"/.test(line)) return;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      return;
    }
    const { arg0: hash, arg1, arg2 } = event.data ?? {};
    if (event.event === "messageReceived") {
      const address = addressOf(arg1);
      // The same event can come several times: each earlier watch on the node adds a copy.
      if (!address || !wanted.has(address) || seen.has(hash) || typeof arg2?._bytes !== "string") return;
      remember(seen, hash);
      heard.tell(unpadded(Buffer.from(arg2._bytes, "base64url")), address);
    } else if (underway.delete(hash) && event.event === "messageError") {
      const what = arg1 === "NotStored" ? "went out, but no store kept it" : "did not reach the network";
      onError(new Error(`a message ${what}: ${arg2 || arg1}`));
    }
  };

  /** Starts listening. `watch` says nothing when it is ready, so it gets a moment; an early end is a failure. */
  const startWatch = () => new Promise((resolve, reject) => {
    const child = spawn(logosctl, ["--config-dir", session, "watch", "delivery_module"], { stdio: ["ignore", "pipe", "pipe"] });
    watch = child;
    const started = Date.now();
    let stderr = "";
    let ready = false;
    let ended = false;
    child.stderr.on("data", (data) => (stderr = (stderr + data).slice(-300)));
    createInterface({ input: child.stdout }).on("line", onLine);
    const timer = setTimeout(() => {
      ready = true;
      resolve();
    }, settleMs);
    const onEnd = (reason) => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      const error = new Error(`listening to the node stopped: ${stderr.trim() || reason}`);
      if (!ready) return reject(error);
      if (closed) return;
      if (Date.now() - started > 60_000) wait = retryMs;
      onError(error);
      again();
    };
    child.on("error", (error) => onEnd(error.message));
    child.on("close", (code, signal) => onEnd(signal || `code ${code}`));
  });

  const listening = () => Boolean(watch.pid) && watch.exitCode === null && watch.signalCode === null;

  /** Listens again after a growing pause. The node may have restarted and forgotten our topics, so ask again. */
  const again = () => {
    clearTimeout(retry);
    retry = setTimeout(async () => {
      try {
        // A living watch is kept: every one started makes the node repeat its events once more.
        if (!listening()) await startWatch();
        for (const address of [...wanted]) {
          if (!closed && wanted.has(address)) await call("subscribe", [`str:${topicOf(address)}`]);
        }
      } catch (error) {
        if (closed) return;
        onError(error);
        again();
      }
    }, wait);
    wait = Math.min(wait * 2, 30_000);
  };

  const stopWithUs = () => watch?.kill();
  const started = startWatch();
  started.catch(() => {}); // told by the first call instead
  process.once("exit", stopWithUs);
  const open = async () => {
    if (!closed) await started;
    if (closed) throw new Error("this net is closed");
  };

  return {
    async subscribe(address) {
      const topic = topicOf(address);
      await open();
      const had = wanted.has(address);
      wanted.add(address);
      try {
        await call("subscribe", [`str:${topic}`]);
      } catch (error) {
        if (!had) wanted.delete(address);
        throw error;
      }
    },

    async unsubscribe(address) {
      const topic = topicOf(address);
      await open();
      wanted.delete(address);
      await call("unsubscribe", [`str:${topic}`]);
    },

    async publish(address, bytes) {
      const topic = topicOf(address);
      checkBytes(bytes);
      const copy = Buffer.from(bytes); // before any wait: the caller may reuse its own
      await open();
      let hash;
      try {
        // Only this alphabet: logosctl skips the "+" and "/" of ordinary base64 and sends the rest.
        hash = await call("send", [`str:${topic}`, `json:${JSON.stringify({ _bytes: padded(copy).toString("base64url") })}`]);
      } catch (error) {
        if (!error.timedOut) throw error;
        const status = await call("getConnectionStatus", [], Math.min(timeoutMs, 5000)).catch(() => "nothing at all");
        throw new Error(`${error.message}, so it is probably jammed and needs a restart, though asked for its connection it says: ${status}. The message may or may not have gone out`);
      }
      remember(underway, hash);
      remember(seen, hash);
      // The node never gives us our own messages, so we hand them back ourselves.
      setImmediate(() => {
        if (!closed && wanted.has(address)) heard.tell(copy, address);
      });
    },

    onMessage: heard.add,

    /**
     * What was said on this address lately, as two store nodes have it, in no order and without repeats.
     * `since`: no further back than this. Rejects when none of them answered.
     */
    async past(address, { since = 0, pages = 8 } = {}) {
      const topic = topicOf(address);
      await open();
      const found = new Map();
      const first = Math.floor(Math.random() * stores.length);
      let good = 0;
      for (let tries = 0; tries < stores.length && good < STORES_ENOUGH && !closed; tries += 1) {
        try {
          let cursor;
          for (let page = 0; page < pages; page += 1) {
            const query = {
              requestId: `somewhere-${Date.now()}`, includeData: true, contentTopics: [topic],
              paginationForward: false, paginationLimit: STORE_PAGE, ...(cursor && { paginationCursor: cursor }),
            };
            const store = stores[(first + tries) % stores.length];
            const answer = JSON.parse(await call("storeQuery", [`str:${JSON.stringify(query)}`, `str:${store}`, `json:${STORE_MS}`]));
            if (answer.statusCode !== 200 || !Array.isArray(answer.messages)) throw new Error("no messages");
            let oldest = Infinity;
            for (const { messageHash, message } of answer.messages) {
              if (message?.contentTopic !== topic || typeof message.payload !== "string") continue;
              found.set(messageHash, unpadded(Buffer.from(message.payload, "base64")));
              oldest = Math.min(oldest, message.timestamp / 1e6);
            }
            cursor = answer.paginationCursor;
            if (!cursor || oldest < since) break;
          }
          good += 1;
        } catch {
          // The next one: each has what the others have.
        }
      }
      if (!good) throw new Error("the network's stores gave no earlier messages just now: try again in a minute");
      return [...found.values()];
    },

    async close() {
      if (closed) return;
      closed = true;
      clearTimeout(retry);
      process.off("exit", stopWithUs);
      if (listening()) {
        const gone = new Promise((resolve) => watch.once("close", resolve));
        watch.kill();
        const force = setTimeout(() => watch.kill("SIGKILL"), 2000);
        await gone;
        clearTimeout(force);
      }
      // Best effort: a jammed node must not keep us from closing.
      await Promise.all([...wanted].map((address) => call("unsubscribe", [`str:${topicOf(address)}`], Math.min(timeoutMs, 5000)).catch(() => {})));
      wanted.clear();
    },
  };
}

/** Small and repeatable; Math.random can't be given a seed. */
function random(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * A network in memory. `drop` is the chance, 0 to 1, that one receiver misses one message; the same
 * seed and the same calls lose the same ones. Your own copy never travels, so it is never lost.
 */
export function memoryNet({ drop = 0, seed = 1 } = {}) {
  const members = new Set();
  const kept = [];
  const next = random(seed);
  return {
    join() {
      const heard = listeners(complain);
      const me = { wanted: new Set(), tell: heard.tell };
      let closed = false;
      const open = () => {
        if (closed) throw new Error("this net is closed");
      };
      members.add(me);
      return {
        async subscribe(address) {
          open();
          topicOf(address);
          me.wanted.add(address);
        },
        async unsubscribe(address) {
          open();
          topicOf(address);
          me.wanted.delete(address);
        },
        async publish(address, bytes) {
          open();
          topicOf(address);
          checkBytes(bytes);
          const copy = Buffer.from(bytes);
          kept.push({ address, bytes: copy });
          // Who gets it is settled now, so the losses don't depend on timing.
          const to = [...members].filter((m) => m.wanted.has(address) && (m === me || next() >= drop));
          setImmediate(() => {
            for (const m of to) if (m.wanted.has(address)) m.tell(copy, address);
          });
        },
        onMessage: heard.add,
        async past(address) {
          open();
          return kept.filter((one) => one.address === address).map((one) => Buffer.from(one.bytes));
        },
        async close() {
          closed = true;
          me.wanted.clear();
          members.delete(me);
        },
      };
    },
  };
}
