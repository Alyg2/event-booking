// Turns the API's errors into sentences for visitors. The API's own messages
// are written for developers ("startsAt: Must be in the future"), and stay
// that way: API clients need the field's real name.

export const CANNOT_REACH_SERVER = "We can't reach the server. Check your connection and try again.";
export const SERVER_PROBLEM = "Something went wrong on our side. Please try again in a moment.";
const BAD_REQUEST = "Something in that request wasn't right. Please reload the page and try again.";

const BY_CODE: Record<string, string> = {
  HTTP_ERROR: SERVER_PROBLEM,
  INTERNAL_ERROR: SERVER_PROBLEM,
  DATABASE_UNAVAILABLE: SERVER_PROBLEM,
  UNAUTHENTICATED: "Your session has ended. Please log in again.",
  INVALID_JSON: BAD_REQUEST,
  INVALID_CURSOR: BAD_REQUEST,
  IDEMPOTENCY_KEY_REQUIRED: BAD_REQUEST,
  IDEMPOTENCY_KEY_REUSED: BAD_REQUEST,
};

// The API's field names, as the forms call them.
const FIELD_LABELS: Record<string, string> = {
  email: "Email",
  password: "Password",
  currentPassword: "Current password",
  newPassword: "New password",
  displayName: "Display name",
  title: "Title",
  description: "Description",
  location: "Location",
  startsAt: "Start time",
  totalSeats: "Number of seats",
  q: "Search text",
};

// One problem, "startsAt: Must be in the future", as a sentence.
function fieldSentence(problem: string): string {
  const colon = problem.indexOf(": ");
  const label = FIELD_LABELS[problem.slice(0, colon)];
  if (!label) return BAD_REQUEST;
  const rule = problem.slice(colon + 2);
  if (rule === "Required") return `${label} is required.`;
  if (rule.startsWith("Must ")) return `${label} m${rule.slice(1)}.`;
  return `Please check the ${label.toLowerCase()}.`;
}

// Codes not listed here (EVENT_FULL, EMAIL_TAKEN...) already come with a
// message written for people.
export function friendlyMessage(code: string, message: string): string {
  // The API joins several problems with "; ".
  if (code === "VALIDATION_FAILED") return message.split("; ").map(fieldSentence).join(" ");
  return BY_CODE[code] ?? message;
}
