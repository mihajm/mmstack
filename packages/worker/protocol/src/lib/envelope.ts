import type {
  AppliedFrontier,
  OpEnvelope,
  OpSyncCheckpoint,
} from '@mmstack/primitives/core';
import type { SerializedError } from './error';

/** Wire-protocol version, negotiated in the hello/ready handshake. Bump on breaking envelope change. */
export const PROTO_VERSION = 2;
export type ProtoVersion = typeof PROTO_VERSION;

/** The status a remote (worker-owned) computation reports across the boundary — the rung-3 seam. */
export type RemoteStatus =
  | 'idle'
  | 'loading'
  | 'reloading'
  | 'resolved'
  | 'error';

/**
 * Every message exchanged over a {@link WorkerPortLike}. One discriminated union shared by the
 * main-thread client and the worker host (and, later, `@mmstack/mesh`), so the two sides can never
 * drift.
 */
export type WorkerEnvelope =
  // `proto` is whatever version the sender speaks, so it is read as a plain number
  | { type: 'hello'; proto: number; clientId: string }
  | {
      type: 'ready';
      proto: number;
      hostId: string;
      stores: readonly string[];
      published: readonly string[];
      tasks: readonly string[];
    }
  // before `ready` the host refuses the connection; after it, the host hangs up
  | { type: 'fatal'; error: SerializedError }
  | { type: 'task:run'; runId: number; task: string; input: unknown }
  | { type: 'task:abort'; runId: number }
  | { type: 'task:ok'; runId: number; value: unknown }
  | { type: 'task:error'; runId: number; error: SerializedError }
  | { type: 'task:aborted'; runId: number }
  // `subscriber` names one replica on the connection (several replicas of one key may share a
  // connection); absent, the subscription is keyed by `clientId`
  | {
      type: 'store:subscribe';
      store: string;
      clientId: string;
      subscriber?: string;
    }
  // The owner ships its opSync checkpoint (root + register state + watermark) on subscribe/resync,
  // so a joining replica hydrates through its own fold rather than adopting a bare value.
  | {
      type: 'store:checkpoint';
      store: string;
      checkpoint: OpSyncCheckpoint;
      // additive, optional on read: the owner generation (host id) and what the owner has applied
      instance?: string;
      applied?: AppliedFrontier;
    }
  // A single op envelope, both directions: owner-emitted ops flow host -> clients, and a client's
  // routed write flows client -> host. The host answers each routed write with `store:answer` and
  // relays the ones it took to every subscriber, the sender included.
  | { type: 'store:sync'; store: string; env: OpEnvelope }
  // The owner's answer to one routed write, posted on the port the write came on. `refused` absent:
  // the owner holds the write. Present: it does not, and this is why.
  | {
      type: 'store:answer';
      store: string;
      origin: string;
      version: number;
      refused?: string;
    }
  | {
      type: 'store:unsubscribe';
      store: string;
      clientId: string;
      subscriber?: string;
    }
  // Sent when it changes, before each checkpoint and after it: the value of a checkpoint is as
  // final as the status ahead of it says. For an owned store it is sent only while the owner holds
  // a value that cannot be sent (`error`), and as that is mended.
  | {
      type: 'store:status';
      store: string;
      status: RemoteStatus;
      error?: SerializedError;
    };

/** Narrows a raw message to a specific envelope variant by its `type`. */
export type EnvelopeOf<K extends WorkerEnvelope['type']> = Extract<
  WorkerEnvelope,
  { type: K }
>;
