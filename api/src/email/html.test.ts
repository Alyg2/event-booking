import { describe, expect, it } from "vitest";
import { textToHtml } from "./html.js";

const APP_URL = "https://site.dev";

describe("textToHtml", () => {
  it("escapes everything, so a name or title can never become markup", () => {
    const html = textToHtml(`<img src=x onerror="alert(1)"> & 'friends'`, APP_URL);

    expect(html).toBe("&lt;img src=x onerror=&quot;alert(1)&quot;&gt; &amp; &#39;friends&#39;");
  });

  it("keeps line breaks", () => {
    expect(textToHtml("Hi Ada,\n\nBye", APP_URL)).toBe("Hi Ada,<br>\n<br>\nBye");
  });

  it("makes links to our own site clickable, escaped too", () => {
    expect(textToHtml('Open\nhttps://site.dev/a?b=1&c="2#token=x\nsoon', APP_URL)).toBe(
      "Open<br>\n" +
        '<a href="https://site.dev/a?b=1&amp;c=&quot;2#token=x">https://site.dev/a?b=1&amp;c=&quot;2#token=x</a>' +
        "<br>\nsoon",
    );
  });

  // An event title is written by a stranger: it must not put their link in our email.
  it.each(["https://evil.dev/login", "https://site.dev.evil.dev/", "https://site.dev@evil.dev/", "javascript:alert(1)"])(
    "leaves %s as plain text",
    (link) => {
      expect(textToHtml(`Party ${link}`, APP_URL)).toBe(`Party ${link}`);
    },
  );
});
