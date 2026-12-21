type Level = "info" | "warn" | "error";
type Fields = Record<string, unknown>;

export type Logger = Record<Level, (msg: string, fields?: Fields) => void>;

type LoggerOptions = {
  write?: (line: string) => void;
  now?: () => Date;
};

// Any key containing one of these words is replaced before it is written,
// e.g. "password", "password_hash", "accessToken", "Authorization", "JWT_SECRET".
const SENSITIVE_KEY_PARTS = ["password", "token", "authorization", "secret"];

function isSensitive(key: string): boolean {
  const lower = key.toLowerCase();
  return SENSITIVE_KEY_PARTS.some((part) => lower.includes(part));
}

// Returns a redacted copy; the caller's object is never modified.
function redact(value: unknown, seen: WeakSet<object>): unknown {
  if (value instanceof Error) {
    const error: Fields = { name: value.name, message: value.message, stack: value.stack };
    // Node and pg put the useful part in `code` (e.g. ECONNREFUSED, 23505).
    if ("code" in value) error.code = value.code;
    // e.g. connecting to "localhost" fails on both IPv6 and IPv4 at once.
    if (value instanceof AggregateError) error.errors = value.errors.map((inner) => redact(inner, seen));
    return error;
  }
  if (typeof value !== "object" || value === null) return value;
  if (seen.has(value)) return "[Circular]";
  seen.add(value);

  if (Array.isArray(value)) return value.map((item) => redact(item, seen));

  const copy: Fields = {};
  for (const [key, item] of Object.entries(value)) {
    copy[key] = isSensitive(key) ? "[REDACTED]" : redact(item, seen);
  }
  return copy;
}

// One JSON object per line ("JSON lines"), so log tools can parse and search it.
export function createLogger(options: LoggerOptions = {}): Logger {
  const write = options.write ?? ((line: string) => process.stdout.write(line + "\n"));
  const now = options.now ?? (() => new Date());

  const log = (level: Level) => (msg: string, fields: Fields = {}) => {
    // Fields go first so they can never overwrite time, level or msg.
    const entry = { ...(redact(fields, new WeakSet()) as Fields), time: now().toISOString(), level, msg };
    write(JSON.stringify(entry));
  };

  return { info: log("info"), warn: log("warn"), error: log("error") };
}
