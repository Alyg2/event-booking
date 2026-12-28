import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

// Where the e2e server writes its emails (EMAIL_FILE_DIR), one file each.
export const EMAIL_DIR = join(__dirname, ".emails");

// Waits up to 5 s for an email to this address (with this text in it, if given)
// and returns the newest one, headers included. Use a new address per test, so
// tests can't mix up emails.
export async function latestEmailTo(address: string, containing = ""): Promise<string> {
  for (let attempt = 0; attempt < 50; attempt++) {
    // The folder only exists once the first email was sent.
    const names = await readdir(EMAIL_DIR).catch((): string[] => []);
    // File names start with the time.
    for (const name of names.sort().reverse()) {
      const email = await readFile(join(EMAIL_DIR, name), "utf8");
      if (email.startsWith(`To: ${address}\n`) && email.includes(containing)) return email;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`No email to ${address} arrived within 5 s`);
}
