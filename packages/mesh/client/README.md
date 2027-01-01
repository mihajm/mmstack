# @mmstack/mesh

> **Experimental.** The API may still change and this package is not yet battle-tested in production. Pin a version and expect some churn.

Local-first sync for `@mmstack/primitives` signal stores. `meshSync(store, ...)` replicates a store
across clients through a relay. Several writers can edit it at once and converge on the same state.
Writes made offline are kept and rebased onto the room when the client reconnects. A synced store
reads exactly like a local one: synchronous, no new nullability, no callbacks in your components.
You never emit a change by hand: once per tick the client diffs the committed store and derives
the ops from that diff, so app code only ever writes to the store. Connection state surfaces
through a status signal and the transition scope, never as an exception from a read.

```bash
npm install @mmstack/mesh @mmstack/mesh-protocol
```

The relay is [`@mmstack/mesh-protocol`](https://www.npmjs.com/package/@mmstack/mesh-protocol),
which has no dependencies and runs on Node, Bun, or a Durable Object. You bring your own socket
and your own auth.

For a meshed store, the `outbox` takes the place of `persist`. It saves each of your writes before
it is sent, in a journal where storage decides between tabs, while `persist` stays the tool for a store that is
only ever local. See [Offline and durable outbox](#offline-and-durable-outbox),
[Assemble a base before connecting](#assemble-a-base-before-connecting) and
[Multiple tabs](#multiple-tabs).

## meshSync

```ts
import { store } from '@mmstack/primitives';
import { meshSync, webSocketTransport } from '@mmstack/mesh';

const board = store<Board>(initialBoard());

const mesh = meshSync(board, {
  room: 'board-42',
  writer: currentUserId, // an opaque principal id, never a display name
  transport: webSocketTransport('wss://sync.example.com'),
});
```

Write to `board` like any store. Local changes emit to the relay, remote changes fold in, and
both sides converge. `mesh.status()` is
`'connecting' | 'waiting' | 'live' | 'reconnecting' | 'ejected' | 'closed'`, and `mesh.peers()` is
the current presence roster. `'waiting'` means another tab owns this key's saved outbox and this
one is queued behind it; `'closed'` means the sync was closed or destroyed. When you provide
`register: 'track'`, the store also participates in transition scopes, so a reconnect shows up as `pending` to a
`<mm-suspense>` boundary without any wiring.

Reconnection is automatic, with exponential backoff. On reconnect the client resumes from a
delta when possible, and re-applies any writes made while offline on top of whatever the room
moved to in the meantime. Each hello names the room generation the client holds, and only a hello
that names the current one is answered with a delta, so a sequence number from another generation
never corrupts state.

`mesh.origin()` is `null` until the outbox has loaded, then reflects this client's origin. With an
`outbox` it is the saved outbox's origin, the same on every boot that reads it; without one, each
boot has an origin of its own. The origin remains available after close. `mesh.members()` lists other relay
origins, including peers that have never published presence. It is empty before welcome and
while disconnected, and updates on welcomes, joins, and departures.

Peer links can share the session's connection directly, without wrapping its transport:

```ts
const origin = mesh.origin();
if (origin !== null && mesh.status() === 'live') {
  const links = peerLinks({
    room: 'board-42',
    origin,
    signaling: mesh.signaling,
  });
}
```

Create links in an injection context (or pass their `injector` option). In a reactive consumer,
create them once per origin and close the previous links if that origin changes. The signaling
port follows socket reconnects without sending a second hello. It buffers up to 256 early
signaling frames for its first listener, clears stale frames on welcome or disconnect, and
retires peer links only when the session ends: a socket drop leaves them up, and the next welcome
says who is still there. Closing the links leaves the mesh session open.

## Conflict resolution

By default the latest write to a path wins, decided by a hybrid logical clock so every peer
agrees. Because resolution is per path, two people editing different fields of the same record
merge cleanly. When you need something other than last-writer-wins, attach a policy per path:

```ts
import { keyedArray, preserve } from '@mmstack/primitives';

meshSync(board, {
  room: 'board-42',
  writer: currentUserId,
  transport,
  policies: [
    // reconcile a list by item identity, so concurrent edits to different todos both survive
    { path: 'todos', merge: keyedArray((t) => t.id) },
    // keep both sides of a clashing edit as data instead of dropping one
    { path: 'title', merge: preserve },
  ],
});
```

`preserve` turns a clash into a `Conflicted` value holding every side that clashed, not just two,
so nothing is silently lost and a resolution is just a later write. A side that deleted the value
shows as a `Deleted` marker (test it with `isDeleted`), never as `undefined`, so a `Conflicted`
value survives JSON and structured clone whenever its values do. See `@mmstack/primitives` for
the full set of merge policies; they are the same ones the store uses for forks and tabs.

The default is last-writer-wins on a leaf, which drops one side of a true clash on the same field.
For a field where losing a write matters, set `preserve` on its path and resolve the `Conflicted`
value in the UI.

A new container is a different case: by default an added record ships as one whole `set`, so two
clients that create the same missing container at once (say the first two suppressions under a
missing `lint`) race, and only one survives. Pass `emit: { added }` to choose per path. Use
`'leaves'` for a collection (an empty anchor plus its entries, so concurrent first writers merge)
and `'whole'` for an entry that must arrive as one atomic `set`:

```ts
const leafy = new Set(['lint', 'lint.rules', 'lint.suppress']);
meshSync(doc, {
  room,
  writer,
  transport,
  emit: { added: (path) => (leafy.has(path.join('.')) ? 'leaves' : 'whole') },
});
```

A write made inside a transaction (`createTransaction`, `startTransaction`) is sent as it is made, and
an abort sends the undo. To send it when the transaction ends well, and nothing after an abort, pass
`hold: transactionHold()` (from `@mmstack/primitives`) to `meshSync`, `agentSeat` or `webRtcMesh`.
`acked` reads `false` and `whenAcked()` waits while something is kept back; see
[Knowing a write landed](#knowing-a-write-landed). What a transaction wrote before `meshSync` or the
seat had started is not kept back: it goes out as a plain edit, and an abort sends the undo.

## Interop with other CRDTs

A merge policy is a plain function, so one path can hold another CRDT and merge through that
library. This is the path for rich text or a list where order matters, which this package does not
model itself. Store the encoded document state at the path, and let the policy merge two states:

```ts
import * as Y from 'yjs';
import type { MergeFn } from '@mmstack/primitives';

// the value at `doc` is a base64-encoded Y.Doc state. Use your own base64 helpers,
// since a JSON transport cannot carry a raw Uint8Array.
const yjsDoc: MergeFn = (_ancestor, mine, theirs) => {
  const merged = new Y.Doc();
  Y.applyUpdate(merged, fromBase64(mine as string));
  Y.applyUpdate(merged, fromBase64(theirs as string));
  return toBase64(Y.encodeStateAsUpdate(merged));
};

meshSync(store, {
  room,
  writer,
  transport,
  policies: [{ path: 'doc', merge: yjsDoc }],
});
```

A concurrent edit runs the merge, so two people typing at once combine into one document with no
lost characters. A sequential edit already contains the earlier one, so it is taken whole.

The state travels as one value, so the wire cost grows with the document. For a large document, keep
the `Y.Doc` as an opaque leaf your store does not diff, and sync it with the library's own
incremental updates over the same transport. This package syncs the rest of the app state, the
library syncs the document, and the two stay independent.

## Offline and durable outbox

Writes made while disconnected are held locally and sent on reconnect. That queue lives in memory
by default, so a full reload loses any write the room never acknowledged. Pass `outbox` to persist
it:

```ts
import { del, get, update } from 'idb-keyval';
import { journalStore } from '@mmstack/primitives';

meshSync(board, {
  room: 'board-42',
  writer: currentUserId,
  transport,
  outbox: { key: 'board-42', store: journalStore({ get, update, del }) },
});
```

`store` is a `JournalStore` from `@mmstack/primitives`. Build one over idb-keyval's own functions
with `journalStore({ get, update, del })`, or see `JournalStore` there for a store of your own. The
outbox is a journal: every write is saved before it is sent, and every answer the room gives about it is saved
before it shows, at once, with no timer. A crash at any moment loses nothing that was sent. On boot
the client restores the writes that are still pending and resends them, unchanged, after the next
welcome. Those offline edits then rebase onto whatever the room moved to while the tab was gone.

If a tab ends while a save is still on its way, that save can land after the next tab has read
the outbox. The new tab's next save is then refused, and its handle ends `ejected` with the reason
`'moved'` (`health()` reads `storage` with the reason `'moved'`). IndexedDB runs a later read after
an earlier write that has already started, so over idb-keyval this is not expected.

The saved outbox also keeps this client's origin, so every boot that reads it continues as the same
client: one origin per saved outbox, stable across reloads. Pass `originPrefix` to make every origin
this client mints start with a string of yours. A host that gives each writer its own prefix can
then check at the hello whose an origin is, with nothing stored: its relay's `canJoin` compares the
start of the origin with the writer it authenticated. `agentSeat` takes the same option. An outbox
that already holds an origin keeps it, so set the prefix before the first boot, or clear the outbox. Two keys are written, `<key>:log` and
`<key>:snap`, and nothing is deleted from them. An outbox saved by an earlier version of this
library under `key` itself is not read: it is deleted unread at each boot, when the store can
delete, and the writes it held are not sent.

Storage decides between tabs. When another tab has written the outbox in a handle's place, that
handle ends `ejected` with the reason `'moved'`. A write it had not saved by then is not saved, and
no other tab can send it: `acked()` reads `false` and `whenAcked()` rejects, and what to do with it
is yours. A Web Lock on the key keeps live tabs from taking each other's place; it is not what keeps
the outbox whole. `crossTab` sets what a tab that did not get the lock does:

- `'queue'` (default): the tab waits, with `status()` reading `'waiting'`, until the tab that holds
  the lock closes, then takes over. Store writes made while it waits are sent, as their net change,
  when it takes over.
- `'ephemeral'`: the tab is live at once, as a client of its own. It never reads or writes the saved
  outbox, so its writes live in memory only and are lost if it ends before the room acknowledges
  them. It stays ephemeral for its life, also after the other tab leaves. When the lock is free, it
  takes the lock and behaves like `'queue'`.
- `'off'` skips the lock. Every tab that opens the key continues the same saved client, and when two
  tabs write it, one of them ends `ejected` with the reason `'moved'`. Keeping to one tab per key is
  yours: for example a distinct key per tab, or leader election over `tabSync`. Without the lock, a
  tab that has only read the outbox does not keep another tab's `clearOutbox()` from wiping what it
  is about to send. In development mode it warns once.

When the Web Locks API is unavailable, `'queue'` and `'ephemeral'` log a development warning and run
without the lock, as `'off'` does: when two tabs use the key, one of them ends `ejected` with the
reason `'moved'`.

Within one page, a handle made in the turn another handle of the page over the same key was closed takes over from it (unless another tab asked for the lock first).
A handle made while another handle of the page over the key is still open is treated as a second
tab would be: `'queue'` waits for it, and `'ephemeral'` runs over memory for its life, so close the
old handle first. A `'queue'` handle closed while it waits keeps its place in the browser's lock
queue until its turn; then the lock is taken and given back at once. Until then a new handle of the
page is treated as it would be while the other tab holds the lock. Two copies of this library in one
page behave as two tabs.

The outbox persists your unacknowledged writes, not a full snapshot. For a meshed store, use it in
place of wrapping the store in `persist`. The two race on boot, and the outbox is the one that
rebases offline edits onto the room. `persist` stays the tool for a store that is only ever local. A
cold offline boot shows the store's initial value plus your restored writes until a welcome arrives.
If you also need to read the last room state while fully offline, assemble it as a base first, below.

The outbox also records the room **generation** each write was made in (the room's lineage, the
relay's `instance` nonce and the generation's index), this device's emission epoch floors and its
clock high-water. A relay cuts a generation on a migration, a rollback or a compaction. A
compaction cut carries the pending writes of the same lineage into the new generation, each checked
against what the cut kept (a write that cites something the cut folded away is listed in
`conflicts`). A migration or a rollback discards them, and so does a room that was
created anew: such a write is not resent, and it is listed in `unstored` with the reason
`'generation'`. A tail written before any welcome ever named a generation adopts the first one it
meets.

When you upgrade: a relay that comes back with a room that is not empty under a new lineage (a
checkpoint from before this version, or a host that lost its generation record) holds no receipt
for a write it had admitted before. Such a write is listed in `unstored` with the reason
`'generation'`, and `whenAcked()` rejects with `refused: generation`, although its effect may be
in the room.

The saved outbox holds what you see in `conflicts` and `unstored` too, so both stay listed across
reboots until you answer them. To drop everything, call `clearOutbox()`: it discards every write not
yet in the room, every conflict and every `unstored` entry, and ends the session. From the call
nothing more is sent or saved, `acked()` reads `false` and `whenAcked()` rejects with `'cleared'`;
the handle keeps the outbox lock and its status until storage answers. Once storage holds the wipe,
the session ends `closed` with the reason `'cleared'`, `onEject` is called with `'cleared'`, and the
promise resolves. When the handle holds the saved outbox, the next boot then starts a new outbox as
a new client. It rejects with `'moved'`
when another tab wrote the outbox first, with `'storage'` when the outcome is not known, and with the
reason of any ending that comes first (`'closed'` for `close()`). A crash before it resolves leaves
the outbox as it was, and the next boot continues it and sends what is pending. Called before the
boot has finished, it clears once the boot is done, or rejects with the boot's reason.

A room keeps an entry for every origin that ever wrote in it, unless its relay is told to drop the old
ones. A client without an `outbox` is a new origin at every page load, and so is an `'ephemeral'` tab
beside the one that holds the outbox; each adds an entry with its first write, and none if it only
reads. In a room that lives long, give the client an `outbox`: it stays one origin over every reload.
For the clients that have none, the relay's `compaction.origins` option drops those that were away for
long; a write such a client was still waiting on comes back as `'expired'` in `unstored()`. What an
entry costs and how to choose the number is in the README of `@mmstack/mesh-protocol`.

A handle runs over memory when it was given no `outbox`, when it is an `'ephemeral'` tab beside
another tab that holds the outbox, or when the saved outbox could not be read. Called while such a
handle is live, `clearOutbox()` discards this handle's own writes, resolves, and ends the handle
`closed` with `'cleared'`, calling `onEject('cleared')`. A saved outbox the handle never held is
left exactly as it is, and the next boot that can read it sends what it holds. An outbox that
could not be read is not removed by `clearOutbox()`: remove it from your own store, under the key
you gave, when you want it gone.

Called once the session has ended by itself (ejected, outdated, a storage ending), `clearOutbox()`
takes the outbox lock if it is free (else it rejects with `'busy'`), reads the outbox again and
wipes it only when no other tab has written it since this handle ended (else it rejects with
`'moved'`). It rejects with `'unreadable'` when the outbox cannot be read again, and with
`'storage'` when the store does not say whether the wipe was stored. It holds the lock until
storage answers, and `close()` meanwhile rejects it with
`'closed'`. After `close()`, and on a handle that never held the saved outbox, it rejects with
`'closed'`. A second call while one runs joins it.

## Assemble a base before connecting

Pass `whenReady` to hold the connection until a local base is in place. `meshSync` awaits it before
it connects and before it restores the outbox, so a store filled from another source is ready when
the room welcome arrives and rebases your pending writes on top. The status reads `connecting` while
it waits, so a boundary shows the store as pending.

```ts
meshSync(graph, {
  room: 'graph-7',
  writer: currentUserId,
  transport,
  outbox: { key: 'graph-7', store: journalStore({ get, update, del }) },
  whenReady: () => baseReady, // a promise that resolves once the base is filled
});
```

This is the boot order for a worker-owned, meshed, persisted graph. The worker hydrates the base, the
outbox restores this device's offline writes, then the room welcome supersedes the base and rebases
those writes on top. Each source runs in turn instead of racing, so the result does not depend on
which one happened to finish first. A rejected `whenReady` is treated as ready, so a base that fails
to load never holds the connection open.

## Multiple tabs

Run `tabSync` and `meshSync` on the same store to share it across a user's tabs while one connection
carries it to the room. The outbox lock elects the leader, so only one tab holds the relay
connection and the others share state over `tabSync`. A write in any tab reaches the room through the
leader, and a room write reaches every tab through `tabSync`. When the leader tab closes, another
tab acquires the lock and takes over as the same client, under the saved outbox's origin, restoring
and resending the pending writes.

```ts
import { del, get, update } from 'idb-keyval';
import { journalStore, store, tabSync } from '@mmstack/primitives';
import { meshSync, webSocketTransport } from '@mmstack/mesh';

const board = store<Board>(initialBoard());
tabSync(board, { id: 'board-42' }); // share across this user's tabs
meshSync(board, {
  room: 'board-42',
  writer: currentUserId,
  transport: webSocketTransport('wss://sync.example.com'),
  // crossTab:'queue' elects one leader
  outbox: { key: 'board-42', store: journalStore({ get, update, del }) },
});
```

Each layer is a separate reader on the store's op stream, so they compose without knowing about each
other. A follower tab's `meshSync` stays idle until it holds the lock, so it never opens a second
connection. `tabSync` also takes a `bus` if you want to route over a channel other than the default
`BroadcastChannel`.

## Presence

```ts
mesh.setPresence({ cursor: [x, y], section: 'pricing' });

// in a component
const others = mesh.peers(); // [{ writer, origin, data }, ...]
```

Presence is an ephemeral side channel. It is never persisted, never conflicts, and drops
automatically when a peer leaves. The payload is yours to shape: cursors, selection, "who is
here", or an agent's current activity.

## Directed frames

```ts
mesh.send(origin, { ask: 'list' }); // to one member, by origin
const stop = mesh.direct(({ from, data }) => reply(from, data));
```

`send` and `direct` carry ephemeral payloads to one member only: the relay routes each frame to
`to` and never persists it. A frame for an origin that is not in the room is lost, and so is one
that arrives with no listener. A frame that arrives before the welcome is held and handed over
right after it, unless its sender leaves first; at most 256 are held. The library refuses a foreign
frame version (`v` other than `MESH_DIRECT_VERSION`) before any listener sees it; payload versions
live inside `data`, and `data` must be defined. An agent seat has the same pair. Peer links never
see these frames; `signaling` stays WebRTC negotiation only.

## Trust

Pass a `policy` and (when your policy reads claims) a `ctx`, and the client validates each write
before it hits the wire, matching the relay's own check. An honest client never emits an op the
relay would reject, so the tripwire only ever fires on a broken or hostile peer. When it does
fire, the client ejects itself with the same reason the relay would have used: the local check
saves the room a round trip, but it is an optimization, not the enforcement. The relay validates
every envelope on arrival no matter what the client claims to have checked.

A rule answers and does nothing else; one that writes the document and flushes before it answers has
the write it was asked about refused. A rule that throws has not answered. Here the write is recorded
and sent for the relay to judge, and the error reaches whoever made the write. At the relay the write
is not let in and this client is ejected; the writer is not banned, so their other tabs stay, and
after a reload a write saved in the outbox is sent and judged again.

```ts
meshSync(store, {
  room,
  writer,
  transport,
  policy: myOpPolicy,
  ctx: { kind: 'human', claims: { role: 'editor' } },
});
```

## Agents

An agent acts under the same protocol as a person: the same envelopes, attribution, ACLs, and undo.
`agentSeat` gives it a seat anywhere JavaScript runs, with no Angular and no browser APIs: a Node
service, a worker, an edge runtime. A seat is one identity holding its own live replica; for
several agents in one room (one drafting, one reviewing), open several seats and scope each with
the relay policy. Roles are a policy question, not an API one.

### A seat at the table

```ts
import { agentSeat, describeOp, webSocketTransport } from '@mmstack/mesh';

const seat = agentSeat(initialBoard(), {
  room: 'board-42',
  writer: agentId, // an opaque principal id, like any peer's
  transport: webSocketTransport('wss://sync.example.com'),
  ctx: { kind: 'agent' },
});

seat.snapshot(); // the current document, plain data
seat.changes((e) => {
  if (e.kind === 'change') {
    activity.push(...e.ops.map((op) => describeOp(op, e.writer)));
  }
});
seat.setAtPath('tasks.t1.done', true); // a direct write, attributed like any peer's
seat.setPresence({ name: 'Scribe', kind: 'agent' });
```

`seat.doc` is the same signal store `meshSync` replicates in the browser, so computeds and reactive
reads work as usual. `setAtPath` takes the dot paths a tool-calling model naturally produces.
Reconnection, delta resume, and offline rebase behave exactly as in `meshSync`; the two are shells
over one session implementation.

Every seat is a new origin, and a room keeps an entry for each origin that ever wrote in it (see
[Offline and durable outbox](#offline-and-durable-outbox)). Keep one seat open for the work of an
agent in a room, rather than one for each write.

The seat starts a moment after `agentSeat` returns. It keeps its writes in a journal held in
memory (a seat has no `outbox`) and opens that journal before it connects. Writes made before the
start are held and sent once it starts; until then `acked()` reads `false` and `whenAcked()` waits.
Like `meshSync`, a seat lists the writes that will never land in `unstored`, and has a
`clearOutbox()`. Its `onEject` is called once when the seat ends by itself, with the reason, and
when a `clearOutbox()` ends it, with `'cleared'`; never for `close()`. Inside it the seat reads as
ended: `status()` reads `'ejected'`, or `'closed'` after a clear. The reason `'boot'` means the seat
could not start: code the start asked (`emit.added`, the write policy)
raised, and the raise was reported.

### Review a branch

An agent's write is a sample that can be wrong, so the safe default keeps it behind a person's
approval. `seat.fork()` (and `mesh.fork()` in the browser) gives the agent an isolated branch of
the synced store. Its writes stay on the fork, so nothing reaches the room until someone approves.
`ops()` is the staged change as data, ready to render for review. `commit()` emits it to the room
and `discard()` drops it. Both re-observe the room, so a later commit from the same fork cites the
room as it is then. A commit that throws before it was stamped keeps the staged change.

```ts
const proposal = seat.fork(); // the agent's isolated branch, off the room
setAtPath(proposal.store, 'plan.endDate', '2026-10-11'); // it writes here

const staged = proposal.ops(); // StoreOp[] for the reviewer to see
proposal.commit(); // approve: emits as concurrent writes to the room
// proposal.rebase();          // re-observe the room, then commit on top
// proposal.discard();         // reject: drops the staged writes
```

The commit cites what the fork observed when it forked, so an edit that lands on the room while a
person reviews stays a concurrent value the merge policy decides, never silently overwritten by the
approval. Call `rebase()` to re-observe the room first when the proposal should apply on top of the
latest. The reviewer reads and writes normal store values, and the agent never touches the room
directly. This is the fit when a write should be seen before it lands.

### Feed the model diffs, not the world

Room state and the model loop meet at two calls. `stableSnapshot()` returns the document stamped
with the relay sequence number it is provably the fold of, or `null` before the first welcome,
while one of the seat's own writes is still in flight, or after the room refuses one of its writes, until the fresh snapshot
that follows has landed. It is `null` as well while `isSettled(seat.doc)` reads `false`. It returns a value again once that window closes. It stays `null` for
good only after the session ends with writes still unacknowledged, after the local policy check
rejects one of the seat's writes, or after `close()`. A non-null result is byte-stable for its
seq: rebuilding the room at
that seq yields exactly this document, which is what makes it safe to put in a provider prompt
cache. `changes` then delivers everything after that seq in order, so a prompt becomes a cached
prefix plus an append-only suffix, and each turn sends only what happened since.

```ts
let base = seat.stableSnapshot(); // { seq, doc } | null
const sinceBase: string[] = [];

seat.changes((e) => {
  if (e.kind === 'change') {
    sinceBase.push(...e.ops.map((op) => describeOp(op, e.writer)));
  } else {
    // 'resync': the seat rejoined past the relay's retention, the suffix no longer
    // extends the stream. Rebuild: take a fresh base, drop the accumulated lines.
    base = null;
    sinceBase.length = 0;
  }
});

// per model turn: refresh the base on your own cadence (message velocity, context size)
if (!base || sinceBase.length > 200) {
  const next = seat.stableSnapshot();
  if (next) {
    base = next; // new cached prefix
    sinceBase.length = 0;
  }
}
```

The seat carries no model code and no provider dependency. Its reads and writes are plain
JSON-shaped functions, so they wrap directly into any tool-calling loop, for example the
[`ai`](https://www.npmjs.com/package/ai) SDK:

```ts
import { setAtPath } from '@mmstack/mesh';
import { tool } from 'ai';
import { z } from 'zod';

const propose = tool({
  description: 'Stage edits for human review.',
  inputSchema: z.object({
    rationale: z.string(),
    changes: z.array(z.object({ path: z.string(), value: z.unknown() })),
  }),
  execute: async ({ rationale, changes }) => {
    const fork = seat.fork();
    for (const c of changes) setAtPath(fork.store, c.path, c.value);
    openProposals.set(stageForReview(fork, rationale), fork);
    return 'staged for review';
  },
});
// approval, wherever it happens in your UI: fork.commit() or fork.discard()
```

### Write as a peer

A trusted, in-scope agent can also write to the room directly, scoped by the relay ACL. Give it a
narrower `ctx` and a `policy`, and the relay ejects any write outside its scope (see
[Trust](#trust)). The options are the same on `agentSeat` and `meshSync`.

```ts
agentSeat(initialBoard(), {
  room: 'board-42',
  writer: agentId,
  transport,
  ctx: { kind: 'agent', claims: { scope: 'pricing' } },
  policy: pricingScopeOnly,
  onEject: (reason) => {
    if (reason !== 'cleared') log.warn('agent ejected', reason);
  },
});
```

A live agent inherits the same conflict rules as everyone else, so a fast agent can win a
last-writer-wins race on a shared field. Reach for the branch when a write should be reviewed, or
when the field carries real weight.

## Health

`meshSync` returns a `health` signal alongside `status`. It composes the connection state and any
reject reason into one value you can render:

```ts
const mesh = meshSync(store, { room, writer, transport });
// mesh.health() -> { status, reason?, lastSyncedAt?, storing }
```

`status` is one of `live`, `waiting`, `offline`, `outdated`, `ejected`, `degraded`, or `storage`. `waiting` is
a tab queued behind the one that owns the saved outbox, as in `status()`. The useful distinction
is `outdated` versus `ejected`. A versioned reject (the client's `proto`, `policyVersion`, or
`schemaVersion` is behind the room) reports `outdated` with the reason, so you can show an update or
reload prompt instead of a dead connection. A policy tripwire reports `ejected`. `degraded` is the
slot for local problems such as a full storage quota or a dead worker; those are your own signals to
fold in, since `meshSync` only owns the connection side.

`storage` is the one local problem `meshSync` reports itself: the outbox can no longer save this
handle's writes. The session has ended and nothing more is sent; `status()` reads `'ejected'` and
`onEject` is called with the reason. The reason says why: `'moved'` (another tab wrote the outbox
in this handle's place), `'exhausted'` (the outbox ran out of sequence numbers) or `'storage'`
(a save failed, or the outcome of a write is not known: it is reported neither as saved nor as
lost). A first read of the outbox that fails does not end the handle: see `outboxUnreadable`.

`ejected` with the reason `'boot'` means the handle could not start: code the boot asked (the
document, `emit.added`, the write policy) raised, and the raise was
reported, or the saved writes could not be continued. `onEject` is called with `'boot'`, `acked()`
reads `false` and `whenAcked()` rejects with `'boot'`. When the saved writes could not be continued,
the next boot over the same outbox ends the same way. `clearOutbox()` is the way on, and it drops the
saved writes that were pending. This handle cannot list them: `conflicts` and `unstored` read empty.

Three optional fields report what was set aside:

- `droppedOfflineWrites`: saved writes this build cannot send (another writer, protocol or policy
  version, malformed, or refused by the room policy). They are never sent; each is listed in
  `unstored` with the reason `'incompatible'`.
- `outboxUnreadable`: the saved outbox could not be read, because it is in a format this build
  cannot read or because the store failed the read. It is left as it is, and this boot's writes
  are kept in memory only, under an origin of their own, until the handle closes. The handle runs
  live over memory, and `health` does not turn `storage` for this.
- `droppedInvalidEnvelopes`: received envelopes dropped as malformed.

`storing` counts the groups of this handle's writes that are in storage's hands and not yet saved.
Nothing times out: a store call that never answers keeps the handle live and holding the outbox
lock, with `storing` above zero, until the handle closes. If you want a limit, set a timer of your
own and close the handle when it fires.

## Knowing a write landed

`health` and `status` describe the connection. They do not answer "is what I wrote in the room",
and a live socket with an unacknowledged tail answers no. Two members do:

```ts
mesh.acked(); // signal: nothing written is pending, unsaved, or held as a conflict
await mesh.whenAcked(); // resolves once nothing written is outstanding, a write made this turn included
```

`acked` counts a store write from the moment it is made: read in the same turn as the write, it
already reads `false`. `whenAcked()` counts that write too.

`whenAcked()` resolves immediately when nothing is outstanding and rejects with the terminal reason
if the session is ejected or closed while writes remain — those never reached the room, so every
later call rejects the same way and `acked()` stays `false`. Await it before publishing anything
that has to contain every edit; against a relay whose adapter confirms durability before echoing,
acknowledged also means stored. `agentSeat` exposes the same pair as plain functions, and its
`acked()` counts a write made in the same turn as the call.

Before the outbox has loaded, `acked()` reads `false` and `whenAcked()` waits for the load, since
what is pending is not known yet. `whenAcked()` also rejects with `'storage'`, `'moved'` or
`'exhausted'` once the outbox can no longer save, with `'boot'` once the handle could not start, with
`'cleared'` after `clearOutbox()`, and with `'schema'` when this client's data shape is older than
the room's. After a storage failure or `clearOutbox()`, `acked()` reads `false`.

Both also wait while the store shows a change that is not sent. A call of the engine that throws
takes back what it wrote; when it cannot (a comparator calls the two documents equal, or the
document cannot be read), the change stays on screen until a later call takes it back. Until then
`acked()` reads `false` and `whenAcked()` waits. A handle has no signal of its own for this: ask the
store, `isSettled(store)` from `@mmstack/primitives`, or `isSettled(seat.doc)` for a seat. A session
that ends meanwhile counts it as outstanding.

With `hold: transactionHold()` both wait for what a transaction keeps back, too. `acked()` reads
`false` from the write on, until the transaction has ended well and the room has what it sent, or
until it aborts. `whenAcked()` and `closeWhenAcked()` wait for the same, for as long as the
transaction stays open, so code inside it must not await them before its end. A session that ends
meanwhile counts the write as outstanding. To tell "still a draft" from "on its way", ask the store:
`isHolding(store)` from `@mmstack/primitives`.

The same holds for writes made at the edges of a session. A write made after an eject is never
sent, so it turns `acked()` to `false` and `whenAcked()` rejects with the terminal reason. A write
the local policy check rejects never reaches the room either, and reads the same way. A write
made before the first welcome is not acknowledged until the relay sequences it or it is reported
lost. A write made while the boot waits for the outbox lock or reads the saved outbox is held and
sent when the tab boots, as its net change (an edit undone during the wait is not sent and leaves
`acked()` true), with each `sync.override` made in the wait sent in order as its own authority
write; closing before the boot drops it, and `whenAcked()` rejects with `closed`. Writes made
inside `whenReady` are the local base and do not count. After `close()` the handle is frozen: the
sync engine is destroyed, and a later write to the store is not synced. `acked()` and
`whenAcked()` keep the answer they had at the close, and a later write does not change it. The
same holds for a seat.

`close()` lets the outbox lock go at once. A write made in the turn of the close is handed to
storage first, but only when nothing of the handle is in storage's hands: no earlier write still
being saved, and not the record the handle saves as it goes live. A write queued behind anything
still out is not saved. Either way nobody is told it is stored: `acked()` reads `false` and
`whenAcked()` rejects with `'closed'`. To know that every write is saved, wait for `whenAcked()`,
or for `acked()` to read `true`, before you close. A save in storage's hands at the close may still
land later, and the outbox stays whole either way: when it lands after the next tab has read the
outbox, that tab's next save is refused and it ends `ejected` with the reason `'moved'`.

A close can throw, and has closed all the same: every step of it runs, then the first error of your
own code that it asked on the way (`emit.added`, a merge function) reaches the caller of `close()`.
When a write could not be taken up for it, `acked()` reads `false` and `whenAcked()` rejects, for
good. Destroying the injector reports the error instead of throwing it. Do not call `close()` from
`emit.added` or a merge function: the sync engine refuses to be destroyed there, so the call throws
and the engine goes on over the store. Call `close()` again once that code has returned.

`closeWhenAcked()` does that wait for you: it closes once `whenAcked()`, called at that moment,
settles, and its promise settles the same way after the close, or rejects with the error the close
threw. A seat needs it for a last write: a seat keeps nothing on storage, so a write followed by
`close()` in the same turn is never sent. Nothing times out. Against a relay that does not answer,
or while offline, call `close()` when you have waited long enough. Destroying the injector still
closes at once.

The relay answers every write it neither echoes nor ejects, so the tail is always classified one
round trip after a welcome. A resend of a write the room already holds comes back as `duplicate`,
which is the acknowledgement. A `generation` drop is not a refusal: the write was stamped with a
generation the relay has closed, it stays pending, and it is judged again in the generation the
client lands in. A refusal (`schema`, an older data shape; `order`, a version this origin never had
admitted, which only a second tab on one origin can produce; `compacting`, refused by a host while
this client was declared ready for a cut) means the write as sent is not in the room and never will
be. Once that answer is saved, the client lists the write in `unstored`, rehydrates from a fresh
snapshot so the store shows the room, and rejects the `whenAcked()` calls pending then with
`refused: <reason>`. Its effect stays in the store until that snapshot lands, so if the room turns
out empty first, the seed that creates it can carry that effect into the room after all (a write
refused `compacting` then leaves `unstored` once the seed is admitted). "Every write was classified"
and "every write was stored" are different questions; `whenAcked()` answers the second for the
writes still in the tail. A refused write leaves the tail, so a later call no longer waits for it:
watch `unstored` for those.

```ts
for (const w of mesh.unstored()) {
  if (w.reason === 'expired') askToCheck(w.env); // the document may show it already
  else offerToWriteAgain(w.env, w.reason); // the envelope holds the values that were written
  w.dismiss(); // removes the entry; it stays listed across reboots until this is saved
}
```

Each entry of `unstored` holds the envelope as it was written, its `reason` (`'generation'`,
`'schema'`, `'order'`, `'compacting'`, `'incompatible'` for a saved write this build cannot send, or
`'expired'`) and `dismiss()`. `'expired'` is the one that does not say the room lacks the write: this
client has no outbox and was away for more cuts than the relay keeps such a client for (its
`compaction.origins` option), so the room may or may not have it. It expires with everything else that
was waiting, since a later write can depend on it. Look at the document before you offer it again:
an item it added to a list may be there. `whenAcked()` rejects with `refused: expired` for it.
The list is in the order the writes were made, and it is empty before the outbox has loaded.

A write the relay turns into a conflict (`citation` or `epoch-bump`, listed in `conflicts`) is
outstanding until you discard it or write it again. While one is held, `acked()` is `false` and
`whenAcked()` rejects at once with `conflict: <cause>`; `reauthor()` hands that over to the new
write, which is acknowledged like any other. `discard()` answers the conflict; it does not edit the
store. If the room then turns out empty, the seed that creates it is the store as it stands, and it
may hold that write's effect.

## Schema versions

The data shape a room holds is a third version axis next to `proto` and `policyVersion`. Additive
changes need no version at all: new fields fold in, and a client ignores fields it does not render.
For a breaking change, pass `schemaVersion` and migrate through the log.

```ts
meshSync(store, { room, writer, transport, schemaVersion: 2 });
```

A migration is an envelope: a privileged writer (run from your deploy) emits a root set carrying the
new `schemaVersion`. The relay bumps the room's schema and its instance nonce, so every watermark dies and
clients re-hydrate into the new shape. A client older than the room is rejected with reason
`schema`, and a client already connected when the migration lands stops applying and reports
`outdated`. Because the migration rides the log, a compacted snapshot and `relay.hydrate` are
post-migration by construction, and journal replay stays correct forever.

## Transports

- `webSocketTransport(url)` for a relay over WebSocket.
- `directTransport(relay, ctx)` connects straight to an in-process `createRelay`, with no
  network. It is the backbone of the tests, and useful for a single-process demo or an
  SSR-side room. Messages cross as JSON both ways, so a direct peer holds exactly what a socket
  peer would. `directTransport(relay, ctx, { byReference: true })` hands the relay's messages
  over by reference instead: a snapshot welcome then costs the peer no copy of the room, at the
  price that the peer must never mutate what it receives, since it holds the relay's own
  objects. The peer's own messages still cross as JSON.

A transport is a small interface (`send`, `onMessage`, `onClose`, `close`), so wiring a custom
one is a few lines. `onClose` reports the close `code` and `reason` (a 1009 means the relay
closed because a frame was too big), and `meshSync`'s `onDisconnect` option surfaces them
when a reconnect is scheduled.

The client also closes a connection itself, with code 1000 and one of three reasons: `'timeout'` (a
hello went unanswered), `'displaced'` (a later connection of this client took its place) or
`'counter'` (the connection used up its request ids). The `handshake` option sets how long a hello
may wait: `timeoutMs` (default 15 000), doubled for every hello in a row that went unanswered, up
to `maxTimeoutMs` (default 120 000). An answered hello starts the count again, and an unanswered
one counts as a failed attempt for the reconnect backoff. A relay that never answers a hello within
`maxTimeoutMs` leaves the client resetting the connection at that pace for as long as it lasts:
nothing is lost, and nothing gets through. `agentSeat` takes the same option.

A transport that throws is reported and loses the connection, with code 1006 and a reason (through
`onDisconnect`): `'transport'` for the factory, `onMessage` or `onClose`, `'send'` for `send`. What
its `close` throws is reported and changes nothing. The reason `'raised'`, with the same code, means
that code of yours (a merge function, `emit.added`, a watcher of the document) threw as something of
the room came in, and the client could not take it in: it connects again and asks for the whole room.
Where the document has it all the same, the error is reported and the connection stays. An edit whose
`emit.added` throws every time keeps the client out of the room until it stops: each try is reported,
the tries are spaced by the reconnect backoff, and the client heals by itself after that.

A callback of yours that throws (`onEject`, `onDisconnect`, a `direct` or signaling listener) is
reported through `reportError`, else `console.error`, and changes nothing else.

```ts
meshSync(store, {
  room,
  writer,
  transport,
  handshake: { timeoutMs: 10_000, maxTimeoutMs: 60_000 },
  onDisconnect: (code, reason) => log.info('mesh disconnected', code, reason),
});
```

## Peer to peer

`webRtcMesh` runs the same convergence over WebRTC data channels, using the relay only for
signaling and membership. Peers exchange watermarks when a channel opens and catch each other
up pairwise. It takes an injectable connector, defaulting to a `RTCPeerConnection` adapter with
perfect-negotiation handling built in.

Catching up joins what the two sides hold, so peers that each wrote while apart both end with both.
They catch up again when a write shows that earlier ones are missing, when a link closes, and after
a send or a receive that threw: that is reported once with `console.error` and tried again with a
growing pause, up to 30 seconds. A value nobody wrote is not exchanged between two peers that both
wrote, so start every peer from the same initial value.

It is a topology of its own, without a relay's admission: no sequence, no generation, no
refusals. Do not run it beside a relay-backed `meshSync` over the same document. If a peer channel
ever carries document envelopes next to a relay, the rule is that a peer hands on only envelopes
the relay has sequenced, never its own unacknowledged writes: a sequenced envelope arriving early
is the relay's delivery arriving early, while an unacknowledged one that the relay then refuses,
or never sees, leaves the receiver showing a write the room does not hold. Ephemeral traffic that
is not document state (cursors, presence) is outside this rule.

```ts
import { webRtcMesh, webSocketTransport } from '@mmstack/mesh';

const mesh = webRtcMesh(store, {
  room: 'call-7',
  writer: currentUserId,
  signaling: webSocketTransport('wss://sync.example.com'), // data flows peer to peer
});
```

### Pointers and other frame-rate values

`rtcPresence` is for values that change many times a second and only matter while they are
fresh: pointer positions, viewports. Each peer publishes one value; every other peer sees the
latest one per sender. Frames go peer to peer over a lossy, unordered data channel, because a
pointer that waits for a retransmit is already stale. Nothing is persisted and nothing is caught
up: a peer that connects sees a sender's value when that sender next moves.
Nothing is minted while no link carries the channel: a sender alone costs no frames, no numbers
and no timers.

It rides on `peerLinks`, the link layer `webRtcMesh` is built on: one peer connection per remote,
set up from the relay's membership and negotiated over its `signal` frames, carrying the labelled
channels you ask for. Put `presenceChannel` in the links' channels.

```ts
import {
  peerLinks,
  presenceChannel,
  rtcPresence,
  webSocketTransport,
} from '@mmstack/mesh';

const links = peerLinks({
  room: 'call-7',
  origin: tabId, // one origin is one seat; give every tab its own
  signaling: webSocketTransport('wss://sync.example.com'),
  channels: [presenceChannel],
});
const pointers = rtcPresence<{ x: number; y: number }>(links, {
  roster: links.onMembers,
});

pointers.set({ x, y }); // throttled; the first value of a burst goes out at once, the last one lands
pointers.peers(); // Map of origin to its latest value
```

A document mesh and pointers can share one peer connection: ask `webRtcMesh` for the extra
channel and hand its links to the presence.

```ts
const mesh = webRtcMesh(doc, {
  room: 'call-7',
  writer: userId,
  signaling: webSocketTransport('wss://sync.example.com'),
  channels: [presenceChannel],
});
const pointers = rtcPresence<Point>(mesh.links, {
  roster: mesh.links.onMembers,
});
```

The mesh picks a random replica origin per instance unless you pass `origin`; either way
`mesh.origin` is the key other peers see this side under, and the seat rule below applies. An
`origin` you pass must be new for every page load: writes are numbered from 1 each time, and peers
that hold writes of an earlier load would take the new ones for those and drop them. When a peer
holds more writes of this origin than this page made, the mesh says so with `console.error` and
closes. To tell who a returning user is, use `writer`.

A receiver takes its order only from causality it can observe, never from clocks or from
numbers chosen by different senders. It holds a value only for an origin in the roster, the
relay's list of who is in the room, and drops that value as soon as the origin leaves: a peer
link can outlive a dead socket for a while, so the link is not proof that anyone is there.
Within one link the highest `seq` wins and anything at or below it is dropped: one counter
stamps every frame sent on that link in send order, so a lower `seq` was sent earlier. The link
is the epoch: a link that opens or closes starts its origin fresh, and a frame of an old link
cannot arrive on a new one. The counter belongs to the links and the channel, not to the sender,
so a sender closed and recreated on the same links carries on where the last one stopped and is
heard at once. A new tab or device is a new link, which every receiver already treats as fresh.

One origin is one seat. When a second connection arrives with the same origin the relay hands it
the seat and tells the room about a plain join, so the links tell seats apart by instance: every
link announces a random instance id in its signals and, once it knows the instance across,
addresses its signals to it. A signal addressed to an instance a side no longer has is dropped as
a retired link's leftovers. An unaddressed signal from an instance other than the linked one is a
new seat, and the receiving side rebuilds its end, addressed, which settles it: only unaddressed
signals cause a rebuild, and a rebuilt end never sends one. Two tabs sharing an origin still take
the seat from each other every time one reconnects, so give each tab its own origin.

To share a connection someone else already holds, such as a `meshSync` session, pass a
`SignalingPort` (`send`, `onMessage`, and `members()` over that connection) as `signaling`.
`members()` returns the current relay roster for the room, or `undefined` until welcomed;
the owner must keep it current even before the links subscribe. This lets links negotiate with
existing members when attached after the welcome. Pass the connection's origin to the links;
they never send a hello of their own.

For an external presence roster, pass a subscription function as `roster`. It must synchronously
emit the current origins and every subsequent membership transition, and return an unsubscribe
function. Do not adapt a signal using an effect: a leave and rejoin can be coalesced into one
snapshot, losing the evidence that the previous value must be forgotten.

### Reachability

The library ships no ICE servers: it contacts no third party unless you tell it to. Without any,
browsers hide host addresses behind mDNS names, so links only form between peers on the same
network segment. Give them servers in one of two ways: a static `RTCConfiguration` passed to
`rtcPeerConnector(config)`, or a list the relay issues in every welcome through its
`iceServers` option, which replaces the static list for every link built after that welcome.
TURN credentials are short-lived and belong to the operator, so the option also takes a function
of the room and the origin, called at each welcome to mint fresh ones. A link rebuilt long after
its welcome still uses that welcome's credentials, so choose a lifetime longer than a session.

```ts
const relay = createRelay({
  iceServers: (room, origin) => [
    { urls: 'turn:turn.example.com', ...mintTurn(room, origin) },
  ],
});
```

### Recovery

A link that does not open every channel within `openTimeoutMs` (15 s), loses a channel, or is
reported gone by its connector is dropped and rebuilt, for as long as the relay lists its origin.
The WebRTC connector first tries one ICE restart when ICE fails, or stays disconnected for
`disconnectGraceMs` (5 s). Rebuilds wait a jittered backoff that doubles from `retry.minMs` (1 s)
to `retry.maxMs` (30 s) and never gives up; a welcome or a join rebuilds at once. Either side may
rebuild: its new instance announces itself, and the other side rebuilds its end to match, as for
a new seat. Links are built only after the welcome of the connection they signal over, so every
link carries that welcome's ICE servers. `links.stalled()` lists the members whose link was lost and has not opened again; with
`peers()` it tells an open link, a first attempt, and one that keeps failing apart.
