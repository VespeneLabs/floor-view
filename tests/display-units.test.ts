import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { FloorplanEditor, type EditorOptions } from '../src/editor/Editor';
import { DEFAULT_DISPLAY_FORMATTERS, joinFormattedRange, type DisplayFormatters } from '../src/model/format';
import { createPlan } from '../src/model/plan';
import type { FloorPlan, PipePoint, Pipeline } from '../src/model/types';
import { pipelineTooltip } from '../src/viewer/pipelines';

// Same harness as editor.test.ts: no layout in jsdom, an 800 × 600 px editor pinned to 50 px/m at the origin.
beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  Element.prototype.getBoundingClientRect = function () {
    return { left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600, x: 0, y: 0, toJSON() {} } as DOMRect;
  };
  Element.prototype.setPointerCapture = () => {};
  Element.prototype.releasePointerCapture = () => {};
  Element.prototype.hasPointerCapture = () => false;
});

let editor: FloorplanEditor | undefined;
afterEach(() => {
  editor?.dispose();
  document.body.replaceChildren();
});

const FT = 0.3048;
/** A US host's formatters: feet with one decimal, square feet, inches. */
const US: DisplayFormatters = {
  formatLength: (m) => `${(m / FT).toFixed(1)} ft`,
  formatArea: (m2) => `${Math.round(m2 / FT / FT)} ft²`,
  formatDiameter: (m) => `${(m / 0.0254).toFixed(1)} in`,
};

function setup(options: EditorOptions = {}, plan: FloorPlan = createPlan()) {
  editor = new FloorplanEditor(document.body, { plan, grid: 0.5, ...options });
  const svgEl = editor.element.querySelector('svg')!;
  (editor as unknown as { view: { scale: number; ox: number; oy: number } }).view = { scale: 50, ox: 0, oy: 0 };
  const at = (x: number, y: number, type: string) =>
    svgEl.dispatchEvent(new MouseEvent(type, { clientX: x * 50, clientY: y * 50, bubbles: true, button: 0 }));
  const click = (x: number, y: number) => {
    at(x, y, 'pointerdown');
    at(x, y, 'pointerup');
  };
  const texts = (selector: string) => [...editor!.element.querySelectorAll(selector)].map((t) => t.textContent);
  return { editor, at, click, texts };
}

const pt = (x: number, y: number, z: number): PipePoint => ({ x, y, z });

function planWithPipe(): FloorPlan {
  const plan = createPlan();
  const pipe: Pipeline = { id: 'main', name: 'Main', points: [pt(0, 0, 0.5), pt(0, 0, 3), pt(10, 0, 3)], diameter: 0.05 };
  plan.levels[0]!.pipelines.push(pipe);
  return plan;
}

/** Draw a 4 × 3 m room (12 m²) and return the measure label shown while drawing its second side. */
function drawRoom(h: ReturnType<typeof setup>): (string | null)[] {
  h.editor.setTool('room');
  h.click(0, 0);
  h.click(4, 0);
  h.at(4, 3, 'pointermove');
  const measure = h.texts('.vl-editor__measure');
  h.click(4, 3);
  h.click(0, 3);
  h.click(0, 0);
  return measure;
}

describe('display formatters: metric defaults', () => {
  it('formats meters, square meters and millimeters as before', () => {
    expect(DEFAULT_DISPLAY_FORMATTERS.formatLength(2.6)).toBe('2.60 m');
    expect(DEFAULT_DISPLAY_FORMATTERS.formatArea(12.345)).toBe('12.3 m²');
    expect(DEFAULT_DISPLAY_FORMATTERS.formatDiameter(0.05)).toBe('50 mm');
  });

  it('labels a wall being drawn with its length in meters', () => {
    const h = setup();
    h.editor.setTool('wall');
    h.click(1, 1);
    h.at(4, 1, 'pointermove');
    expect(h.texts('.vl-editor__measure')).toEqual(['3.00 m']);
  });

  it('labels a room being drawn with the side length, and a drawn room with its area', () => {
    const h = setup();
    expect(drawRoom(h)).toEqual(['3.00 m']);
    expect(h.texts('.vl-editor__sublabel')).toEqual(['12.0 m²']);
  });

  it('labels the pipe tool with its height, and a pipe being drawn with length and height', () => {
    const h = setup();
    h.editor.setTool('pipe');
    h.at(2, 2, 'pointermove');
    expect(h.texts('.vl-editor__measure')).toEqual(['z 2.60 m']);
    h.click(2, 2);
    h.at(5, 2, 'pointermove');
    expect(h.texts('.vl-editor__measure')).toEqual(['3.00 m · z 2.60 m']);
  });

  it('labels pipe vertex heights, a riser as one range', () => {
    const h = setup({}, planWithPipe());
    h.editor.select({ kind: 'pipeline', id: 'main', levelId: h.editor.getActiveLevel().id });
    expect(h.texts('.vl-editor__pipe-z')).toEqual(['0.50 → 3.00 m', '3.00 m']);
  });

  it('writes the pipeline tooltip diameter in millimeters', () => {
    const pipe: Pipeline = { id: 'p', name: 'Main', medium: 'N2', points: [], diameter: 0.05 };
    expect(pipelineTooltip(pipe, DEFAULT_DISPLAY_FORMATTERS)).toBe('Main · N2 · Ø 50 mm');
  });
});

describe('display formatters: custom', () => {
  it('routes every editor label through the host formatters', () => {
    const h = setup(US);
    h.editor.setTool('wall');
    h.click(1, 1);
    h.at(4, 1, 'pointermove');
    expect(h.texts('.vl-editor__measure')).toEqual(['9.8 ft']);
    h.editor.setTool('select');

    expect(drawRoom(h)).toEqual(['9.8 ft']);
    expect(h.texts('.vl-editor__sublabel')).toEqual(['129 ft²']);

    h.editor.setTool('pipe');
    h.at(6, 6, 'pointermove');
    expect(h.texts('.vl-editor__measure')).toEqual(['z 8.5 ft']);
    h.click(6, 6);
    h.at(9, 6, 'pointermove');
    expect(h.texts('.vl-editor__measure')).toEqual(['9.8 ft · z 8.5 ft']);
  });

  it('formats pipe heights with the length formatter', () => {
    const h = setup(US, planWithPipe());
    h.editor.select({ kind: 'pipeline', id: 'main', levelId: h.editor.getActiveLevel().id });
    expect(h.texts('.vl-editor__pipe-z')).toEqual(['1.6 → 9.8 ft', '9.8 ft']);
  });

  it('changes formatters at run time, one at a time, and back', () => {
    const h = setup({}, planWithPipe());
    h.editor.select({ kind: 'pipeline', id: 'main', levelId: h.editor.getActiveLevel().id });
    h.editor.setFormatters({ formatLength: US.formatLength });
    expect(h.texts('.vl-editor__pipe-z')).toEqual(['1.6 → 9.8 ft', '9.8 ft']);
    h.editor.setFormatters(DEFAULT_DISPLAY_FORMATTERS);
    expect(h.texts('.vl-editor__pipe-z')).toEqual(['0.50 → 3.00 m', '3.00 m']);
  });

  it('writes the pipeline tooltip diameter with the diameter formatter', () => {
    const pipe: Pipeline = { id: 'p', name: '', points: [], diameter: 0.0508 };
    expect(pipelineTooltip(pipe, US)).toBe('Ø 2.0 in');
  });

  it('joins a range with its unit once, unless the unit holds a digit or differs', () => {
    expect(joinFormattedRange(['0.50 m', '2.60 m'])).toBe('0.50 → 2.60 m');
    expect(joinFormattedRange(['2.60 m'])).toBe('2.60 m');
    expect(joinFormattedRange([`2' 0"`, `8' 0"`])).toBe(`2' 0" → 8' 0"`);
    expect(joinFormattedRange(['20 in', '2 ft'])).toBe('20 in → 2 ft');
    expect(joinFormattedRange(['1.5ft', '2ft'])).toBe('1.5ft → 2ft');
  });
});

describe('grid major step', () => {
  const majors = (h: ReturnType<typeof setup>) => {
    const lines = [...h.editor.element.querySelectorAll('.vl-editor__grid line')];
    const at = (l: Element) => (l.getAttribute('x1') === l.getAttribute('x2') ? `x${l.getAttribute('x1')}` : `y${l.getAttribute('y1')}`);
    return { all: lines.length, major: lines.filter((l) => l.classList.contains('is-major')).map(at) };
  };

  it('draws a major line every 5 m by default', () => {
    const h = setup();
    h.editor.setGrid(0.5); // re-render with the pinned view: 16 × 12 m
    const { all, major } = majors(h);
    expect(all).toBe(33 + 25);
    expect(major).toEqual(['x0.5', 'x250.5', 'x500.5', 'x750.5', 'y0.5', 'y250.5', 'y500.5']);
  });

  it('draws major lines at the given step', () => {
    const h = setup({ gridMajorStep: 3 });
    h.editor.setGrid(0.5);
    expect(majors(h).major).toEqual(['x0.5', 'x150.5', 'x300.5', 'x450.5', 'x600.5', 'x750.5', 'y0.5', 'y150.5', 'y300.5', 'y450.5', 'y600.5']);
    h.editor.setGridMajorStep(0); // not positive: back to 5 m
    expect(majors(h).major).toHaveLength(7);
  });

  it('draws a 10 ft major grid over a 1 ft grid', () => {
    const h = setup({ grid: FT, gridMajorStep: 10 * FT });
    h.editor.setGridMajorStep(10 * FT);
    // 10 ft = 3.048 m = 152.4 px; lines are rounded to whole pixels plus 0.5.
    expect(majors(h).major).toEqual(['x0.5', 'x152.5', 'x305.5', 'x457.5', 'x610.5', 'x762.5', 'y0.5', 'y152.5', 'y305.5', 'y457.5']);
  });
});
