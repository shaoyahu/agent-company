import type { CSSProperties } from 'react';
import { THEMES, resolveTheme, type ThemeId } from '../../theme/themes';

interface ThemePickerProps {
  value: ThemeId;
  onChange: (theme: ThemeId) => void;
}

const PREVIEW: Record<ThemeId, Record<string, string>> = {
  console: {
    '--preview-canvas': '#f0f2ec',
    '--preview-surface': '#fbfcf8',
    '--preview-card': '#e7ebe5',
    '--preview-nav': '#111713',
    '--preview-line': '#aeb8af',
    '--preview-text': '#141916',
    '--preview-muted': '#78837b',
    '--preview-accent': '#c8f15a',
    '--preview-shadow': 'none',
  },
  workspace: {
    '--preview-canvas': '#f3eee4',
    '--preview-surface': '#fffdf8',
    '--preview-card': '#f0e8dc',
    '--preview-nav': '#f8f2e8',
    '--preview-line': '#d8cdbd',
    '--preview-text': '#282019',
    '--preview-muted': '#8a7e70',
    '--preview-accent': '#9b4f27',
    '--preview-shadow': '0 5px 14px rgba(69, 52, 36, .12)',
  },
  terminal: {
    '--preview-canvas': '#08111f',
    '--preview-surface': '#0d1828',
    '--preview-card': '#14243a',
    '--preview-nav': '#050b14',
    '--preview-line': '#3d5777',
    '--preview-text': '#edf4ff',
    '--preview-muted': '#7186a0',
    '--preview-accent': '#58a6ff',
    '--preview-shadow': '0 7px 18px rgba(0, 0, 0, .4)',
  },
};

export function ThemePicker({ value, onChange }: ThemePickerProps) {
  const selected = resolveTheme(value);

  return (
    <div className="theme-picker" role="group" aria-label="界面主题">
      {THEMES.map((theme) => (
        <button
          className="theme-picker__option"
          type="button"
          key={theme.id}
          data-theme-option={theme.id}
          data-selected={selected === theme.id}
          aria-pressed={selected === theme.id}
          onClick={() => onChange(theme.id)}
        >
          <div
            className="theme-picker__preview"
            data-preview-theme={theme.id}
            style={PREVIEW[theme.id] as CSSProperties}
          >
            <div className="theme-picker__preview-shell">
              <div className="theme-picker__preview-nav">
                <span />
                <span />
                <span />
              </div>
              <div className="theme-picker__preview-main">
                <div className="theme-picker__preview-toolbar">
                  <div className="theme-picker__preview-line" />
                  <i />
                </div>
                <div className="theme-picker__preview-blocks">
                  <div className="theme-picker__preview-block" />
                  <div className="theme-picker__preview-block" />
                </div>
              </div>
            </div>
          </div>
          <div className="theme-picker__copy">
            <div className="theme-picker__title">{theme.name}</div>
            <div className="theme-picker__description">{theme.description}</div>
          </div>
        </button>
      ))}
    </div>
  );
}
