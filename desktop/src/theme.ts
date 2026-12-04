export type ThemePreference = "system" | "light" | "dark";

const themeKey = "c2c.desktop.theme";

export function readThemePreference(): ThemePreference {
  try {
    const value = localStorage.getItem(themeKey);
    if (value === "system" || value === "light" || value === "dark") return value;
  } catch {
    // Storage can be unavailable in a browser preview.
  }
  return "dark";
}

export function saveThemePreference(theme: ThemePreference) {
  try {
    localStorage.setItem(themeKey, theme);
  } catch {
    // Keep the preference for the current session.
  }
}
