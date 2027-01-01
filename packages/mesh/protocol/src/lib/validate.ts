import type { ClientDirectMsg, Dot, Hlc, OpEnvelope, SyncOp } from './wire';

const hasControlChar = (s: string): boolean => {
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) < 0x20) return true;
  return false;
};
/** A non-empty string with no control character: what an origin must be, in an envelope or a hello. */
export const isCleanId = (v: unknown): v is string =>
  typeof v === 'string' && v.length > 0 && !hasControlChar(v);
/** A safe integer: what a schema version must be, in an envelope or a hello. */
export const isSchemaVersion = (v: unknown): v is number =>
  Number.isSafeInteger(v);
const isFiniteHlc = (h: unknown): boolean =>
  !!h &&
  typeof h === 'object' &&
  Number.isFinite((h as { p?: unknown }).p) &&
  Number.isFinite((h as { l?: unknown }).l);
/** What a version and an epoch must be: past it a next one is no longer above it. */
const isCount = (n: unknown): n is number =>
  Number.isSafeInteger(n) && (n as number) >= 0;
const hlcAbove = (a: Hlc, b: Hlc): boolean =>
  a.p > b.p || (a.p === b.p && a.l > b.l);

/**
 * Deterministic, total well-formedness check for a received envelope: returns a short reason string
 * when it must be rejected WHOLE, or `null` when it is well-formed. It reads only the envelope, so
 * the relay and every client accept or reject a given envelope identically. This is the STRUCTURAL
 * TWIN of the client's `validateEnvelope` in @mmstack/primitives; the two must stay byte-identical
 * in their accept/reject decisions (a parity property in the mesh client spec pins this). It
 * validates SHAPE, not authority: authority and access control stay in the relay's policy check.
 * A version must be a safe integer above 0 and an epoch one of 0 or more. A cite is checked for its
 * shape, and a cite of the envelope's own origin above the envelope's own stamp is rejected. A `delete` whose last segment is a number (an array index) is rejected
 * `'index-delete'`: a length change travels as a whole-array write. Last, a seed mark: present,
 * it must be `true` on exactly one root `set` that cites nothing at epoch 0, or the envelope is
 * rejected `'seed-shape'`.
 */
export function validateEnvelope(env: OpEnvelope): string | null {
  if (!env || typeof env !== 'object') return 'envelope';
  // the generation may be EMPTY (minted before any welcome named one; the relay's fence refuses
  // it, a relay-less topology has no generation at all) but never unclean
  if (typeof env.instance !== 'string' || hasControlChar(env.instance))
    return 'instance';
  if (!isCleanId(env.origin)) return 'origin';
  if (!isCleanId(env.writer)) return 'writer';
  if (!isFiniteHlc(env.hlc)) return 'hlc';
  if (!isCount(env.version) || env.version === 0) return 'version';
  if (
    env.schemaVersion !== undefined &&
    !Number.isSafeInteger(env.schemaVersion)
  )
    return 'schema-version';
  if (!Array.isArray(env.ops)) return 'ops';
  const seenPaths = new Set<string>();
  for (const op of env.ops) {
    if (!op || typeof op !== 'object') return 'op';
    if (op.kind !== 'set' && op.kind !== 'delete' && op.kind !== 'clear')
      return 'kind';
    if (!Array.isArray(op.path)) return 'path';
    for (const seg of op.path as readonly unknown[]) {
      // a segment is a property key: an array or object would stringify into any key (`__proto__`,
      // or one spanning the separator) past the string checks below
      if (
        typeof seg !== 'string' &&
        !(typeof seg === 'number' && Number.isInteger(seg) && seg >= 0)
      )
        return 'path';
      // the register store keys a path by its segments joined with a control character, so an
      // empty segment or a control character inside one would make two paths one register
      if (seg === '') return 'path-empty';
      if (typeof seg === 'string' && hasControlChar(seg)) return 'path-control';
      if (seg === '__proto__') return 'path-proto';
    }
    if (op.path.length === 0 && op.kind !== 'set') return 'root-op';
    if (op.kind === 'delete' && typeof op.path[op.path.length - 1] === 'number')
      return 'index-delete';
    if (!isCount((op as SyncOp).epoch)) return 'epoch';
    const cites = (op as SyncOp).cites;
    if (!Array.isArray(cites)) return 'cites';
    for (const c of cites) {
      if (
        !c ||
        typeof c !== 'object' ||
        !isCleanId((c as Dot).origin) ||
        !isFiniteHlc((c as Dot).hlc)
      ) {
        return 'cites';
      }
      if ((c as Dot).origin === env.origin && hlcAbove((c as Dot).hlc, env.hlc))
        return 'cites';
    }
    const key = op.path.map(String).join(String.fromCharCode(0x1f));
    if (seenPaths.has(key)) return 'dup-path';
    seenPaths.add(key);
  }
  if (env.seed !== undefined && !isSeedShape(env)) return 'seed-shape';
  return null;
}

const isSeedShape = (env: OpEnvelope): boolean => {
  if ((env.seed as unknown) !== true || env.ops.length !== 1) return false;
  const op = env.ops[0];
  return (
    op.kind === 'set' &&
    op.path.length === 0 &&
    op.cites.length === 0 &&
    op.epoch === 0
  );
};

/**
 * Well-formedness check for a received `direct` frame: a short reason string when it must be
 * dropped, or `null`. `to` is a clean origin, `v` a non-negative integer, and `data` defined.
 * The relay drops a malformed frame without a reply, the same way it drops a frame for an origin
 * that is not a member.
 */
export function validateDirect(msg: ClientDirectMsg): string | null {
  if (!msg || typeof msg !== 'object') return 'frame';
  if (!isCleanId(msg.to)) return 'to';
  if (!Number.isSafeInteger(msg.v) || msg.v < 0) return 'v';
  // JSON cannot carry `undefined`, so an in-process frame must not either
  if (!('data' in msg) || msg.data === undefined) return 'data';
  return null;
}
