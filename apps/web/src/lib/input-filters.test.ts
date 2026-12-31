import { describe, expect, it } from "vitest";
import { digitsInput, emailInput, mobileInput, personNameInput } from "./input-filters";

describe("mobileInput", () => {
  it("keeps digits only and never more than 10", () => {
    expect(mobileInput("98a76b5")).toBe("98765");
    expect(mobileInput("abcdef")).toBe("");
    expect(mobileInput("98765432109876")).toBe("9876543210");
    expect(mobileInput("९८७६५")).toBe(""); // other-script digits are not accepted
  });
  it("typing one digit at a time works, including a number that starts with 91", () => {
    let v = ""; for (const ch of "9198765432") v = mobileInput(v + ch);
    expect(v).toBe("9198765432");
  });
  it("a pasted number with +91, 91 or 0 in front becomes the plain 10 digits", () => {
    for (const p of ["+91 98765 43210", "+919876543210", "91 98765-43210", "919876543210", "098765 43210", "(98765) 43210"]) expect(mobileInput(p)).toBe("9876543210");
  });
  it("does nothing harmful with odd input", () => {
    expect(mobileInput(undefined as any)).toBe("");
    expect(mobileInput("<script>alert(1)</script>")).toBe("1");
    expect(mobileInput("' OR 1=1 --")).toBe("11");
  });
});

describe("digitsInput", () => {
  it("digits only, capped", () => { expect(digitsInput("4a5b6c0d0e1f2g3", 6)).toBe("456001"); expect(digitsInput("", 6)).toBe(""); });
});

describe("personNameInput", () => {
  it("allows letters, spaces and . ' -, in any language", () => {
    expect(personNameInput("Arjun Mehta")).toBe("Arjun Mehta");
    expect(personNameInput("O'Brien-Smith Jr.")).toBe("O'Brien-Smith Jr.");
    expect(personNameInput("अर्जुन मेहता")).toBe("अर्जुन मेहता");
    expect(personNameInput("José Núñez")).toBe("José Núñez");
  });
  it("removes digits, symbols and markup, leading junk and double spaces", () => {
    expect(personNameInput("Arj4un 99")).toBe("Arjun ");
    expect(personNameInput("<b>Bob</b>")).toBe("bBobb"); // the < > / are gone: nothing that could be markup is left
    expect(personNameInput("  -.Raj   Kumar")).toBe("Raj Kumar");
    expect(personNameInput("Robert'); DROP TABLE users;--")).not.toMatch(/[();<>$={}\[\]\\/]/); // brackets, ; and operators cannot be typed (names go through safe queries anyway)
  });
  it("is capped", () => { expect(personNameInput("a".repeat(80), 50)).toHaveLength(50); });
});

describe("emailInput", () => {
  it("removes spaces and hidden characters and caps the length", () => {
    expect(emailInput(" a b@c.com\n")).toBe("ab@c.com");
    expect(emailInput("x".repeat(300))).toHaveLength(254);
  });
});
