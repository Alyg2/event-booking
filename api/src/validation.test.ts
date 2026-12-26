import { describe, expect, it } from "vitest";
import { z } from "zod";
import { AppError } from "./errors.js";
import { parse } from "./validation.js";

const schema = z.object({ title: z.string().min(1), seats: z.number().int() });

describe("parse", () => {
  it("returns the parsed value when the input matches", () => {
    expect(parse(schema, { title: "Gig", seats: 3 })).toEqual({ title: "Gig", seats: 3 });
  });

  it("throws 400 VALIDATION_FAILED naming each bad field", () => {
    let caught: unknown;
    try {
      parse(schema, { title: "", seats: "three" });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(AppError);
    expect(caught).toMatchObject({ status: 400, code: "VALIDATION_FAILED" });
    expect((caught as AppError).message).toMatch(/title/);
    expect((caught as AppError).message).toMatch(/seats/);
  });

  it("never echoes the submitted value back", () => {
    expect(() => parse(z.object({ password: z.string().max(3) }), { password: "hunter2" })).toThrow(
      expect.objectContaining({ message: expect.not.stringContaining("hunter2") }),
    );
  });

  it("treats a missing body as invalid, not as a crash", () => {
    expect(() => parse(schema, undefined)).toThrow(expect.objectContaining({ code: "VALIDATION_FAILED" }));
  });
});
