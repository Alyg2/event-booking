import type { LiveUpdates } from "../live.js";

// For tests that build an app with createApp directly and never open a
// stream (e.g. health, logging): live updates switched off. publish does
// nothing; opening a stream is a bug in such a test, so it throws.
export function noLiveUpdates(): LiveUpdates {
  return {
    publish: async () => {},
    openStream() {
      throw new Error("live updates are off in this test: use useTestApp()");
    },
    connectionCount: () => 0,
    ready: Promise.resolve(),
    close: async () => {},
  };
}
