// Page themes in the spirit of e-reader "appearance" menus.
// pdf.js recolors text and line art with `pageColors`; photos keep their real colors.
export const THEMES = {
  original: { label: "Original", ui: "light", colors: null, swatch: ["#ffffff", "#111111"] },
  sepia:    { label: "Sepia",    ui: "sepia", colors: { background: "#f1e4c8", foreground: "#4b3622" }, swatch: ["#f1e4c8", "#4b3622"] },
  night:    { label: "Night",    ui: "dark",  colors: { background: "#1d1d20", foreground: "#e4e4e8" }, swatch: ["#1d1d20", "#e4e4e8"] },
  black:    { label: "Black",    ui: "black", colors: { background: "#000000", foreground: "#c9c9ce" }, swatch: ["#000000", "#c9c9ce"] },
  auto:     { label: "Auto",     ui: "auto",  colors: null, swatch: ["#ffffff", "#1d1d20"] },
};

// Themes that were offered before and are now folded into the nearest remaining one.
const RETIRED = { paper: "original", calm: "sepia", quiet: "night" };
export const themeName = (name) => RETIRED[name] || (THEMES[name] ? name : "original");

// "Auto" follows the system: Original by day, Night when Windows is in dark mode.
export function resolveTheme(name) {
  if (name !== "auto") return THEMES[themeName(name)];
  return matchMedia("(prefers-color-scheme: dark)").matches ? THEMES.night : THEMES.original;
}
