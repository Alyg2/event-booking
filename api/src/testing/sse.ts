import http from "node:http";
import type { AddressInfo } from "node:net";

// Test helpers for Server-Sent Events. Supertest waits for the response to
// end, and an SSE response never ends, so these tests use a real server on a
// free port and read the stream chunk by chunk with node:http.

// Start `handler` (an Express app) on a free port. close() also cuts any
// connection still open (SSE streams), so it never hangs.
export async function startServer(
  handler: http.RequestListener,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

// One SSE frame: a comment line (": ping") or a data message.
export type SseFrame = { kind: "comment"; text: string } | { kind: "data"; data: string };

export type SseClient = {
  status: number;
  headers: http.IncomingHttpHeaders;
  // The next frame, in order. Rejects if none arrives within timeoutMs, so a
  // broken test fails with a message instead of hanging.
  next(timeoutMs?: number): Promise<SseFrame>;
  // The next data message, parsed as JSON; comments are skipped.
  nextMessage(timeoutMs?: number): Promise<unknown>;
  // The whole body, for a response that does end (e.g. a JSON 404).
  body(): Promise<string>;
  // Hang up, like a browser tab closing.
  close(): void;
};

// Open GET `url` and resolve once the response headers arrive. By then the
// server has registered the connection (it registers before sending headers).
export function openSse(url: string): Promise<SseClient> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers: { Accept: "text/event-stream" } }, (res) => {
      res.setEncoding("utf8");
      let buffer = "";
      let raw = "";
      let ended = false;
      const frames: SseFrame[] = [];
      const waiters: Array<(frame: SseFrame) => void> = [];

      // Frames are separated by a blank line ("\n\n"). Each line of a frame
      // is either ": comment" or "data: ...".
      function deliver(frame: SseFrame) {
        const waiter = waiters.shift();
        if (waiter) waiter(frame);
        else frames.push(frame);
      }
      res.on("data", (chunk: string) => {
        raw += chunk;
        buffer += chunk;
        let end = buffer.indexOf("\n\n");
        while (end !== -1) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const data: string[] = [];
          for (const line of block.split("\n")) {
            if (line.startsWith(":")) deliver({ kind: "comment", text: line.slice(1).trim() });
            else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
          }
          if (data.length > 0) deliver({ kind: "data", data: data.join("\n") });
          end = buffer.indexOf("\n\n");
        }
      });
      const endedPromise = new Promise<void>((done) => {
        res.on("end", () => {
          ended = true;
          done();
        });
        res.on("close", () => done());
      });

      function next(timeoutMs = 2_000): Promise<SseFrame> {
        const queued = frames.shift();
        if (queued) return Promise.resolve(queued);
        return new Promise((resolveFrame, rejectFrame) => {
          const timer = setTimeout(() => {
            waiters.splice(waiters.indexOf(onFrame), 1);
            rejectFrame(new Error(`no SSE frame within ${timeoutMs} ms`));
          }, timeoutMs);
          function onFrame(frame: SseFrame) {
            clearTimeout(timer);
            resolveFrame(frame);
          }
          waiters.push(onFrame);
        });
      }

      resolve({
        status: res.statusCode ?? 0,
        headers: res.headers,
        next,
        async nextMessage(timeoutMs) {
          for (;;) {
            const frame = await next(timeoutMs);
            if (frame.kind === "data") return JSON.parse(frame.data) as unknown;
          }
        },
        async body() {
          await endedPromise;
          if (!ended) throw new Error("the response was cut off");
          return raw;
        },
        close() {
          req.destroy();
        },
      });
    });
    req.on("error", reject);
  });
}

// Wait until check() is true, re-checking on each turn of the event loop
// (setImmediate, not a timer), e.g. for the server to notice a hang-up.
// Gives up after timeoutMs so a broken test fails instead of hanging.
export async function waitFor(check: () => boolean, timeoutMs = 2_000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error(`condition not met within ${timeoutMs} ms`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}
