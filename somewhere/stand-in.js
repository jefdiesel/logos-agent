// A tiny in-memory network with the methods of net.js, for the tests of the peer and the CLI.
// It also remembers everything published, so that a test can count messages and play them back.

export function standInNet() {
  const joined = new Set();
  const published = [];
  let busy = 0;
  return {
    published,
    /** Resolves once nothing is on its way and nothing more was said in answer. */
    async quiet() {
      for (let calm = 0; calm < 5; calm += 1) {
        const before = published.length;
        await new Promise((done) => setTimeout(done, 5));
        if (busy || published.length !== before) calm = -1;
      }
    },
    join() {
      const topics = new Set();
      const listeners = [];
      const me = { topics, hear: (bytes, topic) => topics.has(topic) && listeners.forEach((fn) => fn(bytes, topic)) };
      joined.add(me);
      const net = {
        topics,
        failing: false,
        subscribe: async (topic) => void topics.add(topic),
        unsubscribe: async (topic) => void topics.delete(topic),
        async publish(topic, bytes) {
          if (net.failing) throw new Error("the network is away");
          published.push({ topic, bytes: Buffer.from(bytes) });
          busy += 1;
          setImmediate(() => {
            for (const each of [...joined]) each.hear(Buffer.from(bytes), topic);
            busy -= 1;
          });
        },
        past: async (topic) => published.filter((one) => one.topic === topic).map((one) => Buffer.from(one.bytes)),
        onMessage: (fn) => void listeners.push(fn),
        close: async () => void joined.delete(me),
      };
      return net;
    },
  };
}
