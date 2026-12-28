const ENTITIES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => ENTITIES[char] ?? char);
}

// Makes the HTML part of an email from its plain text. Every piece is escaped,
// so names and titles typed by users can never become markup.
//
// Only links to our own site become clickable: an event title is written by a
// stranger, and shouldn't put a link of theirs in an email from us. The slash
// after appUrl matters: it stops "https://our-site.dev.evil.com" from matching.
export function textToHtml(text: string, appUrl: string): string {
  return text
    .split(/(\s+)/) // the brackets keep the spaces and line breaks in the list
    .map((word) => {
      const safe = escapeHtml(word);
      return word.startsWith(`${appUrl}/`) ? `<a href="${safe}">${safe}</a>` : safe;
    })
    .join("")
    .replaceAll("\n", "<br>\n");
}
