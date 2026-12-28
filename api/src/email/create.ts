import type { Config } from "../config.js";
import type { Logger } from "../logger.js";
import { createBrevoSender } from "./brevo.js";
import { createFolderSender } from "./folder.js";
import type { EmailSender } from "./sender.js";

type EmailConfig = Pick<Config, "BREVO_API_KEY" | "EMAIL_FROM" | "EMAIL_FILE_DIR" | "APP_URL">;

// Picks the sender from the settings, once at startup, and logs the choice.
// config.ts has already refused half-filled combinations.
export function createEmailSender(config: EmailConfig, logger: Logger): EmailSender {
  if (config.BREVO_API_KEY && config.EMAIL_FROM && config.APP_URL) {
    logger.info("email is on: Brevo");
    return createBrevoSender({ apiKey: config.BREVO_API_KEY, from: config.EMAIL_FROM, appUrl: config.APP_URL });
  }
  if (config.EMAIL_FILE_DIR) {
    logger.info("email is on: written to files, not sent", { dir: config.EMAIL_FILE_DIR });
    return createFolderSender(config.EMAIL_FILE_DIR);
  }
  // The app must also run without an email account (a fresh clone, or before
  // the Brevo key is added), so this is a warning and not a failed start.
  logger.warn("email is off: set BREVO_API_KEY or EMAIL_FILE_DIR to turn it on");
  return { send: async () => {} };
}
