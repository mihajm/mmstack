import { type TestProject } from 'vitest/node';

import { startRelay } from './relay-server';

export default async function setup(project: TestProject) {
  const relay = await startRelay();
  project.provide('relayPort', relay.port);
  return () => relay.close();
}
