/**
 * Applies this app's single dark theme by toggling Tailwind's `.dark` class
 * on the root <html> element (tailwind.config.ts sets `darkMode: "class"`,
 * and src/index.css defines every CSS variable twice -- once under `:root`
 * for light, once under `.dark` -- so flipping this one class is all that's
 * needed for every already-styled component to render correctly).
 *
 * No toggle, no stored preference: nobody has asked for a light/dark switch
 * yet, and index.html already carries `class="dark"` statically so the
 * very first paint is dark with no flash. This function exists so the
 * class is *also* guaranteed from React's side -- which is what makes it
 * possible to assert in a test that renders a component directly, without
 * going through index.html/main.tsx at all. If a toggle is wanted later,
 * this is the one place that needs to grow a parameter and localStorage
 * persistence; nothing else needs to change.
 */
export function applyDarkTheme(): void {
  document.documentElement.classList.add("dark");
}
