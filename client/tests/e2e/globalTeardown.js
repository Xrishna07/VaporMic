import { cleanupE2eResources, readE2eState } from './support/e2eEnv.js';

export default async function globalTeardown() {
  const state = readE2eState();
  if (!state) {
    return;
  }
  await cleanupE2eResources(state);
}
