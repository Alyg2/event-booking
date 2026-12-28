import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { oneLine, type EmailSender } from "./sender.js";

// For development and the end-to-end tests: each email becomes a text file
// instead of being sent. Not printed to the console, because emails contain
// links with tokens and we never log tokens.
export function createFolderSender(dir: string): EmailSender {
  return {
    async send({ to, subject, text }) {
      await mkdir(dir, { recursive: true });
      // Starts with the time, so sorting by name puts the newest last. Windows
      // doesn't allow ":" in names. The UUID keeps two emails apart.
      const time = new Date().toISOString().replace(/[:.]/g, "-");
      await writeFile(join(dir, `${time}-${randomUUID()}.txt`), `To: ${to}\nSubject: ${oneLine(subject)}\n\n${text}`);
    },
  };
}
