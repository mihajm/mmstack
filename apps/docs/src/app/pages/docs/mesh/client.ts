import { Component } from '@angular/core';
import { Link } from '@mmstack/router-core';
import { CodeExample } from '../../../layout/code-example';
import { DocPage } from '../../../layout/doc-page';
import { DocSection } from '../../../layout/doc-section';

@Component({
  selector: 'docs-mesh-client',
  imports: [DocPage, DocSection, CodeExample, Link],
  template: `
    <docs-page
      title="The client"
      pkg="@mmstack/mesh"
      lead="meshSync gives you a status signal, a presence roster, per-path merge policies, automatic reconnection with rebase, and a peer-to-peer variant. The store stays a plain store the whole time."
    >
      <docs-section title="Status and registration" id="status">
        <p>
          <code>mesh.status()</code> is
          <code
            >'connecting' | 'waiting' | 'live' | 'reconnecting' | 'ejected' |
            'closed'</code
          >. Reconnection is automatic with exponential backoff. On reconnect
          the client resumes from a delta when it can, and re-applies any writes
          made while offline on top of whatever the room moved to. Each hello
          names the room generation the client holds, and only a hello that
          names the current one gets a delta, so a sequence number from another
          generation never corrupts state. With
          <code>register: 'track'</code> the store also joins the nearest
          <a mmLink="/docs/primitives/transitions">transition scope</a>, so a
          reconnect shows up as <code>pending</code> to a boundary.
        </p>
        <docs-code [code]="status" lang="ts" />
      </docs-section>

      <docs-section title="Conflict policies" id="policies">
        <p>
          The default is last-writer-wins, decided by a hybrid logical clock.
          Attach a
          <a mmLink="/docs/primitives/sync">merge policy</a> per path for
          anything else: reconcile a list by item identity with
          <code>keyedArray</code>, or keep both sides of a clash as data with
          <code>preserve</code>. In a preserved conflict, a side that deleted
          the value is a <code>Deleted</code> marker, which
          <code>isDeleted</code> tells apart, never <code>undefined</code>. A
          custom merge can also wrap another CRDT such as Yjs for rich text. The
          package README has the pattern.
        </p>
        <docs-code [code]="policies" lang="ts" />
      </docs-section>

      <docs-section title="Offline and durable outbox" id="outbox">
        <p>
          Writes made while disconnected are held locally and sent on reconnect.
          That queue lives in memory by default, so a reload loses any write the
          room never acknowledged. Pass <code>outbox</code> to persist it to a
          <code>JournalStore</code>, which <code>journalStore</code> from
          <code>&#64;mmstack/primitives</code> builds over idb-keyval's own
          functions. The outbox is a journal: every write is saved before it is
          sent, and every answer about it is saved before it shows, at once,
          with no timer. On boot the client restores the writes that are still
          pending and resends them unchanged. They then rebase onto whatever the
          room moved to. The saved outbox also keeps this client's origin, so
          every boot that reads it continues as the same client. An outbox saved
          by an earlier version of the library is deleted unread, and the writes
          it held are not sent.
        </p>
        <p>
          Storage decides between tabs: when another tab has written the outbox
          in a handle's place, that handle ends <code>ejected</code> with the
          reason <code>'moved'</code>, and a write it had not saved by then is
          not saved. A Web Lock on the key keeps live tabs from taking each
          other's place. <code>crossTab</code> sets what a tab that did not get
          the lock does. <code>'queue'</code> (the default) waits with
          <code>status()</code> reading <code>'waiting'</code> until the first
          tab closes, then takes over. <code>'ephemeral'</code> goes live at
          once on its own origin and never touches the saved outbox, so its
          unacknowledged writes are lost if it closes before the room
          acknowledges them. <code>'off'</code> skips the lock: every tab that
          opens the key continues the same saved client, and when two tabs write
          it, one of them ends <code>'moved'</code>, so making sure only one tab
          uses it at a time is yours.
        </p>
        <p>
          The outbox persists your unacknowledged writes, not a full snapshot.
          For a meshed store, use it in place of wrapping the store in
          <code>persist</code>. The two race on boot, and the outbox is the one
          that rebases offline edits onto the room.
        </p>
        <docs-code [code]="outbox" lang="ts" />
      </docs-section>

      <docs-section title="Knowing a write landed" id="acked">
        <p>
          <code>status</code> describes the connection.
          <code>mesh.acked()</code> answers whether what you wrote is the
          room's: nothing pending, nothing still being saved, no conflict held.
          It counts a store write from the moment it is made, so read in the
          same turn as a write it already reads <code>false</code>.
          <code>whenAcked()</code> resolves once nothing is outstanding, so
          await it before publishing anything that must contain every edit.
          Before the outbox has loaded it waits for the load. It rejects with
          the reason when the session ends with writes outstanding, with
          <code>'storage'</code>, <code>'moved'</code> or
          <code>'exhausted'</code> once the outbox can no longer save, and with
          <code>'cleared'</code> after <code>clearOutbox()</code>.
        </p>
        <p>
          A write the room will never hold (refused by the relay, discarded with
          a room generation, or saved by a build that can no longer send it) is
          listed in <code>mesh.unstored()</code> with its envelope, its reason
          and <code>dismiss()</code>. The list is saved with the outbox, so an
          entry stays until you dismiss it. One reason says less:
          <code>'expired'</code> means that this client has no outbox and was
          away for longer than the relay keeps such a client, so the room may
          have the write. <code>clearOutbox()</code> discards every write not
          yet in the room, every conflict and every <code>unstored</code> entry,
          and ends the session; its promise resolves once the store holds the
          wipe. On a handle that runs over memory (no outbox, an
          <code>'ephemeral'</code> tab beside the tab that holds the outbox, or
          an outbox that could not be read) it resolves without touching a saved
          outbox the handle never held.
        </p>
        <docs-code [code]="acked" lang="ts" />
      </docs-section>

      <docs-section title="Assemble a base before connecting" id="whenReady">
        <p>
          Pass <code>whenReady</code> to hold the connection until a local base
          is in place. <code>meshSync</code> awaits it before it connects and
          before it restores the outbox, so a store filled from another source
          is ready when the room welcome arrives and rebases your pending writes
          on top. This is the boot order for a worker-owned, meshed, persisted
          graph: the worker hydrates the base, the outbox restores this device's
          offline writes, then the room welcome supersedes the base and rebases
          those writes. Each source runs in turn instead of racing.
        </p>
        <docs-code [code]="whenReady" lang="ts" />
      </docs-section>

      <docs-section title="Multiple tabs" id="tabs">
        <p>
          Run <a mmLink="/docs/primitives/sync">tabSync</a> and
          <code>meshSync</code> on the same store to share it across a user's
          tabs while one connection carries it to the room. The outbox lock
          elects the leader, so only one tab holds the relay connection and the
          others share state over <code>tabSync</code>. A write in any tab
          reaches the room through the leader, and a room write reaches every
          tab through <code>tabSync</code>. When the leader closes, another tab
          takes over, resends the pending writes and continues as the same
          client, under the saved outbox's origin. Each layer is a separate
          reader on the store's op stream, so a follower's
          <code>meshSync</code> stays idle until it holds the lock and never
          opens a second connection.
        </p>
        <docs-code [code]="tabs" lang="ts" />
      </docs-section>

      <docs-section title="Presence" id="presence">
        <p>
          An ephemeral side channel. Never persisted, never conflicts, drops
          when a peer leaves. Shape the payload however you like: cursors,
          selection, who is here, or an agent's current activity.
        </p>
        <docs-code [code]="presence" lang="ts" />
      </docs-section>

      <docs-section title="Trust" id="trust">
        <p>
          Pass a <code>policy</code> (and a <code>ctx</code> when it reads
          claims) and the client validates each write before it hits the wire,
          matching the relay's own check. An honest client never emits an op the
          relay would reject, so the tripwire only fires on a broken or hostile
          peer, and an agent can be given a narrower write surface than a human.
        </p>
        <docs-code [code]="trust" lang="ts" />
      </docs-section>

      <docs-section title="Agents" id="agents">
        <p>
          An agent acts under the same protocol as a person.
          <code>mesh.fork()</code> gives it a branch of the synced store and its
          writes stay off the room until a person approves:
          <code>ops()</code> is the staged change as data,
          <code>commit()</code> emits it to the room, and <code>discard()</code>
          drops it. The commit cites what the fork observed, so an edit that
          lands mid-review stays a concurrent value the merge policy decides
          rather than being overwritten by the approval.
        </p>
        <docs-code [code]="agentBranch" lang="ts" />
        <p>
          An agent can also join the room directly, scoped by the relay ACL
          through its <code>ctx</code> and <code>policy</code>. A live agent
          inherits the same conflict rules as everyone else, so a fast agent can
          win a last-writer-wins race on a shared field. Reach for the branch
          when a write should be seen before it lands.
        </p>
        <docs-code [code]="agentPeer" lang="ts" />
        <p>
          See <a mmLink="/docs/mesh/agents">Agents</a> for when to use each and
          how attribution works.
        </p>
      </docs-section>

      <docs-section title="Peer to peer" id="p2p">
        <p>
          <code>webRtcMesh</code> runs the same convergence over WebRTC data
          channels, using the relay only for signaling and membership. Peers
          exchange watermarks when a channel opens and catch each other up
          pairwise. It takes an injectable connector, defaulting to an
          <code>RTCPeerConnection</code> adapter with perfect-negotiation
          handling built in.
        </p>
        <docs-code [code]="p2p" lang="ts" />
        <p>
          <strong>Reachability.</strong> The library ships no ICE servers.
          Without any, browsers hide host addresses behind mDNS names, so links
          only form on one network segment. Pass an
          <code>RTCConfiguration</code> to <code>rtcPeerConnector</code>, or let
          the relay issue a list in every welcome through its
          <code>iceServers</code> option, which replaces the static list. The
          option also takes a function of the room and origin, called at each
          welcome, for minting short-lived TURN credentials.
        </p>
        <p>
          <strong>Recovery.</strong> A link that does not open within fifteen
          seconds, loses a channel, or fails ICE twice (the connector restarts
          ICE once first) is dropped and rebuilt after a jittered backoff that
          doubles from one second up to thirty, for as long as the relay lists
          the member. Either side may rebuild; the other follows. Links are
          built only after the welcome of the connection they signal over, so
          every link carries that welcome's ICE servers.
          <code>links.stalled()</code> lists the members whose link was lost and
          has not opened again.
        </p>
      </docs-section>
    </docs-page>
  `,
})
export class MeshClient {
  protected readonly status = `const mesh = meshSync(board, {
  room: 'board-42',
  writer: currentUserId,
  transport: webSocketTransport('wss://sync.example.com'),
  register: 'track', // a reconnect surfaces as pending to a <mm-suspense> boundary
});

mesh.status(); // 'connecting' | 'waiting' | 'live' | 'reconnecting' | 'ejected' | 'closed'`;

  protected readonly policies = `import { keyedArray, preserve } from '@mmstack/primitives';

meshSync(board, {
  room, writer, transport,
  policies: [
    { path: 'todos', merge: keyedArray((t) => t.id) },
    { path: 'title', merge: preserve },
  ],
});`;

  protected readonly outbox = `import { del, get, update } from 'idb-keyval';
import { journalStore } from '@mmstack/primitives';

meshSync(board, {
  room, writer, transport,
  outbox: { key: 'board-42', store: journalStore({ get, update, del }) }, // survives a reload
});`;

  protected readonly acked = `await mesh.whenAcked(); // every edit is the room's, and saved

for (const w of mesh.unstored()) {
  if (w.reason === 'expired') askToCheck(w.env); // the document may show it already
  else offerToWriteAgain(w.env, w.reason); // the envelope holds the values
  w.dismiss();
}`;

  protected readonly whenReady = `meshSync(graph, {
  room, writer, transport,
  outbox: { key: 'graph-7', store: journalStore({ get, update, del }) },
  whenReady: () => baseReady, // resolves once the base is filled
});`;

  protected readonly tabs = `import { del, get, update } from 'idb-keyval';
import { journalStore, store, tabSync } from '@mmstack/primitives';
import { meshSync, webSocketTransport } from '@mmstack/mesh';

const board = store<Board>(initialBoard());
tabSync(board, { id: 'board-42' }); // share across this user's tabs
meshSync(board, {
  room: 'board-42',
  writer: currentUserId,
  transport: webSocketTransport('wss://sync.example.com'),
  outbox: { key: 'board-42', store: journalStore({ get, update, del }) }, // one tab leads the connection
});`;

  protected readonly presence = `mesh.setPresence({ cursor: [x, y], section: 'pricing' });

const others = mesh.peers(); // [{ writer, origin, data }, ...]`;

  protected readonly agentBranch = `const proposal = mesh.fork(); // the agent's branch, off the room
runAgent(proposal.store);      // it writes here

proposal.ops();      // StoreOp[] for the reviewer to see
proposal.commit();   // approve: emits as concurrent writes; a mid-review room edit is never steamrolled
// proposal.rebase();  // re-observe the room, then commit on top
// proposal.discard(); // reject: drops the staged writes`;

  protected readonly agentPeer = `meshSync(board, {
  room, writer: agentId, transport,
  ctx: { kind: 'agent', claims: { scope: 'pricing' } },
  policy: pricingScopeOnly,
});`;

  protected readonly trust = `meshSync(store, {
  room, writer, transport,
  policy: myOpPolicy,
  ctx: { kind: 'human', claims: { role: 'editor' } },
});`;

  protected readonly p2p = `import { webRtcMesh, webSocketTransport } from '@mmstack/mesh';

const mesh = webRtcMesh(store, {
  room: 'call-7',
  writer: currentUserId,
  signaling: webSocketTransport('wss://sync.example.com'), // data flows peer to peer
});`;
}
