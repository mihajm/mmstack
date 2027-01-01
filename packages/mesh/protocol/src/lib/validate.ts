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

type ArrayStampsFault =
  | 'stamps'
  | 'stamps-shape'
  | 'stamps-origins'
  | 'stamps-dot'
  | 'stamps-epoch'
  | 'stamps-ahead'
  | 'stamps-seen'
  | 'stamps-place';

// a plain object of any realm: a structured clone can come back from another one, whose
// `Object.prototype` is told by having no prototype of its own
const isRecord = (v: unknown): v is Record<string, unknown> => {
  if (v === null || typeof v !== 'object') return false;
  const proto = Object.getPrototypeOf(v);
  return (
    proto === Object.prototype ||
    proto === null ||
    Object.getPrototypeOf(proto) === null
  );
};

/**
 * Why the stamps of one op must be refused, and with it the whole write, or `null`. The twin of
 * `faultOf` in @mmstack/primitives: the same reasons in the same order. `hlc` is the clock of the
 * write; it and the epoch have been checked before.
 */
function stampsFault(op: SyncOp, hlc: Hlc): ArrayStampsFault | null {
  if (op.st === undefined) return null;
  if (!isRecord(op.st)) return 'stamps';
  const st = new Map<string, unknown>(Object.entries(op.st));
  const rows: readonly unknown[] | undefined =
    op.kind === 'set' && Array.isArray(op.next) ? op.next : undefined;
  if (
    rows
      ? typeof st.get('base') !== 'string'
      : ['base', 'dots', 'places'].some((k) => st.get(k) !== undefined)
  )
    return 'stamps-shape';
  const lists = ['origins', 'dots', 'places', 'seen'].map((k) =>
    st.get(k) === undefined ? [] : st.get(k),
  );
  if (!lists.every(Array.isArray)) return 'stamps-shape';
  const [origins, dots, places, seen] = lists as unknown[][];
  if (
    places.length > dots.length + 1 ||
    (dots.length > 0 && places.length !== dots.length + 1)
  )
    return 'stamps-shape';
  if (!origins.every(isCleanId) || new Set(origins).size !== origins.length)
    return 'stamps-origins';
  /** `[origin, p, l]` of a write before this one, else what is wrong with it. */
  const wrong = (v: unknown, most: number): 'shape' | 'ahead' | null => {
    if (!Array.isArray(v) || v.length < 3 || v.length > most) return 'shape';
    const [o, p, l] = v as unknown[];
    if (
      !Number.isInteger(o) ||
      !((o as number) in origins) ||
      !Number.isFinite(p) ||
      !Number.isFinite(l)
    )
      return 'shape';
    return hlcAbove(hlc, { p, l } as Hlc) ? null : 'ahead';
  };
  const named = new Set<string>();
  for (const dot of dots) {
    const fault = wrong(dot, 4);
    if (fault === 'shape') return 'stamps-dot';
    const [o, p, l, epoch = 0] = dot as number[];
    if (!Number.isFinite(epoch) || epoch < 0 || epoch > op.epoch)
      return 'stamps-epoch';
    if (fault) return 'stamps-ahead';
    const name = `${o},${p},${l},${epoch}`;
    if (named.has(name)) return 'stamps-dot';
    named.add(name);
  }
  const told = new Set<unknown>();
  for (const at of seen) {
    if (wrong(at, 4)) return 'stamps-seen';
    const [origin, p, , lived = 0] = at as number[];
    // not `p + lived`, which can round up past the clock
    const most = hlc.p - p;
    if (
      told.has(origin) ||
      !Number.isFinite(lived) ||
      lived < 0 ||
      lived > most
    )
      return 'stamps-seen';
    told.add(origin);
  }
  for (const list of places) {
    if (!Array.isArray(list)) return 'stamps-place';
    // several writes can stand at one place, but none twice
    const taken = new Set<string>();
    for (const place of list as unknown[]) {
      if (!Array.isArray(place)) return 'stamps-place';
      const [row, ...keys] = place as unknown[];
      if (place.length) {
        if (!rows || !Number.isInteger(row) || !((row as number) in rows))
          return 'stamps-place';
        // a field that held `undefined` is gone after JSON, so the last key may lack; what is around
        // it may not, which bounds how deep a place can be
        let at = rows[row as number];
        for (const key of keys) {
          if (typeof key !== 'string' || !isRecord(at)) return 'stamps-place';
          at = Object.hasOwn(at, key) ? at[key] : undefined;
        }
      }
      const name = JSON.stringify(place.length ? [row, ...keys] : []);
      if (taken.has(name)) return 'stamps-place';
      taken.add(name);
    }
  }
  return null;
}

/**
 * Deterministic, total well-formedness check for a received envelope: returns a short reason string
 * when it must be rejected WHOLE, or `null` when it is well-formed. It reads only the envelope, so
 * the relay and every client accept or reject a given envelope identically. This is the STRUCTURAL
 * TWIN of the client's `validateEnvelope` in @mmstack/primitives; the two must stay byte-identical
 * in their accept/reject decisions (a parity property in the mesh client spec pins this). It
 * validates SHAPE, not authority: authority and access control stay in the relay's policy check.
 * A version must be a safe integer above 0 and an epoch one of 0 or more. A cite is checked for its
 * shape, and a cite of the envelope's own origin above the envelope's own stamp is rejected. A `delete` whose last segment is a number (an array index) is rejected
 * `'index-delete'`: a length change travels as a whole-array write. Stamps of an array (`st`) that
 * name no origin, write or place there is are rejected with a reason that begins with `'stamps'`; only
 * their shape is checked, not whether they are true. Last, a seed mark: present,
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
    const fault = stampsFault(op, env.hlc);
    if (fault) return fault;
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
