import { afterEach, describe, expect, it, vi } from "vitest";
import { filtersFromUrl, filtersToUrl, NO_FILTERS, toEventQuery } from "./search";

describe("filters in the URL", () => {
  it("reads text and dates from the query string", () => {
    expect(filtersFromUrl("?q=jazz&from=2027-01-10&to=2027-01-12")).toEqual({
      q: "jazz",
      from: "2027-01-10",
      to: "2027-01-12",
    });
    expect(filtersFromUrl("")).toEqual(NO_FILTERS);
  });

  it("writes only what is set, and nothing at all without filters", () => {
    expect(filtersToUrl({ q: "jazz", from: "2027-01-10", to: "2027-01-12" })).toBe(
      "?q=jazz&from=2027-01-10&to=2027-01-12",
    );
    expect(filtersToUrl({ ...NO_FILTERS, to: "2027-01-12" })).toBe("?to=2027-01-12");
    expect(filtersToUrl({ ...NO_FILTERS, q: "   " })).toBe("");
    expect(filtersToUrl(NO_FILTERS)).toBe("");
  });

  it("gives back any text unchanged, except for spaces around it", () => {
    for (const q of ["100% & more", "a+b=c?#", "Soirée 字", "%E0%A4%A"]) {
      expect(filtersFromUrl(filtersToUrl({ ...NO_FILTERS, q: ` ${q} ` })).q, q).toBe(q);
    }
  });

  it("ignores dates that aren't real days: anyone can write a URL", () => {
    for (const day of ["tomorrow", "2027-02-30", "2027-13-01", "2027-1-5", "0000-01-01", "99999-01-01", "2027-01-10T10:00"]) {
      expect(filtersFromUrl(`?q=jazz&from=${day}&to=${day}`), day).toEqual({ ...NO_FILTERS, q: "jazz" });
    }
    expect(filtersFromUrl("?q=%E0%A4%A&from=%").from).toBe("");
  });

  it("ignores parameters it doesn't know", () => {
    expect(filtersFromUrl("?utm_source=mail")).toEqual(NO_FILTERS);
  });
});

describe("toEventQuery", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const now = new Date("2027-01-05T15:30:00Z");
  const query = (filters: Partial<typeof NO_FILTERS>, at = now) => toEventQuery({ ...NO_FILTERS, ...filters }, at);

  it("sends no dates when neither is set, so the API's own 'upcoming' (and its cache) is used", () => {
    expect(query({})).toEqual({ ok: true, query: {} });
    expect(query({ q: "jazz" })).toEqual({ ok: true, query: { q: "jazz" } });
  });

  it("from starts at the viewer's midnight; to runs until the midnight after that day", () => {
    vi.stubEnv("TZ", "Europe/Paris");

    expect(query({ from: "2027-01-10", to: "2027-01-12" })).toEqual({
      ok: true,
      query: { from: "2027-01-09T23:00:00.000Z", to: "2027-01-12T23:00:00.000Z" },
    });
  });

  it("one day can be both from and to", () => {
    vi.stubEnv("TZ", "America/New_York");

    expect(query({ from: "2027-01-10", to: "2027-01-10" })).toEqual({
      ok: true,
      query: { from: "2027-01-10T05:00:00.000Z", to: "2027-01-11T05:00:00.000Z" },
    });
  });

  it("covers the whole day when the clocks change: 23 hours in spring, 25 in autumn", () => {
    vi.stubEnv("TZ", "Europe/Paris");

    expect(query({ from: "2027-03-28", to: "2027-03-28" })).toEqual({
      ok: true,
      query: { from: "2027-03-27T23:00:00.000Z", to: "2027-03-28T22:00:00.000Z" },
    });
    expect(query({ from: "2027-10-31", to: "2027-10-31" })).toEqual({
      ok: true,
      query: { from: "2027-10-30T22:00:00.000Z", to: "2027-10-31T23:00:00.000Z" },
    });
  });

  it("copes with a day that has no midnight (in Cairo the clocks jump from 00:00 to 01:00)", () => {
    vi.stubEnv("TZ", "Africa/Cairo");

    expect(query({ from: "2027-04-30", to: "2027-04-30" })).toEqual({
      ok: true,
      query: { from: "2027-04-29T22:00:00.000Z", to: "2027-04-30T21:00:00.000Z" },
    });
  });

  it("never asks for the past: a to alone, and a from of today or earlier, start now", () => {
    vi.stubEnv("TZ", "UTC");
    const expected = { ok: true, query: { from: now.toISOString(), to: "2027-01-11T00:00:00.000Z" } };

    expect(query({ to: "2027-01-10" })).toEqual(expected);
    expect(query({ from: "2027-01-05", to: "2027-01-10" })).toEqual(expected);
    expect(query({ from: "2020-01-01", to: "2027-01-10" })).toEqual(expected);
  });

  it("the rest of today can be searched", () => {
    vi.stubEnv("TZ", "UTC");

    expect(query({ to: "2027-01-05" })).toEqual({
      ok: true,
      query: { from: now.toISOString(), to: "2027-01-06T00:00:00.000Z" },
    });
  });

  it("explains dates that can't match anything", () => {
    vi.stubEnv("TZ", "UTC");

    expect(query({ from: "2027-01-12", to: "2027-01-10" })).toEqual({
      ok: false,
      problem: "The “to” date is before the “from” date.",
    });
    expect(query({ to: "2027-01-04" })).toEqual({ ok: false, problem: "The “to” date is in the past." });
    expect(query({ from: "2027-01-01", to: "2027-01-04" })).toEqual({
      ok: false,
      problem: "The “to” date is in the past.",
    });
  });
});
