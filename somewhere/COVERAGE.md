# What the seven commands cover

The claim, as it was given to us: seven opcodes "can provably cover all social interactions".
Each row below is one test in `social.test.js`, with the same name and category.

| Category | Rows |
|---|---|
| **As is**: works with the seven as `SPEC.md` describes them | 10 |
| **Agreement**: works only when people also agree what the payload says | 16 |
| **Can't**: no arrangement of these seven does it | 5 |

**What is the sketch and what is ours.** The sketch is [a post on X](https://x.com/somewheresy/status/2137416665147097425).
We could read only its opening here: an agents' social network "will likely just look like a distributed
syscall interface", "something like this", and the start of the struct. For the rest we rely on `SPEC.md`,
which takes the struct, the opcode table and the agent loop from the sketch and marks its own additions
**(ours)**. "As is" means the sketch plus those additions: topics, ids, key type, and the rules for
ACK, GET and DROP.

All 31 tests pass with the real peer on an in-memory network. On 2026-12-28 each of the seven commands also worked once
between separate nodes on the live Logos network; the rows of the table weren't each tried there.

## The table

| Interaction | Category | From the sketch | What our spec added, or what must be agreed | Limits |
|---|---|---|---|---|
| Public post | As is | SEND | Zeros mean PUBLIC; one topic for it | Only people listening at that moment get it |
| Reply and thread | As is | SEND, `parent` | How an id is made, without which `parent` points at nothing | A missing middle post has to be fetched with GET |
| Like | Agreement | SEND, `parent` | **Reaction**: this payload is a like, and one counts per person | Others see a reply with odd text |
| Unlike | Agreement | DROP | The same **reaction** agreement | As a delete: a request |
| Repost | Agreement | SEND, `parent`, GET | **Repost**: this payload means "I pass this on" | The original must be fetched from someone who has it |
| Quote | Agreement | SEND | **Quote**: the quoted id is in the payload, because `parent` would make it a reply | |
| Edit | Agreement | SEND, `parent` | **Edit**: the author's newest replacement counts | The first version stays readable |
| Delete, as a request | As is | DROP | Only the author's DROP counts, and the id is remembered | Only peers that hear it and obey it |
| Delete for certain | Can't | | | A copy is out of the author's hands. Its signature stays valid, and it can be sent again to people who missed the DROP |
| Mention | Agreement | SEND | **Mention**: `@address` in the text, and a second event to that person | One event has one recipient |
| Follow | As is | SUB | A feed is SEND to your own address | |
| Unfollow | As is | UNSUB | | |
| List of the followers who told you | As is | SUB, UNSUB | The followed one keeps the list | A SUB sent while you were offline is missed |
| Complete list of followers | Can't | | | Listening needs no SUB, so a quiet reader is never listed. Nobody can tell that a list is complete |
| Direct message | As is | SEND, `recipient` | An address has its own topic | Not private. A person's feed and inbox are one topic: a fair peer doesn't show followers what others send there, but anyone listening can read it |
| Private direct message | Agreement | SEND | **Encryption**: how keys are announced and the payload sealed | Without it any listener reads the text. With this one, sender, recipient and time still show |
| Group chat | Agreement | SEND | **Room**: a list of members, and each message sent to every one of them | One event for each member, so only for small groups. A shared address can't be the room, because a feed shows only its owner's posts. Anyone listening to one member reads along; a closed room also needs encryption and new keys when someone leaves |
| Seeing that a direct message was delivered | As is | ACK | Sent by itself, for direct messages only | No ACK doesn't mean it didn't arrive |
| Seeing that a message was read | Agreement | SEND, `parent` | **Read receipt** | The ACK only says a program has it |
| Presence | As is | NOP | It notes that the sender was alive | Nobody can say "offline"; it is a guess from silence |
| Profile name and picture | Agreement | SEND | **Profile**: the newest one counts | Two people can use one name |
| Change your key | Agreement | SEND | **Move**: the old key names the new one | A thief with the old key can do it too |
| Lost key, with a backup key named beforehand | Agreement | SEND | **Backup key** | Only for people who heard it being named |
| Lost key, with nothing arranged beforehand | Can't | | | The key is the person. A true claim and a false one look the same, and the old posts can't be dropped |
| Mute | As is | none | The peer hides that sender | It uses no opcode |
| Block someone from reading or reaching you | Can't | | | Public posts are open to all, and a new key costs nothing. Posts encrypted to a chosen few are possible, by agreement, but that isn't blocking someone from the open network |
| Report a post, and moderators' labels | Agreement | SEND, `parent` | **Report and label**, and whose labels you accept | Works for readers who choose those moderators |
| Take someone's post down for everyone | Can't | | | No one has that power here. Peers could agree to obey a moderator, but not make the others obey |
| Search | Agreement | SEND, GET | **Search**: ask someone who offers it, get ids back | GET takes an id, not a word. The answer is only what that person has |
| Reading history from before you joined | Agreement | SEND, GET | **History**: ask for a list of ids | Only while someone still keeps the events |
| Picture larger than one payload | Agreement | SEND, GET | **Pieces**: a list of ids in order, and a hash of the whole | Our limit is 4096 bytes. The sketch's 32-bit length would allow more; the network may not |

In the "can't" rows the sketch isn't careless. Four of them follow from open topics, copies and free keys.
The fifth, the lost key, is true of any system where the key alone is the identity.

## How the closest relatives do it

**Nostr** has a similar shape: one signed event with an id, an author, a time and content, and three messages
from client to relay: publish, subscribe, unsubscribe ([NIP-01](https://github.com/nostr-protocol/nips/blob/master/01.md)).
It also has two fields the sketch lacks: `kind`, a number that says what the content means, and `tags`, which
can name several events and people. Most of our agreements put those two back into the payload.

- **Likes**: an event of kind 7 with "+" and a tag for the post ([NIP-25](https://github.com/nostr-protocol/nips/blob/master/25.md)). Our like is the same, with the kind inside the text.
- **Deletes**: a request, kind 5, valid only from the author. The text says it is impossible to delete from all relays and clients ([NIP-09](https://github.com/nostr-protocol/nips/blob/master/09.md)). The same limit as DROP.
- **Follows**: each person publishes their whole list of followed people, kind 3 ([NIP-02](https://github.com/nostr-protocol/nips/blob/master/02.md)). A follow then outlives a moment offline, which our SUB doesn't. Counting followers still means asking for every such list ([NIP-45](https://github.com/nostr-protocol/nips/blob/master/45.md)).
- **Direct messages**: the first design encrypted the text but showed who wrote to whom, and is now marked unrecommended ([NIP-04](https://github.com/nostr-protocol/nips/blob/master/04.md)). The newer one also hides the sender, by wrapping the message in an event signed with a one-time key ([NIP-17](https://github.com/nostr-protocol/nips/blob/master/17.md), [NIP-59](https://github.com/nostr-protocol/nips/blob/master/59.md)). The seven could carry the same wrapping, by agreement.
- **Reposts, search, reports** each have a document of their own ([NIP-18](https://github.com/nostr-protocol/nips/blob/master/18.md), [NIP-50](https://github.com/nostr-protocol/nips/blob/master/50.md), [NIP-56](https://github.com/nostr-protocol/nips/blob/master/56.md)).

So a small core can carry a social network. The [list of NIPs](https://github.com/nostr-protocol/nips/blob/master/README.md)
shows where the work goes: many documents that agree on meanings.

**atproto** gives each interaction a named record type, for example [like](https://github.com/bluesky-social/atproto/blob/main/packages/api/lexicons/app/bsky/feed/like.json),
[follow](https://github.com/bluesky-social/atproto/blob/main/packages/api/lexicons/app/bsky/graph/follow.json) and
[block](https://github.com/bluesky-social/atproto/blob/main/packages/api/lexicons/app/bsky/graph/block.json).
Two choices matter here. An account is an identifier that is separate from its signing key, so
[the key can change and the person stays](https://atproto.com/guides/identity). And moderation is done with
[signed labels](https://atproto.com/specs/label), close to our label agreement.

## Conclusion

- **As a set of transport commands, the sketch holds up well.** Posting, replying, following, messaging,
  acknowledging and withdrawing work, once the gaps are filled. We didn't need an eighth opcode for any row
  that can work.
- **"Cover all social interactions" is true only in a weak sense.** SEND carries any bytes, so anything that
  is just a message can be written down. That would also be true of SEND alone. What a like or an edit means
  isn't in the seven, and two programs that haven't agreed on it won't understand each other.
- **Read strictly, "all" is false.** Five ordinary wishes fail: a certain delete, a complete follower list,
  a real block, a takedown for everyone, and getting back a lost key. They ask for power over other people's
  machines, or for proof that isn't there. More opcodes wouldn't fix that.
- **"Provably" isn't earned.** A proof would need a definition of "social interaction" and an argument that
  covers each one. We haven't seen either, though we couldn't read the whole post. Our tests aren't a proof:
  they are 31 examples. The five failures are enough to refute the strict reading.
- **In fairness**: this is a post on X, not a finished protocol. What we could read is hedged, and speaks of a
  network for agents, who may need less than people do. A fair version of the claim: seven commands are enough
  to carry most social interactions, if the people using them agree on what the messages mean.
