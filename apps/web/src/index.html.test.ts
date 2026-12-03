import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

describe("index.html", () => {
  it('statically carries class="dark" on <html>, so the very first paint is dark -- before React, main.tsx or App\'s effect ever runs', () => {
    // App.tsx's useEffect (see src/App.test.tsx's "renders in dark mode by
    // default" test) only guarantees the .dark class once React has
    // mounted and committed an effect. In the real app, index.html is what
    // the browser paints from first; without this static class, there
    // would be a real light-then-dark flash on every load, and the
    // App-level test alone would not catch its accidental removal.
    const html = fs.readFileSync(path.resolve(__dirname, "../index.html"), "utf-8");
    expect(html).toMatch(/<html[^>]*\bclass="dark"[^>]*>/);
  });
});
