import { describe, expect, test } from "bun:test";
import { HQ_CSS, themeCookie, themeHead, themeOf } from "../src/theme";

const u = (q = "") => new URL(`https://forms.movesmethodtest.com/home${q}`);

describe("theme", () => {
  test("HQ's ?theme= wins, then the cookie, else light", () => {
    expect(themeOf(u("?theme=dark"), "hq_theme=light")).toEqual({ theme: "dark", fromUrl: true });
    expect(themeOf(u(), "a=1; hq_theme=dark")).toEqual({ theme: "dark", fromUrl: false });
    expect(themeOf(u("?theme=purple"), null)).toEqual({ theme: "light", fromUrl: false });
    expect(themeOf(u(), "hq_theme=<x>")).toEqual({ theme: "light", fromUrl: false });
  });

  test("the cookie keeps it a year on this site only", () => {
    expect(themeCookie("dark")).toBe("hq_theme=dark; Path=/; Max-Age=31536000; Secure; SameSite=Lax");
  });

  test("dark adds hq-dark; light only hq", () => {
    expect(themeHead("dark")).toContain('"hq hq-dark"');
    expect(themeHead("light")).toContain('"hq"');
    expect(themeHead("light")).not.toContain("hq-dark");
  });

  test("the form preview keeps the form's own light colours in dark mode", () => {
    expect(HQ_CSS).toContain("html.hq-dark .form-editor-preview>div{");
    expect(HQ_CSS).toContain("--color-white:#1A1D21");
  });
});
