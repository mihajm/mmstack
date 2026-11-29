// The core's internals that the addon's tests read; reached by an alias for tests only, never built or published.
export { toolFiles } from './lib/envkey';
export { NATIVE_FACTS } from './lib/facts.support';
export { knownGlobals } from './lib/forms';
export type * as Parsing from './lib/parse';
export { alibi } from './lib/plugin';
export type { Resolution } from './lib/resolve';
export { Session } from './lib/run';
export { summarize } from './lib/summary';
export { main } from './lib/why';
export { envPart } from './lib/words';
