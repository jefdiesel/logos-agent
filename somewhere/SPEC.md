# Somewhere: a social network in seven commands, over Logos messaging

A working test of a sketch by @somewheresy (Justin Bennington) on X: one packed event and seven
opcodes, said to cover every social interaction. The struct, the opcode table and the agent loop are
from the sketch. Everything marked **(ours)** fills a gap it leaves open. A test network: nothing here
is private, and it says so wherever a person could think otherwise.

## The event: 176 bytes, then the payload

| Offset | Size | Field | |
|---|---|---|---|
| 0 | 1 | version | 1 |
| 1 | 1 | opcode | table below |
| 2 | 2 | flags | bit 0: the payload is UTF-8 text **(ours)**; other bits must be 0 |
| 4 | 4 | length | payload bytes, at most 4096 **(ours)** |
| 8 | 8 | timestamp | Unix milliseconds **(ours: the unit)** |
| 16 | 32 | sender | Ed25519 public key **(ours: the algorithm)** |
| 48 | 32 | recipient | an address, or 32 zero bytes for PUBLIC **(ours)** |
| 80 | 32 | parent | the id of the event this is about, or zeros |
| 112 | 64 | signature | |
| 176 | length | payload | |

Integers are little-endian, as the C struct is on ordinary machines **(ours)**.

- **id** (the sketch's loop reads `R0.id`, the struct has none) **(ours)**: SHA-256 of the bytes
  `"somewhere-v1"`, the header's first 112 bytes, and the payload. It leaves the signature out.
- **signature**: Ed25519 over that 32-byte id.
- An event with a wrong size, version, flag, opcode, length or signature is ignored, never an error
  that stops the receiver.
- Also ignored: text that isn't valid UTF-8 when the text flag is set; a time above 8,640,000,000,000,000 ms (the
  latest a JavaScript Date holds); and a sender key that is small-order or not in canonical form. Ordinary Ed25519
  checks accept such keys, and one signature then fits many events, so anyone could forge them.
- A parent or recipient that doesn't fit the table (a NOP with a parent, a GET, ACK or DROP without one) makes the
  event ignored too. "No parent" is zeros, never missing.
- Events are compared by id, never by their bytes: a sender can sign the same event in more than one valid way.
- `wire.test.js` holds a fixed test vector; every implementation must reproduce it exactly.

## Addresses and topics **(ours)**

An address is 64 lowercase hex characters: a public key, or zeros for PUBLIC. An event travels on the
Logos content topic of its recipient: `/somewhere-test/1/<address>/bin`. Everyone always listens on PUBLIC
and on their own address. A person's own feed is a SEND to their own address; following is listening there.

**Padding (ours).** On the wire an event is followed by zero bytes up to 4272 in all, because a Logos node holds small
messages back for 10 to 12 seconds and passes large ones on in half a second. A receiver cuts at 176 + `length` and
refuses the event if anything after that isn't zero. An unpadded event is accepted too. The id, the signature, storage
and GET answers are about the event without its padding; an answer is padded again when sent.

## The seven

| | Name | recipient | parent | What a receiver does |
|---|---|---|---|---|
| 0 | NOP | any | zeros | notes the sender was alive |
| 1 | SEND | a person, a feed or PUBLIC | what it answers, or zeros | keeps it, shows it |
| 2 | SUB | the address followed | zeros | the sender listens there; the followed one notes a follower |
| 3 | UNSUB | the address | zeros | the reverse |
| 4 | GET | whom to ask, or PUBLIC | the wanted id | a holder publishes the original bytes, unchanged, on the asker's topic |
| 5 | ACK | the event's sender | the received id | the sender notes the delivery |
| 6 | DROP | the topic it was sent to | the id | a holder deletes it if the DROP's sender is the event's sender, and keeps only the id and the DROP so it doesn't return |

A person's feed is what they sent to their own address. Anything others send there is addressed to them: it is shown to
that person, not in the feed, though anyone listening on the topic can read it.

Rules **(ours)**: ACK is sent by itself only for a SEND addressed to one's own key from someone else;
never for PUBLIC, another feed or an ACK. An event is handled once by id. A GET is answered at most once per asker and id a
minute, and for a dropped event
the answer is its author's DROP, unchanged, so someone who joins later doesn't bring the post back. A DROP that comes before its event still counts. An event is kept whatever its timestamp, but shown as
"clock is off" when more than 10 minutes ahead.

At most 5000 events are kept, in three groups that never take from each other: one's own (1000), those of people followed
(2000) and everyone else's (2000). In each the one heard first goes first, by when it arrived and not by its timestamp,
which the sender chooses. No single person fills a group: at most 500 events of someone followed and 200 of anyone else.
Without the groups one stranger could push out a person's own posts.

An answer (reply, like, repost) to a SEND addressed to oneself goes back to that person; one to anything else goes to
PUBLIC. What a peer sends by itself, ACKs and answers to GETs, is limited too (the app: 40 in 10 minutes, 10 for any
one person), since the network allows each node a fixed number of messages.

One known difference between implementations: the Rust engine also refuses a signature whose R is of small order, which
Node's Ed25519 accepts. Only a sender who makes such signatures on purpose is affected, and only for their own events.

## Files and seams

- `wire.js`: `newKeys()` → `{address, secret}` (secret: 64 hex, the Ed25519 seed), `keysFrom(secret)`,
  `OP` (`{NOP:0,…}`), `PUBLIC`, `encode({op, to, parent, text|payload, at}, keys)` → `{id, bytes}`,
  `decode(bytes)` → `{id, op, from, to, parent, text|null, payload, at, bytes}` or `null` when not valid.
- `net.js`: `openNet({logosctl, session})` → `{subscribe(address), unsubscribe(address), publish(address, bytes), onMessage(fn), close()}`;
  all but `onMessage` are async; `fn(bytes, address)`. `memoryNet({drop=0, seed=1})` → `{join()}`, each `join()` the same five
  methods on one shared in-memory network, a publisher also hearing its own messages, asynchronously.
- `net.js` also has `past(address, {since, pages})`: what two of the network's store nodes kept, without repeats.
- `rooms.js`: open rooms, in the app's format. `await Rooms.open({net, peer, file, now})`: `look(host)`, `listed(host)`, `enter(listing, name)`,
  `leave(topic)`, `say(topic, text, parent)`, `drop(id)`, `events(topic)`, `find(id)`, `on(fn)`, `catchUp()`. Nothing said in a room, nor its id,
  goes to any other topic, so there are no ACKs and no GETs for it. Fixed numbers from the app: `rooms-vector.json`.
- `peer.js`: `class Peer` made by `await Peer.open({net, keys, file, now})`: `nop(to)`, `send({to, parent, text})`, `sub(address)`,
  `unsub(address)`, `get(id, {from, timeoutMs})` → the event or `null`, `drop(id)`, `on(fn)` (each new shown event), `events({last, address})`,
  `followers()`, `following()`, `delivered(id)`, `alive()`, `mute(address)`, `close()`. Sending ones resolve to the id. Kept in `file` (0600, whole-file replace).
- `cli.js`: `serve` keeps one Peer running and listens on a Unix socket in `$SOMEWHERE_HOME` (0700); `whoami`, `send`, `reply`, `read`,
  `wait`, `sub`, `unsub`, `get`, `drop`, `nop`, `followers` talk to it and print JSON. Text from others is under `untrustedContent`.
  `events()` gives an array of decoded events, without dropped or muted ones; `followers()`, `following()` and `alive()` arrays of
  full addresses; `delivered(id)` true or false; `now` is a function giving milliseconds; `file` need not exist yet.
- `social.test.js`: every ordinary social interaction, on `memoryNet`, and an honest table of which the seven cover.

Node 22, no packages. Ordinary short sentences in comments, saying why, in the style of `agent/*.js`.
