# @mmstack/mesh-protocol

> **Experimental.** The API may still change and this package is not yet battle-tested in production. Pin a version and expect some churn.

The wire and room layer of the mmstack op protocol: envelope and message types, an `OpPolicy`
seam with tripwire semantics, and a runtime-agnostic reference relay. Zero dependencies. It
runs in Node, Bun, Cloudflare Durable Objects, or anywhere else, because it never touches a
socket or a clock directly. You inject those.

The Angular client that syncs a signal store over this protocol lives in
[`@mmstack/mesh`](https://www.npmjs.com/package/@mmstack/mesh). This package is the piece a
server (or a peer) runs.

```bash
npm install @mmstack/mesh-protocol
```

## What it is, and is not

The op protocol replicates a store as a stream of small structural operations rather than whole
snapshots (the same op-log that backs `@mmstack/worker`). A client emits an `OpEnvelope` per
change; the relay assigns each one a room-scoped sequence number and fans it out. Because the
relay only orders and stores opaque ops, it needs to understand nothing about your data. That
is the point: a smart client with a dumb server.

The relay is deliberately small. It sequences, keeps a journal, retains per-path register
state, answers a joining client with whatever it is missing, routes presence, and enforces an
optional policy. It does not merge, validate schemas, or hold application logic. Conflict
resolution is the client's job: how concurrent writes fold into a value is client-configured
policy, which is exactly why the relay never materializes a value of its own. It retains the
concurrent writes and their supersession watermarks per path, and every client folds that same
register state with its own rules.

## The envelope

```ts
type OpEnvelope = {
  proto: number; // wire format version
  origin: string; // the emitting log instance (one per tab or device)
  writer: string; // the authenticated principal (a person or an agent)
  version: number; // per-origin counter, for gap detection
  hlc: { p: number; l: number }; // hybrid logical clock, for last-writer-wins ordering
  policyVersion: number; // the room policy this writer validated against
  ops: readonly SyncOp[];
  seed?: true; // marks the write that creates the room (see Creating a room)
};
```

Each op is a structural `set`, `delete`, or `clear` plus two pieces of causal metadata: `cites`
lists the sibling writes the emitter observed at that path (exactly those get superseded; an
uncited concurrent write survives as a sibling), and `epoch` is the op's precedence term. An op
without citations cannot be merged soundly, so envelopes from another protocol version are
rejected outright rather than silently mixed into a room.

An op at the path of an array may carry a third piece, `st` (`ArrayStamps`): which write put each row
and field there. An array travels whole, so the value alone does not tell what its author changed,
and clients fold arrays written at the same time by these stamps. The relay keeps them with the write
in its journal, its registers and every welcome, and never reads them. Beside the rows, `st` names in
`seen` the writes its author had been shown whose edits are no longer in the array: `[origin, p, l, lived]`,
the origin by its index in `origins`, and how long after `p` the edit went. It holds the last 64 to go
and up to 256 of what went in the last minute, so an array's stamps do not grow with the number of page loads
that ever wrote it. A place that stands in the lists of several writes is the work of all of them.
The relay only refuses malformed stamps,
as it refuses any malformed envelope, with a detail that begins with `stamps` (`'stamps-place'`, for
example). It cannot tell whether they are true: a client that claims to have met a write it never saw
takes the edits of that write away, as it could by writing the list without them. A key of `st` that a
relay or a client does not know is let through. They do not count toward `maxOpsPerEnvelope`; a limit
on the size of a message is your adapter's.

`base` in `st` names the content the array had when its shape last changed. Every client has to make
the same name from the same rows, so a client in another language needs the exact steps:

1. The text is the one `JSON.stringify` gives (ECMA-262: no white space, its number format and its
   escapes, a lone surrogate as `\udXXX`), but the keys of every record are sorted by their UTF-16 code
   units, also keys that look like an index: `"10"` comes before `"2"`. A field that holds `undefined`
   is left out, an entry of an array that does is `null`.
2. Two hashes go over the UTF-16 code units `c` of the text, in unsigned 32 bit arithmetic. `a` starts
   at `0x811c9dc5` and becomes `(a ^ c) * 0x01000193`. `b` starts at `0x01000193` and becomes
   `x ^ (x >>> 13)` with `x = (b ^ c) * 0x5bd1e995`.
3. The name is `a`, a dot and `b`, both in base 36 with small letters.

| Rows                                            | Text                  | Name             |
| ----------------------------------------------- | --------------------- | ---------------- |
| `[]`                                            | `[]`                  | `w7k42t.j5dq94`  |
| `[{ 2: 1, 10: 2 }]`                             | `[{"10":2,"2":1}]`    | `1lt88bh.wdbcdu` |
| `[{ '\uE000': 2, '\u{1F600}': 1 }]`             | the key U+1F600 first | `1n8a9r.1ud7xs2` |
| `[0.1, 1e21, 1e-7, -0]`                         | `[0.1,1e+21,1e-7,0]`  | `2rd4.cy2mq6`    |
| `[undefined, { a: [undefined], b: undefined }]` | `[null,{"a":[null]}]` | `mxmtxy.15dbueh` |

The protocol version is `MESH_PROTO_VERSION`, now 8. A relay rejects a hello of any other version
with the reason `'proto'`, so upgrade this package and `@mmstack/mesh` together.

`origin` and `writer` are separate on purpose. Two tabs of one signed-in user share a `writer`
but differ by `origin`. `writer` is a stable, opaque pseudonym: the protocol forbids putting a
real name in the envelope, so a person's display name lives in a mutable directory outside the
journal and erasing them is a directory edit, not a history rewrite. The relay never mints
identity; your adapter supplies `writer` from whatever authenticated the connection.

## The relay

```ts
import { createRelay } from '@mmstack/mesh-protocol';

const relay = createRelay({
  policyVersion: 1,
  policy: myOpPolicy, // optional, see below
  limits: { maxOpsPerEnvelope: 1024, maxEnvelopesPerSecond: 50 },
  journalLimit: 1000, // envelopes kept for delta catch-up
});
```

One sizing note: a subtree replace legitimately emits one `set` plus one `clear` per observed
live descendant register in a single envelope, so a tightened `maxOpsPerEnvelope` must still
accommodate honest clear-groups.

`relay.connect(socket, ctx)` attaches one authenticated connection and returns
`{ receive, disconnect }`. You pump inbound frames into `receive` and call `disconnect` on
close. The `socket` is anything with `send(msg)` and `close()`, so the same relay drives a
`ws` server, a Durable Object, or an in-memory pair in a test.

When a client joins, the relay answers with one of three shapes:

- `up-to-date` when the client already has the latest sequence,
- `delta` with just the envelopes it missed, for a quick reconnect,
- `snapshot` with the room's register state, when the client is too far behind for the journal
  to cover. The client folds the registers with its own merge policy to derive its root, so a
  late joiner ends up with exactly the state (and the supersession knowledge) of a peer that
  saw every envelope. Deletes ride along as tombstone registers, so a late joiner never
  resurrects a removed key.

The first two need the hello to name the room generation the client holds (`instance`). A hello
that names another generation, or none, is answered with a snapshot. Each hello also carries a
request id (`rid`): a positive safe integer, higher than every id the connection used before. The
welcome that answers it carries the same `rid`, so a client can tell which hello an answer belongs
to; a welcome the relay sends on its own, after a cut, has none. A hello with an invalid `rid`,
`origin`, `instance` or `schemaVersion` is rejected `'malformed'`: the origin is checked as an
envelope's is (a non-empty string with no control character), and a schema version is a safe
integer. An envelope's `schemaVersion`, when present, must be a safe integer too, or the envelope
is malformed (`'schema-version'`). When a second connection says hello with the same origin, it
takes the seat, and the earlier connection gets a `reject` with the reason `'displaced'`: nothing
more of it is admitted or answered in that room until it says hello again. Who may take a seat is
the host's choice, see [Origins and seats](#origins-and-seats).

Every welcome also says where the room stands:

- `lineage`: the room's identity across generations, minted when the room is created and kept by
  every cut.
- `index`: the generation's place in its lineage, 0 at creation and one more at every cut.
- `replayBase`: the index of the first generation of the unbroken run of replaying cuts that ends
  here. A pending write of this lineage made at index `i` still continues here exactly when
  `i >= replayBase`.
- `empty`: no envelope was ever admitted in this lineage.

### Creating a room

A room is empty until the first envelope is admitted in its lineage, and every welcome says so. A
client that finds the room empty seeds it with one envelope marked `seed: true`: a single root
`set` that cites nothing, at epoch 0. A `seed` mark on any other shape makes the envelope
malformed (`'seed-shape'`). The relay admits one seed per lineage. When two clients race to create
the same room, the first seed is admitted and the second is answered with a `drop` whose reason is
`'seeded'`. Its sender is not ejected: it stays in the room and takes the document from a snapshot.
A refusal does not end the room's emptiness, so `empty` is the test for a first write, not
`seq === 0`. On the host side, `relay.room(name)` returns the room's `seq`, `instance`, `members`,
`journal` length, `stalled` and the same `empty` a welcome would carry now; a cut that supplies a
seed also ends emptiness.

## Trust: `OpPolicy` and the tripwire

Validation is a pure, versioned function, run the same way on the client (before it emits) and
on the relay (before it accepts). Because an honest client never emits an invalid op, any
invalid op the relay sees is a broken or hostile peer, so the relay ejects the offender rather
than trying to repair the stream. How far that reaches is the relay's `ejection` option:
`'writer'` (the default) blacklists the writer in that room for as long as the room stays loaded,
closing every connection it holds and refusing every later hello; `'connection'` closes only the
offending connection, leaves the writer's other connections live, and admits a fresh,
re-authenticated one. Use `'connection'` so one bug in one tab cannot lock a human out until
a restart. Authentication alone does not prevent abuse: a hostile authenticated writer can
obtain fresh connections after each ejection. The blacklist is not persisted: `unload` drops it
with the room and `hydrate` does not restore it. A durable ban belongs at authentication, fed by
`onViolation`.

Neither ejection scope provides denial-of-service protection. The adapter must limit connection
attempts, concurrent connections, payload sizes, and incoming messages of every type before
expensive parsing or relay processing. Keep principal-level budgets and temporary abuse
cooldowns across reconnects; apply pre-authentication limits at the HTTP/transport boundary,
including any endpoint that issues connection tickets. Bound outgoing buffers for slow readers.
Distributed deployments need shared enforcement or coordinated quotas, and upstream protection
for floods that exceed the application's capacity.

`limits.maxEnvelopesPerSecond` is an optional token bucket per writer **per room**, with a burst
of twice the configured rate. It survives reconnects while the room is retained, but is not a
connection or ingress limit: hello, presence, signal and direct messages bypass it, and envelope
validation runs before it. Configure it as an operation budget alongside adapter protections.

```ts
import { pathPrefixAcl } from '@mmstack/mesh-protocol';

const policy = pathPrefixAcl([
  { prefix: ['notes'], allow: () => true },
  { prefix: ['cases', '*', 'plan'], allow: (ctx) => ctx.kind !== 'agent' },
]);
```

`pathPrefixAcl` grants write access by path prefix, and can discriminate by principal, so an
agent peer can be given a narrower surface than a human. It denies every path that no rule
grants. For richer rules, write your own `OpPolicy` with `canWrite` and `validate`.

A rule that throws (a lookup that timed out, say) has not answered. The write is not let in, and the
error goes to `onPolicyError`, or to `console.error` without it. A throw of `canWrite`, `validate` or
`canMigrate` ejects the connection the write came on and nothing else, whatever `ejection` says: the
writer is not banned, their other connections stay, and `onViolation` hears of it with the detail
`'threw'`. The client keeps the write if it has an outbox: after a reload it is sent again and judged
again, so a rule that throws for a write each time ejects that client at each start. A throw of
`canBump` refuses the write as a denial does.

Schema-aware validation (deriving a policy from your data model) composes on top and stays in
your codebase, not here.

### Origins and seats

An envelope is admitted only under the origin its connection said hello with in that room. One
under any other origin, held by another member or by nobody, is a violation with the reason
`'origin-mismatch'`: the sender is ejected, and nothing of the envelope is sequenced or recorded,
so the origin's owner can still write that version. An envelope that also names another writer is
reported as `'writer-mismatch'`.

The relay does not know which writer an origin belongs to. Without `canJoin`, any authenticated
connection may say hello under any origin, take that seat (displacing its holder) and write under
it. Such a relay trusts its members not to use each other's origins. `canJoin` is the host's gate:
it is asked at every hello that would take a seat, a first hello, a reconnect or a second hello on
one connection, after the hello's other checks. A refusal rejects the hello `'unauthorized'`; the
seat's holder keeps it, and nobody else hears of it. A throw reaches the caller with nothing of the
join done. An origin belongs to one saved outbox of one client, whichever rooms it is used in.
So this host binds each origin, alone and not per room, to the first writer that joins under it
in any room. A gate keyed by room would let a writer claim, in a room the origin's owner has not
joined yet, an origin it saw in another room.

```ts
const owners = new Map<string, string>(); // keep this where you keep your users

const relay = createRelay({
  canJoin: (ctx, _room, origin) => {
    const owner = owners.get(origin);
    if (owner === undefined) owners.set(origin, ctx.writer);
    return owner === undefined || owner === ctx.writer;
  },
});
```

A host that restarts must keep that map where it keeps its users; otherwise the protection starts
again at each origin's next hello. A `@mmstack/mesh` client keeps the origin of its saved outbox
for every boot that reads it, also a boot under another writer: with this map that boot's hello is
refused. Give each writer an outbox key of its own, or let the gate allow the writers that may
continue an origin.

### Who may migrate

A write stamped with a `schemaVersion` above the room's is a migration: it cuts the room and
replaces every member's document. It must carry the new document as a root `set`. One that does
not is ejected as a violation with the reason `'can-migrate'` and the detail `'unrooted'`, and the
room stays as it was. `canMigrate` says who may migrate. The relay asks it once per migrating
write, after every other check, and a denial ejects the sender with the reason `'can-migrate'`:
no cut, no new instance, and the room keeps its version. Without the hook, every writer the rest
of the policy admits may migrate.

A seed above the room's version is not a migration: it cuts nothing, and the room starts at the
version the seed carries. That still decides who can join, since every client that declares a
lower version is refused `'schema'`. So the relay asks the same hook before it admits such a
seed, with `seed: true` (a migration is asked with `seed: false`). A denial ejects the sender, and
the room stays empty at its version, ready for another client's seed. A seed that the room refuses
`'seeded'` raises nothing and is not asked about, nor is a seed at or below the room's version.
This host lets anyone create a room at the version it deploys and lets only a deploy migrate:

```ts
const deployed = 3;

const policy: OpPolicy = {
  canMigrate: (ctx, room, { from, to, seed }) =>
    seed
      ? to <= deployed
      : ctx.claims?.['role'] === 'deploy' && to === from + 1,
};
```

The origin check, `canJoin`, `canMigrate` and every other relay check stand only for rooms that go
through a relay. Rooms joined peer to peer trust their members, and none of this applies there.

### Rules that need to know the room is empty

Every hook takes the room name and a trailing `info: PolicyRoomInfo`: `seq`, the room's sequence
**before** this envelope is given one, and `empty`, true when no envelope was ever admitted in the
room's lineage, so the envelope would be its first. A refusal advances `seq` and leaves the room
empty, so `seq === 0` is not the test; `empty` is.

The case that needs it is the root. A client joining a room it finds empty seeds it with a `set`
at the root path; that write establishes the document. The identical op on a room that is not
empty is something else entirely: a concurrent root sibling that wins the root register by
clock and shadows every leaf that lived only inside the earlier seed's value. So a rule like "an
agent may never write the root" would lock agents out of creating rooms, and "an agent may write
the root" would let one flatten a live document. Only the relay knows which it is:

```ts
const policy: OpPolicy = {
  canWrite: (ctx, path, room, info) =>
    path.length > 0 || ctx.kind !== 'agent' || info?.empty === true,
};
```

`info` is absent when the caller cannot know the room's state. A client running the same policy
before it emits supplies what its last welcome told it, which can only lag the relay's, so the
emit-side check is at worst more permissive than the relay's — it never refuses an honest write
the room would have taken.

Two boundaries to be clear about. Policy gates writes, not reads: every member of a room sees
the whole root, so the room is the confidentiality boundary, and data with different audiences
belongs in different rooms. A `clear` op counts as a write at its path, so ACLs see a subtree
replace's clear-group like any other write. And because the relay retains envelopes as
register state, it reads plaintext; end-to-end encryption where the server sees only
ciphertext is incompatible with server-side retention as designed. Encrypt the transport and
the stored data, but treat the relay as inside the trust boundary.

## Adapter recipes

The relay is pure over injected sockets. These minimal recipes show transport wiring; production
adapters also need the authentication, input validation, and resource limits described above.

Node (`ws`):

```ts
import { WebSocketServer } from 'ws';
import { createRelay } from '@mmstack/mesh-protocol';

const relay = createRelay({ policyVersion: 1 });
new WebSocketServer({ port: 8787 }).on('connection', (ws, req) => {
  const writer = authenticate(req); // your auth (the relay never mints identity)
  const conn = relay.connect(
    { send: (m) => ws.send(JSON.stringify(m)), close: () => ws.close() },
    { writer },
  );
  ws.on('message', (data) => conn.receive(JSON.parse(String(data))));
  ws.on('close', () => conn.disconnect());
});
```

Cloudflare Durable Objects (a room maps naturally onto an object):

```ts
export class MeshRoom {
  relay = createRelay();
  async fetch(request: Request) {
    const { 0: client, 1: server } = new WebSocketPair();
    server.accept();
    const writer = await authenticate(request);
    const conn = this.relay.connect(
      {
        send: (m) => server.send(JSON.stringify(m)),
        close: () => server.close(),
      },
      { writer },
    );
    server.addEventListener('message', (e) =>
      conn.receive(JSON.parse(String(e.data))),
    );
    server.addEventListener('close', () => conn.disconnect());
    return new Response(null, { status: 101, webSocket: client });
  }
}
```

## Persistence

Rooms live in memory. That covers dev and single-process deployments. When the relay restarts,
the room comes back empty, as a new lineage, and the first client to rejoin seeds it from its own
local state, so the document survives as long as somebody was online. Writes the other clients
had not yet seen acknowledged belong to the old lineage, and they discard them. For durability beyond that, the relay exposes a seam
rather than a storage engine, because the envelope already is the persistence record: an
event-sourced journal is just `register checkpoint + envelopes`, compacted by re-checkpointing.

`onCommit` fires synchronously after every envelope is sequenced and retained, with the
envelope and the room's current `RoomState`: `{ seq, instance, empty, checkpoint(), wm, ranges,
settled, schemaVersion, generation, everMax, refused }`.
`everMax` is computed from `settled` and the generation: a checkpoint that leaves it out restores
the same room.
Append the envelope to your journal and store a checkpoint with it. The state you restore must
include the room's last commit. `hydrate` takes the room as the checkpoint describes it and keeps
only journal entries at or below the checkpoint's `seq`, so a commit made after the checkpoint
cannot be replayed into it. A room restored from an older checkpoint hands out sequence numbers it
already gave, and a client that held one of the lost writes says hello at that sequence and is
answered `'up-to-date'` without the write that now has it. So store a checkpoint at every commit,
and at every row `onRow` hands you (a cut or a refusal also moves the sequence), in the same write
as the envelope or row. `checkpoint()` is a thunk that walks every register, and it must be called
inside the callback because it reads live state:

```ts
const relay = createRelay({
  onCommit: (room, env, state) => {
    // your DB, KV, or DO storage: the envelope and the checkpoint it leaves, in one write
    store.commit(room, env, { ...state, registers: state.checkpoint() });
  },
  onRow: (room, row, state) => {
    store.commit(room, row, { ...state, registers: state.checkpoint() });
  },
});
```

### Telling a client a write is safe

Return nothing and the relay releases the envelope at once — the memory-adapter behaviour, and
the default. Return a **promise** and the relay holds everything that carries that envelope (its
echo, the `'duplicate'` answer to a resend of it, and any
welcome answered while it is in flight) until the promise resolves. Presence, signal, direct, membership and ejection are not document state and always
pass immediately.
An answer that waited also reaches a client that said hello again on the same connection in the
meantime. On a new connection the client sends the write again, and that is answered there.

```ts
const relay = createRelay({
  onCommit: (room, env) => journal.record(room, env), // resolves once the append landed
  onDurabilityFailed: (room, env, cause) => {
    log.error({ room, seq: env.seq, cause }, 'room stalled');
  },
});
```

This matters because a client takes the relay's echo of its own envelope as proof the write is
safe and drops it from its unacknowledged tail. Echoing before the adapter has stored anything
makes that a lie, the same way returning from `COMMIT` before the log is written would. A
rejected promise **stalls the room**: that envelope and everything queued behind it stay
unreleased and `onDurabilityFailed` fires once. Nothing is un-ingested and nothing is answered
with state that will not survive; recovery is a process restart, after which the writers still
holding those envelopes unacknowledged resend them.

A hook that observes (the commit and row hooks, `onJoin` and the like) may call back into the
relay before it returns, for instance an in-process adapter whose connection writes, resends or
joins. The hooks that decide are not among them: the policy's hooks and `canJoin` answer and do
nothing else, and one that calls back into the relay before it returns gets no guarantee. The
document traffic an observing hook's call causes waits behind the hook's own envelope or row: with a hook that returns nothing it is out by the time your outermost call into
the relay returns, with a promise once that promise resolves. Membership, presence, signal and
direct messages, and the refusals that go out at once, are sent from inside the hook.

`relay.hydrate(room, snapshot)` restores a persisted room before clients join (relay boot, or
inside a Durable Object's `blockConcurrencyWhile`). It refuses once the room has state or
members, so your load can race a fast client without corrupting a live sequence space:

```ts
const saved = await checkpoints.get(roomName);
if (saved) {
  relay.hydrate(roomName, {
    ...saved, // seq, registers, wm, ranges, settled, schemaVersion, generation, empty, everMax, refused
    journal: await journal.tail(roomName, saved.seq),
  });
}
```

> **What a host must store and restore.** Store `state.generation` whole and `state.empty` with
> every checkpoint, and hand both back to `hydrate`. Store the generation record as it is: never
> rebuild one of its fields from another. A checkpoint without a valid generation record restores
> as a **new lineage**, and a client that joins a new lineage discards every write it had not yet
> seen acknowledged. So a host that stores only `seq`, the registers, `wm` and `schemaVersion`
> throws away every client's pending writes at every restart.

The generation record carries the room's `lineage`, its `instance` nonce, `index`, `replayBase` and
the `receipts` (the versions of each origin the lineage admitted). Restoring it keeps the room's
`instance`, which lets clients that were connected before the restart keep their sequence
watermark and catch up with a cheap `delta` answer. `RoomSnapshot.instance` is deprecated and
ignored: the instance comes from the generation record. The optional journal tail is only there
to make those delta answers possible; the room is complete without it.

A checkpoint whose record is missing or not well formed (including every checkpoint saved by a
relay at protocol 5, whose records have no lineage) restores as a new lineage: a fresh lineage and
instance at index 0, with the checkpoint's registers, schema version, sequence and `empty`, and
none of its admission evidence, receipts or journal. Such a room owes one restore row: a `CutRow`
whose `record.reason` is `'restore'`, at the next sequence. The relay hands it to `onRow` before
the room's first other row or answer after the restore (never from inside `hydrate`), and every
welcome waits for its durability. Store it like any other row. Upgrading a stored room from
protocol 5 therefore costs the writes clients still held unacknowledged at the upgrade, once.

`empty` comes back true only when it was stored true and no register holds a live `set`. Absent,
the room is taken as not empty.

Persist `state.ranges` and `state.settled` with the checkpoint and hand them back. The ranges are
the room's admission evidence — which versions of each origin it holds — and are what lets it
answer a resend as the acknowledgement it is instead of sequencing the write twice. The settled
vector is, per origin, the stamp of its highest admitted version in this generation. A version
below the highest is refused as out of order, and so is one stamped at or below the origin's last
admitted stamp, so nothing new from that origin can arrive at or below its settled stamp.
Superseded siblings and citation watermarks down there are garbage, and the relay collects them
at the write that superseded them, on the registers that write touched; the length of the delta
tail plays no part. After a cut an origin starts from the generation's `preCutMax`, the highest
stamp the room held from it, so a value that came in with the seed goes with the write that
supersedes it even if its origin never writes again. Registers that enter without the evidence
that judged them (a supplied seed, a checkpoint restored without its generation record) set that
starting stamp from everything they carry, watermarks included, and get one full pass; a
checkpoint restored with its record gets one full pass too. The rule removes only what no
future write can observe — tombstones and epoch baselines are never collected — so a room that
collected differently across a restart is indistinguishable to every client; what recovery must
carry exactly is the evidence: registers with their baselines, ranges, settled vector, and the
generation record.

Every room has a **generation**, its `instance` nonce. Every envelope carries the generation it
was written in, and the relay refuses one from any other. A migration mints a new generation:
registers, ranges and settled vector are dropped, every member is re-welcomed under the new
nonce, and a client that learns it drops its own unacknowledged tail loudly and hydrates from the
snapshot. That is the one place evidence is discarded on purpose, and the reason the fence must
ride on the envelope: a nonce announced in welcomes alone cannot stop an envelope already in
flight or a persisted outbox restored after the cut.

**What grows.** Collection bounds what a room keeps per path. What it keeps per origin is not
collected unless you ask for it (below): `ranges`, `settled`, `receipts` and the generation's stamps
hold one entry for every origin that ever wrote in the room, and a cut empties some of them and never
`receipts` or `preCutMax`. Every checkpoint carries all of them. A snapshot welcome carries less: the `receipts`
of the origin it is sent to and of no other, and `preCutMax` for that origin and for the origins
with a trace in what the welcome sends (a value or a watermark in the registers, or a name in the
`extent`). The rest of what it carries per origin is of the current generation and is empty after a
cut. With the 36-character origins the client mints and one write from each, an origin adds about
330 bytes of JSON to a checkpoint and 220 to a snapshot welcome. After a cut it adds about 180 to a
checkpoint. To a welcome it then adds nothing if none of its values is left in the document, and
otherwise about 65 beside the value and its name in the `extent`. So right after a cut the welcome
of a newcomer follows the size of the document, and the checkpoint follows the number of origins
that ever wrote. An origin that only reads adds nothing. A client that keeps its origin over reloads
(an `outbox` in `@mmstack/mesh`) stays one entry for good; the ones that pile up have none, a new
origin for every page load and every agent seat.

`compaction: { origins: { afterCuts: 8 } }` drops those. A client without an outbox says so in its
hello, and at a cut the room forgets such an origin once more than `afterCuts` cuts have passed since
the generation of its last write and no write of it stands in the document any more (what it wrote
can live on inside a later write of somebody else, as an item of a list does). The price: a tab with
no outbox that was offline across more than `afterCuts` cuts loses the writes it had not heard back
about, with whatever it wrote since, and is told (`'expired'` in its `unstored`). Origins with an
outbox are kept for good, so they still add up.

- It is off by default. `afterCuts` is an integer of 1 or more; anything else means off.
- A cut is not a unit of time. A room that is cut every minute passes 8 of them in 8 minutes, so
  choose the number from how often your rooms are cut and how long a tab may be offline. Being
  connected is not enough to be safe at 1: a client whose write crossed two quick cuts can miss the
  first one. Use 1 in tests only.
- It is one-way for a room. The `floor` in the generation record and in every welcome says which
  clients were away for too long, and it stays when you raise the number or turn the option off. A
  relay from before the option does not read it and would let a forgotten write in a second time, so
  do not serve a room that dropped an origin with an older release.
- **Store the generation record whole.** The room remembers what it forgot in `generation.floor`, and
  who has no outbox in `generation.passing`. A host that copies the record field by field must copy
  these two: a room restored without its `floor` takes a write a second time, and what somebody
  deleted is back for everybody. A host that rebuilds a cut's record from its rows takes both from
  the record of the generation before and runs `cutOrigins` over them, the step the relay runs at
  every cut: an origin listed in `passing` that wrote in the generation the cut closed gets that
  generation's index, an origin silent for longer than `afterCuts` is forgotten, and the `floor`
  comes back. Give it the `afterCuts` the relay has.
- A room rebuilt from a checkpoint older than an origin's first write does not know that the origin
  had no outbox, and keeps it. To keep the list exact over such a rebuild, store with each envelope
  whether its origin is listed in `generation.passing` at the commit, and hand that to
  `recordAdmission` as `passing` when you read the envelope back.
- A client that is not `@mmstack/mesh`, such as a script that writes under a new origin each time,
  has to send `passing: true` in its hello, or it is kept for good.

`relay.unload(room)` is the other half of the same contract: it drops a quiescent room from
memory, so a relay serving thousands of them holds only the ones somebody is in. It refuses a
room with members and one whose release queue still owes a client a message, so nobody is
dropped mid-answer. Everything else is the adapter's promise — that what the room held is
already on the substrate, and that the name is hydrated from that substrate before it is served
again. The next `hello` for an unloaded name gets a brand-new room at seq 0, so an adapter
without that gate grows a second sequence space into an old journal, and the two then read as
one history.

The relay drops a room from memory on its own only when the host knows nothing of it: no members,
empty, at schema version 0, nobody ejected, never hydrated, and no row ever handed to the host.
Every other room, including a hydrated one and an empty one that has only refused writes, stays
in memory until you call `unload`, so a host that serves many rooms calls it for each room that has
gone quiet.

A room whose durability promise REJECTED, or whose `onCommit` or `onRow` threw, is stalled: the
failed head stays queued, every later answer queues behind it, and nothing is released again —
including the welcome, so the room answers nobody. A hook that throws stalls the room before its
throw reaches your code, and the throw still does reach it, so `room(name).stalled` is already
true in your `catch`. `room(name).stalled` says so, and `relay.unload(room, { discard: true })` is the
adapter's one way out: it drops a stalled room with no members and discards the queue, which is
safe because nothing behind a failed head was ever acknowledged, so every client still holds
what it sent. A queue that is merely pending is refused even with `discard` — a promise that may
yet resolve is not the adapter's to throw away — and so is a room with members. The adapter
then re-hydrates the name from the substrate, which is where the truth was all along.

### Writes the relay refuses without ejecting anyone

Some envelopes are neither valid nor an offence. The relay answers the submitting connection
with a `drop` message naming the origin, version and reason — never broadcast — and reports the
same through `onDrop(room, env, reason)`. The `drop` also carries the `instance` the envelope was
stamped with, the sender's own value rather than the room's. A `'duplicate'` drop is the write's
acknowledgement, so it is held like the echo, behind everything the room has not released yet, and
so is `'schema'`, since the room's data shape is committed state. `'generation'` and `'order'` go
out at once, whatever is pending. The journaled refusals, `'citation'`, `'epoch-bump'` and
`'seeded'`, are held behind their own row the same way. A client sends each pending
write at most once per connection and generation, and each one is classified one round trip after
it was sent:

| reason         | what happened                                                                                                                                                                                                                                   |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `'duplicate'`  | the room's lineage holds this (origin, version): a resend after a lost echo. This IS the acknowledgement; the write is never sequenced a second time                                                                                            |
| `'generation'` | written in another room generation (the `instance` on the envelope differs). Refused before any other evidence can answer, so an old generation's version numbers mean nothing in the new one                                                   |
| `'schema'`     | a straggler stamped with a data shape older than the room's, arriving after a migration — its sender is outdated, not malicious                                                                                                                 |
| `'order'`      | a version below the origin's admitted maximum that was never admitted. On one FIFO connection with in-order resend that cannot be a loss in transit, so it is a configuration violating that assumption (two tabs on one origin without a lock) |
| `'seeded'`     | a marked seed for a room that is no longer empty: another client created it first. Journaled like `'citation'`, so every resend gets the same answer; its sender is not ejected and takes the document from a snapshot                          |

A refused write is not in the room. The writer drops it locally, hands it to the application
(the values are in the envelope) and hydrates from a snapshot; whether to write it again is the
person's call.

## WebRTC signaling

The relay also routes opaque `signal` messages between peers by origin, which is all a
peer-to-peer topology needs from a server. `@mmstack/mesh`'s `webRtcMesh` uses it to negotiate
data channels; the relay itself carries no media and inspects no payloads.

## Directed frames

`direct` carries an opaque payload from one member to one other member, by origin. The client
sends `{ t: 'direct', room, to, v, data }`; the relay stamps the sender's origin and delivers
`{ t: 'direct', room, from, v, data }` to `to` only. `v` is the frame version
(`MESH_DIRECT_VERSION`); a receiver that does not speak it reads nothing else. The client library
refuses a foreign frame version; payload versions live inside `data`. `data` must be defined, so
an in-process frame and one sent as JSON are judged the same.

The relay routes it the way it routes `signal`: only between members of the room, never
persisted, never held behind a commit, and in order per connection. A frame for an origin that is
not a member, or a malformed one (`validateDirect`), reaches no one and gets no reply. Use
`direct` for application traffic between peers; `signal` stays WebRTC negotiation only.
