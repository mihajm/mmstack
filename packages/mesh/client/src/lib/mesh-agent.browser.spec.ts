import { store } from '@mmstack/primitives';

import { meshSync } from './mesh-sync';
import { freshRoom, peerScope, relaySocket, until } from './testing/browser';
import { webSocketTransport } from './transport';

type Doc = { title: string; agent: { note: string } };

// An agent is a user, just a narrower one: the node relay runs a path ACL (humans write the
// whole store, an agent only `agent/*`). The agent client carries no emit-side policy, so its
// out-of-scope write reaches the relay and the relay tripwire ejects it.
describe('agent as a peer, scoped by the relay ACL (real socket)', () => {
  it('in-scope agent write replicates; out-of-scope write ejects the agent', async () => {
    const room = freshRoom('agent-room');
    const join = (writer: string, kind: 'human' | 'agent') => {
      const injector = peerScope();
      const doc = store<Doc>(
        { title: 'shared', agent: { note: '' } },
        { injector },
      );
      const mesh = meshSync(doc, {
        room,
        writer,
        transport: webSocketTransport(relaySocket(writer, kind)),
        injector,
      });
      return { injector, doc, mesh };
    };

    const human = join('human-1', 'human');
    await until(human.mesh.status, (s) => s === 'live', 10_000, 'human live');
    const agent = join('agent-1', 'agent');
    await until(agent.mesh.status, (s) => s === 'live', 10_000, 'agent live');

    agent.doc.agent.note.set('note-by-agent-1');
    await until(
      human.doc.agent.note,
      (n) => n === 'note-by-agent-1',
      10_000,
      'agent note on human',
    );

    agent.doc.title.set('title-by-agent-1');
    await until(
      agent.mesh.status,
      (s) => s === 'ejected',
      10_000,
      'agent ejected',
    );

    human.doc.agent.note.set('note-by-human-1');
    await until(
      human.mesh.status,
      (s) => s === 'live',
      10_000,
      'human still live',
    );
    // the human's own later write round-trips, so the forbidden title would be here by now
    const probe = join('human-2', 'human');
    await until(probe.mesh.status, (s) => s === 'live', 10_000, 'probe live');
    await until(
      probe.doc.agent.note,
      (n) => n === 'note-by-human-1',
      10_000,
      'human note on probe',
    );
    expect(human.doc.title()).toBe('shared');
    expect(probe.doc.title()).toBe('shared');

    human.injector.destroy();
    agent.injector.destroy();
    probe.injector.destroy();
  });
});
