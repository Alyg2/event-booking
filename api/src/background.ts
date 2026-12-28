import type { Logger } from "./logger.js";

// Work that goes on after the response was sent, e.g. sending an email.
//
// Kept in memory only: if the process crashes, the work is lost. Fine for an
// email the user can ask for again; anything that must happen belongs in the
// database (an outbox table), not here.
export type Background = {
  // Start the work and return at once. A failure is logged under this name.
  run(name: string, work: () => Promise<void>): void;
  // Resolves when no work is left: used at shutdown, and by tests.
  idle(): Promise<void>;
};

export function createBackground(logger: Logger): Background {
  const running = new Set<Promise<void>>();

  // Nobody awaits this promise, so nobody could catch its error, and an
  // unhandled rejection stops the whole server. So it never rejects.
  async function runSafely(name: string, work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (err) {
      logger.error("background work failed", { work: name, err });
    }
  }

  return {
    run(name, work) {
      const task = runSafely(name, work);
      running.add(task);
      void task.then(() => running.delete(task));
    },

    async idle() {
      // A loop, because work may start more work.
      while (running.size > 0) await Promise.all(running);
    },
  };
}
