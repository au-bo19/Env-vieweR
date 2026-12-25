/** Colors and fonts from the theme CSS variables of VS Code. The module reads them again when the theme changes. */

export interface Theme {
  bg: string;
  fg: string;
  dim: string;
  missing: string;
  nan: string;
  lineNo: string;
  headerBg: string;
  headerFg: string;
  grid: string;
  stripe: string;
  placeholder: string;
  /**
   * Selected cells use the list selection pairs of VS Code, because each pair is readable together. The grid uses the
   * active pair while it has the focus, and the inactive pair at other times. (The selection color of the editor is
   * designed for a position behind code text. In some themes, it is opaque or almost the same as the text color.)
   */
  selection: string;
  selectionFg: string;
  selectionInactive: string;
  selectionInactiveFg: string;
  selectionHeader: string;
  focus: string;
  link: string;
  thumb: string;
  thumbHover: string;
  thumbActive: string;
  /** Fonts, as canvas font strings. */
  text: string;
  textItalic: string;
  mono: string;
  monoItalic: string;
  bold: string;
  small: string;
  /** Pixel sizes from the fonts. */
  fontPx: number;
  rowH: number;
  headerH: number;
}

export function readTheme(): Theme {
  const css = getComputedStyle(document.documentElement);
  const body = getComputedStyle(document.body);
  const v = (name: string, fallback: string) => (css.getPropertyValue(name) || body.getPropertyValue(name) || '').trim() || fallback;
  const px = (name: string, fallback: number) => {
    const n = parseFloat(v(name, ''));
    return Number.isFinite(n) && n > 4 ? n : fallback;
  };
  const uiFamily = v('--vscode-font-family', 'system-ui, -apple-system, "Segoe UI", sans-serif');
  const monoFamily = v('--vscode-editor-font-family', 'Consolas, "Courier New", monospace');
  const uiPx = px('--vscode-font-size', 13);
  const monoPx = px('--vscode-editor-font-size', uiPx);
  const fontPx = Math.round(Math.min(uiPx, monoPx + 1));
  const rowH = Math.max(18, Math.round(fontPx * 1.7));
  const fg = v('--vscode-editor-foreground', '#d4d4d4');
  // High-contrast themes do not set the list selection backgrounds and use an outline instead. For these
  // themes, use the selection pair of the editor, whose foreground such themes set.
  const activeBg = v('--vscode-list-activeSelectionBackground', '');
  const inactiveBg = v('--vscode-list-inactiveSelectionBackground', '');
  const editorSel = v('--vscode-editor-selectionBackground', 'rgba(38,79,120,0.6)');
  const editorSelFg = v('--vscode-editor-selectionForeground', fg);
  return {
    bg: v('--vscode-editor-background', '#1e1e1e'),
    fg,
    dim: v('--vscode-descriptionForeground', '#9d9d9d'),
    missing: v('--vscode-disabledForeground', v('--vscode-descriptionForeground', '#8b8b8b')),
    nan: v('--vscode-editorWarning-foreground', v('--vscode-errorForeground', '#cca700')),
    lineNo: v('--vscode-editorLineNumber-foreground', '#858585'),
    headerBg: v('--vscode-editorGroupHeader-tabsBackground', v('--vscode-sideBar-background', '#252526')),
    headerFg: v('--vscode-foreground', '#cccccc'),
    grid: v('--vscode-editorGroup-border', v('--vscode-panel-border', 'rgba(128,128,128,0.35)')),
    stripe: 'rgba(128,128,128,0.045)',
    placeholder: 'rgba(128,128,128,0.16)',
    selection: activeBg || editorSel,
    selectionFg: activeBg ? v('--vscode-list-activeSelectionForeground', fg) : editorSelFg,
    selectionInactive: inactiveBg || activeBg || editorSel,
    selectionInactiveFg: inactiveBg ? v('--vscode-list-inactiveSelectionForeground', fg)
      : activeBg ? v('--vscode-list-activeSelectionForeground', fg) : editorSelFg,
    selectionHeader: v('--vscode-list-inactiveSelectionBackground', 'rgba(128,128,128,0.25)'),
    focus: v('--vscode-focusBorder', '#007fd4'),
    link: v('--vscode-textLink-foreground', '#3794ff'),
    thumb: v('--vscode-scrollbarSlider-background', 'rgba(121,121,121,0.4)'),
    thumbHover: v('--vscode-scrollbarSlider-hoverBackground', 'rgba(100,100,100,0.7)'),
    thumbActive: v('--vscode-scrollbarSlider-activeBackground', 'rgba(191,191,191,0.4)'),
    text: `${fontPx}px ${uiFamily}`,
    textItalic: `italic ${fontPx}px ${uiFamily}`,
    mono: `${fontPx}px ${monoFamily}`,
    monoItalic: `italic ${fontPx}px ${monoFamily}`,
    bold: `600 ${fontPx}px ${uiFamily}`,
    small: `${Math.max(9, fontPx - 2)}px ${uiFamily}`,
    fontPx,
    rowH,
    headerH: Math.round(rowH * 1.75),
  };
}

/** Calls `onChange` when VS Code changes the theme (VS Code writes the CSS variables and body classes again). */
export function watchTheme(onChange: () => void): void {
  let pending = false;
  const fire = () => {
    if (pending) return;
    pending = true;
    requestAnimationFrame(() => {
      pending = false;
      onChange();
    });
  };
  const mo = new MutationObserver(fire);
  mo.observe(document.documentElement, { attributes: true, attributeFilter: ['style', 'class'] });
  mo.observe(document.body, { attributes: true, attributeFilter: ['class', 'data-vscode-theme-id'] });
}
