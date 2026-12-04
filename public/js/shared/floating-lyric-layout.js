function number(value, fallback, min, max) {
  return Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
}

// Both the native window and its renderer reserve the same unscaled content area.
export function getFloatingLyricLayout(appearance = {}) {
  const vertical = appearance.orientation === 'vertical';
  const baseLength = vertical
    ? Math.round(number(appearance.height, 440, 320, 1600))
    : Math.round(number(appearance.width, 680, 480, 1600));
  const size = Math.round(number(appearance.fontSize, 34, 24, 72));
  const rows = appearance.layout === 'single' ? 1 : 2;
  const auxiliaryLines = Number(appearance.showTranslation !== false) + Number(appearance.showRoma === true);
  const auxiliaryScale = number(appearance.translationScale, 0.4, 0.3, 1);
  const row = Math.ceil(size * 1.2) + 4;
  const auxiliary = auxiliaryLines * (Math.ceil(size * 1.2 * auxiliaryScale) + 2);
  const baseThickness = 30 + rows * (row + auxiliary);
  // Keep padding independent of extra line spacing and shadow room, so neither
  // setting takes space back from the text through a percentage-based inset.
  const baseBlockPadding = Math.min(24, Math.max(14, baseThickness * 0.1 + 8));
  const baseInlinePadding = Math.min(48, Math.max(24, baseLength * 0.05)) + 8;
  const stroke = appearance.strokeEnabled === false ? 0 : number(appearance.strokeWidth, 2, 0, 5);
  const shadow = appearance.shadow !== false && number(appearance.shadowIntensity, 1, 0, 1) > 0;
  const blur = shadow ? number(appearance.shadowBlur, 6, 0, 30) : 0;
  const x = shadow ? Math.abs(number(appearance.shadowOffsetX, 0, -20, 20)) : 0;
  const y = shadow ? Math.abs(number(appearance.shadowOffsetY, 3, -20, 20)) : 0;
  const horizontalRoom = 2 * blur + x + stroke + 4;
  const verticalRoom = 2 * blur + y + stroke + 4;
  const blockPadding = Math.max(baseBlockPadding, vertical ? horizontalRoom : verticalRoom);
  const inlinePadding = Math.max(baseInlinePadding, vertical ? verticalRoom : horizontalRoom);
  const lineGap = number(appearance.lineGap, 4, 0, 60);
  return {
    baseLength,
    blockPadding,
    inlinePadding,
    thickness: Math.ceil(baseThickness + (rows - 1) * (lineGap - 4) + 2 * (blockPadding - baseBlockPadding)),
  };
}
