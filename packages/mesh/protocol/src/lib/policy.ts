import type { Key, OpEnvelope, StoreOp, SyncSibling } from './wire';

/**
 * The principal behind a connection, as authenticated by the adapter. `kind` distinguishes non-human peers: an agent is a user, just one
 * whose policy is usually narrower.
 */
export type PrincipalCtx = {
  readonly writer: string;
  readonly kind?: 'human' | 'agent' | (string & {});
  readonly claims?: Readonly<Record<string, unknown>>;
};

/**
 * Pure, deterministic, versioned validation. Run symmetrically on emit and on
 * apply: honest peers never emit invalid ops, so any violation observed on the wire is a
 * buggy or malicious writer — tripwire semantics eject it deterministically. Never skip an
 * op mid-log.
 *
 * This is a WRITE ACL, not a read ACL: every room member sees the whole root, so the room is
 * the confidentiality boundary. Data with different audiences belongs in different rooms.
 *
 * A `clear` op counts as a write at its path (it retires that path's register as part of a
 * subtree replace), so `canWrite` and `validate` see clears like any other op.
 *
 * This gates SHAPE and PATH access on a trusted `ctx.writer` (your adapter authenticates it). It
 * does not by itself check the precedence an op claims or the authenticity of its citations; a rule
 * like "only this role may override" belongs in `validate` against that trusted writer. A direct
 * peer-to-peer connection bypasses the relay, so a peer-to-peer room is trust-full for authority.
 *
 * Every hook receives the `room` it is evaluating in, so one relay can hold different authority
 * per room (a role that owns one care context but not another). A policy that ignores the
 * parameter applies uniformly. The room does not weaken the shared `policyVersion` pin: rules for
 * ANY room changing means the one pin bumps.
 *
 * Hooks also receive {@link PolicyRoomInfo}, which is how a rule can tell a room's FIRST write
 * from a later one. Only the relay knows that, so it cannot be derived inside a rule.
 *
 * A rule that throws has not answered. At the relay the write is then not let in, and the host hears
 * of the error (`onPolicyError`). When `canWrite`, `validate` or `canMigrate` threw, the connection
 * the write came on is ejected, and only that one: the writer is not banned, their other connections
 * stay, and a client that starts again sends the write again to be judged. When `canBump` threw, the
 * write is refused as by a denial. At the client the write is recorded and sent for the relay to
 * judge, and the error reaches the caller.
 *
 * A rule answers and does nothing else. At the client it must not write the document it is asked
 * about: a write it makes and flushes before it answers is recorded ahead of the one in question,
 * which the relay then refuses (`'order'`).
 */
export type OpPolicy = {
  canWrite?(
    ctx: PrincipalCtx,
    path: readonly Key[],
    room: string,
    info?: PolicyRoomInfo,
  ): boolean;
  validate?(
    op: StoreOp,
    ctx: PrincipalCtx,
    room: string,
    info?: PolicyRoomInfo,
  ): boolean;
  /**
   * Authority gate for epoch raises, evaluated at the relay against the room's retained
   * register state. An op whose `epoch` EXCEEDS the room's observed max at its path is a BUMP
   * (it claims new precedence) and is admitted only if this grants it; an op at or below the
   * observed max CARRIES existing precedence forward and is always admitted regardless of
   * authority — any writer that observed a bumped op must be able to cite it and carry its
   * epoch, or writes at bumped paths stop merging. A denied raise is refused with a `drop`
   * (reason `'epoch-bump'`), journaled with the room and repeated on every resend; nobody is
   * ejected. Relay-side only (a direct peer-to-peer room bypasses it); omit to leave epochs
   * ungated.
   */
  canBump?(
    ctx: PrincipalCtx,
    path: readonly Key[],
    epoch: number,
    room: string,
    info?: PolicyRoomInfo,
  ): boolean;
  /**
   * Authority gate for raising a room's version, evaluated at the relay. A write stamped with a
   * `schemaVersion` above the room's (`change.from`, the room's; `change.to`, the write's) either
   * migrates the room (`change.seed` false: it cuts the room and replaces every member's
   * document) or is the seed that the room is about to admit as its first write (`change.seed`
   * true: the room starts at that version, and every client that declares a lower one is refused
   * `'schema'`). The relay asks this once per such write, after every other check has passed and
   * before anything of it happens; a seed that the room refuses `'seeded'` raises nothing and is
   * not asked about. A denial is a violation (reason `'can-migrate'`): the sender is ejected and
   * the room keeps its instance and its version. Relay-side only (a direct peer-to-peer room
   * bypasses it); omit it and every writer the rest of the policy admits may raise the version.
   * Like every hook of the policy, it answers and does nothing else: it must not call back into
   * the relay (deliver a frame, disconnect, cut, unload) before it returns, and one that does gets
   * no guarantee.
   */
  canMigrate?(
    ctx: PrincipalCtx,
    room: string,
    change: {
      readonly from: number;
      readonly to: number;
      readonly seed: boolean;
    },
  ): boolean;
  /**
   * Refuse an envelope citing a dot the room's state does not cover at that path (a `drop`,
   * reason `'citation'`, journaled and repeated on every resend): defense in depth against
   * forged citations, which would raise a victim origin's supersession watermark and kill
   * writes it never made, and the gate that keeps a dot a generation cut dropped from being
   * cited back. Known-partial by design — citing a REAL dot the writer never actually observed
   * still passes. Coverage is two-regime (see `admits`): a dot from before the current
   * generation's cut is covered by the cut's frozen seed extent alone; a later one by retained
   * state, or by the settled exemption floored at the cited origin's first stamp of the
   * generation. Enable only for rooms where every op transits the relay AND the relay is durable
   * (hydrated across restarts): a room that loses its retained state forgets the dots honest
   * writers still cite. Required for any relay that arms compaction cuts.
   */
  readonly verifyCitations?: boolean;
};

/**
 * What the relay knows about the room that a rule cannot work out for itself.
 *
 * `empty` says that no envelope was ever admitted in the room's lineage, so this envelope would
 * be its first: the seed a joiner emits when it finds an empty room. That distinction is
 * load-bearing for the root path. A root `set` on an EMPTY room establishes the document; the
 * same op on a room that is not empty lands as a concurrent root sibling that wins the root
 * register by clock and shadows every leaf that lived only inside the earlier seed's value. So
 * "may this principal write the root" has two honest answers, and only the room's emptiness
 * separates them. A refusal advances the room's sequence and leaves it empty, so `seq` is not
 * that test.
 *
 * Absent on the emit-side check when the caller cannot know the room's state. A client supplies
 * what its last welcome told it, which can only LAG the relay's, so the emit-side check is at
 * worst more permissive than the relay's, never wrongly refusing an honest write.
 */
export type PolicyRoomInfo = {
  /** The room's sequence before this envelope is sequenced. */
  readonly seq: number;
  /** No envelope was ever admitted in the room's lineage. */
  readonly empty: boolean;
  /**
   * The live siblings the relay retains at `path` before this envelope: what the register
   * holds, unfolded. A rule that must know what is at a path (who holds a record before a
   * takeover) reads this instead of the op's own `prev`, which is the writer's claim. With more
   * than one live sibling the path is in conflict and the rule must hold for each of them;
   * refuse when any one would make the write illegitimate. Relay-side only: the emit-side check
   * leaves it out, so a rule treats its absence the way it treats a lagging `seq` — at worst more
   * permissive there, never enforcement.
   */
  readonly siblings?: (path: readonly Key[]) => readonly SyncSibling[];
};

export type PolicyViolation = {
  readonly writer: string;
  readonly reason:
    | 'can-write'
    | 'validate'
    | 'malformed'
    | 'writer-mismatch'
    | 'proto'
    | 'ops-limit'
    | 'rate'
    | 'epoch-bump'
    | 'unknown-citation'
    | 'can-migrate'
    | 'origin-mismatch';
  /** the specific failure: the well-formedness reason for `'malformed'`, the offending
   *  epoch vs the observed max for `'epoch-bump'`, the cited dot for `'unknown-citation'`,
   *  `'unrooted'` for a `'can-migrate'` write that holds no root `set`,
   *  `'threw'` when the rule threw instead of answering. `'origin-mismatch'` is
   *  an envelope under another origin than the one its connection said hello with in the room. */
  readonly detail?: string;
  readonly path?: readonly Key[];
};

/** Check one envelope against a policy, in the given room; `null` means clean. */
export function checkEnvelope(
  policy: OpPolicy | undefined,
  env: OpEnvelope,
  ctx: PrincipalCtx,
  room: string,
  info?: PolicyRoomInfo,
): PolicyViolation | null {
  if (env.writer !== ctx.writer) {
    return { writer: ctx.writer, reason: 'writer-mismatch' };
  }
  if (!policy) return null;
  for (const op of env.ops) {
    if (policy.canWrite && !policy.canWrite(ctx, op.path, room, info)) {
      return { writer: ctx.writer, reason: 'can-write', path: op.path };
    }
    if (policy.validate && !policy.validate(op, ctx, room, info)) {
      return { writer: ctx.writer, reason: 'validate', path: op.path };
    }
  }
  return null;
}

/**
 * S3-key-policy-style path ACL: each rule grants a principal predicate write access to one
 * path prefix (`'*'` matches a single segment; a rule for `[]` grants the whole store).
 * Composes into `OpPolicy.canWrite`. It denies every path that no rule grants.
 */
export type PathAclRule = {
  readonly prefix: readonly (Key | '*')[];
  readonly allow: (ctx: PrincipalCtx, room: string) => boolean;
};

export function pathPrefixAcl(rules: readonly PathAclRule[]): OpPolicy {
  return {
    canWrite: (ctx, path, room) =>
      rules.some((rule) => {
        if (rule.prefix.length > path.length) return false;
        for (let i = 0; i < rule.prefix.length; i++) {
          if (
            rule.prefix[i] !== '*' &&
            String(rule.prefix[i]) !== String(path[i])
          ) {
            return false;
          }
        }
        return rule.allow(ctx, room);
      }),
  };
}
