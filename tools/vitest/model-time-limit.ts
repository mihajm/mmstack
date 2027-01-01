import { vi } from 'vitest';

// Model specs walk many histories, so on a loaded machine the five second default ends sound ones.
// A spec that needs longer sets its own.
vi.setConfig({ testTimeout: 60_000 });
