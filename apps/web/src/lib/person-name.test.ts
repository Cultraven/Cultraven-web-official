import { describe, expect, it } from "vitest";
import { personNameSchema } from "./person-name";

const ok = (v: unknown, max?: number, min?: number) => personNameSchema("Name", max, min).safeParse(v);

describe("personNameSchema", () => {
  it.each(["Arjun", "Mehta", "O'Brien", "Anne-Marie", "Jr.", "José Núñez", "अर्जुन मेहता", "李 雷", "D’Souza", "Al Rashid"])("accepts %s", (n) => {
    const r = ok(n); expect(r.success).toBe(true);
  });
  it.each(["Arj4un", "12345", "<b>Bob</b>", "Bob; DROP TABLE", "{$ne:1}", "a@b.com", "-Raj", "'Raj", "R%aj", "Raj_Kumar", "😀"])("refuses %s", (n) => {
    expect(ok(n).success).toBe(false);
  });
  it("tidies spaces and turns line breaks into spaces (no header or log forging)", () => {
    expect(ok("  Raj   Kumar ").success && (ok("  Raj   Kumar ") as any).data).toBe("Raj Kumar");
    expect((ok("Raj\r\nBcc: x@y.z") as any).success).toBe(false); // the colon and @ are not letters
    expect((ok("Raj\nKumar") as any).data).toBe("Raj Kumar");
  });
  it("respects the length limits", () => {
    expect(ok("a".repeat(51)).success).toBe(false);
    expect(ok("a".repeat(50)).success).toBe(true);
    expect(ok("A", 50, 2).success).toBe(false);
    expect(ok("", 50).success).toBe(false);
    expect(ok(null).success).toBe(false);
    expect(ok({ $ne: 1 }).success).toBe(false);
    expect(ok(["Raj"]).success).toBe(false);
  });
});
