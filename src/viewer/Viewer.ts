import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { CSS2DObject, CSS2DRenderer } from 'three/addons/renderers/CSS2DRenderer.js';
import { Emitter } from '../core/emitter';
import { centerDuration, easeOutCubic, reducedMotionQuery, type CenterOnOptions, type CenterOnTarget } from '../core/motion';
import { indexAssets, type ModelAsset } from '../model/assets';
import { DEFAULT_DISPLAY_FORMATTERS, mergeFormatters, type DisplayFormatters } from '../model/format';
import { clonePlan } from '../model/plan';
import type { FloorPlan, Level, Point, Underlay } from '../model/types';
import { toThreeColor } from './color';
import { buildHighlight, resolveFocus, type FocusOptions, type FocusTarget } from './focus';
import { DEFAULT_FRAME_DURATION, DEFAULT_FRAME_MIN_SPAN, DEFAULT_FRAME_PADDING, autoFrameAngle, autoFrameCandidates, frameAngleOffset, framePixelsPerMeter, lerpOffset, lerpZoom, resolveFrame, type FrameAngle, type FrameOptions, type ResolvedFrame } from './frame';

/** Meters before a target where `frame()`'s `'auto'` angle stops looking for something in the way. */
const FRAME_OCCLUSION_MARGIN = 1;
import { buildHeatmapMesh, fillHeatmap, heatmapGrid, heatmapPointsOn, type HeatmapGrid } from './heatmap';
import type { DataLayer, HeatmapLayer, PointLayer, RoomLayer } from './layers';
import { applyModelStyle, ModelCache, type ModelStyle } from './models';
import { PIPE_MIN_PIXELS, PipelineFlow, pipelineTooltip, updatePipeWidths, type FlowDirection, type PipelineUserData } from './pipelines';
import { OverlaySet, type OverlayAnchor, type OverlayPlace, type ViewerOverlay } from './overlays';
import { PointLayerView } from './pointLayer';
import {
  buildPlan,
  DEFAULT_SCENE_COLORS,
  disposeObject,
  setWallHeights,
  type BuiltLevel,
  type ModelSlot,
  type PickInfo,
  type SceneColors,
} from './sceneBuilder';

export type ViewMode = '2d' | '3d';
/** A level id, or `'all'` to show every level stacked (3D only). */
export type LevelSelection = string | 'all';

/** How walls are drawn in 3D: at their real height, or as low stubs that don't hide a room's contents. */
export type WallDisplay = 'full' | 'low';

/** A fill level on a marker's 3D model (`setMarkerLevels`). */
export interface MarkerLevel {
  /** Share of the model's height that is filled, 0–1 (values outside are clamped). */
  fraction: number;
  /** Color below the level, e.g. a state color. Any CSS color. */
  color: string;
  /** Color above the level. Default the model's own clay, like every other model. */
  empty?: string;
}


export interface ViewerOptions extends Partial<DisplayFormatters> {
  plan?: FloorPlan;
  mode?: ViewMode;
  level?: LevelSelection;
  background?: string;
  showLabels?: boolean;
  colors?: Partial<SceneColors>;
  /** 3D models that markers can show (`marker.model`). See `setAssets`. */
  assets?: readonly ModelAsset[];
  /** Show markers' 3D models (default true). See `setShowModels`. */
  showModels?: boolean;
  /** Draw walls at their real height (`'full'`, default) or as low stubs (`'low'`) in 3D. See `setWallDisplay`. */
  wallDisplay?: WallDisplay;
  /** Greatest height (m) of walls in the `'low'` wall display. Default 0.3. */
  lowWallHeight?: number;
  /**
   * How strongly a marker tint (`setMarkerTints`) replaces the marker's own color, 0–1: 1 shows
   * the tint as it is, 0.5 mixes it half and half with the model's clay (or the glyph's color).
   * Default 1.
   */
  markerTintStrength?: number;
  /** Let the user drag markers (and their 3D models) across the floor. See `setMovableMarkers`. */
  movableMarkers?: boolean;
  /** Grid (m) that dragged markers and points snap to; 0 turns snapping off. Alt bypasses it. Default 0.25. */
  moveGrid?: number;
  /**
   * Minimum on-screen width of a pipeline in pixels: thin pipes are drawn thicker from far away so
   * they stay visible, and at their real diameter up close. 0 always draws the real diameter.
   * Default 2.5. See `setPipeMinWidth`.
   */
  pipeMinWidth?: number;
  /**
   * Let the user drag plan entities and data points out of the viewer: leaving it cancels the
   * drag (or the camera movement) and emits `entitydragout`. Default false. See `setDragOut`.
   */
  dragOut?: boolean;
}

/**
 * `entitydragout`: with `dragOut` on, a drag that started on an entity or data point left the
 * viewer. The viewer has cancelled its own drag (nothing moved, the camera is back where it was);
 * the pointer is still down and the gesture is the host's from here.
 */
export interface ViewerDragOutEvent {
  /** What the drag started on (`layerId` is set for a data point). */
  ref: PickInfo;
  clientX: number;
  clientY: number;
  originalEvent: PointerEvent;
}

/** `markermove`: a marker was dragged in the viewer and dropped at `position` (plan meters, snapped). */
export interface MarkerMoveEvent {
  id: string;
  levelId: string;
  position: Point;
}

/** `pointmove`: a point of a points layer was dragged in the viewer and dropped at `position` (plan meters, snapped). */
export interface PointMoveEvent {
  layerId: string;
  id: string;
  levelId: string;
  position: Point;
}

/**
 * A translucent box shown on a level, e.g. where a dragged asset would land (`setGhost`). Sizes in
 * meters (`width` along plan x, `depth` along plan y); `rotation` in degrees clockwise.
 */
export interface Ghost {
  levelId: string;
  position: Point;
  size: { width: number; depth: number; height: number };
  rotation?: number;
  color?: string;
}

export interface PickEvent {
  /** The entity or data point under the pointer, or null for empty space. */
  target: PickInfo | null;
  /** Pointer position projected onto the plan (meters), or null if it missed the floor. */
  point: Point | null;
  originalEvent: PointerEvent;
}

export interface ViewerEvents {
  click: PickEvent;
  /** A marker was dragged and dropped (only with `movableMarkers`). Update the plan, e.g. `editor.updateEntity`. */
  markermove: MarkerMoveEvent;
  /**
   * A draggable point (`PointLayer.draggable` / `PointDatum.draggable`) was dragged and dropped.
   * Update your data and the layer (`setLayer`/`updateLayer`).
   */
  pointmove: PointMoveEvent;
  /** Fired when the hovered target changes (including to null). */
  hover: PickEvent;
  modechange: ViewMode;
  levelchange: LevelSelection;
  /**
   * A frame was drawn, so things may have moved on screen (camera, resize, level, plan or layer
   * change, a drag). Rendering is on demand, so this is quiet while nothing changes, but fires
   * every frame while a beam or flow animates. For host work that depends on screen positions,
   * e.g. decluttering overlays (`planToClient`, or measure your own elements). Changing the viewer
   * from the handler draws another frame: only do it when something really changed.
   */
  render: void;
  /** A drag that started on an entity or data point left the viewer (only with `dragOut`). */
  entitydragout: ViewerDragOutEvent;
}

interface HeatmapLevel {
  group: THREE.Group;
  mesh: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial>;
  grid: HeatmapGrid;
  /** Settings the grid depends on; a change rebuilds it. */
  key: string;
}

/** Max pointer travel (px) between down and up that still counts as a click. */
const CLICK_TOLERANCE = 4;
const HOVER_EMISSIVE = new THREE.Color('#2a3550');
const BLACK = new THREE.Color(0x000000);
/** How strongly a focused marker glows in the focus color (its emissive is the color times this). */
const FOCUS_GLOW = 0.55;

/** The object a hover lights up for a picked mesh: its whole 3D model or pipeline, else the mesh. */
function hoverTarget(mesh: THREE.Mesh): THREE.Object3D {
  let slot: THREE.Object3D | null = mesh;
  while (slot && !slot.userData.modelSlot && !slot.userData.pipeline) slot = slot.parent;
  return slot ?? mesh;
}

/** Sets the emissive color of every mesh material under `object`. */
function setEmissive(object: THREE.Object3D, color: THREE.Color): void {
  object.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh) return;
    for (const mat of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
      (mat as THREE.MeshStandardMaterial).emissive?.copy(color);
    }
  });
}

/**
 * Interactive 2D/3D floor plan viewer backed by Three.js.
 *
 * ```ts
 * const viewer = new FloorplanViewer(document.getElementById('app')!, { plan, mode: '3d' });
 * viewer.on('click', (e) => console.log(e.target));
 * ```
 */
export class FloorplanViewer {
  readonly element: HTMLDivElement;

  private readonly events = new Emitter<ViewerEvents>();
  private readonly renderer: THREE.WebGLRenderer;
  private readonly labelRenderer: CSS2DRenderer;
  private readonly tooltip: HTMLDivElement;
  private readonly scene = new THREE.Scene();
  private readonly planGroup = new THREE.Group();
  private readonly perspective = new THREE.PerspectiveCamera(45, 1, 0.1, 5000);
  private readonly ortho = new THREE.OrthographicCamera(-10, 10, 10, -10, 0.1, 5000);
  private readonly raycaster = new THREE.Raycaster();
  private readonly resizeObserver: ResizeObserver;
  private readonly colors: SceneColors;
  private readonly reducedMotion = reducedMotionQuery();
  private readonly models = new ModelCache();
  // A wheel over an overlay zooms the view like one over the canvas (OrbitControls listens there).
  private readonly overlays = new OverlaySet((event) => this.renderer.domElement.dispatchEvent(new WheelEvent('wheel', event)));
  private assets = new Map<string, ModelAsset>();
  private showModels: boolean;
  private wallDisplay: WallDisplay;
  private lowWallHeight: number;
  private readonly markerTintStrength: number;
  private movableMarkers: boolean;
  private moveGrid: number;
  private format: DisplayFormatters;
  private dragOut: boolean;
  /** What the current press started on and where the camera was, for `entitydragout`. */
  private pressed: { ref: PickInfo; position: THREE.Vector3; quaternion: THREE.Quaternion; zoom: number; target: THREE.Vector3 } | null = null;
  private pipeMinWidth: number;
  /** The marker or data point being dragged. */
  private drag: {
    /** Set for a data point: its layer. */
    layerId?: string;
    id: string;
    levelId: string;
    /** Level-local position setter: the marker object, or the point with its ring, label and beam. */
    move: (x: number, z: number) => void;
    /** World height of the horizontal plane the drag runs on. */
    elevation: number;
    offset: { x: number; z: number };
    original: { x: number; z: number };
    position: { x: number; z: number };
    moved: boolean;
    pointerId: number;
  } | null = null;
  private ghost: { spec: Ghost; mesh: THREE.Mesh } | null = null;
  /** Host-managed state colors by marker id (`setMarkerTints`), kept across `setPlan`. */
  private tints = new Map<string, string>();
  /** Host-managed fill levels by marker id (`setMarkerLevels`), kept across `setPlan`. */
  private levels = new Map<string, MarkerLevel>();
  /** Host-managed state colors by pipeline id (`setPipelineTints`), kept across `setPlan`. */
  private pipeTints = new Map<string, string>();
  /** Flow animations by pipeline id (`setPipelineFlow`), kept across `setPlan`. */
  private flows = new Map<string, FlowDirection>();
  /** The flow beads in the scene, rebuilt with the plan. */
  private flowViews: { levelId: string; view: PipelineFlow }[] = [];

  private controls: OrbitControls;
  private plan: FloorPlan | null = null;
  private built: BuiltLevel[] = [];
  private layers: DataLayer[] = [];
  private pointViews = new Map<string, PointLayerView>();
  /** Heatmap layer id → level id → its mesh, cached grid (room mask) and pixel buffer. */
  private heatmaps = new Map<string, Map<string, HeatmapLevel>>();
  private focusState: { target: FocusTarget; color: string; mesh: THREE.Mesh | null; timer: ReturnType<typeof setTimeout> | null } | null = null;
  /** The marker object (model slot or glyph) that glows in the focus color, and that color. */
  private focusGlow: { object: THREE.Object3D; color: THREE.Color } | null = null;
  private underlay: { spec: Underlay; levelId?: string; mesh: THREE.Mesh } | null = null;
  private mode: ViewMode;
  private level: LevelSelection;
  private showLabels: boolean;
  private hovered: PickInfo | null = null;
  private hoveredMesh: THREE.Mesh | null = null;
  private downAt: { x: number; y: number } | null = null;
  private rafId = 0;
  /**
   * A running camera animation (`centerOn`, `frame`): the orbit target moves `from` → `to`; a 2D
   * `zoom` changes on a log scale; a 3D `offset` (camera position minus target) changes length.
   */
  private pan: {
    from: THREE.Vector3;
    to: THREE.Vector3;
    duration: number;
    start: number | null;
    zoom?: { from: number; to: number };
    offset?: { from: THREE.Vector3; to: THREE.Vector3 };
  } | null = null;
  private dirty = true;
  private disposed = false;

  constructor(container: HTMLElement, options: ViewerOptions = {}) {
    this.mode = options.mode ?? '3d';
    this.level = options.level ?? 'all';
    this.showLabels = options.showLabels ?? true;
    this.colors = { ...DEFAULT_SCENE_COLORS, ...options.colors };
    this.assets = indexAssets(options.assets ?? []);
    this.showModels = options.showModels ?? true;
    this.wallDisplay = options.wallDisplay === 'low' ? 'low' : 'full';
    this.lowWallHeight = Math.max(options.lowWallHeight ?? 0.3, 0.001);
    const strength = options.markerTintStrength ?? 1;
    this.markerTintStrength = Number.isFinite(strength) ? Math.min(Math.max(strength, 0), 1) : 1;
    this.movableMarkers = options.movableMarkers ?? false;
    this.moveGrid = options.moveGrid ?? 0.25;
    this.format = mergeFormatters(DEFAULT_DISPLAY_FORMATTERS, options);
    this.pipeMinWidth = Math.max(0, options.pipeMinWidth ?? PIPE_MIN_PIXELS);
    this.dragOut = options.dragOut ?? false;

    this.element = document.createElement('div');
    this.element.className = 'vl-viewer';
    container.appendChild(this.element);

    this.renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.element.appendChild(this.renderer.domElement);

    this.labelRenderer = new CSS2DRenderer();
    this.labelRenderer.domElement.className = 'vl-viewer__labels';
    this.element.appendChild(this.labelRenderer.domElement);

    this.tooltip = document.createElement('div');
    this.tooltip.className = 'vl-viewer__tooltip';
    this.tooltip.hidden = true;
    this.element.appendChild(this.tooltip);

    this.scene.background = toThreeColor(options.background ?? '#f8fafc');
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x94a3b8, 2.2));
    const sun = new THREE.DirectionalLight(0xffffff, 1.4);
    sun.position.set(20, 40, 25);
    this.scene.add(sun);
    this.scene.add(this.planGroup);

    this.controls = this.createControls();

    const canvas = this.renderer.domElement;
    // Capture phase: runs before OrbitControls, so a marker or point drag can keep the camera still.
    canvas.addEventListener('pointerdown', this.onPointerDown, { capture: true });
    canvas.addEventListener('pointerup', this.onPointerUp);
    canvas.addEventListener('pointermove', this.onPointerMove);
    canvas.addEventListener('pointerleave', this.onPointerLeave);

    this.reducedMotion?.addEventListener('change', this.onReducedMotionChange);

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(this.element);
    this.resize();

    if (options.plan) this.setPlan(options.plan, { fit: true });
    this.rafId = requestAnimationFrame(this.loop);
  }

  // ---------------------------------------------------------------- public API

  on<K extends keyof ViewerEvents>(type: K, handler: (payload: ViewerEvents[K]) => void): () => void {
    return this.events.on(type, handler);
  }

  off<K extends keyof ViewerEvents>(type: K, handler: (payload: ViewerEvents[K]) => void): void {
    this.events.off(type, handler);
  }

  /** Returns a copy of the displayed plan. */
  getPlan(): FloorPlan | null {
    return this.plan ? clonePlan(this.plan) : null;
  }

  /**
   * Replace the displayed plan. The camera is kept unless `fit` is true
   * (default: fit only when no plan was shown before).
   */
  setPlan(plan: FloorPlan, { fit }: { fit?: boolean } = {}): void {
    const first = this.plan === null;
    this.clearPlan();
    this.plan = clonePlan(plan);
    if (this.level !== 'all' && !this.plan.levels.some((l) => l.id === this.level)) {
      this.level = this.plan.levels[0]?.id ?? 'all';
    }
    this.built = buildPlan(this.plan, this.colors, this.assets);
    for (const b of this.built) {
      this.planGroup.add(b.group);
      for (const anchor of b.labelAnchors) {
        const el = document.createElement('div');
        el.className = 'vl-viewer__label';
        el.textContent = anchor.text;
        const label = new CSS2DObject(el);
        label.position.copy(anchor.position);
        label.name = 'label';
        label.visible = this.showLabels;
        b.group.add(label);
      }
    }
    for (const layer of this.layers) this.applyLayer(layer);
    this.attachUnderlay();
    this.attachGhost();
    this.applyRoomColors();
    this.applyLevelVisibility();
    this.updateHighlight();
    this.applyModelVisibility();
    this.applyWallDisplay();
    this.applyTints();
    for (const id of this.pipeTints.keys()) this.applyPipelineTint(id);
    this.attachFlows();
    this.loadModels();
    if (fit ?? first) this.fitView();
    this.requestRender();
  }

  /**
   * Set the 3D models that markers can show: a marker whose `model` matches an asset id is drawn
   * as that model (a box of the asset's size until it loads), others keep the default glyph.
   * Models load once per URL and are shared by every marker using them. Rebuilds the plan.
   */
  setAssets(assets: readonly ModelAsset[]): void {
    this.assets = indexAssets(assets);
    if (this.plan) this.setPlan(this.plan, { fit: false });
  }

  getAssets(): ModelAsset[] {
    return [...this.assets.values()];
  }

  /**
   * Drag-out: when on, a drag that started on a room, wall, marker, pipeline or data point and
   * leaves the viewer is cancelled and `entitydragout` fires once: a marker or point being moved
   * goes back (no `markermove` / `pointmove`), and a camera movement that began on the entity is
   * undone. The host continues the gesture with its own pointer listeners, e.g. to drop a
   * reference to the entity on a chat box; nothing resumes in the viewer when the pointer comes
   * back. Off by default.
   */
  setDragOut(enabled: boolean): void {
    this.dragOut = enabled;
    if (!enabled) this.pressed = null;
  }

  getDragOut(): boolean {
    return this.dragOut;
  }

  /**
   * Let the user drag markers and their 3D models across the floor (snapped to `moveGrid`; Alt
   * bypasses it). The viewer moves the marker live and emits `markermove` on drop; it does not
   * change its own plan, so update the source of truth (e.g. `editor.updateEntity`) and call
   * `setPlan`. A drop without movement is a normal `click`.
   */
  setMovableMarkers(movable: boolean): void {
    this.movableMarkers = movable;
  }

  /**
   * The level and plan position under client (viewport) coordinates, e.g. for a `drop` event:
   * the room floor under the pointer, else the floor plane of the lowest shown level. Null when
   * the pointer is outside the viewer or misses the floor.
   */
  clientToPlan(clientX: number, clientY: number): { levelId: string; position: Point } | null {
    const rect = this.renderer.domElement.getBoundingClientRect();
    if (clientX < rect.left || clientX > rect.right || clientY < rect.top || clientY > rect.bottom) return null;
    this.setRay(clientX, clientY);
    const rooms: THREE.Object3D[] = [];
    for (const b of this.built) if (b.group.visible) rooms.push(...b.rooms.values());
    const hit = this.raycaster.intersectObjects(rooms, false)[0];
    if (hit) {
      const pick = hit.object.userData.pick as PickInfo;
      return { levelId: pick.levelId, position: { x: hit.point.x, y: hit.point.z } };
    }
    const lowest = this.built.filter((b) => b.group.visible).sort((a, b) => a.group.position.y - b.group.position.y)[0];
    if (!lowest) return null;
    const p = this.floorPoint(lowest.group.position.y);
    return p ? { levelId: lowest.levelId, position: { x: p.x, y: p.z } } : null;
  }

  /**
   * Client (viewport) coordinates of a plan position on a level, `elevation` meters above its
   * floor: the counterpart of `clientToPlan`, e.g. to open a popover at a place. `visible` is false
   * when the level is hidden or the position is behind the camera or outside the viewer. Null for
   * an unknown level. It is a snapshot: to keep an element attached, use `setOverlay`.
   */
  planToClient(levelId: string, position: Point, elevation = 0): { x: number; y: number; visible: boolean } | null {
    const built = this.built.find((b) => b.levelId === levelId);
    if (!built) return null;
    this.camera.updateMatrixWorld();
    const v = new THREE.Vector3(position.x, built.group.position.y + elevation, position.y).project(this.camera);
    const rect = this.renderer.domElement.getBoundingClientRect();
    return {
      x: rect.left + ((v.x + 1) / 2) * rect.width,
      y: rect.top + ((1 - v.y) / 2) * rect.height,
      visible: built.group.visible && Math.abs(v.x) <= 1 && Math.abs(v.y) <= 1 && Math.abs(v.z) <= 1,
    };
  }

  /**
   * Keep a host element attached to a place in the plan: a position on a level, the top of a
   * marker (its 3D model) or the top of a data point. Adds the overlay or replaces the one with
   * the same id. The element is drawn over the view with pointer events on, follows the camera,
   * its marker or point (also while dragged) and plan and layer updates, and is hidden with its
   * level. Overlays stay until `removeOverlay`; one whose anchor doesn't exist is kept and shown
   * when it appears. See `ViewerOverlay`.
   */
  setOverlay(overlay: ViewerOverlay): void {
    this.overlays.set(overlay);
    this.requestRender();
  }

  /** Remove an overlay and detach its element. Returns false when there is no overlay with that id. */
  removeOverlay(id: string): boolean {
    const removed = this.overlays.remove(id);
    if (removed) this.requestRender();
    return removed;
  }

  getOverlays(): ViewerOverlay[] {
    return this.overlays.list();
  }

  /**
   * Tint markers with a state color (e.g. red for an alarm, amber for low stock), by marker id;
   * null removes a tint. A tint colors a marker's whole 3D model, keeping its clay shading (or the
   * glyph of a marker without a model) and wins over the marker's own accent `color`. Tints are
   * display state, not plan data: they update in place without rebuilding the scene and are kept
   * across `setPlan` (applied again when a marker with that id exists).
   * `replace: true` clears every tint not in `tints` first.
   */
  setMarkerTints(tints: Record<string, string | null>, { replace = false }: { replace?: boolean } = {}): void {
    const changed = new Set(replace ? this.tints.keys() : []);
    if (replace) this.tints.clear();
    for (const [id, color] of Object.entries(tints)) {
      if (color) this.tints.set(id, color);
      else this.tints.delete(id);
      changed.add(id);
    }
    for (const id of changed) this.applyTint(id);
    this.requestRender();
  }

  /**
   * Show a fill level on markers' 3D models, by marker id (e.g. the content of a gas container):
   * the model is drawn in `color` up to `fraction` (0–1) of its height and in `empty` (default a
   * model's own clay) above it, with a bright band at the level. null removes a level. A level wins over
   * a tint and the marker's accent; a marker without a loaded model shows none. Like tints, levels
   * are display state: applied in place, kept across `setPlan`. `replace: true` clears every level
   * not in `levels` first.
   */
  setMarkerLevels(levels: Record<string, MarkerLevel | null>, { replace = false }: { replace?: boolean } = {}): void {
    const changed = new Set(replace ? this.levels.keys() : []);
    if (replace) this.levels.clear();
    for (const [id, level] of Object.entries(levels)) {
      if (level) this.levels.set(id, { ...level });
      else this.levels.delete(id);
      changed.add(id);
    }
    for (const id of changed) this.applyTint(id);
    this.requestRender();
  }

  /** The current marker fill levels by id. */
  getMarkerLevels(): Record<string, MarkerLevel> {
    return Object.fromEntries([...this.levels].map(([id, level]) => [id, { ...level }]));
  }

  /** Tint one marker (see `setMarkerTints`), or remove its tint with null. */
  setMarkerTint(id: string, color: string | null): void {
    this.setMarkerTints({ [id]: color });
  }

  /** The current marker tints by id. */
  getMarkerTints(): Record<string, string> {
    return Object.fromEntries(this.tints);
  }

  /**
   * Tint pipelines with a state color (e.g. red for a leak alarm), by pipeline id; null removes a
   * tint. The tint replaces the pipe's color (supports keep theirs). Like marker tints, it is
   * display state: applied in place, kept across `setPlan`. `replace: true` clears every tint
   * not in `tints` first.
   */
  setPipelineTints(tints: Record<string, string | null>, { replace = false }: { replace?: boolean } = {}): void {
    const changed = new Set(replace ? this.pipeTints.keys() : []);
    if (replace) this.pipeTints.clear();
    for (const [id, color] of Object.entries(tints)) {
      if (color) this.pipeTints.set(id, color);
      else this.pipeTints.delete(id);
      changed.add(id);
    }
    for (const id of changed) this.applyPipelineTint(id);
    this.requestRender();
  }

  /** Minimum on-screen width of pipelines in pixels; 0 always draws the real diameter (see `ViewerOptions.pipeMinWidth`). */
  setPipeMinWidth(pixels: number): void {
    this.pipeMinWidth = Number.isFinite(pixels) ? Math.max(0, pixels) : PIPE_MIN_PIXELS;
    this.requestRender();
  }

  getPipeMinWidth(): number {
    return this.pipeMinWidth;
  }

  /** Tint one pipeline (see `setPipelineTints`), or remove its tint with null. */
  setPipelineTint(id: string, color: string | null): void {
    this.setPipelineTints({ [id]: color });
  }

  /** The current pipeline tints by id. */
  getPipelineTints(): Record<string, string> {
    return Object.fromEntries(this.pipeTints);
  }

  /**
   * Show the flow in a pipeline as beads moving along it: `'forward'` from its first point to its
   * last, `'reverse'` the other way, null to stop. Kept across `setPlan`. While beads are visible
   * the viewer renders every frame; with reduced motion they stand still.
   */
  setPipelineFlow(id: string, direction: FlowDirection | null): void {
    this.setPipelineFlows({ [id]: direction });
  }

  /** Set several flows at once (see `setPipelineFlow`). `replace: true` stops every flow not in `flows`. */
  setPipelineFlows(flows: Record<string, FlowDirection | null>, { replace = false }: { replace?: boolean } = {}): void {
    if (replace) this.flows.clear();
    for (const [id, direction] of Object.entries(flows)) {
      if (direction) this.flows.set(id, direction);
      else this.flows.delete(id);
    }
    this.attachFlows();
    this.requestRender();
  }

  /** The current pipeline flows by id. */
  getPipelineFlows(): Record<string, FlowDirection> {
    return Object.fromEntries(this.flows);
  }

  /** Show a translucent placement box (e.g. while an asset is dragged over the viewer), or remove it with null. */
  setGhost(ghost: Ghost | null): void {
    if (this.ghost) {
      this.ghost.mesh.removeFromParent();
      disposeObject(this.ghost.mesh);
      this.ghost = null;
    }
    if (ghost) {
      const { width, depth, height } = ghost.size;
      const mesh = new THREE.Mesh(
        new THREE.BoxGeometry(Math.max(width, 0.05), Math.max(height, 0.05), Math.max(depth, 0.05)),
        new THREE.MeshBasicMaterial({ color: toThreeColor(ghost.color ?? this.colors.marker), transparent: true, opacity: 0.35, depthWrite: false }),
      );
      mesh.position.set(ghost.position.x, Math.max(height, 0.05) / 2, ghost.position.y);
      mesh.rotation.y = -THREE.MathUtils.degToRad(ghost.rotation ?? 0);
      mesh.raycast = () => undefined;
      this.ghost = { spec: structuredClone(ghost), mesh };
      this.attachGhost();
    }
    this.requestRender();
  }

  getShowModels(): boolean {
    return this.showModels;
  }

  /**
   * Show or hide markers' 3D models (e.g. to see the bare plan). Hidden models can't be picked.
   * Markers without a model keep their glyph.
   */
  setShowModels(show: boolean): void {
    if (show === this.showModels) return;
    this.showModels = show;
    this.applyModelVisibility();
    if (!show && this.hovered?.kind === 'marker') {
      this.hovered = null;
      this.setHover(null);
      this.tooltip.hidden = true;
    }
    this.requestRender();
  }

  getWallDisplay(): WallDisplay {
    return this.wallDisplay;
  }

  /**
   * Draw walls at their real height (`'full'`) or, in 3D, as low stubs of `lowWallHeight` (`'low'`),
   * so they don't hide what is inside a room. A display setting like `setShowModels`: applied in
   * place, kept across `setPlan`, and the camera and the plan stay as they are. Low walls can
   * still be picked and focused; everything else (models, pipelines, point beams, overlays) keeps
   * its position. The 2D view always draws walls in full.
   */
  setWallDisplay(display: WallDisplay): void {
    if (display === this.wallDisplay) return;
    this.wallDisplay = display;
    this.applyWallDisplay();
    this.requestRender();
  }

  getMode(): ViewMode {
    return this.mode;
  }

  setMode(mode: ViewMode): void {
    if (mode === this.mode) return;
    this.mode = mode;
    this.controls.dispose();
    this.controls = this.createControls();
    for (const view of this.pointViews.values()) view.setMode(mode);
    this.applyWallDisplay();
    this.applyLevelVisibility();
    this.fitView();
    this.events.emit('modechange', mode);
  }

  getLevel(): LevelSelection {
    return this.level;
  }

  setLevel(level: LevelSelection): void {
    if (level === this.level) return;
    this.level = level;
    this.applyLevelVisibility();
    this.requestRender();
    this.events.emit('levelchange', level);
  }

  /**
   * Show a reference image (e.g. a scanned drawing) on the floor of a level (default: the first
   * level), under the rooms. Pass null to remove it.
   */
  setUnderlay(underlay: Underlay | null, levelId?: string): void {
    this.removeUnderlay();
    if (!underlay) {
      this.requestRender();
      return;
    }
    const texture = new THREE.TextureLoader().load(underlay.url, () => this.requestRender());
    texture.colorSpace = THREE.SRGBColorSpace;
    const geometry = new THREE.PlaneGeometry(underlay.width, underlay.height);
    // Same mapping as room floors: plane y -> world z. Flip V so the image's top row sits at the smallest plan y.
    geometry.rotateX(Math.PI / 2);
    texture.flipY = false;
    const material = new THREE.MeshBasicMaterial({
      map: texture,
      transparent: true,
      opacity: underlay.opacity ?? 0.5,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    const mesh = new THREE.Mesh(geometry, material);
    mesh.position.set(underlay.x + underlay.width / 2, 0.01, underlay.y + underlay.height / 2);
    mesh.raycast = () => undefined;
    mesh.renderOrder = -1;
    this.underlay = { spec: { ...underlay }, levelId, mesh };
    this.attachUnderlay();
    this.requestRender();
  }

  /** Change the scene background (any CSS color), e.g. when the host app switches theme. */
  setBackground(color: string): void {
    toThreeColor(color, this.scene.background as THREE.Color);
    this.requestRender();
  }

  /**
   * Show or hide the plan's labels, which are the room names (the only text the plan itself
   * puts on screen). Point layer labels are separate: `updateLayer(id, { showLabels })`.
   */
  setShowLabels(show: boolean): void {
    this.showLabels = show;
    for (const b of this.built) b.group.children.forEach((c) => c.name === 'label' && (c.visible = show));
    this.requestRender();
  }

  getLayers(): readonly DataLayer[] {
    return this.layers;
  }

  /**
   * Add a data layer, or replace the layer with the same id. Replacing a points or heatmap layer
   * with one of the same type updates its scene objects in place (points matched by id, the
   * heatmap texture refilled), so calling this every few seconds with fresh values is cheap.
   */
  setLayer(layer: DataLayer): void {
    const index = this.layers.findIndex((l) => l.id === layer.id);
    const previous = index >= 0 ? this.layers[index] : undefined;
    if (previous?.type !== layer.type) this.removeLayerObjects(layer.id);
    if (index >= 0) this.layers[index] = layer;
    else this.layers.push(layer);
    this.applyLayer(layer);
    if (layer.type === 'points' && layer.visible === false && this.hovered?.layerId === layer.id) {
      // The hovered point was just hidden: drop the hover state and its tooltip.
      this.hovered = null;
      this.setHover(null);
      this.tooltip.hidden = true;
    }
    if (layer.type === 'rooms' || previous?.type === 'rooms') this.applyRoomColors();
    if (this.focusState?.target.kind === 'point' && this.focusState.target.layerId === layer.id) this.updateHighlight();
    this.refreshTooltip();
    this.requestRender();
  }

  /**
   * Merge `patch` into an existing layer and apply it like `setLayer` (in place for points and
   * heatmaps), e.g. `updateLayer('sensors', { points })` or `updateLayer('sensors', { showLabels: false })`.
   * Returns false when there is no layer with that id.
   */
  updateLayer<T extends DataLayer>(id: string, patch: Partial<Omit<T, 'id' | 'type'>>): boolean {
    const layer = this.layers.find((l) => l.id === id);
    if (!layer) return false;
    this.setLayer({ ...layer, ...patch } as DataLayer);
    return true;
  }

  removeLayer(id: string): void {
    this.removeLayerObjects(id);
    this.layers = this.layers.filter((l) => l.id !== id);
    this.applyRoomColors();
    this.refreshTooltip();
    this.requestRender();
  }

  /**
   * Center the camera on a data point, plan entity or position (keeping the current zoom),
   * switching to its level when it isn't visible, and highlight it with a ring (points, markers,
   * positions) or an outline (rooms, walls, pipelines). The highlight stays until `clearHighlight()`, the
   * next `focus()` or its `duration`; it follows a focused point when its layer updates.
   * Returns false when the target doesn't exist.
   */
  focus(target: FocusTarget, options: FocusOptions = {}): boolean {
    if (!this.plan) return false;
    const resolved = resolveFocus(this.plan, target, this.lookupPoint, this.lookupMarker);
    if (!resolved) return false;
    if (!this.visibleLevelIds().has(resolved.levelId)) this.setLevel(resolved.levelId);

    const elevation = this.levelById(resolved.levelId)?.elevation ?? 0;
    this.pan = null;
    this.moveTarget(new THREE.Vector3(resolved.center.x, elevation + resolved.height, resolved.center.y));

    this.applyFocusHighlight(target, options.highlight ?? true);
    this.requestRender();
    return true;
  }

  /**
   * Pan and zoom so the targets fill the view, `padding` px from its edges, and ease there (default
   * 700 ms, ease-out; the zoom changes on a log scale). The zoom stops at `minSpan` meters across the
   * view's shorter side, so one small target keeps its surroundings in view. The first target that
   * exists picks the level (switching to it if it isn't shown); targets on other levels are left out.
   * In 3D the camera keeps its angle and moves along its line of sight. Jumps under `animate: false`
   * or `prefers-reduced-motion`; user camera input cancels it. `highlight` marks the first target as
   * `focus()` does. Returns false when no target exists.
   */
  frame(targets: readonly FocusTarget[], options: FrameOptions = {}): boolean {
    if (!this.plan) return false;
    const resolved = resolveFrame(this.plan, targets, this.lookupPoint, this.lookupMarker);
    if (!resolved) return false;
    if (!this.visibleLevelIds().has(resolved.levelId)) this.setLevel(resolved.levelId);

    const elevation = this.levelById(resolved.levelId)?.elevation ?? 0;
    const to = new THREE.Vector3((resolved.min.x + resolved.max.x) / 2, elevation + resolved.height, (resolved.min.y + resolved.max.y) / 2);
    const view = { width: this.element.clientWidth, height: this.element.clientHeight };
    const ppm = framePixelsPerMeter(
      { width: resolved.max.x - resolved.min.x, height: resolved.max.y - resolved.min.y },
      view,
      options.padding ?? DEFAULT_FRAME_PADDING,
      options.minSpan ?? DEFAULT_FRAME_MIN_SPAN,
    );

    const next: NonNullable<typeof this.pan> = { from: this.controls.target.clone(), to, duration: 0, start: null };
    if (view.height > 0) {
      if (this.mode === '2d') {
        const zoom = (ppm * (this.ortho.top - this.ortho.bottom)) / view.height;
        next.zoom = { from: this.ortho.zoom, to: THREE.MathUtils.clamp(zoom, this.controls.minZoom, this.controls.maxZoom) };
      } else {
        const offset = this.perspective.position.clone().sub(this.controls.target);
        const distance = Math.max(view.height / (2 * Math.tan(THREE.MathUtils.degToRad(this.perspective.fov / 2)) * ppm), this.controls.minDistance);
        const angle = options.angle ?? 'keep';
        let toOffset = offset.clone().setLength(distance);
        if (angle !== 'keep') {
          const picked = angle === 'auto' ? this.autoFrameAngle(resolved, to, distance) : angle;
          const o = frameAngleOffset(picked, distance);
          toOffset = new THREE.Vector3(o.x, o.y, o.z);
        }
        next.offset = { from: offset, to: toOffset };
      }
    }

    next.duration = centerDuration({ animate: options.animate, duration: options.duration ?? DEFAULT_FRAME_DURATION });
    this.pan = next;
    if (next.duration === 0) this.stepPan(0);

    if (options.highlight) this.applyFocusHighlight(resolved.first, options.highlight);
    this.requestRender();
    return true;
  }

  private applyFocusHighlight(target: FocusTarget, highlight: NonNullable<FocusOptions['highlight']>): void {
    this.clearHighlight();
    if (!highlight) return;
    const spec = typeof highlight === 'object' ? highlight : {};
    this.focusState = { target, color: spec.color ?? this.colors.highlight, mesh: null, timer: null };
    if (spec.duration) this.focusState.timer = setTimeout(() => this.clearHighlight(), spec.duration);
    this.updateHighlight();
  }

  /**
   * Pan so a plan position is in the middle of the view, keeping the zoom and, in 3D, the camera's
   * distance and angle (the orbit target moves to the position on the level's floor). Switches to
   * `target.levelId` if it isn't shown. Eases there (default 300 ms, ease-out) unless
   * `animate: false` or the user prefers reduced motion; user camera input cancels it.
   * Returns false for an unknown level.
   */
  centerOn(target: CenterOnTarget, options: CenterOnOptions = {}): boolean {
    const level = this.levelById(target.levelId);
    if (!level) return false;
    if (!this.visibleLevelIds().has(level.id)) this.setLevel(level.id);
    const to = new THREE.Vector3(target.position.x, level.elevation, target.position.y);
    const duration = centerDuration(options);
    this.pan = duration > 0 ? { from: this.controls.target.clone(), to, duration, start: null } : null;
    if (!this.pan) this.moveTarget(to);
    this.requestRender();
    return true;
  }

  /** Remove the `focus()` highlight. */
  clearHighlight(): void {
    this.setFocusGlow(null);
    if (!this.focusState) return;
    if (this.focusState.timer) clearTimeout(this.focusState.timer);
    if (this.focusState.mesh) {
      this.focusState.mesh.removeFromParent();
      disposeObject(this.focusState.mesh);
    }
    this.focusState = null;
    this.requestRender();
  }

  /** Frame the visible part of the plan. */
  fitView(): void {
    this.pan = null;
    const box = new THREE.Box3();
    for (const b of this.built) {
      if (!b.group.visible) continue;
      box.expandByObject(b.group);
      // Low walls must not change the framing: count them at their real height.
      for (const wall of b.walls.values()) box.max.y = Math.max(box.max.y, b.group.position.y + (wall.userData.wallHeight as number));
    }
    if (box.isEmpty()) box.set(new THREE.Vector3(-5, 0, -5), new THREE.Vector3(5, 3, 5));
    const center = box.getCenter(new THREE.Vector3());
    const size = box.getSize(new THREE.Vector3());

    if (this.mode === '3d') {
      const radius = Math.max(box.getBoundingSphere(new THREE.Sphere()).radius, 1);
      const distance = (radius / Math.sin(THREE.MathUtils.degToRad(this.perspective.fov / 2))) * 1.05;
      const direction = new THREE.Vector3(0.55, 1, 0.9).normalize();
      this.perspective.position.copy(center).addScaledVector(direction, distance);
      this.perspective.near = Math.max(distance / 1000, 0.05);
      this.perspective.far = distance * 20;
      this.perspective.updateProjectionMatrix();
    } else {
      const aspect = this.aspect();
      let halfW = (size.x / 2) * 1.1 + 0.5;
      let halfH = (size.z / 2) * 1.1 + 0.5;
      if (halfW / halfH < aspect) halfW = halfH * aspect;
      else halfH = halfW / aspect;
      Object.assign(this.ortho, { left: -halfW, right: halfW, top: halfH, bottom: -halfH, zoom: 1 });
      // A tiny +z offset keeps the camera "up" well defined: screen-up becomes world -z (plan -y).
      this.ortho.position.set(center.x, box.max.y + 100, center.z + 1e-3);
      this.ortho.updateProjectionMatrix();
    }
    this.controls.target.copy(center);
    this.controls.update();
    this.requestRender();
  }

  /** PNG data URL of the current view. */
  screenshot(): string {
    this.render();
    return this.renderer.domElement.toDataURL('image/png');
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    cancelAnimationFrame(this.rafId);
    this.reducedMotion?.removeEventListener('change', this.onReducedMotionChange);
    this.resizeObserver.disconnect();
    this.controls.dispose();
    this.clearHighlight();
    this.setGhost(null);
    this.removeUnderlay();
    this.clearPlan();
    this.overlays.dispose();
    this.models.dispose();
    this.renderer.dispose();
    this.events.clear();
    this.element.remove();
  }

  // ---------------------------------------------------------------- internals

  private get camera(): THREE.Camera {
    return this.mode === '3d' ? this.perspective : this.ortho;
  }

  private createControls(): OrbitControls {
    const controls = new OrbitControls(this.mode === '3d' ? this.perspective : this.ortho, this.renderer.domElement);
    controls.enableRotate = this.mode === '3d';
    controls.maxPolarAngle = Math.PI / 2 - 0.05;
    controls.screenSpacePanning = true;
    // Zoom toward the pointer, so any spot (e.g. a small model) can be zoomed into, not only the
    // orbit target; the minimum distance keeps the camera from passing through models.
    controls.zoomToCursor = true;
    controls.minDistance = 0.3;
    controls.maxZoom = 400;
    controls.addEventListener('change', () => this.requestRender());
    // The user grabbed the camera: stop a running centerOn.
    controls.addEventListener('start', () => (this.pan = null));
    return controls;
  }

  private aspect(): number {
    const { clientWidth: w, clientHeight: h } = this.element;
    return w > 0 && h > 0 ? w / h : 1;
  }

  private resize(): void {
    const { clientWidth: w, clientHeight: h } = this.element;
    if (w === 0 || h === 0) return;
    this.renderer.setSize(w, h);
    this.labelRenderer.setSize(w, h);
    const aspect = w / h;
    this.perspective.aspect = aspect;
    this.perspective.updateProjectionMatrix();
    const halfH = (this.ortho.top - this.ortho.bottom) / 2;
    this.ortho.left = -halfH * aspect;
    this.ortho.right = halfH * aspect;
    this.ortho.updateProjectionMatrix();
    this.requestRender();
  }

  private requestRender(): void {
    this.dirty = true;
  }

  private loop = (time: number): void => {
    this.rafId = requestAnimationFrame(this.loop);
    if (this.pan) this.stepPan(time);
    if (this.animateBeams(time)) this.dirty = true;
    if (this.animateFlows(time)) this.dirty = true;
    if (this.dirty) this.render();
  };

  private stepPan(time: number): void {
    const pan = this.pan!;
    pan.start ??= time;
    const t = pan.duration > 0 ? Math.min((time - pan.start) / pan.duration, 1) : 1;
    const k = easeOutCubic(t);
    const target = pan.from.clone().lerp(pan.to, k);
    if (pan.zoom) {
      this.ortho.zoom = lerpZoom(pan.zoom.from, pan.zoom.to, k);
      this.ortho.updateProjectionMatrix();
    }
    if (pan.offset) {
      const o = lerpOffset(pan.offset.from, pan.offset.to, k);
      this.camera.position.copy(target).add(new THREE.Vector3(o.x, o.y, o.z));
      this.controls.target.copy(target);
      this.controls.update();
      this.requestRender();
    } else {
      this.moveTarget(target);
    }
    if (t >= 1) this.pan = null;
  }

  /**
   * The `'auto'` frame angle: the first of `autoFrameCandidates` from which no 3D model (and no
   * wall drawn at full height) stands between the camera and a target, else the one that hides
   * the fewest. A hit within `FRAME_OCCLUSION_MARGIN` of a target doesn't count, so an item
   * sitting on its own model is not hidden by it.
   */
  private autoFrameAngle(resolved: ResolvedFrame, to: THREE.Vector3, distance: number): FrameAngle {
    const center = { x: to.x, y: to.z };
    const preferred = autoFrameAngle(this.levelCenter(resolved.levelId) ?? center, center);
    const built = this.built.find((b) => b.levelId === resolved.levelId);
    if (!built) return preferred;
    const blockers: THREE.Object3D[] = [];
    if (this.showModels) for (const m of built.models) blockers.push(m.slot);
    if (this.wallDisplay === 'full') blockers.push(...built.walls.values());
    if (blockers.length === 0) return preferred;

    const elevation = built.group.position.y;
    const points = resolved.targets.map((t) => new THREE.Vector3(t.center.x, elevation + t.height, t.center.y));
    const ray = new THREE.Raycaster();
    let best = preferred;
    let bestHidden = Infinity;
    for (const candidate of autoFrameCandidates(preferred)) {
      const o = frameAngleOffset(candidate, distance);
      const eye = to.clone().add(new THREE.Vector3(o.x, o.y, o.z));
      let hidden = 0;
      for (const point of points) {
        const toPoint = point.clone().sub(eye);
        const length = toPoint.length();
        ray.set(eye, toPoint.normalize());
        ray.far = Math.max(length - FRAME_OCCLUSION_MARGIN, 0);
        if (ray.far > 0 && ray.intersectObjects(blockers, true).length > 0) hidden++;
      }
      if (hidden === 0) return candidate;
      if (hidden < bestHidden) {
        best = candidate;
        bestHidden = hidden;
      }
    }
    return best;
  }

  /** The middle of a built level's contents in plan coordinates, or null when it has none. */
  private levelCenter(levelId: string): Point | null {
    const built = this.built.find((b) => b.levelId === levelId);
    if (!built) return null;
    const box = new THREE.Box3().setFromObject(built.group);
    if (box.isEmpty()) return null;
    const c = box.getCenter(new THREE.Vector3());
    return { x: c.x, y: c.z };
  }

  /** Move the orbit target to `center`, shifting the camera by the same amount (same zoom, distance and angle). */
  private moveTarget(center: THREE.Vector3): void {
    this.camera.position.add(center.clone().sub(this.controls.target));
    this.controls.target.copy(center);
    this.controls.update();
    this.requestRender();
  }

  /**
   * Advance the beam pulses. True while a beam is visible and motion is allowed: only then does
   * the viewer render every frame; otherwise it stays on demand.
   */
  private animateBeams(time: number): boolean {
    if (this.reducedMotion?.matches || this.pointViews.size === 0) return false;
    let animating = false;
    let visible: Set<string> | null = null;
    for (const view of this.pointViews.values()) {
      visible ??= this.shownLevelIds();
      if (!view.hasBeams(visible)) continue;
      view.updateBeams(time);
      animating = true;
    }
    return animating;
  }

  /** Move the flow beads; true while any are visible and motion is allowed. */
  private animateFlows(time: number): boolean {
    if (this.reducedMotion?.matches || this.flowViews.length === 0) return false;
    const shown = this.shownLevelIds();
    let animating = false;
    for (const { levelId, view } of this.flowViews) {
      if (!shown.has(levelId)) continue;
      view.update(time);
      animating = true;
    }
    return animating;
  }

  /** Rebuild the flow beads for the current plan and `flows`. */
  private attachFlows(): void {
    for (const { view } of this.flowViews) {
      view.group.removeFromParent();
      disposeObject(view.group);
    }
    this.flowViews = [];
    for (const b of this.built) {
      const level = this.levelById(b.levelId);
      for (const pipe of level?.pipelines ?? []) {
        const direction = this.flows.get(pipe.id);
        if (!direction || !b.pipelines.has(pipe.id)) continue;
        const view = new PipelineFlow(pipe, direction);
        b.group.add(view.group);
        this.flowViews.push({ levelId: b.levelId, view });
      }
    }
  }

  /** Apply the current tint (or none) of one pipeline to its pipe material, in place. */
  private applyPipelineTint(id: string): void {
    const tint = this.pipeTints.get(id);
    for (const b of this.built) {
      const data = b.pipelines.get(id)?.userData.pipeline as PipelineUserData | undefined;
      if (data) toThreeColor(tint ?? data.baseColor, data.material.color);
    }
  }

  private onReducedMotionChange = (): void => {
    if (this.reducedMotion?.matches) for (const view of this.pointViews.values()) view.updateBeams(null);
    if (this.reducedMotion?.matches) for (const { view } of this.flowViews) view.update(null);
    this.requestRender();
  };

  private render(): void {
    this.dirty = false;
    this.fitPipeWidths();
    this.overlays.place(this.resolveOverlay);
    this.renderer.render(this.scene, this.camera);
    this.labelRenderer.render(this.scene, this.camera);
    this.overlays.report();
    this.events.emit('render', undefined);
  }

  /** Where an overlay anchor is right now (level-local), or null while it doesn't exist or its layer is hidden. */
  private resolveOverlay = (anchor: OverlayAnchor): OverlayPlace | null => {
    if (!('kind' in anchor)) {
      const built = this.built.find((b) => b.levelId === anchor.levelId);
      return built ? { parent: built.group, position: new THREE.Vector3(anchor.position.x, anchor.elevation ?? 0, anchor.position.y) } : null;
    }
    if (anchor.kind === 'marker') {
      for (const b of this.built) {
        const object = b.markers.get(anchor.id);
        if (!object) continue;
        // Top of whatever the marker shows now: glyph, placeholder box or loaded model.
        object.updateWorldMatrix(true, false);
        const box = new THREE.Box3().setFromObject(object);
        const top = box.isEmpty() ? object.position.y : box.max.y - b.group.position.y;
        return { parent: b.group, position: new THREE.Vector3(object.position.x, top, object.position.z) };
      }
      return null;
    }
    const view = this.pointViews.get(anchor.layerId);
    const at = view?.pointPosition(anchor.id);
    const built = at && this.built.find((b) => b.levelId === at.levelId);
    if (!view || !at || !built || view.groups.get(at.levelId)?.visible === false) return null;
    at.position.y += at.radius;
    return { parent: built.group, position: at.position };
  };

  /** Thicken distant pipes (and their flow beads) to the minimum on-screen width. */
  private fitPipeWidths(): void {
    const height = this.element.clientHeight;
    for (const b of this.built) {
      if (!b.group.visible) continue;
      for (const group of b.pipelines.values()) updatePipeWidths(group, this.camera, height, this.pipeMinWidth);
    }
    for (const { view } of this.flowViews) updatePipeWidths(view.group, this.camera, height, this.pipeMinWidth);
  }

  /** Swap each model slot's placeholder for the loaded model (if the slot is still in the scene). */
  private loadModels(): void {
    for (const b of this.built) {
      for (const slot of b.models) {
        this.models.load(slot.asset.url, { mounted: slot.asset.mounted }).then(
          (template) => this.fillSlot(b, slot, template),
          () => undefined, // logged by the cache; the placeholder stays
        );
      }
    }
  }

  private fillSlot(built: BuiltLevel, slot: ModelSlot, template: THREE.Object3D): void {
    if (this.disposed || !this.built.includes(built) || !slot.placeholder) return;
    const instance = this.models.instantiate(template, { kind: 'marker', id: slot.markerId, levelId: built.levelId }, this.modelStyle(slot));
    instance.scale.setScalar(slot.scale);
    if (this.hoveredMesh === slot.placeholder) this.setHover(null);
    slot.placeholder.removeFromParent();
    disposeObject(slot.placeholder);
    slot.placeholder = null;
    slot.slot.add(instance);
    // A fill level is placed by the model's world bounds, known only now that it is in the scene.
    if (this.levels.has(slot.markerId)) applyModelStyle(instance, this.modelStyle(slot));
    // A model that loads after its marker was focused takes the glow (and the ring its size).
    if (this.focusState?.target.kind === 'marker' && this.focusState.target.id === slot.markerId) this.updateHighlight();
    this.requestRender();
  }

  private modelStyle(slot: ModelSlot): ModelStyle {
    const tint = this.tints.get(slot.markerId);
    const clay = toThreeColor(this.colors.model);
    const level = this.levels.get(slot.markerId);
    if (level !== undefined) {
      const fill = { fraction: level.fraction, color: toThreeColor(level.color), empty: level.empty === undefined ? clay : toThreeColor(level.empty) };
      return { clay, accent: null, fill };
    }
    if (tint !== undefined) return { clay, accent: clay.clone().lerp(toThreeColor(tint), this.markerTintStrength), whole: true };
    return { clay, accent: slot.color ? toThreeColor(slot.color) : null, whole: false };
  }

  /** Apply the current tint (or none) of one marker to its scene objects, in place. */
  private applyTint(id: string): void {
    const tint = this.tints.get(id);
    for (const b of this.built) {
      const slot = b.models.find((m) => m.markerId === id);
      if (slot) {
        if (slot.placeholder) recolor(slot.placeholder, tint, this.markerTintStrength);
        else applyModelStyle(slot.slot, this.modelStyle(slot));
        continue;
      }
      const glyph = b.markers.get(id);
      if (glyph && (glyph as THREE.Mesh).isMesh) recolor(glyph as THREE.Mesh, tint, this.markerTintStrength);
    }
  }

  private applyTints(): void {
    for (const id of new Set([...this.tints.keys(), ...this.levels.keys()])) this.applyTint(id);
  }

  private applyModelVisibility(): void {
    for (const b of this.built) for (const slot of b.models) slot.slot.visible = this.showModels;
  }

  private applyWallDisplay(): void {
    const low = this.wallDisplay === 'low' && this.mode === '3d' ? this.lowWallHeight : null;
    for (const b of this.built) setWallHeights(b, low);
  }

  private attachGhost(): void {
    if (!this.ghost) return;
    this.built.find((b) => b.levelId === this.ghost?.spec.levelId)?.group.add(this.ghost.mesh);
  }

  private setRay(clientX: number, clientY: number): void {
    const rect = this.renderer.domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1);
    this.raycaster.setFromCamera(ndc, this.camera);
  }

  /** Where the current ray meets the horizontal plane at world height `y`. */
  private floorPoint(y: number): THREE.Vector3 | null {
    return this.raycaster.ray.intersectPlane(new THREE.Plane(new THREE.Vector3(0, 1, 0), -y), new THREE.Vector3());
  }

  /**
   * Start dragging what is under the pointer: a marker (with `movableMarkers`) on its level's
   * floor plane, or a draggable data point on the horizontal plane at its own height. True when a
   * drag started.
   */
  private startDrag(event: PointerEvent): boolean {
    const { target } = this.pick(event);
    if (!target) return false;
    const built = this.built.find((b) => b.levelId === target.levelId);
    if (!built) return false;
    let start: THREE.Vector3;
    let elevation = built.group.position.y;
    let move: (x: number, z: number) => void;
    if (target.kind === 'marker' && this.movableMarkers) {
      const object = built.markers.get(target.id);
      if (!object) return false;
      start = object.position;
      move = (x, z) => void ((object.position.x = x), (object.position.z = z));
    } else if (target.kind === 'point' && target.layerId !== undefined) {
      const view = this.pointViews.get(target.layerId);
      const at = view?.isDraggable(target.id) ? view.pointPosition(target.id) : null;
      if (!view || !at) return false;
      start = at.position;
      elevation += at.position.y;
      move = (x, z) => void view.movePoint(target.id, x, z);
    } else {
      return false;
    }
    const floor = this.floorPoint(elevation);
    if (!floor) return false;
    this.drag = {
      layerId: target.kind === 'point' ? target.layerId : undefined,
      id: target.id,
      levelId: target.levelId,
      move,
      elevation,
      offset: { x: start.x - floor.x, z: start.z - floor.z },
      original: { x: start.x, z: start.z },
      position: { x: start.x, z: start.z },
      moved: false,
      pointerId: event.pointerId,
    };
    this.controls.enabled = false;
    this.pan = null;
    this.renderer.domElement.setPointerCapture(event.pointerId);
    this.renderer.domElement.style.cursor = 'grabbing';
    this.tooltip.hidden = true;
    return true;
  }

  private updateDrag(event: PointerEvent): void {
    const drag = this.drag!;
    this.setRay(event.clientX, event.clientY);
    const floor = this.floorPoint(drag.elevation);
    if (!floor) return;
    let x = floor.x + drag.offset.x;
    let z = floor.z + drag.offset.z;
    if (this.moveGrid > 0 && !event.altKey) {
      x = Math.round(x / this.moveGrid) * this.moveGrid;
      z = Math.round(z / this.moveGrid) * this.moveGrid;
    }
    drag.moved ||= Math.abs(x - drag.original.x) > 1e-9 || Math.abs(z - drag.original.z) > 1e-9;
    drag.position = { x, z };
    drag.move(x, z);
    this.requestRender();
  }

  /**
   * Finish a drag. With an event, emit `markermove`/`pointmove` (moved) or a `click` (not moved);
   * with null the drag is cancelled, and `restore` puts the dragged object back where it started.
   */
  private endDrag(event: PointerEvent | null, restore = true): void {
    const drag = this.drag;
    if (!drag) return;
    this.drag = null;
    this.controls.enabled = true;
    const canvas = this.renderer.domElement;
    if (canvas.hasPointerCapture(drag.pointerId)) canvas.releasePointerCapture(drag.pointerId);
    canvas.style.cursor = '';
    if (!event) {
      if (restore && drag.moved) {
        drag.move(drag.original.x, drag.original.z);
        this.requestRender();
      }
      return;
    }
    if (drag.moved) {
      const { id, levelId } = drag;
      const position = { x: drag.position.x, y: drag.position.z };
      if (drag.layerId === undefined) this.events.emit('markermove', { id, levelId, position });
      else this.events.emit('pointmove', { layerId: drag.layerId, id, levelId, position });
    } else {
      const { target, point } = this.pick(event);
      this.events.emit('click', { target, point, originalEvent: event });
    }
  }

  private attachUnderlay(): void {
    if (!this.underlay) return;
    const target = this.built.find((b) => b.levelId === this.underlay?.levelId) ?? this.built[0];
    if (target) target.group.add(this.underlay.mesh);
  }

  private removeUnderlay(): void {
    if (!this.underlay) return;
    this.underlay.mesh.removeFromParent();
    disposeObject(this.underlay.mesh);
    this.underlay = null;
  }

  private clearPlan(): void {
    // The underlay outlives plan rebuilds: detach it before the level groups are disposed.
    this.underlay?.mesh.removeFromParent();
    this.ghost?.mesh.removeFromParent();
    this.focusState?.mesh?.removeFromParent();
    this.endDrag(null, false);
    this.overlays.detach(); // host elements outlive plan rebuilds; the next render re-attaches them
    for (const id of new Set([...this.pointViews.keys(), ...this.heatmaps.keys()])) this.removeLayerObjects(id);
    for (const b of this.built) {
      disposeObject(b.group);
      this.planGroup.remove(b.group);
    }
    this.built = [];
    this.flowViews = []; // disposed with their level groups
    this.hovered = null;
    this.hoveredMesh = null;
    this.tooltip.hidden = true;
  }

  private visibleLevelIds(): Set<string> {
    if (!this.plan) return new Set();
    if (this.level !== 'all') return new Set([this.level]);
    // 2D shows one level at a time; with 'all' selected, show the lowest one.
    if (this.mode === '2d') {
      const lowest = [...this.plan.levels].sort((a, b) => a.elevation - b.elevation)[0];
      return new Set(lowest ? [lowest.id] : []);
    }
    return new Set(this.plan.levels.map((l) => l.id));
  }

  /** Levels whose groups are currently shown (the selection, narrowed by the mode). */
  private shownLevelIds(): Set<string> {
    return new Set(this.built.filter((b) => b.group.visible).map((b) => b.levelId));
  }

  private applyLevelVisibility(): void {
    const visible = this.visibleLevelIds();
    for (const b of this.built) b.group.visible = visible.has(b.levelId);
  }

  private levelById(id: string): Level | undefined {
    return this.plan?.levels.find((l) => l.id === id);
  }

  private applyLayer(layer: DataLayer): void {
    if (!this.plan) return;
    if (layer.type === 'points') {
      let view = this.pointViews.get(layer.id);
      if (!view) {
        view = new PointLayerView(layer.id, (levelId, group) => this.built.find((b) => b.levelId === levelId)?.group.add(group));
        view.setMode(this.mode);
        this.pointViews.set(layer.id, view);
      }
      const heights = new Map(this.plan.levels.map((l) => [l.id, l.height]));
      view.sync(layer, new Set(this.built.map((b) => b.levelId)), this.colors.point, heights);
      // A live update during a drag must not pull the dragged point back: keep it under the
      // pointer, unless the update removed it, moved it to another level or made it undraggable.
      const drag = this.drag;
      if (drag?.layerId === layer.id) {
        if (view.isDraggable(drag.id) && view.pointPosition(drag.id)?.levelId === drag.levelId) drag.move(drag.position.x, drag.position.z);
        else this.endDrag(null, false);
      }
    } else if (layer.type === 'heatmap') {
      this.applyHeatmap(layer);
    }
  }

  /** Per level: reuse the mesh and cached grid when only values changed, else (re)build. */
  private applyHeatmap(layer: HeatmapLayer): void {
    let levels = this.heatmaps.get(layer.id);
    if (!levels) this.heatmaps.set(layer.id, (levels = new Map()));
    const clipped = (layer.byRoom ?? false) || (layer.clipToRooms ?? true);
    const key = `${layer.resolution ?? ''}|${clipped}|${layer.byRoom ?? false}|${layer.elevation ?? ''}`;
    for (const b of this.built) {
      const level = this.levelById(b.levelId);
      const points = level ? heatmapPointsOn(layer, b.levelId) : [];
      let entry = levels.get(b.levelId);
      if (!level || points.length === 0) {
        if (entry) this.disposeHeatmapLevel(entry);
        levels.delete(b.levelId);
        continue;
      }
      // Without room clipping the grid bounds follow the points, so it can't be cached.
      const reusable = entry && entry.key === key && clipped;
      if (entry && reusable) {
        const texture = entry.mesh.material.map as THREE.DataTexture;
        fillHeatmap(entry.grid, points, layer, texture.image.data as Uint8Array<ArrayBuffer>);
        texture.needsUpdate = true;
        continue;
      }
      if (entry) this.disposeHeatmapLevel(entry);
      const grid = heatmapGrid(level, layer, points);
      if (!grid) {
        levels.delete(b.levelId);
        continue;
      }
      const { width, height, minX, minY, cellSize } = grid;
      const mesh = buildHeatmapMesh({ data: fillHeatmap(grid, points, layer), width, height, minX, minY, cellSize }, layer.elevation) as HeatmapLevel['mesh'];
      const group = new THREE.Group();
      group.name = `layer:${layer.id}`;
      group.add(mesh);
      b.group.add(group);
      entry = { group, mesh, grid, key };
      levels.set(b.levelId, entry);
    }
  }

  private disposeHeatmapLevel(entry: HeatmapLevel): void {
    disposeObject(entry.group);
    entry.group.removeFromParent();
  }

  private removeLayerObjects(id: string): void {
    if (this.drag?.layerId === id) this.endDrag(null, false);
    this.pointViews.get(id)?.dispose();
    this.pointViews.delete(id);
    for (const entry of this.heatmaps.get(id)?.values() ?? []) this.disposeHeatmapLevel(entry);
    this.heatmaps.delete(id);
    if (this.hovered?.layerId === id) {
      this.hovered = null;
      this.hoveredMesh = null;
      this.tooltip.hidden = true;
    }
  }

  private lookupPoint = (layerId: string, id: string) => {
    const found = this.pointViews.get(layerId)?.pointPosition(id);
    if (!found) return null;
    return { levelId: found.levelId, position: { x: found.position.x, y: found.position.z }, height: found.position.y, radius: found.radius };
  };

  /** (Re)draws the focus highlight for the current target, e.g. after a rebuild or a point update. */
  private updateHighlight(): void {
    const state = this.focusState;
    if (!state || !this.plan) return;
    if (state.mesh) {
      state.mesh.removeFromParent();
      disposeObject(state.mesh);
      state.mesh = null;
    }
    const resolved = resolveFocus(this.plan, state.target, this.lookupPoint, this.lookupMarker);
    const group = resolved && this.built.find((b) => b.levelId === resolved.levelId)?.group;
    if (!resolved || !group) return;
    state.mesh = buildHighlight(resolved, toThreeColor(state.color));
    group.add(state.mesh);
    this.applyFocusGlow();
    this.requestRender();
  }

  /** Half the larger side of a marker's 3D model, scale applied; null for a glyph. */
  private lookupMarker = (markerId: string) => {
    for (const b of this.built) {
      const slot = b.models.find((m) => m.markerId === markerId);
      if (slot) return { radius: (Math.max(slot.asset.size.width, slot.asset.size.depth) * slot.scale) / 2 };
    }
    return null;
  };

  /** Lights up the focused marker (its whole model, or its glyph) in the focus color. */
  private applyFocusGlow(): void {
    const state = this.focusState;
    if (!state || state.target.kind !== 'marker') return this.setFocusGlow(null);
    const id = state.target.id;
    const object = this.built.map((b) => b.markers.get(id)).find((o) => o !== undefined) ?? null;
    this.setFocusGlow(object && { object, color: toThreeColor(state.color).multiplyScalar(FOCUS_GLOW) });
  }

  private setFocusGlow(glow: { object: THREE.Object3D; color: THREE.Color } | null): void {
    const previous = this.focusGlow;
    this.focusGlow = glow;
    if (previous && previous.object !== glow?.object) setEmissive(previous.object, this.isHovered(previous.object) ? HOVER_EMISSIVE : BLACK);
    if (glow) setEmissive(glow.object, glow.color);
    this.requestRender();
  }

  /** Whether the hovered mesh belongs to `object` (a model slot or a glyph). */
  private isHovered(object: THREE.Object3D): boolean {
    let o: THREE.Object3D | null = this.hoveredMesh;
    while (o && o !== object) o = o.parent;
    return o !== null;
  }

  /** The emissive a model or glyph goes back to when the pointer leaves it. */
  private restingEmissive(mesh: THREE.Mesh): THREE.Color {
    const glow = this.focusGlow;
    if (!glow) return BLACK;
    let o: THREE.Object3D | null = mesh;
    while (o && o !== glow.object) o = o.parent;
    return o ? glow.color : BLACK;
  }

  /** Recompute every room floor color from its base color and the room layers. */
  private applyRoomColors(): void {
    const roomLayers = this.layers.filter((l): l is RoomLayer => l.type === 'rooms');
    for (const b of this.built) {
      const level = this.levelById(b.levelId);
      if (!level) continue;
      for (const room of level.rooms) {
        const mesh = b.rooms.get(room.id);
        if (!mesh) continue;
        let color: string = mesh.userData.baseColor;
        let opacity = 1;
        for (const layer of roomLayers) {
          const c = layer.color(room, level);
          if (c) {
            color = c;
            opacity = layer.opacity ?? 0.85;
          }
        }
        toThreeColor(color, mesh.material.color);
        mesh.material.opacity = opacity;
        mesh.material.transparent = opacity < 1;
      }
    }
  }

  private tooltipFor(pick: PickInfo): string | null {
    const level = this.levelById(pick.levelId);
    if (!level) return null;
    if (pick.kind === 'room') {
      const room = level.rooms.find((r) => r.id === pick.id);
      if (!room) return null;
      // Last room layer with a tooltip for this room wins, mirroring color precedence.
      for (const layer of [...this.layers].reverse()) {
        if (layer.type === 'rooms' && layer.tooltip) {
          const text = layer.tooltip(room, level);
          if (text) return text;
        }
      }
      return null;
    }
    if (pick.kind === 'point') {
      const layer = this.layers.find((l): l is PointLayer => l.id === pick.layerId && l.type === 'points');
      const point = layer?.points.find((p) => p.id === pick.id);
      return (point && layer?.tooltip?.(point)) || null;
    }
    if (pick.kind === 'marker') return level.markers.find((m) => m.id === pick.id)?.name || null;
    if (pick.kind === 'pipeline') {
      const pipe = level.pipelines.find((p) => p.id === pick.id);
      if (!pipe) return null;
      return pipelineTooltip(pipe, this.format);
    }
    return null;
  }

  /**
   * Change how measurements are written in the viewer's labels (the pipeline tooltip's diameter;
   * plans stay in meters). Only the formatters given change; pass `DEFAULT_DISPLAY_FORMATTERS` to
   * go back to metric.
   */
  setFormatters(formatters: Partial<DisplayFormatters>): void {
    this.format = mergeFormatters(this.format, formatters);
    this.refreshTooltip();
  }

  /** Live data changed under an open tooltip: update its text in place (or hide it). */
  private refreshTooltip(): void {
    if (this.tooltip.hidden) return;
    const text = this.hovered ? this.tooltipFor(this.hovered) : null;
    if (text) this.tooltip.textContent = text;
    else this.tooltip.hidden = true;
  }

  private pick(event: { clientX: number; clientY: number }): { target: PickInfo | null; mesh: THREE.Mesh | null; point: Point | null } {
    this.setRay(event.clientX, event.clientY);

    const candidates: THREE.Object3D[] = [];
    for (const b of this.built) {
      if (!b.group.visible) continue;
      b.group.traverseVisible((o) => {
        if (o.userData.pick) candidates.push(o);
      });
    }
    const hit = this.raycaster.intersectObjects(candidates, false)[0];
    if (hit) {
      return {
        target: { ...(hit.object.userData.pick as PickInfo) },
        mesh: hit.object as THREE.Mesh,
        point: { x: hit.point.x, y: hit.point.z },
      };
    }

    // Missed everything: project onto the floor of the lowest visible level.
    const visible = this.built.filter((b) => b.group.visible);
    const floorY = visible.length ? Math.min(...visible.map((b) => b.group.position.y)) : 0;
    const hitPoint = new THREE.Vector3();
    const onFloor = this.raycaster.ray.intersectPlane(new THREE.Plane(new THREE.Vector3(0, 1, 0), -floorY), hitPoint);
    return { target: null, mesh: null, point: onFloor ? { x: hitPoint.x, y: hitPoint.z } : null };
  }

  private setHover(mesh: THREE.Mesh | null): void {
    // A part of a 3D model (or of a pipeline) lights up the whole model (or pipeline). The focused
    // marker keeps its focus glow under the pointer and gets it back when the pointer leaves.
    if (this.hoveredMesh) setEmissive(hoverTarget(this.hoveredMesh), this.restingEmissive(this.hoveredMesh));
    if (mesh && this.restingEmissive(mesh) === BLACK) setEmissive(hoverTarget(mesh), HOVER_EMISSIVE);
    this.hoveredMesh = mesh;
    this.requestRender();
  }

  private onPointerDown = (event: PointerEvent): void => {
    this.downAt = { x: event.clientX, y: event.clientY };
    this.pressed = null;
    if (this.dragOut && event.button === 0) {
      const ref = this.pick(event).target;
      const camera = this.controls.object as THREE.PerspectiveCamera | THREE.OrthographicCamera;
      if (ref) {
        this.pressed = { ref, position: camera.position.clone(), quaternion: camera.quaternion.clone(), zoom: camera.zoom, target: this.controls.target.clone() };
      }
    }
    if (event.button === 0 && !this.drag && this.startDrag(event)) {
      this.downAt = null;
      event.stopImmediatePropagation(); // keep OrbitControls out of it
    }
  };

  /** Drag-out: cancel the drag or camera movement, let go of the pointer and hand the gesture to the host. */
  private leaveDrag(event: PointerEvent): void {
    const pressed = this.pressed!;
    this.pressed = null;
    this.downAt = null;
    const canvas = this.renderer.domElement;
    if (this.drag) {
      this.endDrag(null);
    } else {
      // The press moved the camera (orbit or pan): put it back, and end the controls' gesture by
      // replacing them, since they would otherwise keep following the pointer.
      const camera = this.controls.object as THREE.PerspectiveCamera | THREE.OrthographicCamera;
      camera.position.copy(pressed.position);
      camera.quaternion.copy(pressed.quaternion);
      camera.zoom = pressed.zoom;
      camera.updateProjectionMatrix();
      this.controls.dispose();
      this.controls = this.createControls();
      this.controls.target.copy(pressed.target);
      this.controls.update();
    }
    if (canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId);
    this.requestRender();
    this.events.emit('entitydragout', { ref: pressed.ref, clientX: event.clientX, clientY: event.clientY, originalEvent: event });
  }

  private onPointerUp = (event: PointerEvent): void => {
    this.pressed = null;
    if (this.drag) {
      this.endDrag(event);
      return;
    }
    if (!this.downAt) return;
    const moved = Math.hypot(event.clientX - this.downAt.x, event.clientY - this.downAt.y);
    this.downAt = null;
    if (moved > CLICK_TOLERANCE) return;
    const { target, point } = this.pick(event);
    this.events.emit('click', { target, point, originalEvent: event });
  };

  private onPointerMove = (event: PointerEvent): void => {
    if (this.pressed) {
      const rect = this.renderer.domElement.getBoundingClientRect();
      if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) {
        this.leaveDrag(event);
        return;
      }
    }
    if (this.drag) {
      this.updateDrag(event);
      return;
    }
    if (event.buttons !== 0) return; // dragging the camera
    const { target, mesh, point } = this.pick(event);
    const changed = target?.kind !== this.hovered?.kind || target?.id !== this.hovered?.id;
    if (changed) {
      this.hovered = target;
      this.setHover(target?.kind === 'wall' ? null : mesh);
      const draggable =
        (target?.kind === 'marker' && this.movableMarkers) ||
        (target?.kind === 'point' && target.layerId !== undefined && this.pointViews.get(target.layerId)?.isDraggable(target.id));
      this.renderer.domElement.style.cursor = draggable ? 'grab' : target && target.kind !== 'wall' ? 'pointer' : '';
      this.events.emit('hover', { target, point, originalEvent: event });
    }
    const text = target ? this.tooltipFor(target) : null;
    this.tooltip.hidden = !text;
    if (text) {
      const rect = this.element.getBoundingClientRect();
      this.tooltip.textContent = text;
      this.tooltip.style.transform = `translate(${event.clientX - rect.left + 14}px, ${event.clientY - rect.top + 14}px)`;
    }
  };

  private onPointerLeave = (event: PointerEvent): void => {
    this.tooltip.hidden = true;
    if (this.hovered) {
      this.hovered = null;
      this.setHover(null);
      this.events.emit('hover', { target: null, point: null, originalEvent: event });
    }
  };
}

/** Set a marker glyph or placeholder to `tint`, or back to its base color. */
/** Color `mesh` in its base color, mixed toward `tint` by `strength` (0–1) when there is one. */
function recolor(mesh: THREE.Mesh, tint: string | undefined, strength: number): void {
  const material = mesh.material as THREE.MeshStandardMaterial;
  toThreeColor(mesh.userData.baseColor as string, material.color);
  if (tint !== undefined) material.color.lerp(toThreeColor(tint), strength);
}
