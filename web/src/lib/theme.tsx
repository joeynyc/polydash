import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';

export type ThemeId = 'dark' | 'oled' | 'light' | 'white';

export const THEMES: { id: ThemeId; label: string; swatch: string; metaColor: string }[] = [
  { id: 'dark', label: 'Dark', swatch: '#0a0c0f', metaColor: '#0a0c0f' },
  { id: 'oled', label: 'OLED', swatch: '#000000', metaColor: '#000000' },
  { id: 'light', label: 'Light', swatch: '#dce0e7', metaColor: '#dce0e7' },
  { id: 'white', label: 'White', swatch: '#ffffff', metaColor: '#f3f4f6' },
];

const STORAGE_KEY = 'polydash-theme';

interface ThemeContextValue {
  theme: ThemeId;
  setTheme: (theme: ThemeId) => void;
  cycleTheme: () => void;
}

const ThemeContext = createContext<ThemeContextValue>({
  theme: 'dark',
  setTheme: () => {},
  cycleTheme: () => {},
});

function readInitialTheme(): ThemeId {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved === 'dark' || saved === 'oled' || saved === 'light' || saved === 'white') {
      return saved;
    }
  } catch {
    // ignore storage errors
  }
  return 'dark';
}

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  const [theme, setThemeState] = useState<ThemeId>(readInitialTheme);

  const applyTheme = useCallback((next: ThemeId) => {
    document.documentElement.setAttribute('data-theme', next);
    const meta = document.querySelector('meta[name="theme-color"]');
    const info = THEMES.find((t) => t.id === next);
    if (meta && info) {
      meta.setAttribute('content', info.metaColor);
    }
    try {
      localStorage.setItem(STORAGE_KEY, next);
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    applyTheme(theme);
  }, [theme, applyTheme]);

  const setTheme = useCallback((next: ThemeId) => {
    setThemeState(next);
  }, []);

  const cycleTheme = useCallback(() => {
    setThemeState((prev) => {
      const idx = THEMES.findIndex((t) => t.id === prev);
      return THEMES[(idx + 1) % THEMES.length].id;
    });
  }, []);

  return (
    <ThemeContext.Provider value={{ theme, setTheme, cycleTheme }}>
      {children}
    </ThemeContext.Provider>
  );
}

export function useTheme() {
  return useContext(ThemeContext);
}
