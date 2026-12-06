// Page themes in the spirit of e-reader "appearance" menus.
// pdf.js recolors text and line art with `pageColors`; photos keep their real colors.
export const THEMES = {
  original: { label: "Original", ui: "light", colors: null, swatch: ["#ffffff", "#111111"] },
  paper:    { label: "Paper",    ui: "light", colors: { background: "#f8f4ec", foreground: "#232019" }, swatch: ["#f8f4ec", "#232019"] },
  sepia:    { label: "Sepia",    ui: "sepia", colors: { background: "#f1e4c8", foreground: "#4b3622" }, swatch: ["#f1e4c8", "#4b3622"] },
  calm:     { label: "Calm",     ui: "sepia", colors: { background: "#dcd5c6", foreground: "#33302b" }, swatch: ["#dcd5c6", "#33302b"] },
  quiet:    { label: "Quiet",    ui: "dark",  colors: { background: "#4a4a4d", foreground: "#d8d8dc" }, swatch: ["#4a4a4d", "#d8d8dc"] },
  night:    { label: "Night",    ui: "dark",  colors: { background: "#1d1d20", foreground: "#e4e4e8" }, swatch: ["#1d1d20", "#e4e4e8"] },
  black:    { label: "Black",    ui: "black", colors: { background: "#000000", foreground: "#c9c9ce" }, swatch: ["#000000", "#c9c9ce"] },
  auto:     { label: "Auto",     ui: "auto",  colors: null, swatch: ["#ffffff", "#1d1d20"] },
};

// "Auto" follows the system: Original by day, Night when Windows is in dark mode.
export function resolveTheme(name) {
  if (name !== "auto") return THEMES[name] || THEMES.original;
  return matchMedia("(prefers-color-scheme: dark)").matches ? THEMES.night : THEMES.original;
}
