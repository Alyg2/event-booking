import { describe, expect, it } from "vitest";
import { passwordHint } from "./passwords";

describe("passwordHint", () => {
  it("says how many characters are missing", () => {
    expect(passwordHint("abc")).toEqual({ level: "weak", text: "Too short: 5 more characters needed." });
    expect(passwordHint("abcdefg")).toEqual({ level: "weak", text: "Too short: 1 more character needed." });
  });

  it("calls one repeated character or two weak, however long", () => {
    expect(passwordHint("aaaaaaaaaaaaaaaaaaaa").level).toBe("weak");
    expect(passwordHint("abababababababab").level).toBe("weak");
  });

  it("rewards length, not symbols", () => {
    expect(passwordHint("P@ssw0rd!").level).toBe("okay");
    expect(passwordHint("three unrelated words").level).toBe("good");
  });

  it("warns above bcrypt's 72 bytes, counting bytes", () => {
    expect(passwordHint("ab c".repeat(18)).level).toBe("good"); // 72 bytes
    expect(passwordHint("ab c".repeat(18) + "d")).toEqual({ level: "weak", text: "Too long: please use a shorter one." });
    expect(passwordHint("é😀x".repeat(11)).level).toBe("weak"); // 44 characters, 77 bytes
  });
});
