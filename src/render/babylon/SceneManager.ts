import '@babylonjs/core/Materials/standardMaterial';
import '@babylonjs/core/Rendering/edgesRenderer';
// Side-effect import: tree-shaken builds ship Scene without ray casting, and
// `createPickingRay` then throws at the first tap. Floor placement is built on
// it, so it has to be pulled in explicitly.
import { Ray } from '@babylonjs/core/Culling/ray';
import { Engine } from '@babylonjs/core/Engines/engine';
import type { AbstractEngine } from '@babylonjs/core/Engines/abstractEngine';
import { Scene } from '@babylonjs/core/scene';
import { ArcRotateCamera } from '@babylonjs/core/Cameras/arcRotateCamera';
import { UniversalCamera } from '@babylonjs/core/Cameras/universalCamera';
import { HemisphericLight } from '@babylonjs/core/Lights/hemisphericLight';
import { DirectionalLight } from '@babylonjs/core/Lights/directionalLight';
import { StandardMaterial } from '@babylonjs/core/Materials/standardMaterial';
import { Color3, Color4 } from '@babylonjs/core/Maths/math.color';
import { Matrix, Quaternion, Vector3 } from '@babylonjs/core/Maths/math.vector';
import { Plane } from '@babylonjs/core/Maths/math.plane';
import { PointerEventTypes } from '@babylonjs/core/Events/pointerEvents';
import { CreateBox } from '@babylonjs/core/Meshes/Builders/boxBuilder';
import { CreateDisc } from '@babylonjs/core/Meshes/Builders/discBuilder';
import { CreateGround } from '@babylonjs/core/Meshes/Builders/groundBuilder';
import { CreateLines } from '@babylonjs/core/Meshes/Builders/linesBuilder';
import { CreateTorus } from '@babylonjs/core/Meshes/Builders/torusBuilder';
import { TransformNode } from '@babylonjs/core/Meshes/transformNode';
import type { Mesh } from '@babylonjs/core/Meshes/mesh';
import type { AbstractMesh } from '@babylonjs/core/Meshes/abstractMesh';
import type { Material } from '@babylonjs/core/Materials/material';
import { VertexBuffer } from '@babylonjs/core/Buffers/buffer';

import type { AssemblyDef, BackgroundRole, PartDef, PlacementState, Pose } from '../../engine/types';
import type { Severity } from '../../engine/diagnostics';
import { assemblyCentroid, explodePose, pulseScale, sampleTimeline, type Timeline } from '../../engine/animation';
import { clonePose } from '../../engine/math';
import {
  HardwareScalingOptimization,
  LensFlaresOptimization,
  ParticlesOptimization,
  RenderTargetsOptimization,
  SceneOptimizer,
  SceneOptimizerOptions,
  ShadowsOptimization,
} from '@babylonjs/core/Misc/sceneOptimizer';
import { detectPerfProfile, type PerfProfile } from '../perf';
import { FloorEstimate } from '../../engine/floorEstimate';
import { createBestEngine, type RenderBackendKind } from './engineFactory';
import { STATUS_COLORS, type RecognitionStatus } from '../../vision/verdict';
import { ASSUMED_CAMERA_FOV_DEG } from '../../engine/tracking/markerTracking';
import { logEvent } from '../../diagnostics/log';
import {
  ANCHOR_EASE_MS, FOLLOW_STEP_MAX_M, FOLLOW_TOTAL_MAX_M,
  anchorMoved, blendUpright, carryWithAnchor, distanceBetween, samePose, yawOf, yawQuat,
} from './anchorMotion';
import { isTap } from '../../engine/tracking/tap';
import {
  cameraIntrinsics,
  type CameraIntrinsics,
  type IntrinsicsSource,
  type RawIntrinsics,
} from '../../perception/intrinsics';
import { roiForBox, type PartRoi } from '../../perception/roi';
import { edgesFromTriangles, type ModelEdge } from '../../perception/register';
import { partContour } from '../../perception/contour';
import { nativeCameraToBabylon } from '../../native/pose';
import { Quaternion as ThreeQuaternion, Vector3 as ThreeVector3 } from 'three';
import { readCameraFrame } from './cameraFrame';
import type { BaseTexture as XrCameraTexture } from '@babylonjs/core/Materials/Textures/baseTexture';
import { meshHalfExtents } from '../../engine/collision';
import type { TrackingState } from '../../engine/tracking/settle';
import { prefersReducedMotion } from '../../ui/motion';
import {
  DIAGNOSTIC_COLORS,
  applyPose,
  buildMesh,
  makeMaterial,
  makeOverlayMaterial,
} from './meshFactory';

/** How often to check that the render loop is still producing frames, ms. */
const WATCHDOG_INTERVAL_MS = 2000;

/** Frame interval when driving the scene from a timer instead of the display. */
const TIMER_FRAME_MS = 33;                              // ~30 fps

/** Nothing useful can be placed nearer than this: it is inside arm's reach. */
const MIN_PLACEMENT_M = 0.4;

/**
 * The distance at which the aiming marker is drawn at its nominal size.
 *
 * A ring of fixed size in the world is a ring that fills the screen when you
 * aim near your own feet — and aiming near your feet is what holding a phone at
 * a natural angle does. Measured at a 30° tilt: 0.68 m away and 91% of the
 * screen wide, a hoop around the operator rather than a target on the floor.
 *
 * A target is read as a target at a constant *apparent* size, so the marker is
 * scaled by its distance. This is the distance where that scale is 1, chosen
 * because a marker at arm's reach and one across the bench then both come out
 * at roughly a tenth of the screen: present, precise, and never in the way.
 */
const RETICLE_REF_M = 2.0;
/** Beyond this the marker would be a speck, or a hoop. */
const RETICLE_SCALE_RANGE: [number, number] = [0.25, 2];

/** How long after arming placement the first tap is ignored, ms. */
const PLACEMENT_ARM_DELAY_MS = 350;
/**
 * How long a tap will wait for the WebXR helper to finish building.
 *
 * Chrome keeps transient activation for five seconds and an await does not
 * spend it, so this is well inside what `requestSession` will still accept.
 */
const XR_PREPARE_WAIT_MS = 2000;
/** The window the frame rate is averaged over, ms. Long enough to be steady. */
const FPS_WINDOW_MS = 500;
/**
 * How long the studio view keeps drawing after the last thing that changed it.
 * Long enough for whatever settles on its own after a change — a texture
 * upload, the frame after a resize — and short enough that a still scene
 * stops costing anything within half a second.
 */
const IDLE_AFTER_MS = 500;
/**
 * A WebXR camera that covers this much ground, this fast, between two frames
 * was not carried there: people move at most a couple of metres a second, and
 * a dropped frame does not add speed. It is the platform re-basing its idea of
 * the room — the other half of "the platform moved the anchor".
 */
const XR_JUMP_MIN_M = 0.15;
const XR_JUMP_MIN_SPEED = 3;
/** An anchor correction this big is something the operator can see happen. */
const VISIBLE_CORRECTION_M = 0.02;
/** How often anchor corrections are worth a log line, ms. */
const ANCHOR_LOG_INTERVAL_MS = 5000;

export interface SceneRenderState {
  placements: Map<string, PlacementState>;
  severityByPart: Map<string, Severity>;
  selectedPartId: string | undefined;
  activePartIds: Set<string>;
  explodeFactor: number;
  /** Non-null while a build animation is scrubbing. */
  timeline?: Timeline;
  timelineT?: number;
  showBackground: boolean;
  showGhosts: boolean;
  /** Per-part camera-recognition status, driving a localised discrepancy tint. */
  recognitionByPart?: Map<string, RecognitionStatus>;
}

interface PartVisual {
  root: TransformNode;
  /** Primitive placeholder; hidden once an external model loads. */
  mesh: Mesh;
  /** Meshes from a loaded glTF/GLB, when the part references one. */
  loadedMeshes?: AbstractMesh[];
  solidMat: Material;
  overlayMat: Material;
  outline: boolean;
  /**
   * What an uninstalled part is tinted: its own colour, translucent. A uniform
   * grey made every unbuilt assembly look alike — a fifty-part engine whose
   * modules are colour-coded showed none of it until each part was placed.
   */
  ghostColor: string;
}

/**
 * Owns the Babylon scene and reconciles it against the app's render state each
 * frame. It is intentionally imperative and framework-free: React tells it
 * *what* the world should look like via `update`, and this class does the
 * minimal mesh mutation to get there. That separation keeps React out of the
 * per-frame hot path — the 60 fps render loop never triggers a reconcile.
 */
/**
 * How long a camera-frame request waits for an XR frame to serve it, ms.
 *
 * Generous against a slow frame, short against a session that has stopped
 * producing them: nobody should be left holding a promise that a dead session
 * was going to resolve.
 */
const CAMERA_FRAME_TIMEOUT_MS = 1500;

/**
 * Where on the floor to stand something brought into view: where the view
 * ray meets the floor, kept between its own size plus half a metre (not on
 * the operator's feet) and 5 m; looking level or up, straight ahead at the
 * auto-framed distance.
 */
export function floorSpotInView(
  eye: Vector3, view: Vector3, floorY: number, radiusM: number, framedM: number,
): Pose {
  const flat = new Vector3(view.x, 0, view.z);
  if (flat.lengthSquared() < 1e-6) flat.set(0, 0, 1);
  flat.normalize();
  const near = radiusM + 0.5;
  let along = framedM;
  if (view.y < -0.05 && eye.y > floorY) {
    const t = (floorY - eye.y) / view.y;
    along = Math.hypot(view.x * t, view.z * t);
  }
  along = Math.min(5, Math.max(near, along));
  return {
    position: [eye.x + flat.x * along, floorY, eye.z + flat.z * along],
    rotation: [0, 0, 0, 1],
  };
}

export class SceneManager {
  readonly engine: AbstractEngine;
  readonly renderBackend: RenderBackendKind;
  readonly scene: Scene;
  camera: ArcRotateCamera;
  /** Head camera used in AR: sits at the origin and is rotated by the device. */
  arCamera: UniversalCamera | undefined;
  private arMode = false;
  readonly assemblyRoot: TransformNode;

  private parts = new Map<string, PartVisual>();
  /**
   * Studio scenery, kept with its role because AR wants a different subset.
   *
   * On the desktop preview the bench, the fixture plate and the keep-out
   * volumes are the context that makes the model readable. In AR the real bench
   * is right there in the camera image, and a virtual one painted over it at
   * 25% alpha covered 98% of the screen — the actual gearbox was 1.7% of the
   * pixels, underneath a slate wash. That is what "the camera works but I don't
   * see the objects anywhere" looked like.
   */
  private background: { mesh: AbstractMesh; role: BackgroundRole }[] = [];
  private centroid: ReturnType<typeof assemblyCentroid>;
  private state: SceneRenderState | undefined;
  private startMs = performance.now();
  private optimizer: SceneOptimizer | undefined;
  readonly perf: PerfProfile;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private assembly: AssemblyDef,
    opts: { transparent?: boolean } = {},
    injected?: { engine: AbstractEngine; kind: RenderBackendKind; perf: PerfProfile },
  ) {
    // Pick a device performance profile before creating the engine, so antialias
    // and pixel-ratio are set correctly from the start. `create()` supplies a
    // WebGPU engine when available; the direct constructor path is WebGL.
    this.perf = injected?.perf ?? detectPerfProfile();
    if (injected) {
      this.engine = injected.engine;
      this.renderBackend = injected.kind;
    } else {
      this.engine = new Engine(canvas, this.perf.antialias, {
        stencil: true,
        antialias: this.perf.antialias,
        powerPreference: 'high-performance',
        adaptToDeviceRatio: true,
      });
      this.renderBackend = 'webgl';
    }
    // Render resolution, capped at the profile's pixel-ratio ceiling.
    //
    // Babylon's hardware scaling level is CSS-pixels : rendered-pixels, so a
    // level BELOW 1 renders above CSS size (what a retina screen needs) and a
    // level above 1 renders below it. The previous `max(1, dpr / cap)` was
    // inverted: on a dpr-3 phone it produced 1.71, rendering at 0.58x CSS —
    // roughly a fifth of native — which is why parts looked soft.
    const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
    this.baseScalingLevel = 1 / Math.min(dpr, this.perf.maxPixelRatio);
    this.engine.setHardwareScalingLevel(this.baseScalingLevel);
    this.scene = new Scene(this.engine);
    // We only pick on explicit taps, so skip per-move picking entirely.
    this.scene.skipPointerMovePicking = true;
    // Transparent clear for AR passthrough; opaque slate for the desktop preview.
    this.scene.clearColor = opts.transparent
      ? new Color4(0, 0, 0, 0)
      : new Color4(0.05, 0.07, 0.1, 1);

    this.camera = new ArcRotateCamera('cam', -Math.PI / 2.2, Math.PI / 2.6, 0.7, new Vector3(0, 0.05, 0), this.scene);
    this.camera.attachControl(canvas, true);
    // Any touch, drag, wheel or key may move the view; the idle check then
    // keeps drawing while the camera coasts to a stop.
    this.scene.onPointerObservable.add(this.invalidate);
    this.scene.onKeyboardObservable.add(this.invalidate);
    this.scene.onBeforeRenderObservable.add(this.stepAnchorEase);
    // Any orbit, pinch or wheel is the operator choosing a view; auto-fit stops
    // second-guessing them from that point on.
    this.camera.onViewMatrixChangedObservable.add(() => {
      if (this.framing) return;
      this.cameraTouched = true;
    });
    this.camera.wheelDeltaPercentage = 0.02;
    this.camera.minZ = 0.01;
    this.camera.lowerRadiusLimit = 0.15;
    this.camera.upperRadiusLimit = 4;

    // AR head camera: fixed at the origin (3-DoF), rotated by the device's
    // orientation. Kept alongside the orbit camera and swapped in for AR.
    this.arCamera = new UniversalCamera('arcam', Vector3.Zero(), this.scene);
    this.arCamera.rotationQuaternion = Quaternion.Identity();
    this.arCamera.minZ = 0.01;
    this.arCamera.fov = (this.visibleFovDeg * Math.PI) / 180;

    const hemi = new HemisphericLight('hemi', new Vector3(0, 1, 0), this.scene);
    hemi.intensity = 0.75;
    const key = new DirectionalLight('key', new Vector3(-0.4, -1, -0.6), this.scene);
    key.intensity = 1.4;

    this.assemblyRoot = new TransformNode('assembly', this.scene);
    this.centroid = assemblyCentroid(assembly);

    this.buildParts();
    this.buildBackground();
    this.freezeStatic();
    this.startAdaptiveOptimizer();

    // Render defensively and keep a record.
    //
    // A frame that throws — an unsupported extension, a shader that will not
    // compile on this GPU — leaves the canvas exactly as transparent as one
    // that was never drawn, and Babylon swallows it into the console of a
    // phone nobody can open. Counting frames and keeping the first error is
    // the difference between "the overlay is invisible" and knowing which of
    // the three possible reasons it is.
    this.startRenderLoop();
    this.watchdog = window.setInterval(this.checkRenderLoop, WATCHDOG_INTERVAL_MS);
    // WebGL contexts are lost on a phone far more readily than on a desktop:
    // memory pressure, the camera claiming GPU resources, the tab going to the
    // background. A lost context renders nothing, silently, for ever.
    this.canvas.addEventListener('webglcontextlost', this.onContextLost);
    this.canvas.addEventListener('webglcontextrestored', this.onContextRestored);
    window.addEventListener('resize', this.onResize);
    // A `resize` event only fires when the *window* changes. The canvas changes
    // size for other reasons that matter more here: entering AR hides the side
    // panels, the mobile sheet opens and closes, the iOS URL bar collapses. Any
    // of those left the render buffer at its old size — the scene came out
    // stretched to the wrong aspect ratio and soft, and screen-space picking
    // (the placement reticle) aimed at the centre of a viewport that no longer
    // existed. Watch the element itself.
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(this.onResize);
      this.resizeObserver.observe(this.canvas);
    }
    // A new scene has everything still to draw.
    this.invalidate();
  }

  /**
   * Preferred entry point: creates the best engine for the device (WebGPU with a
   * WebGL2 fallback) and returns a ready manager. Engine creation is async
   * because WebGPU initialises asynchronously.
   */
  static async create(
    canvas: HTMLCanvasElement,
    assembly: AssemblyDef,
    opts: { transparent?: boolean } = {},
  ): Promise<SceneManager> {
    const perf = detectPerfProfile();
    const search = typeof window !== 'undefined' ? window.location.search : '';
    const { engine, kind } = await createBestEngine(canvas, { antialias: perf.antialias }, search);
    return new SceneManager(canvas, assembly, opts, { engine, kind, perf });
  }

  /**
   * Vertical field of view assumed for the *physical* camera, degrees.
   *
   * Browsers do not expose the real calibration, so this is the one number the
   * whole passthrough path is calibrated on. The store owns it (settable from
   * the AR settings sheet or `?camfov=52`) and pushes it in on AR entry; this
   * is only the fallback until then.
   */
  private cameraFovDeg = ASSUMED_CAMERA_FOV_DEG;
  /** Natural size of the passthrough video, once it is known. */
  private passthrough: { width: number; height: number } | undefined;
  /** Assumed height of the device above the floor during placement, metres. */
  /**
   * How far below the device the placement plane lies, metres.
   *
   * Eye height minus the height of the surface being placed on: 1.45 m for the
   * floor when the phone is held at chest height, ~0.7 m for a work table.
   */
  private surfaceDropM = 1.45;
  /** The floor a native shell (`native/bridge.ts`) has found, world y. */
  private nativeFloorY: number | undefined;
  /** Vertical FOV actually visible on screen, degrees — see `applyPassthroughFov`. */
  private visibleFovDeg = ASSUMED_CAMERA_FOV_DEG;
  /** Hardware scaling the device should render at when it can keep up. */
  private baseScalingLevel = 1;
  private reticle: Mesh | undefined;
  private xrLoadError: string | undefined;
  /** True from the session's first frame until it ends. */
  private inXrSession = false;
  /** The floor this session's surface hits have shown; see `FloorEstimate`. */
  private readonly xrFloor = new FloorEstimate();
  /** What was actually rendered into, sampled in the frame. See `renderStats`. */
  private lastFrameBuffer: [number, number] = [0, 0];
  /** True from the moment a session is requested until it is in or refused. */
  private xrEntering = false;
  /** A tap arrived before the session helper was built, so nothing was asked. */
  private xrMissedTap = false;
  /** In-flight preparation, so a tap can wait for it instead of missing it. */
  private xrPreparing: Promise<void> | undefined;
  /**
   * The helper a running session is using.
   *
   * Leaving AR and going back in used to land on the camera path, every time,
   * on any device: entering moved the helper out of `xrPrepared` and nothing
   * ever put one back, so the second tap of a session found nothing prepared
   * and fell back with "AR started before WebXR had finished loading". A real
   * log has it — a session at 77 s, camera passthrough at 159 s, and a real
   * session again only after the operator pressed a third time.
   */
  private xrInUse: (import('./xr').XrPrepared & {
    callbacks: { onPlace: (pose: Pose) => void; onEnd?: () => void };
  }) | undefined;
  /** The last report we actually moved to — what a new one is measured against. */
  private anchorApplied: Pose | undefined;
  /**
   * Whether the assembly stands on the platform's anchor at all: placed by a
   * tap, which is the only placement that creates one. "Bring it in front" and
   * a snap onto something recognised put it somewhere else, and the old
   * anchor's reports are then about a spot nothing stands on.
   */
  private onPlatformAnchor = false;
  /** Where following the anchor is taking the assembly, and how far along. */
  private anchorEase: { from: Pose; to: Pose; startMs: number } | undefined;
  /** Corrections taken, of those reported. */
  private anchorFollowed = 0;
  /** The last pose the *app* asked for, so a repeat of it changes nothing. */
  private storeAnchor: Pose | undefined;
  /**
   * The camera calibration the platform handed over, if it ever did.
   *
   * Survives the session on purpose: `camera-access` measures the *device's*
   * camera, and the passthrough path that runs afterwards looks through the
   * same lens with nothing better than a 60-degree assumption.
   */
  private xrRawIntrinsics: RawIntrinsics | undefined;
  /**
   * The camera image the running session is filling, while it holds one.
   *
   * Not kept past the session, unlike the intrinsics above: the feature
   * disposes its textures on detach, and a disposed texture is not a fact
   * about the device — it is a handle that will throw.
   */
  private xrCameraTexture: XrCameraTexture | undefined;
  /** What the last readback cost, for the report to carry off the device. */
  private lastCameraFrame: { readbackMs: number; scaleMs: number; sourceSize: [number, number]; uniform: boolean } | undefined;
  /**
   * Somebody is waiting for a camera frame, and the next XR frame will serve it.
   *
   * A request rather than a pull, because the pixels can only be taken from
   * inside the session's own frame callback — see `onCameraFrame` in `xr.ts`
   * for the device log that established that the hard way.
   */
  private cameraFrameWanted: {
    maxWidth: number;
    resolve: (image: ImageData | undefined) => void;
    timer: number;
  } | undefined;
  /** The last vertical FOV measured from an XR view, degrees. Same reasoning. */
  private measuredFovDeg = 0;
  /**
   * How the session is tracking, and whether placement is armed.
   *
   * Kept after the session ends, deliberately: "how long did the platform take
   * to settle" is exactly what a report written afterwards needs to explain a
   * placement that came out wrong. The HUD's copy in the store is cleared.
   */
  private xrTracking: TrackingState | undefined;
  /** Set once by the app, so a rebound entry cannot lose it. */
  private trackingListener: ((state: TrackingState | undefined) => void) | undefined;
  private anchorCorrections = 0;
  /** Of those, the ones that moved anything. See `anchorMoved`. */
  private anchorApplications = 0;
  /** Undefined, not zero: see the same note in `xr.ts`. A zero swallows the
   * first five seconds of a page, which is when a session starts. */
  private anchorLoggedAtMs: number | undefined;
  private xrPrepared: (import('./xr').XrPrepared & {
    callbacks: { onPlace: (pose: Pose) => void; onEnd?: () => void };
  }) | undefined;
  private groundShadow: Mesh | undefined;
  private groundOutline: import('@babylonjs/core/Meshes/linesMesh').LinesMesh | undefined;
  private showBackground = true;
  /** Loop ticks since start — a loop that has stopped shows up here first. */
  private frames = 0;
  private renderError: string | undefined;
  private contextLost = false;
  private watchdog = 0;
  /** Which clock is driving frames: the display's, or a plain timer. */
  private frameClock: 'raf' | 'timer' = 'raf';
  private frameTimer = 0;
  private watchdogFrames = -1;
  /** How many times the loop had to be restarted — reported, not hidden. */
  private stalls = 0;
  private paintSampleWanted = false;
  private lastPainted: number | undefined;
  /**
   * Frames per second, measured by the loop that produces them.
   *
   * It used to be a delta between two calls to `renderStats`, which made the
   * number depend on who asked and how often. The diagnostics report asks
   * twice, microseconds apart, and so reported `fps: 0` on a device rendering
   * at 55 — in a file whose whole purpose is to say what was happening.
   */
  private fpsWindowAtMs = 0;
  private fpsWindowFrames = 0;
  private fpsValue = 0;
  /** When the loop last produced a frame — how a stopped loop is recognised. */
  private lastFrameAtMs = 0;
  private onContextLost = (e: Event): void => {
    // Preventing the default is what allows the browser to restore the context
    // at all; without it the canvas is dead until the page reloads.
    e.preventDefault();
    this.contextLost = true;
    logEvent('render', 'WebGL context lost');
  };
  private onContextRestored = (): void => {
    this.invalidate();
    this.contextLost = false;
    this.restartRenderLoop();
  };

  /**
   * Restart the render loop if it has stopped while the page is on screen.
   *
   * `runRenderLoop` is a requestAnimationFrame chain, and a chain ends the
   * moment one link fails to schedule the next: a throttled tab, a context
   * loss, an engine that gave up. What is left is a permanently transparent
   * canvas and an app with no idea anything is wrong — which is exactly what
   * "0 fps, nothing visible" is. This runs on a timer rather than on rAF, so a
   * dead rAF chain cannot take the watchdog down with it.
   */
  private checkRenderLoop = (): void => {
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') {
      this.watchdogFrames = this.frames;      // hidden: stopping is correct
      return;
    }
    // Hands off while a session owns the loop.
    //
    // Entering XR, Babylon cancels the window's animation frame and drives
    // rendering from the session's own `requestAnimationFrame` instead. Between
    // the request and the first XR frame — ARCore taking a second or two to
    // start — no frames are drawn, and that is not a stall to rescue: it is the
    // handover. Rescuing it was catastrophic. The timer clock below calls
    // `scene.render()` from a `setInterval`, outside any XR frame, so Babylon
    // draws into the page canvas instead of the session's framebuffer. The
    // session then gets no frames at all: a black passthrough with a healthy
    // frame counter ticking beside it, which is exactly what was reported —
    // 36 fps, 13 meshes, assembly in view, nothing on screen. A session that
    // genuinely dies ends, and ending is handled elsewhere.
    if (this.inXrSession || this.xrEntering) {
      this.watchdogFrames = this.frames;
      return;
    }
    if (this.frames === this.watchdogFrames) {
      this.stalls++;
      logEvent('render', 'render loop stalled', { frames: this.frames, clock: this.frameClock });
      if (this.frameClock === 'raf') this.frameClock = 'timer';
      this.restartRenderLoop();
    }
    this.watchdogFrames = this.frames;
  };

  /** Roll the frame-rate window. Called from the loop, not from the reader. */
  private sampleFps(): void {
    const now = performance.now();
    this.lastFrameAtMs = now;
    if (!this.fpsWindowAtMs) { this.fpsWindowAtMs = now; this.fpsWindowFrames = this.frames; return; }
    const elapsed = now - this.fpsWindowAtMs;
    if (elapsed < FPS_WINDOW_MS) return;
    this.fpsValue = ((this.frames - this.fpsWindowFrames) * 1000) / elapsed;
    this.fpsWindowAtMs = now;
    this.fpsWindowFrames = this.frames;
  }

  private lastXrCamera: { x: number; y: number; z: number; at: number } | undefined;

  /**
   * Log a jump of the session camera — a re-based room.
   *
   * Two device sessions logged the anchor moving by 0.97 m and 2.03 m right
   * after a tap, and the log could not say which of two things it was: the
   * platform correcting one anchor, or the platform re-estimating the whole
   * room — in which case the camera jumps too, and the assembly, which does not
   * follow anchors any more, is the thing now in the wrong place. This is the
   * entry that tells them apart.
   */
  private watchXrCamera(now: number): void {
    const cam = this.scene.activeCamera;
    // Not before tracking has settled. A session's first poses sit at the
    // origin until the floor height arrives, and the first device log with
    // this entry opened on "jumped 1.235 m" — to [0, 1.235, 0], exactly the
    // height of the phone. That is the space being set up, not re-based.
    if (!cam || !this.xrTracking?.ready) { this.lastXrCamera = undefined; return; }
    const p = cam.globalPosition;
    const last = this.lastXrCamera;
    this.lastXrCamera = { x: p.x, y: p.y, z: p.z, at: now };
    if (!last) return;
    const dt = (now - last.at) / 1000;
    if (dt <= 0 || dt > 0.5) return;            // a pause is not a jump
    const moved = Math.hypot(p.x - last.x, p.y - last.y, p.z - last.z);
    if (moved >= XR_JUMP_MIN_M && moved / dt >= XR_JUMP_MIN_SPEED) {
      logEvent('xr', 'camera jumped', {
        byM: Number(moved.toFixed(3)),
        inMs: Math.round(dt * 1000),
        to: [p.x, p.y, p.z].map((v) => Number(v.toFixed(3))),
      });
    }
  }

  /** When something last changed what the studio view shows. */
  private lastChangeAtMs = 0;
  /** The scene has reported ready since that change: nothing left settling. */
  private settled = false;
  /** Loop ticks that drew nothing because nothing had changed. */
  private idleFrames = 0;

  /** Something on screen may have changed: draw again. */
  private invalidate = (): void => {
    this.lastChangeAtMs = performance.now();
    this.settled = false;
  };

  /**
   * Whether this tick has anything new to draw.
   *
   * The studio view drew every display frame — at twice the CSS resolution,
   * with MSAA, on a phone — while the operator read a step and nothing moved.
   * A canvas that is not drawn keeps showing its last frame, so a still scene
   * can stop drawing and look exactly the same.
   *
   * AR never stops: there the camera moves under the overlay every frame. And
   * the studio view keeps drawing while the camera coasts, while anything is
   * still loading or compiling, and for a moment after any change.
   */
  private needsRender(now: number): boolean {
    if (this.arMode || this.inXrSession || this.xrEntering || this.placementActive
      || this.marker || this.paintSampleWanted || this.contextLost) return true;
    if (now - this.lastChangeAtMs < IDLE_AFTER_MS) return true;
    const c = this.camera;
    if (c.inertialAlphaOffset || c.inertialBetaOffset || c.inertialRadiusOffset
      || c.inertialPanningX || c.inertialPanningY) return true;
    if (this.scene.animatables.length > 0 || this.scene.getWaitingItemsCount() > 0) return true;
    // Shaders compile in the background on some GPUs and a mesh is skipped
    // until its material is ready — asked once per change, not every frame.
    // The tick that finds it ready still draws: the frame before it may have
    // skipped the very mesh that has just become ready.
    if (!this.settled) {
      if (this.scene.isReady()) this.settled = true;
      return true;
    }
    return false;
  }

  private renderFrame = (): void => {
    try {
      // The loop itself keeps ticking, drawn or not: the watchdog reads a
      // stopped count as a dead loop, and an idle scene is not one.
      this.frames++;
      this.sampleFps();
      if (!this.needsRender(performance.now())) { this.idleFrames++; return; }
      this.scene.render();
      if (this.inXrSession) this.watchXrCamera(performance.now());
      this.lastFrameBuffer = [this.engine.getRenderWidth(), this.engine.getRenderHeight()];
      if (this.paintSampleWanted) {
        this.paintSampleWanted = false;
        this.lastPainted = this.samplePainted();
      }
    } catch (err) {
      this.renderError ??= String((err as Error)?.message ?? err).slice(0, 200);
    }
  };
  /** Set once the operator orbits or zooms: their framing outranks any auto-fit. */
  private cameraTouched = false;
  /** True while `frameCamera` moves the camera, so it is not read as input. */
  private framing = false;
  private marker: Mesh | undefined;
  private markerObserver: ReturnType<Scene['onBeforeRenderObservable']['add']> | undefined;
  /**
   * Whether the operator is currently placing the assembly.
   *
   * Placement is a mode, not a permanent state of the app. Left always-on, the
   * reticle sits over the work for the whole session and every stray tap picks
   * the assembly up and drops it somewhere else — which is precisely what you
   * do not want once it is where it belongs.
   */
  private placementActive = false;
  private placementArmedAtMs = 0;

  /**
   * Switch between the desktop orbit camera and the AR head camera.
   *
   * In AR the orbit controls must be detached, otherwise a drag rotates the
   * model instead of the world staying put, and the scene must clear to
   * transparent so the camera feed shows through.
   */
  setArMode(enabled: boolean): void {
    this.invalidate();
    if (this.arMode === enabled) return;
    this.arMode = enabled;
    if (enabled && this.arCamera) {
      this.camera.detachControl();
      this.scene.activeCamera = this.arCamera;
    } else {
      this.scene.activeCamera = this.camera;
      this.camera.attachControl(true);
      this.assemblyRoot.setEnabled(true);      // the studio view always shows it
    }
    this.setTransparent(enabled);
    this.updateGroundContact();
    // The camera path — iOS Safari's only AR, which has no WebXR — draws the
    // overlay into this canvas, so its resolution matters there; but whatever
    // was judged in the studio view (or during the camera starting up) says
    // nothing about the view now on screen. Judged afresh, in both directions.
    // A WebXR session pauses the optimizer instead, and restores it on exit.
    if (!this.inXrSession && !this.xrEntering) this.restartAdaptiveOptimizer();
  }

  /**
   * Feed the device's orientation to the AR camera.
   *
   * Two conversions, and the second one was missing. The tracker reports a
   * camera in the three/WebXR convention: right-handed, looking down -Z.
   * Babylon is left-handed and looks down +Z. Copying the quaternion's
   * components across unchanged and turning it 180 degrees about Y lines the
   * *look direction* up but leaves the handedness un-mirrored, so the world
   * turns the wrong way about the vertical axis: turn the phone left and the
   * overlay slides left with it instead of staying put.
   *
   * Mirroring in X — `(x, y, z, w)` to `(x, -y, -z, w)` — is what reconciles
   * them. Established by measurement rather than by argument, because the
   * plausible-looking alternatives each get exactly one axis right:
   * `deviceOrientation.test.ts` pins yaw, pitch and roll to what the operator's
   * hands do, in the renderer's own frame.
   */
  setDeviceOrientation(q: [number, number, number, number]): void {
    if (!this.arCamera) return;
    const device = new Quaternion(q[0], -q[1], -q[2], q[3]);
    const toBabylon = Quaternion.RotationAxis(new Vector3(0, 1, 0), Math.PI);
    this.arCamera.rotationQuaternion = device.multiply(toBabylon);
  }

  /**
   * Drive the AR camera from a native shell's world tracking (`native/bridge.ts`):
   * a full pose, position included, in the native convention, converted here
   * by `nativeCameraToBabylon`. Unlike the device-orientation path, walking
   * moves the camera, so the overlay stays where it was put.
   */
  setNativeCameraPose(pose: Pose, fovDeg: number): void {
    if (!this.arCamera) return;
    const cam = nativeCameraToBabylon(pose);
    this.arCamera.position.set(cam.position[0], cam.position[1], cam.position[2]);
    if (!this.arCamera.rotationQuaternion) this.arCamera.rotationQuaternion = new Quaternion();
    this.arCamera.rotationQuaternion.set(cam.rotation[0], cam.rotation[1], cam.rotation[2], cam.rotation[3]);
    // The platform's own number, as a WebXR session's is: measured, not assumed.
    if (fovDeg > 5 && fovDeg < 170 && Math.abs(fovDeg - this.measuredFovDeg) > 0.05) {
      this.measuredFovDeg = fovDeg;
      this.arCamera.fov = (fovDeg * Math.PI) / 180;
    }
    this.invalidate();
  }

  /** The floor a native shell found, world y; undefined until it has found one. */
  setNativeFloorY(y: number | undefined): void {
    this.nativeFloorY = y;
  }

  /**
   * A pose `distanceM` in front of the operator and `dropM` below eye level —
   * roughly a workbench — so the assembly is inside the field of view the moment
   * AR starts, without any registration step. (A floor-height default would sit
   * ~42 degrees below the horizon and be invisible until the operator looked down.)
   *
   * The direction is read from the live camera's forward vector rather than
   * assumed from an axis convention, so it is correct either way.
   */
  computeAnchorInFront(opts: { centreInView?: boolean } = {}): Pose {
    const cam = this.scene.activeCamera ?? this.arCamera ?? this.camera;
    const view = cam.getDirection(Vector3.Forward());
    // Flatten to horizontal so the assembly sits level, not tilted with the head.
    const forward = opts.centreInView ? view.clone() : new Vector3(view.x, 0, view.z);
    if (forward.lengthSquared() < 1e-6) forward.set(0, 0, 1);
    forward.normalize();

    // Auto-frame: derive the distance from the assembly's own size so a 0.2 m
    // gearbox and a 2.2 m rack both fill a similar share of the view. A fixed
    // distance made the small sample a speck at the bottom edge. Parts only:
    // measured together with its bench and wall, a 0.26 m gearbox reads as a
    // 0.7 m object and lands three times too far away to make out.
    const radius = this.assemblyBounds(true).radius;
    const halfFov = ((this.visibleFovDeg * Math.PI) / 180) / 2;
    const distance = Math.min(5, Math.max(0.5, (radius / Math.tan(halfFov)) * 1.7));
    // Something that stands on the floor is brought onto the floor. Centred
    // in the view, a device log had a 3 m jet engine put 1.2 to 3.2 m
    // *underground* four times running: looking down at the floor, the view
    // ray at the auto-framed distance (5 m) ends well below it.
    if (opts.centreInView && (this.inXrSession || this.arMode) && (this.assembly.workSurfaceM ?? 0) === 0) {
      const floorY = this.xrFloorY() ?? this.nativeFloorY ?? (this.inXrSession ? 0 : cam.position.y - this.surfaceDropM);
      return this.placementPose(floorSpotInView(cam.position, view, floorY, radius, distance));
    }
    // Sitting it below the horizon reads as "on a bench" rather than floating at
    // eye level — but when the operator has explicitly asked for it to be
    // brought into view, centred in that view is what they asked for.
    const drop = opts.centreInView ? 0 : Math.min(1.0, Math.max(0.1, radius * 0.5));

    // Target point for the assembly's CENTRE, then offset so the centre lands
    // there (the model's origin is a datum, not necessarily its middle).
    const target = cam.position.add(forward.scale(distance)).add(new Vector3(0, -drop, 0));
    const c = this.centroid;
    return {
      position: [target.x - c.x, target.y - c.y, target.z - c.z],
      rotation: [0, 0, 0, 1],
    };
  }

  /**
   * Outline width is in world units, so it has to grow with the object: at a
   * fixed width a 1.5 m shelf gets a hairline and a 30 mm bolt gets a halo.
   */
  private outlineScale(): number {
    return Math.max(0.5, Math.min(3, this.assemblyRadiusM() / 0.15));
  }

  /** Bounding radius of the assembly around its centroid, metres. */
  private assemblyRadius(): number {
    let r = 0.05;
    for (const p of this.assembly.parts) {
      const dx = p.targetPose.position[0] - this.centroid.x;
      const dy = p.targetPose.position[1] - this.centroid.y;
      const dz = p.targetPose.position[2] - this.centroid.z;
      r = Math.max(r, Math.sqrt(dx * dx + dy * dy + dz * dz));
    }
    return r;
  }

  /**
   * Ground reticle — the "where will it land" marker the operator aims with.
   *
   * A flat ring lying on the surface reads as attached to the floor, unlike a
   * screen-space crosshair which floats.
   */
  private ensureReticle(): Mesh {
    if (this.reticle) return this.reticle;
    const r = CreateTorus(
      'ar-reticle', { diameter: 0.26, thickness: 0.012, tessellation: 48 }, this.scene,
    );
    r.rotation.x = Math.PI / 2;           // lie flat on the ground
    r.bakeCurrentTransformIntoVertices(); // so applyPose controls it cleanly
    const mat = makeOverlayMaterial(this.scene, DIAGNOSTIC_COLORS.active, 0.9, 'ar-reticle-mat');
    r.material = mat;
    r.isPickable = false;
    r.setEnabled(false);

    // A tick on the ring, pointing back at the operator.
    //
    // The ring alone is a circle seen in perspective: turn the phone and its
    // ellipse leans one way and then the other, which reads as the marker
    // spinning even though its rotation is exactly identity the whole time.
    // The tick is kept facing the camera, so the marker presents the same
    // aspect from anywhere — and it earns its place twice, because the side it
    // marks is the side the assembly will face once it is dropped there.
    const tick = CreateBox(
      'ar-reticle-tick', { width: 0.03, height: 0.004, depth: 0.07 }, this.scene,
    );
    tick.material = mat;
    tick.isPickable = false;
    tick.position.z = 0.15;
    tick.parent = r;
    this.reticle = r;
    return r;
  }

  /**
   * Show that the assembly is standing on something.
   *
   * Without a contact cue a virtual object over a camera image reads as
   * floating: there is no shadow, no occlusion, and nothing to say which of the
   * surfaces behind it the thing is meant to be on. Two marks fix that, and
   * they are the same two a photograph would have given for free — a soft
   * shadow directly beneath the footprint, and the footprint's own outline on
   * the surface, so "it is on the bench" is something you can see rather than
   * something the badge claims.
   *
   * Both are drawn at the *bottom of the assembly*, not at the placement plane:
   * where the model actually rests is the honest answer, and the two differ the
   * moment a part is dragged out of place.
   */
  private updateGroundContact(): void {
    const wanted = this.arMode && this.assemblyRoot.isEnabled();
    if (!wanted) {
      this.groundShadow?.setEnabled(false);
      this.groundOutline?.setEnabled(false);
      return;
    }
    const meshes = this.assemblyRoot.getChildMeshes(
      false, (n) => n.getClassName().includes('Mesh') && n.name.startsWith('mesh-'),
    );
    if (meshes.length === 0) return;

    // Measure in the assembly's own frame, not the world's. A placed assembly is
    // turned to face the operator, and the world-axis-aligned box of a rotated
    // object is both too big and the wrong shape — the footprint came out as a
    // diamond lying across the real one. Both marks are parented to the root, so
    // its rotation carries them for free.
    this.assemblyRoot.computeWorldMatrix(true);
    const toLocal = this.assemblyRoot.getWorldMatrix().clone().invert();
    let min: Vector3 | undefined;
    let max: Vector3 | undefined;
    for (const m of meshes) {
      m.computeWorldMatrix(true);
      for (const corner of m.getBoundingInfo().boundingBox.vectorsWorld) {
        const local = Vector3.TransformCoordinates(corner, toLocal);
        min = min ? Vector3.Minimize(min, local) : local.clone();
        max = max ? Vector3.Maximize(max, local) : local.clone();
      }
    }
    if (!min || !max) return;

    const width = Math.max(0.02, max.x - min.x);
    const depth = Math.max(0.02, max.z - min.z);
    const cx = (min.x + max.x) / 2;
    const cz = (min.z + max.z) / 2;
    // A hair above the surface: coplanar geometry z-fights, and a flickering
    // shadow is worse than none.
    const y = min.y + 0.001;

    if (!this.groundShadow) {
      const disc = CreateDisc('ar-ground-shadow', { radius: 0.5, tessellation: 48 }, this.scene);
      disc.rotation.x = Math.PI / 2;
      disc.bakeCurrentTransformIntoVertices();
      const mat = makeOverlayMaterial(this.scene, '#000000', 0.3, 'ar-ground-shadow-mat');
      mat.emissiveColor = Color3.Black();
      mat.diffuseColor = Color3.Black();
      disc.material = mat;
      disc.isPickable = false;
      disc.parent = this.assemblyRoot;
      this.groundShadow = disc;
    }
    this.groundShadow.setEnabled(true);
    this.groundShadow.position.set(cx, y, cz);
    // Slightly wider than the footprint, as a real contact shadow spreads.
    this.groundShadow.scaling.set(width * 1.15, 1, depth * 1.15);

    const hx = width / 2;
    const hz = depth / 2;
    const corners = [
      new Vector3(cx - hx, y, cz - hz),
      new Vector3(cx + hx, y, cz - hz),
      new Vector3(cx + hx, y, cz + hz),
      new Vector3(cx - hx, y, cz + hz),
    ];
    corners.push(corners[0].clone());
    this.groundOutline = CreateLines(
      'ar-ground-outline',
      { points: corners, instance: this.groundOutline as never, updatable: true },
      this.scene,
    );
    this.groundOutline.color = Color3.FromHexString(DIAGNOSTIC_COLORS.active);
    this.groundOutline.isPickable = false;
    this.groundOutline.parent = this.assemblyRoot;
    this.groundOutline.setEnabled(true);
  }

  /** Arm or disarm placement: the reticle and the tap-to-place gesture. */
  setPlacementActive(on: boolean): void {
    this.placementActive = on;
    // A short deadline before the first tap counts. Arming placement is itself
    // triggered by a tap ("Move"), and on a touch screen the release of that
    // tap can reach the canvas as a fresh press — placing the assembly back
    // where it already was, which reads as the button doing nothing at all.
    this.placementArmedAtMs = on ? performance.now() : 0;
    if (!on) this.setReticle(undefined);
  }

  get placing(): boolean {
    return this.placementActive;
  }

  /** Show the reticle at a world pose, or hide it with `undefined`. */
  setReticle(pose: Pose | undefined): void {
    const r = this.ensureReticle();
    if (!pose) { r.setEnabled(false); return; }
    r.setEnabled(true);
    applyPose(r, pose);
    // Face the operator, so the marker looks the same from every heading — and
    // so the tick shows which way the assembly will be turned when it lands.
    const cam = this.scene.activeCamera;
    if (cam) {
      const toCam = cam.position.subtract(r.position);
      // Constant apparent size: near the feet or across the bench, the marker
      // reads the same. See RETICLE_REF_M.
      const [lo, hi] = RETICLE_SCALE_RANGE;
      const scale = Math.min(hi, Math.max(lo, toCam.length() / RETICLE_REF_M));
      r.scaling.setAll(scale);
      toCam.y = 0;
      if (toCam.lengthSquared() > 1e-6) {
        r.rotationQuaternion = Quaternion.RotationAxis(
          new Vector3(0, 1, 0), Math.atan2(toCam.x, toCam.z),
        );
      }
    }
  }

  /**
   * Where a screen point meets the ground plane, in world space.
   *
   * This is what turns "floating in front of your face" into a real placement:
   * the operator aims at the floor and the assembly is anchored where the ray
   * actually lands, at true distance. Uses the live camera, so the projection
   * matches what is on screen. Returns undefined at or above the horizon, where
   * a ground intersection would be meaningless.
   */
  pickGround(screenX: number, screenY: number, groundY: number, maxDistance = 25): Pose | undefined {
    const cam = this.scene.activeCamera;
    if (!cam) return undefined;
    const ray = this.scene.createPickingRay(screenX, screenY, Matrix.Identity(), cam);
    if (Math.abs(ray.direction.y) < 1e-4) return undefined;
    const t = (groundY - ray.origin.y) / ray.direction.y;
    if (!Number.isFinite(t) || t <= 0) return undefined;
    const p = ray.origin.add(ray.direction.scale(t));

    // Aim closer to the horizon and the intersection runs away towards it.
    // Refusing the tap would be worse than answering it: pull the point back
    // along the same bearing to the furthest distance this assembly can still
    // be seen at, and keep it on the floor.
    const dx = p.x - ray.origin.x;
    const dz = p.z - ray.origin.z;
    const horizontal = Math.hypot(dx, dz);
    // Steeply down is the other end of the same problem: aiming at the bottom
    // of the screen meets the plane directly beneath the operator, and a tap
    // there put the assembly 40 mm from the camera — inside their own face,
    // off screen, and reported as placed. Push it out to somewhere a person
    // can actually look at.
    const clamped = Math.min(maxDistance, Math.max(MIN_PLACEMENT_M, horizontal));
    if (Math.abs(clamped - horizontal) > 1e-6 && horizontal > 1e-6) {
      const k = clamped / horizontal;
      return {
        position: [ray.origin.x + dx * k, p.y, ray.origin.z + dz * k],
        rotation: [0, 0, 0, 1],
      };
    }
    return { position: [p.x, p.y, p.z], rotation: [0, 0, 0, 1] };
  }

  /**
   * Tell the scene how big the camera image is, so the overlay can be drawn
   * with the same field of view the operator is actually looking at.
   *
   * This is the difference between a virtual shelf that sits on the real one
   * and one that is a few percent too small. The video is painted with
   * `object-fit: cover`, so on a tablet in landscape a 4:3 camera frame is
   * cropped top and bottom — the visible vertical FOV is then *narrower* than
   * the camera's own, and rendering at the camera's FOV shrinks the overlay by
   * exactly that ratio. Recompute on every resize, because rotating an iPad
   * changes which axis gets cropped.
   */
  setPassthroughSource(width: number, height: number, fovDeg?: number): void {
    if (width < 1 || height < 1) return;
    this.passthrough = { width, height };
    if (fovDeg && fovDeg > 1 && fovDeg < 179) this.cameraFovDeg = fovDeg;
    this.applyPassthroughFov();
  }

  /**
   * How far away it still makes sense to put this assembly, metres.
   *
   * A tap near the horizon meets the estimated ground plane tens of metres out,
   * and a 300 mm gearbox placed 20 m away is a few pixels of nothing — the
   * badge said "placed" and the screen showed empty floor. Bounding the range by
   * the object's own size keeps a mis-aimed tap inside the room.
   */
  placementRange(): number {
    // Eight radii puts the object at roughly 14 degrees of the view — small,
    // but unmistakably there. Measured on the parts alone: a 300 mm gearbox
    // sharing a root with its bench looked twice its size and was allowed twice
    // the distance.
    // The floor is 3 m for anything: a workshop is a room, and a bench assembly
    // may well belong at the far end of it. The old floor of 1.2 m meant that a
    // 260 mm gearbox could not be put further than arm's length however far
    // down the bench you aimed — "it seems like I'm very close to the object".
    // The ceiling still stops a tap near the horizon throwing it across a car
    // park, and the off-screen nudge covers what is left.
    return Math.min(8, Math.max(3, this.assemblyBounds(true).radius * 8));
  }

  /** Bounding radius of the built assembly, metres. */
  assemblyRadiusM(): number {
    return this.assemblyBounds().radius;
  }

  /**
   * Vertical FOV currently *on screen*, degrees.
   *
   * This is the angle the operator looks through after `object-fit: cover` has
   * cropped the video, which is the right number for drawing the overlay and
   * the wrong one for reading a whole camera frame. Intrinsics for a frame
   * come from `frameIntrinsics`.
   */
  effectiveFovDeg(): number {
    return this.fieldOfView().deg;
  }

  /**
   * Where in a camera frame of this size a part should appear.
   *
   * Measured off what is actually drawn — the visual's own world matrix — so
   * the anchor, the explode offset and any running animation are all already
   * in it. The alternative, recomputing the pose from the store, is a second
   * opinion that can disagree with the picture.
   *
   * Returns `undefined` when the part is not in front of the camera at all,
   * which is an answer and not a failure.
   */
  roiForPart(
    partId: string,
    frame: { width: number; height: number },
    opts: { padding?: number } = {},
  ): PartRoi | undefined {
    const box = this.partBox(partId);
    if (!box) return undefined;
    return roiForBox(box, this.scene.getViewMatrix().asArray(), this.frameIntrinsics(frame), opts);
  }

  /** A part's expected outline in a camera frame of this size: the convex hull of its box, in pixels. */
  outlineForPart(partId: string, frame: { width: number; height: number }): { x: number; y: number }[] | undefined {
    const box = this.partBox(partId);
    if (!box) return undefined;
    const contour = partContour({
      center: new ThreeVector3(...box.center),
      halfExtents: new ThreeVector3(...box.halfExtents),
      rotation: new ThreeQuaternion(...box.rotation),
    }, this.scene.getViewMatrix().asArray(), this.frameIntrinsics(frame));
    return contour && contour.hull.length >= 3 ? contour.hull : undefined;
  }

  /**
   * A part's oriented box in world space, as plain numbers — centred on what is
   * drawn, not on the part's root. The root is its datum origin, which for a
   * long part (a rail, a shaft) sits at one end; a box around it would ask the
   * image about a region half off the part.
   */
  partBox(partId: string): {
    center: [number, number, number];
    halfExtents: [number, number, number];
    rotation: [number, number, number, number];
  } | undefined {
    const part = this.assembly.parts.find((p) => p.id === partId);
    const visual = this.parts.get(partId);
    if (!part || !visual) return undefined;
    const rotation = new Quaternion();
    if (!visual.root.getWorldMatrix().decompose(undefined, rotation, undefined)) return undefined;
    const c = this.visualCentre(visual);
    const he = meshHalfExtents(part.mesh);
    return {
      center: [c.x, c.y, c.z],
      halfExtents: [he.x, he.y, he.z],
      rotation: [rotation.x, rotation.y, rotation.z, rotation.w],
    };
  }

  /**
   * A part loaded from a file, as edges in the part's own frame, from its
   * triangles: what registration matches against the camera image, for a
   * shape no primitive describes. Undefined for a primitive (registration
   * knows those exactly) and until the file has loaded. Worked out once per
   * load: a thousand-triangle model is a few milliseconds.
   */
  partEdges(partId: string): ModelEdge[] | undefined {
    const visual = this.parts.get(partId);
    if (!visual?.loadedMeshes?.length) return undefined;
    const cached = this.edgeCache.get(partId);
    if (cached && cached.meshes === visual.loadedMeshes) return cached.edges;
    const toPart = visual.root.computeWorldMatrix(true).clone().invert();
    const positions: number[] = []; const normals: number[] = []; const indices: number[] = [];
    for (const m of visual.loadedMeshes) {
      const p = m.getVerticesData?.(VertexBuffer.PositionKind);
      const n = m.getVerticesData?.(VertexBuffer.NormalKind);
      const idx = m.getIndices?.();
      if (!p || !idx || !n) continue;
      const rel = m.computeWorldMatrix(true).multiply(toPart);
      const base = positions.length / 3;
      for (let i = 0; i < p.length; i += 3) {
        const v = Vector3.TransformCoordinates(new Vector3(p[i], p[i + 1], p[i + 2]), rel);
        const w = Vector3.TransformNormal(new Vector3(n[i], n[i + 1], n[i + 2]), rel).normalize();
        positions.push(v.x, v.y, v.z); normals.push(w.x, w.y, w.z);
      }
      for (let i = 0; i < idx.length; i++) indices.push(idx[i] + base);
    }
    const edges = indices.length ? edgesFromTriangles(positions, indices, { normals }) : [];
    this.edgeCache.set(partId, { meshes: visual.loadedMeshes, edges });
    return edges;
  }

  private edgeCache = new Map<string, { meshes: AbstractMesh[]; edges: ModelEdge[] }>();

  /** The active camera's view matrix, as the renderer computed it. */
  viewMatrix(): number[] {
    return Array.from(this.scene.getViewMatrix().asArray());
  }

  /**
   * Whether another part that is already in place stands between the camera
   * and this one's centre. A part hidden behind a board the operator has
   * fitted cannot be seen, and must not be reported missing for it.
   */
  partOccluded(partId: string): boolean {
    const visual = this.parts.get(partId);
    const cam = this.scene.activeCamera;
    if (!visual || !cam) return false;
    const target = this.visualCentre(visual);
    const origin = cam.globalPosition;
    const toward = target.subtract(origin);
    const distance = toward.length();
    if (distance < 1e-6) return false;
    const placements = this.state?.placements;
    const hit = this.scene.pickWithRay(new Ray(origin, toward.scale(1 / distance), distance), (mesh) => {
      if (!mesh.name.startsWith('mesh-')) return false;
      const id = mesh.name.slice(5);
      if (id === partId) return false;
      const status = placements?.get(id)?.status;
      return status === 'placed' || status === 'verified';
    });
    return Boolean(hit?.hit && hit.distance < distance - 0.01);
  }

  /**
   * Whether the running session can hand over its camera image.
   *
   * The answer is not "does the device support `camera-access`" but "is there
   * a texture in hand right now" — a session can grant the feature and still
   * be a frame or two away from filling it.
   */
  get hasXrCameraFrame(): boolean {
    return this.xrCameraTexture !== undefined;
  }

  /**
   * One frame of the session's own camera, scaled to the working width.
   *
   * This is the piece that was missing: inside an immersive session the whole
   * vision path used to be switched off, because the only image the app knew
   * how to get was the `<video>` element of the passthrough path — which does
   * not exist in a session. So on Android, in the mode with the good pose, the
   * app never looked at its camera at all. `camera-access` was granted the
   * entire time.
   *
   * Costs are measured rather than assumed, and both halves are kept: pulling
   * pixels off the GPU, and scaling them down. They go into the diagnostics
   * report, and they are what decides whether this can run more often than
   * once a second.
   */
  xrCameraFrame(maxWidth: number): Promise<ImageData | undefined> {
    if (!this.xrCameraTexture) return Promise.resolve(undefined);
    // One waiter. A second asker joins the first rather than queueing behind
    // it — they both want "the current picture", and that is one readback.
    const existing = this.cameraFrameWanted;
    if (existing) return new Promise((resolve) => {
      const earlier = existing.resolve;
      existing.resolve = (image) => { earlier(image); resolve(image); };
    });
    return new Promise((resolve) => {
      const timer = window.setTimeout(() => {
        // No XR frame came. The session ended, or its textures stopped
        // updating; either way nobody should be left holding this promise.
        this.serveCameraFrame(undefined);
      }, CAMERA_FRAME_TIMEOUT_MS);
      this.cameraFrameWanted = { maxWidth, resolve, timer };
    });
  }

  /**
   * Take the pixels, here, inside the frame that owns them.
   *
   * `readCameraFrame` is imported statically for this reason and no other: a
   * dynamic import resolves on a later task, and by then the XR frame — and
   * the only moment its camera texture holds anything — is over.
   */
  private takeCameraFrame(texture: XrCameraTexture): void {
    const wanted = this.cameraFrameWanted;
    if (!wanted) return;
    const frame = readCameraFrame(texture, wanted.maxWidth);
    if (!frame) { this.serveCameraFrame(undefined); return; }
    // Once per session, when the first frame actually arrives: the cost is the
    // open question this whole step exists to answer, and a log line carries it
    // off the device even when nobody exports the render block.
    if (!this.lastCameraFrame) {
      logEvent('xr', 'reading the session camera', {
        readbackMs: Number(frame.readbackMs.toFixed(1)),
        scaleMs: Number(frame.scaleMs.toFixed(1)),
        from: frame.sourceSize,
        to: [frame.image.width, frame.image.height],
        // Whether there was anything in it. A uniform frame is not a picture,
        // and one shipped as a successful capture once already.
        uniform: frame.uniform,
      });
    }
    this.lastCameraFrame = {
      readbackMs: frame.readbackMs, scaleMs: frame.scaleMs, sourceSize: frame.sourceSize,
      uniform: frame.uniform,
    };
    this.serveCameraFrame(frame.uniform ? undefined : frame.image);
  }

  private serveCameraFrame(image: ImageData | undefined): void {
    const wanted = this.cameraFrameWanted;
    if (!wanted) return;
    this.cameraFrameWanted = undefined;
    window.clearTimeout(wanted.timer);
    wanted.resolve(image);
  }

  /** What the last camera readback cost, or nothing if there has been none. */
  cameraFrameCost(): {
    readbackMs: number; scaleMs: number; sourceSize: [number, number]; uniform: boolean;
  } | undefined {
    return this.lastCameraFrame;
  }

  /**
   * The best pinhole model available for a frame of this size.
   *
   * Everything that turns pixels into rays comes through here, so that one
   * ranking decides it: the platform's own intrinsics, then the field of view
   * measured from an XR view, then the operator's slider, then the assumption
   * — and the answer always says which. Both measurements outlive the session
   * that produced them, because they describe the device's camera and the
   * passthrough path is looking through the same lens.
   */
  frameIntrinsics(frame: { width: number; height: number }): CameraIntrinsics {
    return cameraIntrinsics({
      frame,
      raw: this.xrRawIntrinsics,
      xrFovDeg: this.measuredFovDeg || undefined,
      // The camera's own angle, not the cropped one on screen: a frame is the
      // whole image, and correcting for a crop that is not in it counts it twice.
      operatorFovDeg: this.cameraFovDeg,
    });
  }

  /**
   * The vertical field of view, and whether it is measured or assumed.
   *
   * Outside a session this is a *guess*: 60 degrees, adjusted by the operator's
   * slider and then reduced by however much `object-fit: cover` crops the video.
   * A five-degree error there is roughly a ten per cent range error, which is
   * fine for placing an overlay and not fine for saying whether a part is seated.
   *
   * Inside a session it need not be a guess at all. Babylon derives the real
   * value from the XR view's own projection matrix every frame and puts it on
   * the camera — `webXRCamera.js`, `fov = atan2(1, projectionMatrix[5]) * 2` —
   * so the platform's number is already sitting there. It costs nothing, needs
   * no `camera-access`, and it was being ignored in favour of an assumption
   * derived from a video that does not exist in a session. A measured focal
   * length and a guessed one must never look alike, so the source travels with
   * the number.
   */
  fieldOfView(): { deg: number; source: 'xr-camera' | 'operator' | 'assumed' } {
    const cam = this.scene.activeCamera;
    if (this.inXrSession && cam && cam.fov > 0) {
      const deg = (cam.fov * 180) / Math.PI;
      this.measuredFovDeg = deg;
      return { deg, source: 'xr-camera' };
    }
    return {
      deg: this.visibleFovDeg,
      source: this.cameraFovDeg === ASSUMED_CAMERA_FOV_DEG ? 'assumed' : 'operator',
    };
  }

  /** Recalibrate the assumed camera FOV live, from the AR settings sheet. */
  setCameraFov(fovDeg: number): void {
    this.invalidate();
    if (!(fovDeg > 1 && fovDeg < 179)) return;
    this.cameraFovDeg = fovDeg;
    this.applyPassthroughFov();
  }

  /**
   * Move the assumed floor plane while the operator is still aiming at it.
   *
   * Applied to the live placement session rather than only to the next one, so
   * dragging the slider moves the reticle under the finger — you can see the
   * ring settle onto the real floor instead of guessing a number.
   */
  /** Set the drop from the device to the surface being placed on, in metres. */
  setSurfaceDrop(metres: number): void {
    this.invalidate();
    this.surfaceDropM = metres;
  }

  private applyPassthroughFov(): void {
    const src = this.passthrough;
    let visible = this.cameraFovDeg;
    if (src) {
      const rect = this.canvas.getBoundingClientRect();
      const cw = rect.width || this.canvas.clientWidth;
      const ch = rect.height || this.canvas.clientHeight;
      if (cw > 0 && ch > 0) {
        // `cover`: scale so the video covers the box, then crop the overflow.
        const scale = Math.max(cw / src.width, ch / src.height);
        const shownFraction = Math.min(1, ch / (src.height * scale));
        const halfTan = Math.tan((this.cameraFovDeg * Math.PI) / 360) * shownFraction;
        visible = (2 * Math.atan(halfTan) * 180) / Math.PI;
      }
    }
    this.visibleFovDeg = visible;
    if (this.arCamera) this.arCamera.fov = (visible * Math.PI) / 180;
  }

  /**
   * Screen centre in CSS pixels, for aiming the reticle.
   *
   * Babylon's picking takes CSS pixels and divides by the hardware scaling
   * level itself, so feeding it the render-buffer size would put the reticle at
   * twice the centre on any retina screen.
   */
  screenCentre(): { x: number; y: number } {
    const s = this.engine.getHardwareScalingLevel();
    return { x: (this.engine.getRenderWidth() * s) / 2, y: (this.engine.getRenderHeight() * s) / 2 };
  }

  /**
   * Turn a surface hit into the anchor pose for the whole assembly.
   *
   * Two corrections make the difference between "a model appeared somewhere"
   * and "the model is standing there": the assembly is centred on the point the
   * operator actually aimed at (its origin is a datum, which for a shelf is a
   * corner and for the gearbox is a locating pin — neither is the middle), and
   * it is turned to face the operator, so the front of a cabinet is not pointing
   * at the wall. Everything else is parented to this anchor, so one placement
   * carries the entire assembly with it.
   */
  placementPose(hit: Pose): Pose {
    const cam = this.scene.activeCamera;
    const c = this.centroid;
    let yaw = 0;
    if (cam) {
      const dx = cam.position.x - hit.position[0];
      const dz = cam.position.z - hit.position[2];
      // Left-handed: yaw about Y takes +Z to (sin, 0, cos), so this points the
      // assembly's own +Z (its front) back towards the viewer.
      if (dx * dx + dz * dz > 1e-6) yaw = Math.atan2(dx, dz);
    }
    const offset = Vector3.TransformCoordinates(new Vector3(c.x, 0, c.z), Matrix.RotationY(yaw));
    const q = Quaternion.RotationAxis(new Vector3(0, 1, 0), yaw);
    return {
      position: [hit.position[0] - offset.x, hit.position[1], hit.position[2] - offset.z],
      rotation: [q.x, q.y, q.z, q.w],
    };
  }

  /**
   * Follow what the platform says about the placed spot — within bounds.
   *
   * That is what an anchor is for: the platform holds a real spot in the room
   * and carries it along as it learns the room better. It was switched off
   * after device logs showed the spot moving sixty milliseconds after every
   * single tap, by up to forty centimetres — "every tap repositions it". The
   * cause turned out to be ours: every tap made a new anchor, declined or not,
   * and the newest became the one followed (see `place` in xr.ts — fixed).
   *
   * With that gone, what the logs showed was the platform refining a fresh
   * anchor by 4–8 cm in its first seconds — the floor being learned better —
   * and the operator chose to take those. So a correction is followed, eased
   * over `ANCHOR_EASE_MS`, when the step is under `FOLLOW_STEP_MAX_M` and the
   * assembly stays within `FOLLOW_TOTAL_MAX_M` of where it was placed; a
   * larger step, or a run of small ones that would carry it off its spot, is
   * declined and logged with the reason. "Move" and a snap onto something
   * recognised still go through `setAnchor`, and end the following: the
   * assembly is then no longer standing on this anchor.
   */
  private followAnchor(pose: Pose): void {
    // A device log had "the platform moved the anchor" by 0.97 m, at the
    // floor spot of a tap — twenty seconds after "Bring it in front" had put
    // the assembly somewhere else entirely. Reports about an anchor nothing
    // stands on only mislead whoever reads the file.
    if (!this.onPlatformAnchor || !this.storeAnchor) return;
    if (!this.anchorApplied) { this.anchorApplied = pose; return; }
    this.anchorCorrections++;
    if (!anchorMoved(this.anchorApplied, pose)) return;
    const step = distanceBetween(this.anchorApplied.position, pose.position);
    // Carried from where it is heading already, so a correction arriving
    // mid-ease adds to the last one rather than replacing it.
    const from = this.anchorEase?.to ?? this.displayedAssembly();
    const target = carryWithAnchor(from, this.anchorApplied, pose);
    const drift = distanceBetween(target.position, this.storeAnchor.position);
    const follow = step < FOLLOW_STEP_MAX_M && drift <= FOLLOW_TOTAL_MAX_M;
    if (follow) {
      this.anchorEase = { from: this.displayedAssembly(), to: target, startMs: performance.now() };
      this.anchorFollowed++;
    }
    if (step >= VISIBLE_CORRECTION_M) {
      const eye = (this.scene.activeCamera ?? this.camera).position;
      const range = (p: Pose): number => Vector3.Distance(
        eye, new Vector3(p.position[0], p.position[1], p.position[2]),
      );
      logEvent('place', 'the platform moved the anchor', {
        byM: Number(step.toFixed(3)),
        rangeBeforeM: Number(range(this.anchorApplied).toFixed(3)),
        rangeAfterM: Number(range(pose).toFixed(3)),
        at: pose.position.map((v) => Number(v.toFixed(3))),
        followed: follow,
        // Declined: one step too large to be refinement, or a run of them that
        // would carry the assembly off the spot it was placed on.
        ...(follow ? { driftM: Number(drift.toFixed(3)) }
          : { why: step >= FOLLOW_STEP_MAX_M ? 'step too large' : 'too far from where it was placed' }),
      });
    }
    // The reference is always the latest report: a jump that was declined is
    // not taken, but refinements after it are measured from where the anchor
    // now is.
    this.anchorApplied = pose;
    this.anchorApplications++;
    // Throttled: a report a frame would drown the log it is meant to explain.
    if (this.anchorLoggedAtMs === undefined
      || performance.now() - this.anchorLoggedAtMs > ANCHOR_LOG_INTERVAL_MS) {
      this.anchorLoggedAtMs = performance.now();
      logEvent('place', 'anchor corrections', {
        corrections: this.anchorCorrections,
        overThreshold: this.anchorApplications,
        followed: this.anchorFollowed,
        at: pose.position.map((v) => Number(v.toFixed(3))),
      });
    }
  }

  /**
   * Where the assembly is drawn right now, as it is drawn: what the camera
   * picture is compared against. Not the store's anchor, which a platform
   * anchor's corrections may have moved it from. Undefined when unanchored.
   */
  assemblyPose(): Pose | undefined {
    if (!this.storeAnchor) return undefined;
    const p = this.assemblyRoot.position;
    const q = this.assemblyRoot.rotationQuaternion ?? Quaternion.Identity();
    return { position: [p.x, p.y, p.z], rotation: [q.x, q.y, q.z, q.w] };
  }

  /** Where the assembly is drawn right now, upright. */
  private displayedAssembly(): Pose {
    const p = this.assemblyRoot.position;
    const q = this.assemblyRoot.rotationQuaternion ?? Quaternion.Identity();
    return { position: [p.x, p.y, p.z], rotation: yawQuat(yawOf([q.x, q.y, q.z, q.w])) };
  }

  /** One frame of a followed correction, eased so it reads as settling. */
  private stepAnchorEase = (): void => {
    const e = this.anchorEase;
    if (!e) return;
    const t = Math.min(1, Math.max(0, (performance.now() - e.startMs) / ANCHOR_EASE_MS));
    this.applyAnchor(blendUpright(e.from, e.to, t * t * (3 - 2 * t)));
    if (t >= 1) this.anchorEase = undefined;
  };

  /**
   * Aim-and-tap floor placement for the camera-passthrough fallback.
   *
   * iOS Safari has no WebXR and therefore no real plane detection, but it does
   * report gravity: the phone knows which way is down and roughly how high it is
   * being held, which is enough to define the floor plane. The operator aims the
   * reticle at where the assembly should stand and taps; the ray-plane
   * intersection gives a true metric position instead of the fixed standoff the
   * app used to guess. Returns a stop function.
   */
  startGroundPlacement(
    /** Drop from the device to the surface to place on: eye height above it. */
    surfaceDropM: number,
    onPlace: (pose: Pose) => void,
    opts: {
      maxDistanceM?: number;
      /**
       * Asked at the moment of the tap: is the floor plane trustworthy? With no
       * orientation reading the scene camera stays level whatever the phone is
       * doing, and every point of a floor 1.45 m below it lies well outside the
       * view — the ring is invisible, the tap "places" the assembly under the
       * frame, and the screen stays empty while the badge says 60%.
       */
      floorIsGuesswork?: () => boolean;
    } = {},
  ): () => void {
    const maxDistanceM = opts.maxDistanceM ?? this.placementRange();
    this.surfaceDropM = surfaceDropM;
    this.setPlacementActive(true);
    // A native shell's measured floor when there is one; else eye height below the camera.
    const groundY = (): number => this.nativeFloorY
      ?? (this.scene.activeCamera ?? this.camera).position.y - this.surfaceDropM;
    // Aim down the screen until the ray meets the floor. With the phone held
    // level the centre of the screen is the horizon and picks nothing, which
    // left the operator staring at an empty view with no ring to aim; walking
    // down the lower half finds the floor as soon as any of it is in shot.
    const aim = (): Pose | undefined => {
      const { x, y } = this.screenCentre();
      for (const f of [1, 1.3, 1.6, 1.8]) {
        const hit = this.pickGround(x, y * f, groundY(), maxDistanceM);
        if (hit) return hit;
      }
      return undefined;
    };
    const observer = this.scene.onBeforeRenderObservable.add(
      () => this.setReticle(opts.floorIsGuesswork?.() ? undefined : aim()),
    );
    // A tap, not a touch.
    //
    // This placed on `pointerdown` — the instant the finger landed — which on
    // an iPhone or iPad is the only placement there is, since Safari has no
    // WebXR. A swipe across the view put the assembly wherever the finger
    // first touched, and a scroll gesture counted as a decision. The XR path
    // learned this from a device report; this one never had it. Same rule,
    // from the same place: `isTap`.
    let gesture: { x: number; y: number; startedAt: number } | undefined;
    const pointer = this.scene.onPointerObservable.add((info) => {
      if (info.type === PointerEventTypes.POINTERDOWN) {
        gesture = {
          x: this.scene.pointerX, y: this.scene.pointerY, startedAt: performance.now(),
        };
        return;
      }
      if (info.type !== PointerEventTypes.POINTERUP || !gesture) return;
      const travelPx = Math.hypot(
        this.scene.pointerX - gesture.x, this.scene.pointerY - gesture.y,
      );
      const heldMs = performance.now() - gesture.startedAt;
      gesture = undefined;
      if (!isTap({ travelPx, heldMs })) {
        logEvent('place', 'a swipe, not a tap — nothing placed', {
          travelPx: Math.round(travelPx), heldMs: Math.round(heldMs),
        });
        return;
      }
      place();
    });
    const stop = (): void => {
      this.scene.onBeforeRenderObservable.remove(observer);
      this.scene.onPointerObservable.remove(pointer);
      this.placementActive = false;
      this.setReticle(undefined);
    };
    const place = (): void => {
      if (performance.now() - this.placementArmedAtMs < PLACEMENT_ARM_DELAY_MS) return;
      // Place where they tapped, falling back to the reticle if the tap missed
      // the floor plane (above the horizon), and to a spot straight ahead when
      // there is no orientation to derive a floor from at all.
      if (opts.floorIsGuesswork?.()) {
        // Already an anchor pose, centroid and heading included: hand it over
        // as it is rather than through `placementPose`, which would offset it
        // by the centroid a second time.
        onPlace(this.computeAnchorInFront());
        stop();
        return;
      }
      const hit = this.pickGround(this.scene.pointerX, this.scene.pointerY, groundY(), maxDistanceM) ?? aim();
      if (!hit) return;
      onPlace(this.placementPose(hit));
      stop();
    };
    return stop;
  }

  /**
   * Enter a real WebXR AR session with hit-testing (Android/Quest/Vision Pro).
   *
   * This is genuine plane detection: the device reports where the ray from the
   * screen actually meets a real surface, so the reticle sits on the true floor
   * and the anchor placed from it is world-locked — the assembly stays put when
   * the operator walks around it. iOS Safari has no WebXR, which is why the
   * camera-passthrough path with ground picking exists alongside this.
   *
   * Returns undefined when the session cannot start, so the caller falls back.
   */
  async startWebXr(
    onPlace: (pose: Pose) => void,
    onEnd?: () => void,
  ): Promise<{ end: () => Promise<void> } | undefined> {
    // Never build the session helper inside the gesture.
    //
    // `requestSession` needs the tap's transient activation, and
    // `WebXRDefaultExperience.CreateAsync` is far too much work to do between
    // the two. Spending the activation there is how a retry button came back
    // with "requires user activation" every single time it was pressed. If
    // nothing is prepared, start preparing and let the operator tap again: one
    // wasted tap beats a button that can never work.
    // Wait for the helper rather than losing the tap to it.
    //
    // Building the helper is deliberately done ahead of time, because
    // `requestSession` needs the tap's transient activation and building it
    // first spends it. But "ahead of time" is a race on a cold load, and losing
    // it took the operator silently down the camera path: a phone that can do
    // real AR behaved exactly like one that cannot, and the only way back was a
    // button in a settings sheet. Waiting is safe — an await does not consume
    // the activation, and Chrome's window for it is five seconds — so wait a
    // couple of them for work that is normally already finished.
    if (!this.xrPrepared && this.xrPreparing) {
      await Promise.race([
        this.xrPreparing,
        new Promise((resolve) => setTimeout(resolve, XR_PREPARE_WAIT_MS)),
      ]);
    }
    const prepared = this.xrPrepared;
    if (!prepared) {
      this.xrMissedTap = true;
      void this.prepareWebXr({ onPlace, onEnd });
      return undefined;
    }
    this.xrMissedTap = false;
    // Preparation may belong to a failed attempt. The current entry owns the
    // callbacks, not the gesture that happened to build this helper.
    prepared.callbacks.onPlace = onPlace;
    prepared.callbacks.onEnd = onEnd;
    // Out of `xrPrepared` while it is in use — a second tap must not enter the
    // same helper twice — but not forgotten: when the session ends it goes back,
    // so the *next* entry has one ready. See `xrInUse`.
    this.xrPrepared = undefined;
    this.xrInUse = prepared;
    // An earlier stall may have left the loop on the timer clock, which cannot
    // drive a session. Hand over a loop the session can actually use.
    this.xrEntering = true;
    // Not judged while a session owns the display; see `restartAdaptiveOptimizer`.
    this.optimizer?.stop();
    if (this.frameClock !== 'raf') {
      this.frameClock = 'raf';
      this.restartRenderLoop();
    }
    // Clear the canvas to nothing *before* the session starts, not after.
    //
    // Once a session runs, Babylon draws into its framebuffer and never into
    // this canvas again — so whatever the canvas last held, it keeps. Entering
    // straight from the studio view that is the opaque slate background, and
    // wherever the page is composited over the camera the operator gets a black
    // sheet with a working HUD on it. Transparent first, and one frame drawn
    // with it, means the worst the canvas can contribute is nothing at all.
    //
    // Only the clear colour, though: `arMode` stays false until the session is
    // actually granted. Setting it here made the camera fallback's own
    // `setArMode(true)` a no-op after a refused session, so the AR camera never
    // became active and placement stopped working entirely — five checks, and a
    // fair warning about fixing one screen by breaking another.
    this.setTransparent(true);
    this.renderFrame();
    const controller = await prepared.enter().finally(() => { this.xrEntering = false; });
    if (!controller) {
      // Back to whatever the mode says, so a refused session leaves no trace.
      this.setTransparent(this.arMode);
      this.restartAdaptiveOptimizer();
      this.xrInUse = undefined;
      prepared.dispose();
      // Build the next one now, in the background, so a retry costs only the
      // call that actually needs the tap.
      void this.prepareWebXr({ onPlace, onEnd });
      return undefined;
    }
    this.arMode = true;
    this.setTransparent(true);
    return { end: () => controller.end() };
  }

  /**
   * Hear about the platform's tracking quality.
   *
   * Deliberately not one of `startWebXr`'s callbacks: those are rebound on
   * every entry and retry, and this one belongs to the app for as long as it
   * lives. Passing `undefined` means there is no session to report on.
   */
  onXrTracking(listener: (state: TrackingState | undefined) => void): void {
    this.trackingListener = listener;
  }

  /** Whether a session can be entered on the next tap without further setup. */
  xrReady(): boolean {
    return this.xrPrepared !== undefined;
  }

  /**
   * Build the WebXR session helper now, so that entering it later costs only
   * the call that needs the operator's tap.
   *
   * Safe to call speculatively: it creates no session, asks for no permission,
   * and is thrown away if AR is never entered.
   */
  async prepareWebXr(hooks: {
    onPlace: (pose: Pose) => void;
    onEnd?: () => void;
  }): Promise<void> {
    if (this.xrPrepared) return;
    if (this.xrPreparing) return this.xrPreparing;
    this.xrPreparing = this.buildXr(hooks).finally(() => { this.xrPreparing = undefined; });
    return this.xrPreparing;
  }

  /** The build itself; `prepareWebXr` owns making it happen exactly once. */
  private async buildXr(hooks: {
    onPlace: (pose: Pose) => void;
    onEnd?: () => void;
  }): Promise<void> {
    try {
      const { prepareImmersiveAr } = await import('./xr');
      const overlayRoot = this.canvas.closest('.app') as HTMLElement | null;
      const callbacks = { ...hooks };
      const prepared = await prepareImmersiveAr(this.scene, overlayRoot ?? document.body, {
        // The platform's surface where it has one, and the floor we already
        // know where it does not. In a `local-floor` session the floor is at
        // y = 0 by definition, so this is not the camera path's assumed plane
        // — it is the one number the space guarantees.
        onReticle: (pose) => {
          const camera = this.scene.activeCamera;
          if (pose && camera) this.xrFloor.addHit(pose, camera.globalPosition.y);
          if (!this.placementActive) { this.setReticle(undefined); return; }
          this.setReticle(pose ?? this.knownFloorAim());
        },
        // The platform moved the spot it is holding: follow it, quietly. The
        // store keeps the placement the operator made — this is the same
        // placement, where it now is, and re-announcing it would re-arm
        // placement and re-run everything that watches for a new anchor.
        onAnchorPose: (pose) => { if (this.inXrSession) this.followAnchor(pose); },
        // Not a per-frame feed: this fires when the answer changes.
        onTracking: (state) => {
          this.xrTracking = state;
          this.trackingListener?.(state);
        },
        // The one moment this app stops guessing a focal length. Kept after
        // the session too: it is a fact about the device's camera, and the
        // passthrough path has nothing better.
        onCameraIntrinsics: (intrinsics) => { this.xrRawIntrinsics = intrinsics; },
        // The picture, not just the lens — taken here or not at all. This runs
        // inside the XR frame, the only place the camera texture holds pixels,
        // so a pending request is served synchronously from right here.
        onCameraFrame: (texture) => {
          this.xrCameraTexture = texture;
          if (!texture) {
            this.lastCameraFrame = undefined;
            this.serveCameraFrame(undefined);
            return;
          }
          if (this.cameraFrameWanted) this.takeCameraFrame(texture);
        },
        onSelectAnchor: (pose) => {
          // Logged, not silent: a tap that moves the whole assembly and a tap
          // that does nothing are the two halves of the same bug report.
          // Declined taps return false, so no platform anchor is made for them.
          if (!this.placementActive) {
            logEvent('xr', 'tap ignored — placement is not armed');
            return false;
          }
          if (performance.now() - this.placementArmedAtMs < PLACEMENT_ARM_DELAY_MS) {
            logEvent('xr', 'tap ignored — arriving with the arming tap');
            return false;
          }
          logEvent('place', 'placing on a tap', {
            at: pose.position.map((v) => Number(v.toFixed(3))),
            // Both heights, because one of these placements landed at
            // y = −1.185 in a space whose y = 0 is the floor, with the phone
            // at 1.26 — a surface two and a half metres below the operator's
            // hand. Whether that is a bad hit or a bad floor is the next
            // question, and it cannot be asked without the pair.
            cameraY: Number((this.scene.activeCamera ?? this.camera).position.y.toFixed(3)),
          });
          const placed = this.placementPose(pose);
          // A fresh placement: the platform's reports are measured from here
          // again, so the log says how far it has moved *since this tap*.
          this.anchorApplied = undefined;
          callbacks.onPlace(placed);
          // After the placement has come back through `setAnchor`, which
          // clears this for every pose the app sets.
          this.onPlatformAnchor = true;
          this.setPlacementActive(false);
          return true;
        },
        onStateChange: (inXr) => {
          this.inXrSession = inXr;
          this.lastXrCamera = undefined;
          // Each session has its own frame: the floor was at -0.06, +0.26 and
          // +0.19 m in three sessions of one page load.
          this.xrFloor.reset();
          logEvent('xr', inXr ? 'in session' : 'session ended', { clock: this.frameClock });
          if (inXr) {
            this.arMode = true;
            this.setTransparent(true);
          } else {
            this.setArMode(false);           // restores the resolution, too
            this.setReticle(undefined);
            this.trackingListener?.(undefined);
            // The session is over and the helper is free. Hand it back, so the
            // next "Enter AR" is a real session rather than a wasted tap.
            if (this.xrInUse) {
              this.xrPrepared ??= this.xrInUse;
              this.xrInUse = undefined;
            }
            callbacks.onEnd?.();
          }
        },
      });
      this.xrPrepared = prepared ? { ...prepared, callbacks } : undefined;
    } catch (err) {
      this.xrLoadError = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    }
  }

  /**
   * Why immersive AR is not running: the reason, in words, from whichever
   * stage gave up. Empty when WebXR was never attempted.
   */
  async xrFailure(): Promise<string | undefined> {
    if (this.xrLoadError) return `loading WebXR — ${this.xrLoadError}`;
    try {
      const { lastXrError } = await import('./xr');
      if (lastXrError) return lastXrError;
    } catch {
      return undefined;
    }
    // Nothing was refused: nothing was asked. The helper is built ahead of the
    // tap because `requestSession` needs that tap's activation and building it
    // first spends the activation — so a tap that lands before the helper is
    // ready takes the camera path silently. "The session was not entered" is
    // true and useless; a device that would do real AR reads the same as one
    // that refuses it. Say which, because the answers differ: press again.
    if (this.xrMissedTap) {
      return 'AR started before WebXR had finished loading, so no session was requested yet.';
    }
    return undefined;
  }

  /** What a running session actually got: reference space and granted features. */
  async xrSessionInfo(): Promise<{
    space?: string;
    features: string[];
    camera?: Awaited<typeof import('./xr')>['cameraAccess'];
    tracking?: TrackingState;
  }> {
    try {
      const { referenceSpace, grantedFeatures, cameraAccess, tracking } = await import('./xr');
      // Whether this device will hand over its camera image in a session is the
      // question that decides where part inspection can run at all, and it is
      // not answerable by reading documentation — only by asking a real device.
      // So it travels in the diagnostics file with everything else.
      // And how long the platform took to settle, so the next "it was shaky at
      // first" report carries its own explanation instead of needing a guess.
      const settling = tracking ?? this.xrTracking;
      return {
        space: referenceSpace, features: grantedFeatures, camera: cameraAccess,
        ...(settling ? { tracking: settling } : {}),
      };
    } catch {
      return { features: [] };
    }
  }

  /**
   * Take a pose measured in the camera's own frame — as the vision pipeline
   * reports it — into world space.
   *
   * The axis conventions are already reconciled upstream (`cvPoseToRenderer`
   * in the tracking module), so this is a plain change of basis through the
   * live camera. Keeping the handedness fix next to the maths that creates the
   * problem, rather than here, means there is exactly one place where a sign
   * can be wrong.
   */
  /** The floor's height in this WebXR session, once its surfaces have shown it. */
  xrFloorY(): number | undefined {
    return this.inXrSession ? this.xrFloor.floorY : undefined;
  }

  cameraToWorld(poseInCamera: Pose): Pose {
    const cam = this.scene.activeCamera;
    if (!cam) return poseInCamera;
    const [px, py, pz] = poseInCamera.position;
    const [qx, qy, qz, qw] = poseInCamera.rotation;

    const world = cam.getWorldMatrix();
    const p = Vector3.TransformCoordinates(new Vector3(px, py, pz), world);
    const camRot = Quaternion.FromRotationMatrix(world.getRotationMatrix());
    const q = camRot.multiply(new Quaternion(qx, qy, qz, qw));
    return { position: [p.x, p.y, p.z], rotation: [q.x, q.y, q.z, q.w] };
  }

  /** Clear to transparent (AR passthrough) or to the opaque studio background. */
  setTransparent(on: boolean): void {
    this.invalidate();
    this.scene.clearColor = on ? new Color4(0, 0, 0, 0) : new Color4(0.05, 0.07, 0.1, 1);
    // The ground grid is a studio aid; it must not float over the real world.
    this.scene.getMeshByName('grid')?.setEnabled(!on);
    this.applyBackgroundVisibility(this.showBackground);
  }

  /**
   * Which scenery is drawn, given the mode.
   *
   * In AR the real world supplies the context, so a virtual bench or fixture is
   * not scenery — it is an opaque-ish sheet between the operator and the parts.
   * Occluders stay because depth-only is exactly their AR job: real geometry
   * hiding virtual parts that are behind it. Keep-out volumes stay because a
   * danger zone drawn on the real bench is the whole point of an AR guide.
   */
  private applyBackgroundVisibility(showBackground: boolean): void {
    this.showBackground = showBackground;
    for (const { mesh, role } of this.background) {
      const wanted = this.arMode
        ? (role === 'occluder' || role === 'keepOut')
        : showBackground;
      mesh.setEnabled(showBackground && wanted);
    }
  }

  private resizeObserver: ResizeObserver | undefined;

  private onResize = (): void => {
    this.invalidate();
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return;   // hidden; resizing to 0 kills the depth buffer
    this.engine.resize();
    // Rotating the device changes which axis of the camera image is cropped.
    this.applyPassthroughFov();
    // A portrait phone turned landscape has a completely different framing, and
    // the canvas is not its final size when the scene is first built. Re-fit —
    // but never over a view the operator has set themselves.
    if (!this.arMode && !this.cameraTouched) this.frameCamera();
  };

  private buildParts(): void {
    for (const part of this.assembly.parts) {
      const root = new TransformNode(`part-${part.id}`, this.scene);
      root.parent = this.assemblyRoot;
      const mesh = buildMesh(this.scene, part.mesh, `mesh-${part.id}`);
      mesh.parent = root;
      const solidMat = makeMaterial(this.scene, part.material, `mat-${part.id}`);
      const overlayMat = makeOverlayMaterial(this.scene, DIAGNOSTIC_COLORS.ghost, 0.28, `ghost-${part.id}`);
      mesh.material = overlayMat;
      applyPose(root, part.targetPose);
      const visual: PartVisual = {
        root, mesh, solidMat, overlayMat, outline: false,
        ghostColor: part.material?.color ?? DIAGNOSTIC_COLORS.ghost,
      };
      this.parts.set(part.id, visual);

      // Real geometry (glTF/GLB) loads asynchronously; the primitive above holds
      // the pose slot until it arrives, and remains as a fallback if it fails.
      if (part.mesh.type === 'url') {
        const { url, scale, draco } = part.mesh;
        void import('./gltf').then(({ loadPartModel }) => loadPartModel(this.scene, url, root, {
          scale,
          draco,
        })).catch(() => undefined).then((model) => {
          if (!model) return; // load failed — keep the placeholder primitive
          visual.mesh.isVisible = false;
          visual.loadedMeshes = model.meshes;
          // Name the loaded meshes so tap-to-select resolves back to this part.
          for (const m of model.meshes) m.name = `mesh-${part.id}`;
          if (this.state) this.update(this.state);
        });
      }
    }
  }

  private buildBackground(): void {
    for (const bg of this.assembly.background) {
      const mesh = buildMesh(this.scene, bg.mesh, `bg-${bg.id}`);
      mesh.parent = this.assemblyRoot;
      applyPose(mesh, bg.pose);
      if (bg.role === 'occluder') {
        // Depth-only: writes the depth buffer so virtual parts hide behind real
        // geometry, but paints nothing — the camera feed shows through.
        const occluder = makeOverlayMaterial(this.scene, '#000000', 0.001, `occ-${bg.id}`);
        occluder.disableColorWrite = true;
        mesh.material = occluder;
        mesh.renderingGroupId = 0;
      } else if (bg.role === 'keepOut') {
        mesh.material = makeOverlayMaterial(this.scene, '#f43f5e', 0.12, `keepout-${bg.id}`);
      } else {
        mesh.material = makeOverlayMaterial(this.scene, '#334155', 0.25, `fixture-${bg.id}`);
      }
      this.background.push({ mesh, role: bg.role });
    }
  }

  /** Re-point the whole scene at a new assembly. */
  loadAssembly(assembly: AssemblyDef): void {
    this.invalidate();
    // Each part owns two materials and wears one at a time; disposing the
    // node only frees the one it is wearing, so the other leaked on every
    // swap. Background meshes kept all of theirs.
    for (const v of this.parts.values()) {
      v.root.dispose(false, true);
      v.solidMat.dispose();
      v.overlayMat.dispose();
    }
    for (const { mesh } of this.background) mesh.dispose(false, true);
    this.parts.clear();
    this.background = [];
    this.assembly = assembly;
    this.centroid = assemblyCentroid(assembly);
    this.buildParts();
    this.buildBackground();
    this.freezeStatic();
    // A different assembly is a different size: the view set for the last one
    // (by the operator or by framing) kept a 4 m steel frame at the distance
    // that suited a gearbox, inside it. Outside AR, frame the new one.
    this.cameraTouched = false;
    if (!this.arMode) this.frameCamera();
  }

  /**
   * Place the whole assembly at a world anchor pose (AR registration).
   *
   * Called by the app on *every* store change, with whatever the store holds —
   * which is why it must do nothing when the store has not moved it. A device
   * log showed why: the platform's anchor corrections move the assembly in the
   * scene without announcing themselves to the store (re-announcing would
   * re-arm placement), so the store still held the pose from the tap. Any
   * unrelated change — going to the next step, selecting a part — pushed that
   * stale pose back in and yanked the assembly back to where it had been
   * placed, by as much as the platform had corrected since: 0.4 m in that log.
   * The operator sees the model jump when they change step.
   *
   * A pose that *is* new is the app placing it: that becomes the placement
   * later corrections are measured from, so "bring it here" is not quietly
   * undone by the next correction of an anchor it no longer sits on.
   */
  setAnchor(pose: Pose | undefined): void {
    this.invalidate();
    if (samePose(pose, this.storeAnchor)) {
      // Nothing new from the app — so do not touch where the assembly is. What
      // still has to be reconciled is whether it should be drawn at all: this
      // runs on every store change, and entering or leaving AR arrives here as
      // one. With nothing anchored there is no correction to preserve, so that
      // case goes through the ordinary path.
      if (!pose) { this.applyAnchor(undefined); return; }
      if (this.arMode) this.assemblyRoot.setEnabled(true);
      this.updateGroundContact();
      return;
    }
    this.storeAnchor = pose ? clonePose(pose) : undefined;
    // The app has moved it — "Move", or a snap onto something recognised —
    // so the platform's reports are measured from here again; and unless this
    // is a tap's own placement (which re-sets the flag right after), the
    // assembly no longer stands on the platform's anchor at all.
    this.anchorApplied = undefined;
    this.onPlatformAnchor = false;
    this.anchorEase = undefined;
    this.applyAnchor(pose);
  }

  /** Move the assembly, without treating the move as a new placement. */
  private applyAnchor(pose: Pose | undefined): void {
    // An unanchored assembly sits at the world origin — which in AR is the
    // operator's own head. Entering AR therefore started *inside* the model,
    // filling the view with the translucent insides of a gearbox while the
    // reticle was hunted for somewhere in the haze. Until it is anchored to
    // something, there is nothing honest to draw.
    if (this.arMode) this.assemblyRoot.setEnabled(Boolean(pose));
    if (!pose) {
      this.updateGroundContact();
      this.assemblyRoot.position.setAll(0);
      this.assemblyRoot.rotationQuaternion = Quaternion.Identity();
      return;
    }
    this.assemblyRoot.position.set(pose.position[0], pose.position[1], pose.position[2]);
    this.assemblyRoot.rotationQuaternion = new Quaternion(...pose.rotation);
    this.updateGroundContact();
  }

  /**
   * Reconcile the visible scene with `state`. Called on every store change and,
   * while an animation or explode is active, once per frame via `tick`.
   */
  update(state: SceneRenderState): void {
    this.invalidate();
    this.state = state;
    const animated = state.timeline ? sampleTimeline(state.timeline, state.timelineT ?? 0) : undefined;
    // Once per update, not once per part: each measures the whole assembly
    // (every mesh's world matrix), and this runs on every store change and,
    // while anything pulses, every frame.
    const outlineScale = this.outlineScale();

    for (const part of this.assembly.parts) {
      const visual = this.parts.get(part.id);
      if (!visual) continue;
      const placement = state.placements.get(part.id);
      const pose = this.resolvePose(part, placement, state, animated?.get(part.id));
      applyPose(visual.root, pose);
      this.styleVisual(part.id, visual, placement, state, outlineScale);
    }
    this.applyBackgroundVisibility(state.showBackground);
    this.updateGroundContact();
  }

  /** Where a part should be drawn, given animation, explode, and placement. */
  private resolvePose(
    part: PartDef,
    placement: PlacementState | undefined,
    state: SceneRenderState,
    animatedPose: Pose | undefined,
  ): Pose {
    if (animatedPose) return animatedPose;
    const base = placement && placement.status !== 'ghost' ? placement.pose : part.targetPose;
    if (state.explodeFactor > 0) return explodePose(part, this.centroid, state.explodeFactor, base);
    return base;
  }

  private styleVisual(
    partId: string,
    visual: PartVisual,
    placement: PlacementState | undefined,
    state: SceneRenderState,
    outlineScale: number,
  ): void {
    const status = placement?.status ?? 'ghost';
    const severity = state.severityByPart.get(partId);
    const isActive = state.activePartIds.has(partId);
    const isSelected = state.selectedPartId === partId;
    const reco = state.recognitionByPart?.get(partId);

    const loaded = visual.loadedMeshes;
    if (status === 'ghost') {
      // A recognised part is shown even when ghosts are hidden, so the colour
      // lands on that part's area rather than nowhere.
      const visible = state.showGhosts || isActive || reco !== undefined;
      if (loaded) {
        for (const m of loaded) { m.isVisible = visible; m.visibility = reco ? 0.75 : isActive ? 0.6 : 0.35; }
      } else {
        visual.mesh.material = visual.overlayMat;
        visual.mesh.isVisible = visible;
        if (reco) this.tintOverlay(visual, STATUS_COLORS[reco], this.arMode ? 0.7 : 0.4);
        else {
          this.tintOverlay(
            visual,
            isActive ? DIAGNOSTIC_COLORS.active : visual.ghostColor,
            this.arMode ? (isActive ? 0.75 : 0.45) : (isActive ? 0.42 : 0.22),
          );
        }
      }
    } else {
      // Placed: show the real geometry; tint by the worst diagnostic.
      if (loaded) {
        for (const m of loaded) { m.isVisible = true; m.visibility = 1; }
        // A loaded model keeps its own PBR materials; status is shown by the
        // outline + pulse below rather than by recolouring baked textures.
      } else {
        visual.mesh.isVisible = true;
        if (severity) {
          this.tintOverlay(visual, DIAGNOSTIC_COLORS[severity], 0.55);
          visual.mesh.material = visual.overlayMat;
        } else {
          visual.mesh.material = visual.solidMat;
        }
      }
    }

    // A recognised part's outline (localised to that part) uses the discrepancy
    // colour and takes precedence; otherwise selection/error styling applies.
    // In AR the active step's parts are always outlined. Translucent geometry
    // needs a hard edge to read against a camera image of a real room: the fill
    // competes with whatever is behind it, the contour does not. Without it a
    // 260 mm gearbox is a faint grey smudge covering 2% of a phone screen, and
    // the only thing the operator can actually see is the HTML label on top.
    const wantOutline = reco !== undefined || isSelected || severity === 'error'
      || (this.arMode && isActive && status === 'ghost');
    const outlineHex = reco ? STATUS_COLORS[reco]
      : isSelected ? '#ffffff'
        : severity === 'error' ? DIAGNOSTIC_COLORS.error
          : DIAGNOSTIC_COLORS.active;
    const outlineTargets: (Mesh | AbstractMesh)[] = loaded ?? [visual.mesh];
    for (const m of outlineTargets) {
      m.renderOutline = wantOutline;
      if (wantOutline) {
        m.outlineColor = Color3.FromHexString(outlineHex);
        m.outlineWidth = (reco ? 0.008 : this.arMode ? 0.006 : 0.004) * outlineScale;
      }
    }
    visual.outline = wantOutline;
    // Attention pulse must NEVER touch geometry: this overlay is measured
    // against real parts in millimetres, so scaling it would falsify the size.
    // Pulse the outline width instead and keep the part exactly 1:1.
    const pulsing = reco !== undefined || severity === 'error';
    // A steady outline still says "look here"; the pulse is for those who
    // have not asked their device to keep still.
    const pulse = pulsing && !prefersReducedMotion() ? pulseScale(performance.now() - this.startMs) : 1;
    if (wantOutline) {
      const base = (reco ? 0.008 : this.arMode ? 0.006 : 0.004) * outlineScale;
      for (const m of outlineTargets) m.outlineWidth = base * pulse;
    }
    visual.root.scaling.setAll(1);
  }

  private tintOverlay(visual: PartVisual, hex: string, alpha: number): void {
    const mat = visual.overlayMat as unknown as {
      diffuseColor: Color3;
      emissiveColor: Color3;
      alpha: number;
    };
    const c = Color3.FromHexString(hex);
    mat.diffuseColor = c;
    mat.emissiveColor = c.scale(0.6);
    mat.alpha = alpha;
  }

  /**
   * Advance what changes with time alone — the attention pulse — without a
   * store change.
   *
   * Not the timeline: its position is the store's `animationT`, and every
   * change of it already arrives through `update`. Re-running the update
   * here for it did every animated frame twice, and in Animate mode, where a
   * timeline is always present, redid a paused scene sixty times a second.
   */
  tick(): void {
    if (this.state && (this.hasError() || (this.state.recognitionByPart?.size ?? 0) > 0)) this.update(this.state);
  }

  private hasError(): boolean {
    for (const s of this.state?.severityByPart.values() ?? []) if (s === 'error') return true;
    return false;
  }

  /** World-space bounding sphere radius, for framing the camera. */
  /**
   * Put the whole assembly on screen, whatever its size and whatever shape the
   * viewport is.
   *
   * This used to target the first part and sit 0.7 m away, which happens to
   * suit a bench gearbox and puts the camera *inside* a 1.5 m shelf — the view
   * was a wall of one board with no way to tell what you were looking at. The
   * distance now comes from the real bounding sphere and the narrower of the
   * two field-of-view angles, so a tall assembly on a narrow phone is framed by
   * the width and a wide one on a laptop by the height.
   */
  frameCamera(): void {
    this.invalidate();
    // Frame the *parts*. Measured with its bench and wall the gearbox reads as
    // a 0.72 m object instead of a 0.13 m one, and the camera pulls back to
    // suit: on a phone the assembly came out 11% of the screen wide and 4% of
    // it tall, a speck in the middle of an empty grid. The bench is context,
    // not the subject — and it stays in shot anyway at this distance.
    this.framing = true;
    const { centre, radius } = this.assemblyBounds(true);
    this.camera.setTarget(centre);

    const halfVertical = this.camera.fov / 2;
    const aspect = this.engine.getAspectRatio(this.camera) || 1;
    const halfHorizontal = Math.atan(Math.tan(halfVertical) * aspect);
    const half = Math.max(0.1, Math.min(halfVertical, halfHorizontal));

    const distance = (radius / Math.sin(half)) * 1.15;   // 15% air around it
    this.camera.radius = Math.min(60, Math.max(0.3, distance));
    // Let the operator get close without falling through the far side.
    this.camera.lowerRadiusLimit = Math.max(0.15, radius * 0.35);
    this.camera.upperRadiusLimit = distance * 4;

    // Not `this.framing = false` here. Babylon does not recompute a dirty view
    // matrix — and so does not fire `onViewMatrixChangedObservable` — until the
    // next render frame's `camera.update()`, well after this function has
    // already returned. Closing the guard synchronously left that window
    // unprotected, so the very next frame's own deferred notification read
    // `framing === false` and set `cameraTouched = true` on every single call,
    // including the first one at scene setup, before the operator had done
    // anything. Real furniture pays for this exactly as it paid for the
    // KALLAX mis-lock: a log said "the shelf reads three rows" here it would
    // have said "the camera never re-frames after the first resize" — except
    // this one had no log to say it, only a screenshot of a shelf overflowing
    // its own canvas after the sheet was collapsed. Reset once the frame that
    // would carry the deferred notification has actually happened.
    this.scene.onAfterRenderObservable.addOnce(() => { this.framing = false; });
  }

  /**
   * Centre and bounding radius of the built assembly, in world units.
   *
   * Measured from the meshes rather than from part origins: a datum can sit
   * anywhere on a part, so origins alone under-report a 1.5 m shelf by half its
   * height. Falls back to the origins if nothing is built yet.
   */
  private assemblyBounds(partsOnly = false): { centre: Vector3; radius: number } {
    // The bench, the wall and the keep-out volumes hang off the same root and
    // are what you want *framed*; they are not what you are placing. A gearbox
    // measured together with its bench is twice the radius, and everything
    // derived from that — the standoff, the placement range — comes out too far.
    const meshes = this.assemblyRoot.getChildMeshes(
      false,
      (n) => n.getClassName().includes('Mesh') && (!partsOnly || n.name.startsWith('mesh-')),
    );
    if (meshes.length > 0) {
      // Force the world matrices first. `minimumWorld`/`maximumWorld` are
      // cached from the last time a mesh was transformed, and a mesh that is
      // disabled — which every part is while the assembly is unanchored in AR —
      // is not transformed at all. Reading them then unions the assembly's *old*
      // position with its new one, so the measured radius grows by roughly the
      // distance it moved. Since the standoff is derived from that radius, each
      // reposition pushed the assembly further away and made it smaller: 0.5 m
      // and 4% of the screen, then 1.0, 1.8, 3.0, 4.7 m and nothing at all.
      this.assemblyRoot.computeWorldMatrix(true);
      for (const mesh of meshes) mesh.computeWorldMatrix(true);
      let min = meshes[0].getBoundingInfo().boundingBox.minimumWorld.clone();
      let max = meshes[0].getBoundingInfo().boundingBox.maximumWorld.clone();
      for (const mesh of meshes) {
        const box = mesh.getBoundingInfo().boundingBox;
        min = Vector3.Minimize(min, box.minimumWorld);
        max = Vector3.Maximize(max, box.maximumWorld);
      }
      const centre = min.add(max).scale(0.5);
      const radius = Math.max(0.05, max.subtract(min).length() / 2);
      return { centre, radius };
    }
    const c = this.centroid;
    return { centre: new Vector3(c.x, c.y, c.z), radius: this.assemblyRadius() };
  }

  addGroundGrid(): void {
    this.invalidate();
    const grid = CreateGround('grid', { width: 2, height: 2, subdivisions: 20 }, this.scene);
    const mat = makeOverlayMaterial(this.scene, '#1e293b', 0.25, 'gridmat');
    mat.wireframe = true;
    grid.material = mat;
    grid.position.y = -0.001;
  }

  /**
   * Start the render loop again after it has stopped.
   *
   * `runRenderLoop` is a `requestAnimationFrame` chain, and a chain has exactly
   * one way to end: a frame that does not schedule the next one. A browser that
   * throttles rAF while the page is backgrounded, a context loss, an engine
   * that decided it was done — any of them leave a canvas that is permanently
   * transparent and an app with no way to say so. Restarting is cheap and
   * idempotent: Babylon replaces the loop rather than stacking a second one.
   */
  restartRenderLoop(): void {
    this.invalidate();
    // No watchdog is armed here. It is armed once, in the constructor. Arming
    // one per restart meant every stall doubled the number of timers, each of
    // which restarts and arms another: a device reported 13436 restarts, and
    // thousands of two-second timers on the main thread are themselves enough
    // to starve the animation frames this was supposed to be rescuing.
    this.renderError = undefined;
    this.startRenderLoop();
    // Sizes go stale while nothing is drawing; a restart is also a re-measure.
    this.onResize();
  }

  /**
   * Drive the scene from whichever clock is actually ticking.
   *
   * `requestAnimationFrame` is the right clock: it matches the display and it
   * stops when the page is off screen. But when it stops and does not come back
   * — and on a phone it does — nothing inside it can tell, and the scene never
   * renders again. Re-arming an animation-frame loop that is not being called
   * achieves nothing, however many times you do it. So the loop can also be
   * driven by a plain timer: a worse clock in every respect but the one that
   * matters here, which is that it is still running. It is what noticed.
   */
  private startRenderLoop(): void {
    this.engine.stopRenderLoop();
    window.clearInterval(this.frameTimer);
    this.frameTimer = 0;
    // A session drives frames through Babylon's XR frame requester, which
    // `runRenderLoop` honours and a `setInterval` bypasses entirely.
    if (this.inXrSession || this.xrEntering) this.frameClock = 'raf';
    if (this.frameClock === 'raf') {
      this.engine.runRenderLoop(this.renderFrame);
      return;
    }
    // The engine's own loop wraps each frame in begin/end; driving it by hand
    // means doing the same.
    this.frameTimer = window.setInterval(() => {
      try {
        this.engine.beginFrame();
        this.renderFrame();
        this.engine.endFrame();
      } catch (err) {
        this.renderError ??= String((err as Error)?.message ?? err).slice(0, 200);
      }
    }, TIMER_FRAME_MS);
  }

  /**
   * What fraction of the canvas the overlay actually painted, 0..1.
   *
   * The end of a long guessing game. Every other number here is about what
   * *should* be on screen: where the anchor is, how many meshes are active,
   * what the projection says. None of them prove a pixel reached the display,
   * and on a device I cannot hold, "I see nothing" and "it is drawn but not
   * composited" look identical.
   *
   * This reads the drawing buffer back. In AR the clear is transparent, so any
   * non-zero alpha is overlay. Roughly 10% is a well-placed assembly; 0% with
   * meshes active and a sane projection means the canvas is rendering into a
   * layer the browser is not showing — a different fault, in a different place,
   * that no amount of moving the anchor will fix.
   *
   * Costs a full pixel read, so it is called on demand from the settings sheet,
   * never per frame.
   */
  paintedFraction(): number | undefined {
    // In an immersive session this measurement has nothing to measure. Babylon
    // draws into the session's framebuffer and the compositor puts it on the
    // display; the page canvas this reads back is not what the operator is
    // looking at, and it reads empty however well the session is running.
    // Reporting that zero produced a red "nothing reaches the screen" box on a
    // working session — the instrument inventing the fault again.
    if (this.inXrSession) return undefined;
    this.paintSampleWanted = true;      // taken at the end of the next frame
    return this.lastPainted;
  }

  /** The readback itself, valid only immediately after `scene.render()`. */
  private samplePainted(): number | undefined {
    const gl = (this.engine as unknown as { _gl?: WebGLRenderingContext })._gl;
    if (!gl) return undefined;                       // WebGPU: no readback here
    const w = this.engine.getRenderWidth();
    const h = this.engine.getRenderHeight();
    if (w < 1 || h < 1) return undefined;
    // Sample rather than read every pixel: a 3 Mpx buffer on a phone is 12 MB
    // and a visible hitch. A 128-wide grid is plenty to tell 0% from 10%.
    const step = Math.max(1, Math.floor(w / 128));
    try {
      const px = new Uint8Array(w * h * 4);
      while (gl.getError() !== gl.NO_ERROR) { /* drain, so the next read is ours */ }
      gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
      // A refused read returns a buffer of zeros, which is indistinguishable
      // from a genuinely empty canvas — and "nothing is drawn" is exactly the
      // conclusion someone would act on. Report nothing rather than a zero we
      // cannot stand behind.
      if (gl.getError() !== gl.NO_ERROR) return undefined;
      let lit = 0;
      let seen = 0;
      for (let y = 0; y < h; y += step) {
        for (let x = 0; x < w; x += step) {
          seen++;
          if (px[(y * w + x) * 4 + 3] > 8) lit++;
        }
      }
      return seen ? lit / seen : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Project a part's centre to normalised screen coordinates (0..1), so a small
   * on-part label can be pinned to it. `onScreen` is false when the part is
   * behind the camera or off-frame.
   */
  projectPart(partId: string): { x: number; y: number; onScreen: boolean } | undefined {
    const visual = this.parts.get(partId);
    if (!visual) return undefined;
    // Anchor to the part's visible centre. The root is its datum origin, which
    // for a long part (a shaft, a rail) sits at one end — a label pinned there
    // floats off the object.
    const world = this.visualCentre(visual);
    return this.projectWorld(world);
  }

  /** A world point in view fractions, using whichever camera is active. */
  private projectWorld(world: Vector3): { x: number; y: number; onScreen: boolean } {
    const w = this.engine.getRenderWidth();
    const h = this.engine.getRenderHeight();
    // The *active* camera's viewport: in AR that is the head camera, not the
    // orbit camera. They share a full-screen viewport today, so this has never
    // misplaced a label — but reading the transform from one camera and the
    // viewport from another is a trap left armed for whoever adds a split view.
    const cam = this.scene.activeCamera ?? this.camera;
    const p = Vector3.Project(
      world,
      Matrix.Identity(),
      this.scene.getTransformMatrix(),
      cam.viewport.toGlobal(w, h),
    );
    return { x: p.x / w, y: p.y / h, onScreen: p.z > 0 && p.z < 1 && p.x >= 0 && p.x <= w && p.y >= 0 && p.y <= h };
  }

  /**
   * Where the assembly is relative to what the camera can see.
   *
   * The failure this exists for: you tap the floor two metres ahead, then raise
   * the phone to look forward — and the assembly, correctly anchored 1.45 m
   * below you, is now 40 degrees under the bottom edge of a 60-degree view.
   * Nothing is broken, nothing is on screen, and the app says "Placed". Without
   * a readout the only available conclusion is "AR does not work".
   *
   * `offScreenDeg` is how far outside the frame it is, so the UI can stay quiet
   * for a near miss and speak up when the operator is looking the wrong way.
   */
  anchorViewState(): {
    onScreen: boolean;
    behind: boolean;
    distanceM: number;
    /** Screen position in 0..1, outside that range when off screen. */
    x: number;
    y: number;
    /** Direction to turn, in the operator's terms. */
    direction: 'up' | 'down' | 'left' | 'right' | 'behind' | 'here';
    offScreenDeg: number;
  } | undefined {
    const cam = this.scene.activeCamera;
    if (!cam) return undefined;
    const { centre } = this.assemblyBounds(true);
    const w = this.engine.getRenderWidth();
    const h = this.engine.getRenderHeight();
    const p = Vector3.Project(
      centre, Matrix.Identity(), this.scene.getTransformMatrix(), cam.viewport.toGlobal(w, h),
    );
    const toObject = centre.subtract(cam.position);
    const distanceM = toObject.length();
    const forward = cam.getDirection(Vector3.Forward());
    const cos = distanceM > 1e-6 ? Vector3.Dot(toObject.normalize(), forward) : 1;
    const angleDeg = (Math.acos(Math.max(-1, Math.min(1, cos))) * 180) / Math.PI;
    const behind = cos < 0;
    const x = p.x / w;
    const y = p.y / h;
    const onScreen = !behind && p.z > 0 && x >= 0 && x <= 1 && y >= 0 && y <= 1;

    // How far past the edge, as an angle, so the number means the same thing on
    // a phone and on a tablet.
    const halfV = this.visibleFovDeg / 2;
    const outY = Math.max(0, Math.abs(y - 0.5) * 2 - 1) * halfV;
    const outX = Math.max(0, Math.abs(x - 0.5) * 2 - 1) * halfV * (w / Math.max(1, h));
    const offScreenDeg = behind ? angleDeg : Math.max(outX, outY);

    let direction: 'up' | 'down' | 'left' | 'right' | 'behind' | 'here';
    if (onScreen) direction = 'here';
    else if (behind) direction = 'behind';
    else if (outY >= outX) direction = y > 0.5 ? 'down' : 'up';
    else direction = x > 0.5 ? 'right' : 'left';

    return { onScreen, behind, distanceM, x, y, direction, offScreenDeg };
  }

  /**
   * Put the assembly where the operator is looking, without a tap.
   *
   * The escape hatch from "it is anchored somewhere I cannot see": one action
   * that moves it into view and keeps it standing level.
   */
  bringInFront(): Pose {
    return this.computeAnchorInFront({ centreInView: true });
  }

  /**
   * A marker locked one metre in front of the camera, drawn as simply as
   * anything can be drawn.
   *
   * Diagnostic of last resort, and the only way to answer "the camera works but
   * I never see anything" from a distance. It is unlit, double-sided, drawn
   * after everything else, and pinned to the camera every frame, so it is
   * impossible for it to be off screen, behind the operator, hidden by another
   * mesh, or lost to a lighting problem. If this is visible and the assembly is
   * not, the fault is where the assembly *is*; if this is invisible too, the
   * fault is in rendering or compositing, and no amount of moving the anchor
   * will help.
   */
  /** Whether the test marker is currently on — the switch has to tell the truth. */
  hasTestMarker(): boolean {
    return this.marker !== undefined;
  }

  setTestMarker(on: boolean): void {
    this.invalidate();
    if (!on) {
      if (this.markerObserver) this.scene.onBeforeRenderObservable.remove(this.markerObserver);
      this.markerObserver = undefined;
      this.marker?.dispose();
      this.marker = undefined;
      return;
    }
    if (this.marker) return;
    const box = CreateBox('ar-test-marker', { size: 0.2 }, this.scene);
    const mat = new StandardMaterial('ar-test-marker-mat', this.scene);
    mat.disableLighting = true;
    mat.emissiveColor = Color3.FromHexString('#22d3ee');
    mat.backFaceCulling = false;
    box.material = mat;
    box.isPickable = false;
    box.renderingGroupId = 3;              // after everything, never occluded
    this.marker = box;
    this.markerObserver = this.scene.onBeforeRenderObservable.add(() => {
      const cam = this.scene.activeCamera;
      if (!cam || !this.marker) return;
      // High in the view, not dead centre: the settings sheet the switch lives
      // in covers the bottom half, and a marker behind it answers nothing.
      this.marker.position = cam.position
        .add(cam.getDirection(Vector3.Forward()).scale(1))
        .add(cam.getDirection(Vector3.Up()).scale(0.25));
      this.marker.rotation.y += 0.02;      // spinning: alive, not a frozen frame
    });
  }

  /**
   * What the renderer actually did last frame.
   *
   * "Nothing is visible" has two very different causes and they need different
   * fixes: geometry that is not being drawn, and geometry that is drawn but not
   * composited over the camera. These are the numbers that tell them apart.
   */
  renderStats(): {
    backend: RenderBackendKind;
    meshes: number;
    activeMeshes: number;
    partMeshes: number;
    fovDeg: number;
    /** Measured from the session's own projection, or assumed. */
    fovSource: 'xr-camera' | 'operator' | 'assumed';
    /** The camera model pixels are turned into rays with, and where it came from. */
    frameFovDeg: number;
    frameFovSource: IntrinsicsSource;
    /**
     * Where the picture the vision path looks at comes from.
     *
     * Three answers, because they need three different fixes. `video` is the
     * passthrough path. `xr-raw` is a session handing over its own camera —
     * what Android grants. `xr-blind` is a session that will not: the vision
     * path has no image at all there, which is exactly the iPad clip's case
     * and was, until now, silently every session's case.
     */
    frameSource: 'video' | 'xr-raw' | 'xr-blind';
    /** What the last camera readback cost, ms — off the GPU, and scaling. */
    frameReadbackMs?: number;
    frameScaleMs?: number;
    /** Full size of the camera image before it was scaled down. */
    frameSourceSize?: [number, number];
    /** The last frame read was all one colour — a read that found no picture. */
    frameUniform?: boolean;
    cssSize: [number, number];
    bufferSize: [number, number];
    scaling: number;
    cameraY: number;
    /** Loop ticks since start: not advancing means the loop is dead. */
    frames: number;
    /** Of those, ticks that drew nothing because nothing had changed. */
    idleFrames: number;
    fps: number;
    /** Times the watchdog had to restart a stalled loop. */
    stalls: number;
    /** Which clock is producing frames. */
    clock: 'raf' | 'timer';
    contextLost: boolean;
    renderError: string | undefined;
    camera: string;
    /** Whether an immersive session, rather than the page, owns the display. */
    xr: boolean;
  } {
    const rect = this.canvas.getBoundingClientRect();
    // The window is rolled by the loop, so a loop that has stopped would leave
    // the last healthy rate standing — and the watchdog that reads this would
    // be told everything is fine while the overlay sat frozen. So: no frame in
    // the last two windows is no frames at all, which is zero, measured rather
    // than assumed. Reading never mutates — the report asks twice, microseconds
    // apart, and used to get `fps: 0` on a device rendering at 55 for exactly
    // that reason.
    const idleMs = performance.now() - this.lastFrameAtMs;
    const fps = !this.lastFrameAtMs || idleMs > FPS_WINDOW_MS * 2 ? 0 : this.fpsValue;
    const babylonLost = (this.engine as unknown as { _contextWasLost?: boolean })._contextWasLost;
    return {
      frames: this.frames,
      idleFrames: this.idleFrames,
      fps,
      stalls: this.stalls,
      clock: this.frameClock,
      contextLost: this.contextLost || babylonLost === true,
      renderError: this.renderError,
      camera: this.scene.activeCamera?.name ?? 'none',
      backend: this.renderBackend,
      meshes: this.scene.meshes.length,
      activeMeshes: this.scene.getActiveMeshes().length,
      partMeshes: this.assemblyRoot.getChildMeshes(false, (n) => n.name.startsWith('mesh-')).length,
      fovDeg: Number(this.fieldOfView().deg.toFixed(2)),
      fovSource: this.fieldOfView().source,
      // The model used to turn pixels into rays, which is a different question
      // from what is on screen: this one is not corrected for the display crop,
      // and it can be a measurement where the screen figure is a guess.
      frameFovDeg: Number(this.frameIntrinsics({ width: 1000, height: 1000 }).fovDeg.toFixed(2)),
      frameFovSource: this.frameIntrinsics({ width: 1000, height: 1000 }).source,
      frameSource: this.xrCameraTexture ? 'xr-raw' : (this.inXrSession ? 'xr-blind' : 'video'),
      ...(this.lastCameraFrame ? {
        frameReadbackMs: Number(this.lastCameraFrame.readbackMs.toFixed(1)),
        frameScaleMs: Number(this.lastCameraFrame.scaleMs.toFixed(1)),
        frameSourceSize: this.lastCameraFrame.sourceSize,
        frameUniform: this.lastCameraFrame.uniform,
      } : {}),
      cssSize: [Math.round(rect.width), Math.round(rect.height)],
      // Measured *inside* a frame. Outside one, Babylon's framebuffer object is
      // null and these report the canvas instead — so a session used to report
      // its CSS size as if that were what it rendered.
      bufferSize: this.lastFrameBuffer,
      scaling: this.engine.getHardwareScalingLevel(),
      cameraY: (this.scene.activeCamera ?? this.camera).position.y,
      xr: this.inXrSession,
    };
  }

  /** World-space centre of a part's visible geometry. */
  /**
   * Where the aim crosses the floor the reference space defines.
   *
   * Used when the platform offers no usable surface — including when it offers
   * one metres underground and is refused. Without it, a room the tracker
   * cannot read leaves the operator with no reticle and nothing to tap; with
   * it they can still put the assembly on the floor, which is where it goes.
   */
  private knownFloorAim(): Pose | undefined {
    const { x, y } = this.screenCentre();
    // Down the lower half of the screen, as the camera path does: held level,
    // the centre of the view is the horizon and meets no floor at all.
    for (const f of [1, 1.3, 1.6, 1.8]) {
      const hit = this.pickGround(x, y * f, 0, this.placementRange());
      if (hit) return hit;
    }
    return undefined;
  }

  /** A world point in the assembly's own frame — where part poses live. */
  private toAssemblyFrame(world: Vector3): Vector3 {
    return Vector3.TransformCoordinates(
      world, Matrix.Invert(this.assemblyRoot.getWorldMatrix()),
    );
  }

  private visualCentre(visual: PartVisual): Vector3 {
    const meshes = visual.loadedMeshes ?? [visual.mesh];
    let min: Vector3 | undefined;
    let max: Vector3 | undefined;
    for (const m of meshes) {
      if (!m.getTotalVertices || m.getTotalVertices() === 0) continue;
      // Force the recompute only for a mesh the renderer skipped. This is
      // called once per labelled part per animation frame, and for a mesh that
      // was just drawn the forced version recomputes a matrix that is already
      // correct — the reason the bounds go stale is that a *disabled* mesh is
      // never visited at all.
      m.computeWorldMatrix(!m.isEnabled());
      const bb = m.getBoundingInfo().boundingBox;
      min = min ? Vector3.Minimize(min, bb.minimumWorld) : bb.minimumWorld.clone();
      max = max ? Vector3.Maximize(max, bb.maximumWorld) : bb.maximumWorld.clone();
    }
    if (!min || !max) return visual.root.getAbsolutePosition();
    return min.add(max).scale(0.5);
  }

  /**
   * Drag a part with a finger, and let it snap when it is let go.
   *
   * Until now nothing in the app could move a part: the snap solver, the
   * tolerance bands and the whole fit-verification story were reachable only
   * from tests. This is the gesture that makes them real — press a part, slide
   * it, release. The drag runs on a plane through the part's centre facing the
   * camera, which is the interpretation a person expects from a 2D gesture on a
   * 3D object, and the pose is only committed on release so the solver sees one
   * decision rather than sixty intermediate ones.
   *
   * Returns a stop function. While AR placement is armed the gesture is off:
   * a tap then means "put the assembly here", and the two must not fight.
   */
  startPartDragging(handlers: {
    onMove: (partId: string, pose: Pose) => void;
    onDrop: (partId: string, pose: Pose) => void;
    canDrag?: (partId: string) => boolean;
  }): () => void {
    let dragging: { partId: string; plane: Plane; grabOffset: Vector3; startPose: Pose } | undefined;

    const pointOnPlane = (plane: Plane): Vector3 | undefined => {
      const ray = this.scene.createPickingRay(
        this.scene.pointerX, this.scene.pointerY, Matrix.Identity(), this.scene.activeCamera,
      );
      const distance = ray.intersectsPlane(plane);
      return distance === null ? undefined : ray.origin.add(ray.direction.scale(distance));
    };

    const observer = this.scene.onPointerObservable.add((info) => {
      if (this.placementActive) return;
      // Not while the view is exploded, for the same reason as during an
      // animation: the pose being drawn is not the pose being written. The
      // drag would start from the exploded position and store it as the base
      // one, so the part jumps by the explosion offset on the first movement
      // and the build quietly records a position nobody chose.
      if (this.state?.explodeFactor) return;

      if (info.type === PointerEventTypes.POINTERDOWN) {
        const partId = this.pickPartAt(this.scene.pointerX, this.scene.pointerY);
        if (!partId || handlers.canDrag?.(partId) === false) return;
        const visual = this.parts.get(partId);
        const cam = this.scene.activeCamera;
        if (!visual || !cam) return;

        const centre = this.visualCentre(visual);
        const normal = cam.position.subtract(centre).normalize();
        const plane = Plane.FromPositionAndNormal(centre, normal);
        const grabbed = pointOnPlane(plane);
        if (!grabbed) return;

        const root = visual.root;
        const q = root.rotationQuaternion ?? Quaternion.Identity();
        dragging = {
          partId,
          plane,
          // In the assembly's frame, not the world's. A part's position is
          // local to `assemblyRoot`, and the picking ray is in world space:
          // subtracting one from the other only worked while the assembly sat
          // at the origin unturned, which is every view except the one that
          // matters. Anchored and yawed to face the operator, a drag to the
          // right moved the part in some other direction entirely.
          grabOffset: root.position.subtract(this.toAssemblyFrame(grabbed)),
          startPose: { position: [root.position.x, root.position.y, root.position.z], rotation: [q.x, q.y, q.z, q.w] },
        };
        // The camera must not orbit while a part is being moved.
        this.camera.detachControl();
      } else if (info.type === PointerEventTypes.POINTERMOVE && dragging) {
        const here = pointOnPlane(dragging.plane);
        if (!here) return;
        const next = this.toAssemblyFrame(here).add(dragging.grabOffset);
        handlers.onMove(dragging.partId, {
          position: [next.x, next.y, next.z],
          rotation: dragging.startPose.rotation,
        });
      } else if (
        (info.type === PointerEventTypes.POINTERUP || info.type === PointerEventTypes.POINTERPICK)
        && dragging
      ) {
        const visual = this.parts.get(dragging.partId);
        const root = visual?.root;
        const pose: Pose = root
          ? { position: [root.position.x, root.position.y, root.position.z], rotation: dragging.startPose.rotation }
          : dragging.startPose;
        handlers.onDrop(dragging.partId, pose);
        dragging = undefined;
        if (!this.arMode) this.camera.attachControl(true);
      }
    });

    return () => {
      this.scene.onPointerObservable.remove(observer);
      dragging = undefined;
    };
  }

  /**
   * What the operator touched, ready to hang a note on.
   *
   * Client coordinates, not canvas ones: in a session the render canvas is
   * hidden so the compositor's picture is not painted over, and a hidden
   * element receives no pointer events at all — the tap arrives on the DOM
   * overlay instead. Converting here keeps that knowledge in one place, and
   * means the same call works in the studio, where the canvas is a panel in a
   * layout rather than the whole screen.
   *
   * The point comes back in the part's own frame, so a note stays where it was
   * put when the assembly is re-placed, exploded or animated.
   */
  pickAnnotationAtClient(clientX: number, clientY: number): {
    partId: string; local: [number, number, number];
  } | undefined {
    const rect = this.canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return undefined;
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    if (x < 0 || y < 0 || x > rect.width || y > rect.height) return undefined;
    const pick = this.scene.pick(x, y, (mesh) => mesh.isEnabled() && mesh.name.startsWith('mesh-'));
    const partId = pick?.pickedMesh?.name.match(/^mesh-(.+)$/)?.[1];
    if (!partId || !pick?.pickedPoint) return undefined;
    const visual = this.parts.get(partId);
    if (!visual) return undefined;
    const local = Vector3.TransformCoordinates(
      pick.pickedPoint, Matrix.Invert(visual.root.getWorldMatrix()),
    );
    return { partId, local: [local.x, local.y, local.z] };
  }

  /**
   * Where the view is looking from, for a captured frame.
   *
   * A picture of the bench is not evidence on its own: paired with the pose it
   * was taken from and the projected positions of the parts, it becomes a
   * labelled sample — which is what part and change detection has to be built
   * against.
   */
  cameraPose(): { position: number[]; rotation: number[]; fovDeg: number } {
    const cam = this.scene.activeCamera ?? this.camera;
    const q = Quaternion.FromRotationMatrix(cam.getWorldMatrix().getRotationMatrix());
    return {
      position: [cam.position.x, cam.position.y, cam.position.z].map((v) => Number(v.toFixed(4))),
      rotation: [q.x, q.y, q.z, q.w].map((v) => Number(v.toFixed(5))),
      // The session's own angle where there is one, not the passthrough crop.
      // `visibleFovDeg` is the assumed 60 degrees narrowed by however much
      // `object-fit: cover` hides — a number about a video element that does
      // not exist in a session. A capture recorded 49° on a device whose
      // session was measuring 72.18, which makes that capture unusable as
      // evidence: nobody can re-project a frame through the wrong lens.
      fovDeg: Number(this.fieldOfView().deg.toFixed(2)),
    };
  }

  /** Where a note sits on screen now, as fractions of the view. */
  projectAnnotation(partId: string, local: [number, number, number]): {
    x: number; y: number; onScreen: boolean;
  } | undefined {
    const visual = this.parts.get(partId);
    if (!visual) return undefined;
    const world = Vector3.TransformCoordinates(
      new Vector3(local[0], local[1], local[2]), visual.root.getWorldMatrix(),
    );
    return this.projectWorld(world);
  }

  pickPartAt(x: number, y: number): string | undefined {
    const pick = this.scene.pick(x, y);
    const name = pick?.pickedMesh?.name ?? '';
    const m = name.match(/^mesh-(.+)$/);
    return m ? m[1] : undefined;
  }

  /**
   * Runtime auto-degrade: if the scene can't hold the target frame rate, Babylon
   * lowers internal resolution (and other cheap settings) until it can — so a
   * heavy assembly on a weak device stays smooth instead of stuttering.
   */
  private startAdaptiveOptimizer(): void {
    if (!this.perf.adaptive) return;
    // Build the degradation ladder explicitly. The stock "moderate" preset lets
    // HardwareScalingOptimization fall to a quarter of the pixels and never
    // restores it — one stutter and the overlay stays blurry for the session.
    // Here resolution is the LAST lever and is floored at CSS resolution.
    const options = new SceneOptimizerOptions(this.perf.targetFps, 2000);
    options.addOptimization(new ShadowsOptimization(0));
    options.addOptimization(new LensFlaresOptimization(0));
    options.addOptimization(new ParticlesOptimization(1));
    options.addOptimization(new RenderTargetsOptimization(1));
    options.addOptimization(
      new HardwareScalingOptimization(2, Math.max(1, this.baseScalingLevel), 0.25),
    );
    this.optimizer = new SceneOptimizer(this.scene, options);
    // A blurry session has a cause, and it belongs in the log: which way the
    // resolution went, how fast the page was running when it did, and where.
    this.optimizer.onNewOptimizationAppliedObservable.add((applied) => {
      if (!(applied instanceof HardwareScalingOptimization)) return;
      logEvent('render', 'resolution lowered', {
        scaling: Number(this.engine.getHardwareScalingLevel().toFixed(3)),
        fps: Math.round(this.engine.getFps()),
        targetFps: this.perf.targetFps,
        xr: this.inXrSession,
      });
    });
    this.optimizer.start();
  }

  /**
   * Back to full resolution, judged afresh — after a WebXR session.
   *
   * A session draws into its own framebuffer, so the canvas resolution this
   * optimizer trades away buys nothing there, while the session's frame rate
   * (24 fps on an Android phone aiming for 60) and the hand-over before it
   * read to it as a page that cannot keep up. A device log showed the result:
   * the same phone, two sessions — one at full resolution, one degraded all the
   * way to CSS pixels for good, depending only on whether its first check fell
   * before or after "Enter AR".
   */
  private restartAdaptiveOptimizer(): void {
    this.optimizer?.stop();
    this.optimizer?.dispose?.();
    this.optimizer = undefined;
    const was = this.engine.getHardwareScalingLevel();
    if (Math.abs(was - this.baseScalingLevel) > 1e-6) {
      logEvent('render', 'resolution restored', {
        from: Number(was.toFixed(3)), to: Number(this.baseScalingLevel.toFixed(3)),
      });
    }
    this.engine.setHardwareScalingLevel(this.baseScalingLevel);
    this.startAdaptiveOptimizer();
  }

  /** Background geometry never moves — freeze its matrices and materials. */
  private freezeStatic(): void {
    for (const { mesh } of this.background) {
      mesh.freezeWorldMatrix();
      mesh.material?.freeze();
      mesh.isPickable = false;
    }
  }

  dispose(): void {
    // The XR helper holds Babylon observers on a scene that is about to go.
    // Built but never entered, or entered and finished — either way it is ours
    // to let go of.
    this.xrPrepared?.dispose();
    this.xrInUse?.dispose();
    this.xrPrepared = undefined;
    this.xrInUse = undefined;
    window.clearInterval(this.watchdog);
    window.clearInterval(this.frameTimer);
    this.optimizer?.stop();
    this.optimizer?.dispose?.();
    window.removeEventListener('resize', this.onResize);
    this.canvas.removeEventListener('webglcontextlost', this.onContextLost);
    this.canvas.removeEventListener('webglcontextrestored', this.onContextRestored);
    this.resizeObserver?.disconnect();
    this.engine.stopRenderLoop();
    this.scene.dispose();
    this.engine.dispose();
  }
}
