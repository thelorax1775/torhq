export type Theme = "system" | "dark" | "light";

export interface Prefs {
  theme: Theme;
  pollRate: number;
}

export const DEFAULT_PREFS: Prefs = { theme: "system", pollRate: 1 };

const KEY = "torhq.prefs";
const THEMES: Theme[] = ["system", "dark", "light"];

export function loadPrefs(): Prefs {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return { ...DEFAULT_PREFS };
    const parsed = JSON.parse(raw) as Partial<Prefs>;
    return {
      theme: THEMES.includes(parsed.theme as Theme) ? (parsed.theme as Theme) : DEFAULT_PREFS.theme,
      pollRate: typeof parsed.pollRate === "number" && parsed.pollRate >= 1 && parsed.pollRate <= 20
        ? parsed.pollRate
        : DEFAULT_PREFS.pollRate,
    };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

export function savePrefs(prefs: Prefs): void {
  try { localStorage.setItem(KEY, JSON.stringify(prefs)); } catch {  }
}

const LIGHT_QUERY = "(prefers-color-scheme: light)";

export function resolveTheme(theme: Theme): "dark" | "light" {
  if (theme !== "system") return theme;
  return typeof window !== "undefined" && window.matchMedia?.(LIGHT_QUERY).matches ? "light" : "dark";
}

export function applyPrefs(prefs: Prefs, setPollRate: (n: number) => void): void {
  document.documentElement.setAttribute("data-theme", resolveTheme(prefs.theme));
  setPollRate(prefs.pollRate);
}

export function initPrefs(setPollRate: (n: number) => void): void {
  applyPrefs(loadPrefs(), setPollRate);
  window.matchMedia?.(LIGHT_QUERY).addEventListener("change", () => {
    const prefs = loadPrefs();
    if (prefs.theme === "system") applyPrefs(prefs, setPollRate);
  });
}
