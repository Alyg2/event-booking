import type { ErrorRequestHandler } from "express";
import type { Logger } from "./logger.js";

// An error we expect and want the client to see, e.g. 409 EVENT_FULL.
// Anything else that is thrown is treated as a bug and becomes a generic 500.
export class AppError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "AppError";
  }
}

// express.json() throws this when the request body isn't valid JSON.
function isJsonParseError(err: unknown): boolean {
  return typeof err === "object" && err !== null && "type" in err && err.type === "entity.parse.failed";
}

// The one place where errors become responses, so every error has the same shape:
// { "error": { "code": "SNAKE_CASE_CODE", "message": "Human readable" } }
export function errorHandler(logger: Logger): ErrorRequestHandler {
  return (err, req, res, next) => {
    // Too late to send an error body; let Express close the connection.
    if (res.headersSent) return next(err);

    if (err instanceof AppError) {
      res.status(err.status).json({ error: { code: err.code, message: err.message } });
      return;
    }

    if (isJsonParseError(err)) {
      res.status(400).json({ error: { code: "INVALID_JSON", message: "Request body is not valid JSON" } });
      return;
    }

    // Unexpected: log the details for us, but never send them to the client,
    // because messages and stacks can contain internals or secrets.
    logger.error("unhandled error", { err, method: req.method, path: req.path });
    res.status(500).json({ error: { code: "INTERNAL_ERROR", message: "Something went wrong" } });
  };
}
