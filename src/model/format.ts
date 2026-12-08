/**
 * How the editor and viewer write measurements in their own labels. Plans always store meters:
 * these only change what the user reads, e.g. feet and inches for a US host. Each formatter gets
 * the value in the plan's unit and returns the whole label text, unit included.
 */
export interface DisplayFormatters {
  /** A length or height in meters, e.g. `2.6` → `"2.60 m"`. */
  formatLength: (m: number) => string;
  /** An area in square meters, e.g. `12.5` → `"12.5 m²"`. */
  formatArea: (m2: number) => string;
  /** A pipe diameter in meters (as stored in `pipeline.diameter`), e.g. `0.05` → `"50 mm"`. */
  formatDiameter: (m: number) => string;
}

/** Default length label: meters with two decimals (`"2.60 m"`). */
export function formatMeters(m: number): string {
  return `${m.toFixed(2)} m`;
}

/** Default area label: square meters with one decimal (`"12.5 m²"`). */
export function formatSquareMeters(m2: number): string {
  return `${m2.toFixed(1)} m²`;
}

/** Default diameter label: whole millimeters (`0.05` → `"50 mm"`). */
export function formatMillimeters(m: number): string {
  return `${Math.round(m * 1000)} mm`;
}

/** The metric labels the editor and viewer use unless the host passes its own formatters. */
export const DEFAULT_DISPLAY_FORMATTERS: Readonly<DisplayFormatters> = Object.freeze({
  formatLength: formatMeters,
  formatArea: formatSquareMeters,
  formatDiameter: formatMillimeters,
});

/** `base` with the formatters given in `overrides` (undefined entries keep `base`'s). */
export function mergeFormatters(base: Readonly<DisplayFormatters>, overrides: Partial<DisplayFormatters> = {}): DisplayFormatters {
  return {
    formatLength: overrides.formatLength ?? base.formatLength,
    formatArea: overrides.formatArea ?? base.formatArea,
    formatDiameter: overrides.formatDiameter ?? base.formatDiameter,
  };
}

/**
 * Formatted values joined by `" → "`, with a unit they all end in written once at the end:
 * `["0.50 m", "2.60 m"]` → `"0.50 → 2.60 m"`. The shared unit is the text after the last space,
 * and only if it has no digit (so `2' 0"` and `8' 0"` are not shortened); otherwise the values
 * are joined as they are.
 */
export function joinFormattedRange(values: readonly string[]): string {
  if (values.length < 2) return values.join('');
  const unitOf = (s: string) => {
    const i = s.lastIndexOf(' ');
    return i > 0 ? s.slice(i) : null;
  };
  const unit = unitOf(values[0]!);
  if (unit && !/\d/.test(unit) && values.every((v) => unitOf(v) === unit)) {
    return values.map((v, i) => (i < values.length - 1 ? v.slice(0, -unit.length) : v)).join(' → ');
  }
  return values.join(' → ');
}
