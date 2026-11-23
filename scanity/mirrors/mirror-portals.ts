// Live-reflecting mirror portals and windows, driven by a static mirrors.json
// (see /splat-portal-mirror-tool's "Export mirrors.json" button, or Scanity
// Studio's Editor, which writes windows too). No placement UI here - this is
// the runtime playback half; portals are placed offline and reproduced here at
// the exact saved transform. Scanity Studio's Editor carries a copy of this
// file (src/portals.ts) for its live preview: keep the two in step.
//
// The mirror code is copied from the Splat Portal Mirror Tool
// (https://portalmirror.atlux.one, MIT): makeRT, createMirror,
// updateMirrorCamera, mirrorInView and the per-frame "prerender" packing of the
// mirror data texture, with the same maths and the same order of operations.
// Each mirror gets a hidden reflection camera + render target, posed every
// frame by reflecting the main camera across the mirror's plane, and a custom
// gsplatModifyVS chunk carves a hole through the splats around every mirror.
//
// What differs from the tool, and why:
//   - Loaded from mirrors.json, and moved into this viewer's world frame (see
//     ORIENTATION_CORRECTION) by loadMirrors; the class itself takes portals
//     in the world frame.
//   - The reflection cameras copy the main camera's lens settings every frame,
//     not once at creation. The tool's camera never changes them; this
//     viewer's does (fov, horizontalFov on landscape screens), and a
//     reflection camera left on stale values renders with a different lens
//     than the texture matrix projects with, which shifts, scales and smears
//     the reflection on the mirror.
//   - Clip planes are the one lens setting NOT copied: see fitReflectionClip.
//   - The reflection pass renders only the part of its picture the mirror
//     shows, not the whole canvas: see fitReflectionView.
//   - Shaders also have WGSL versions for WebGPU (see shaders.ts).
//   - Windows look out on a panorama from the scene's folder rather than the
//     tool's HDRI, and may have a frame; they carve their hole like a mirror
//     and are seen in mirrors, but reflect nothing.
//   - No selection or gizmo.
import {
    BoundingSphere,
    Color,
    Entity,
    Frustum,
    Layer,
    Mat4,
    Mesh,
    MeshInstance,
    Quat,
    RenderTarget,
    ShaderMaterial,
    Texture,
    Vec3,
    Vec4,
    ADDRESS_CLAMP_TO_EDGE,
    ADDRESS_REPEAT,
    ASPECT_MANUAL,
    CULLFACE_NONE,
    FILTER_LINEAR,
    FILTER_NEAREST,
    PIXELFORMAT_RGBA32F,
    PIXELFORMAT_RGBA8,
    PRIMITIVE_TRIANGLES,
    SEMANTIC_NORMAL,
    SEMANTIC_POSITION,
    platform
} from 'playcanvas';
import type { AppBase, BoundingBox, CameraComponent, GraphicsDevice } from 'playcanvas';

import {
    CULL_SOFT,
    FRAME_FRAGMENT_GLSL,
    FRAME_FRAGMENT_WGSL,
    FRAME_VERTEX_GLSL,
    FRAME_VERTEX_WGSL,
    MAX_MIRRORS,
    MIRROR_DATA_ROWS,
    MIRROR_CULL_GLSL,
    MIRROR_CULL_WGSL,
    MIRROR_SURFACE_VERTEX_GLSL,
    MIRROR_SURFACE_FRAGMENT_GLSL,
    MIRROR_SURFACE_VERTEX_WGSL,
    MIRROR_SURFACE_FRAGMENT_WGSL,
    WINDOW_SURFACE_FRAGMENT_GLSL,
    WINDOW_SURFACE_FRAGMENT_WGSL,
    WINDOW_SURFACE_VERTEX_GLSL,
    WINDOW_SURFACE_VERTEX_WGSL
} from './shaders';
import type { MirrorConfig, MirrorQuality, WindowConfig } from './types';

// mirrors.json stores world-space position/rotation from the authoring tool,
// whose scene flips the loaded splat 180° about X (`setEulerAngles(180, 0, 0)`
// in portal-mirror.html) to right it. This viewer instead flips the same raw
// splat 180° about Z (index.ts's `setLocalEulerAngles(0, 0, 180)`) - a
// different orientation of the identical source data. The two flips differ by
// a 180° rotation about Y (Rz180 = Ry180 * Rx180), so every mirror transform
// needs that same Y-180 correction applied on load to line back up with the
// splat geometry. Scale is untouched: a Y-180 flip only negates the X/Z axes,
// it never swaps them, so per-axis scale stays paired with the same local axis.
// The correction is its own inverse: Scanity Studio applies it again to write
// mirrors.json from its world frame (the viewer's).
const ORIENTATION_CORRECTION = new Quat(0, 1, 0, 0);

/** A portal from mirrors.json's frame into the viewer's world frame (or back: the correction is its own inverse). */
const correctOrientation = <T extends MirrorConfig>(config: T): T => {
    const position = new Vec3(config.position[0], config.position[1], config.position[2]);
    ORIENTATION_CORRECTION.transformVector(position, position);
    const rotation = new Quat(config.rotation[0], config.rotation[1], config.rotation[2], config.rotation[3]);
    rotation.mul2(ORIENTATION_CORRECTION, rotation);
    return { ...config, position: [position.x, position.y, position.z], rotation: [rotation.x, rotation.y, rotation.z, rotation.w] };
};

const isPortal = (m: unknown): m is MirrorConfig =>
    !!m &&
    typeof m === 'object' &&
    Array.isArray((m as MirrorConfig).position) &&
    Array.isArray((m as MirrorConfig).rotation) &&
    typeof (m as MirrorConfig).radius === 'number';

// A window's settings, each falling back to a plain one
const readWindow = (w: MirrorConfig & Partial<WindowConfig>, base: string): WindowConfig => {
    const frame = (w.frame && typeof w.frame === 'object' ? w.frame : {}) as Partial<WindowConfig['frame']>;
    const num = (v: unknown, def: number) => (typeof v === 'number' && Number.isFinite(v) ? v : def);
    const color = Array.isArray(frame.color) && frame.color.length === 3 ? (frame.color.map((c) => num(c, 1)) as [number, number, number]) : ([1, 1, 1] as [number, number, number]);
    return {
        ...w,
        scale: Array.isArray(w.scale) ? w.scale : [1, 1, 1],
        enabled: w.enabled !== false,
        view: typeof w.view === 'string' && w.view ? new URL(w.view, base).href : '',
        viewRotation: num(w.viewRotation, 0),
        brightness: num(w.brightness, 1),
        frame: {
            style: frame.style === 'frame' || frame.style === 'cross' || frame.style === 'grid' ? frame.style : 'none',
            color,
            width: Math.max(0.005, num(frame.width, 0.05)),
            depth: Math.max(0.005, num(frame.depth, 0.06))
        }
    };
};

// Fetches and lightly validates a mirrors.json. Deliberately not a full
// schema validator (unlike settings.json) - this file is written by our own
// export tools, not authored by hand, so a coarse shape check is enough to
// avoid crashing on a stale/malformed export rather than to guard against
// arbitrary input. The portals come back in the viewer's world frame, a
// window's view as a url beside mirrors.json.
const loadMirrors = async (url: string): Promise<{ mirrors: MirrorConfig[]; windows: WindowConfig[]; quality: MirrorQuality }> => {
    const response = await fetch(url);
    if (!response.ok) {
        throw new Error(`Failed to fetch mirrors.json: ${response.status}`);
    }
    const data = await response.json();
    const desktop = readQuality(data?.quality, DEFAULT_QUALITY);
    const quality = platform.mobile ? readQuality(data?.quality?.mobile, desktop) : desktop;
    const base = new URL(url, location.href).href;
    const mirrors = (Array.isArray(data?.mirrors) ? data.mirrors : []).filter(isPortal).map((m: MirrorConfig) => correctOrientation(m));
    const windows = (Array.isArray(data?.windows) ? data.windows : []).filter(isPortal).map((w: MirrorConfig) => correctOrientation(readWindow(w, base)));
    return { mirrors, windows, quality };
};

// Without a quality section: full-size reflections with every splat in them, at
// the main view's detail.
const DEFAULT_QUALITY: MirrorQuality = { resolution: 1, minOpacity: 0, lod: 0 };

// A quality section (or its "mobile" part), each key falling back to `fallback`
// when missing or not a number.
const readQuality = (section: unknown, fallback: MirrorQuality): MirrorQuality => {
    const q = (section && typeof section === 'object' ? section : {}) as Partial<Record<keyof MirrorQuality, unknown>>;
    const read = (value: unknown, def: number, min: number) =>
        typeof value === 'number' && Number.isFinite(value) ? Math.min(Math.max(value, min), 1) : def;
    return {
        resolution: read(q.resolution, fallback.resolution, 0.05),
        minOpacity: read(q.minOpacity, fallback.minOpacity, 0),
        lod:
            typeof q.lod === 'number' && Number.isFinite(q.lod) ? Math.max(0, Math.floor(q.lod)) : fallback.lod
    };
};

// Tool defaults for every mirror (its MIRRORS table / buildPortalsFromData).
const REFLECTIVITY = 0.95;
const TINT = [0.97, 0.98, 1.0];

// Shape codes shared by JS and the cull shader.
const SHAPE: Record<string, number> = { circle: 0, rect: 1, capsule: 2 };

// The tool's reflection clear colour: its background, fully transparent, so
// splat coverage ends up in alpha and the surface shader can composite it
// over the environment.
const BG0 = new Color(0x0a / 255, 0x0b / 255, 0x0e / 255, 0);

// The tool's environment behind reflected splats: its HDRI, off by default,
// which reads as black.
const ENV_COLOR = [0, 0, 0];

const BIAS = new Mat4().set([0.5, 0, 0, 0, 0, 0.5, 0, 0, 0, 0, 0.5, 0, 0.5, 0.5, 0.5, 1]);

// Local-plane half-extents for a shape: r (radius / rect half-width / cap radius)
// and extent (rect half-height / capsule straight half-height; 0 for circle).
// Note: for a rect, cfg.radius is the FULL width and cfg.height the FULL height.
const mirrorDims = (cfg: MirrorConfig) => {
    if (cfg.shape === 'rect') {
        return { r: cfg.radius / 2, extent: (cfg.height ?? cfg.radius) / 2 };
    }
    if (cfg.shape === 'capsule') {
        return { r: cfg.radius, extent: Math.max((cfg.height ?? cfg.radius * 2) / 2 - cfg.radius, 0) };
    }
    return { r: cfg.radius, extent: 0 };
};

// The outline of a round shape (circle, capsule) on the local XY plane, in order.
const roundOutline = (shape: string, r: number, extent: number): [number, number][] => {
    const pts: [number, number][] = [];
    if (shape === 'capsule') {
        const seg = 24;
        for (let i = 0; i <= seg; i++) {
            const a = (i / seg) * Math.PI;
            pts.push([Math.cos(a) * r, extent + Math.sin(a) * r]); // top cap
        }
        for (let i = 0; i <= seg; i++) {
            const a = Math.PI + (i / seg) * Math.PI;
            pts.push([Math.cos(a) * r, -extent + Math.sin(a) * r]); // bottom cap
        }
    } else {
        const seg = 96;
        for (let i = 0; i < seg; i++) {
            const a = (i / seg) * Math.PI * 2;
            pts.push([Math.cos(a) * r, Math.sin(a) * r]);
        }
    }
    return pts;
};

// Build a flat mesh from a 2D outline on the mirror's local XY plane (z=0).
const outlineMesh = (device: GraphicsDevice, cfg: MirrorConfig): Mesh => {
    const { r, extent } = mirrorDims(cfg);
    const mesh = new Mesh(device);

    if (cfg.shape === 'rect') {
        mesh.setPositions([-r, -extent, 0, r, -extent, 0, r, extent, 0, -r, extent, 0]);
        mesh.setIndices([0, 1, 2, 0, 2, 3]);
        mesh.update(PRIMITIVE_TRIANGLES);
        return mesh;
    }

    const pts = roundOutline(cfg.shape, r, extent);
    const positions = [0, 0, 0]; // center vertex for the fan
    for (const [x, y] of pts) {
        positions.push(x, y, 0);
    }
    const indices: number[] = [];
    for (let i = 0; i < pts.length; i++) {
        indices.push(0, 1 + i, 1 + ((i + 1) % pts.length));
    }
    mesh.setPositions(positions);
    mesh.setIndices(indices);
    mesh.update(PRIMITIVE_TRIANGLES);
    return mesh;
};

// A window's frame on its local XY plane, `depth` thick about it: bars along the
// inside of the opening (a ring for round shapes), and for "cross" one bar each
// way through the middle, for "grid" one up and two across.
const BOX_CORNERS = [
    [-1, -1, -1],
    [1, -1, -1],
    [1, 1, -1],
    [-1, 1, -1],
    [-1, -1, 1],
    [1, -1, 1],
    [1, 1, 1],
    [-1, 1, 1]
];
const BOX_FACES: [number[], number[]][] = [
    [[0, 1, 2, 3], [0, 0, -1]],
    [[5, 4, 7, 6], [0, 0, 1]],
    [[4, 0, 3, 7], [-1, 0, 0]],
    [[1, 5, 6, 2], [1, 0, 0]],
    [[3, 2, 6, 7], [0, 1, 0]],
    [[4, 5, 1, 0], [0, -1, 0]]
];
const frameMesh = (device: GraphicsDevice, cfg: WindowConfig): Mesh | null => {
    const style = cfg.frame.style;
    if (style === 'none') return null;
    const { r, extent } = mirrorDims(cfg);
    const w = Math.min(cfg.frame.width, r * 0.45, Math.max(extent, r) * 0.45);
    const hz = cfg.frame.depth / 2;
    const P: number[] = [];
    const N: number[] = [];
    const I: number[] = [];
    const box = (cx: number, cy: number, hx: number, hy: number, hd = hz) => {
        for (const [idx, n] of BOX_FACES) {
            const base = P.length / 3;
            for (const k of idx) {
                P.push(cx + BOX_CORNERS[k][0] * hx, cy + BOX_CORNERS[k][1] * hy, BOX_CORNERS[k][2] * hd);
                N.push(n[0], n[1], n[2]);
            }
            I.push(base, base + 1, base + 2, base, base + 2, base + 3);
        }
    };
    const halfH = cfg.shape === 'rect' ? extent : extent + r;
    if (cfg.shape === 'rect') {
        box(0, extent - w / 2, r, w / 2);
        box(0, -extent + w / 2, r, w / 2);
        box(-r + w / 2, 0, w / 2, extent);
        box(r - w / 2, 0, w / 2, extent);
    } else {
        // a ring: the outline and the same shape w smaller, joined front, back, inside and out
        const outer = roundOutline(cfg.shape, r, extent);
        const inner = roundOutline(cfg.shape, Math.max(r - w, r * 0.2), extent);
        const n = outer.length;
        const ring = (a: [number, number][], b: [number, number][], za: number, zb: number, normal: (i: number) => number[]) => {
            for (let i = 0; i < n; i++) {
                const j = (i + 1) % n;
                const base = P.length / 3;
                P.push(a[i][0], a[i][1], za, a[j][0], a[j][1], za, b[j][0], b[j][1], zb, b[i][0], b[i][1], zb);
                for (let k = 0; k < 4; k++) N.push(...normal(i));
                I.push(base, base + 1, base + 2, base, base + 2, base + 3);
            }
        };
        const out = (i: number) => {
            const l = Math.hypot(outer[i][0], outer[i][1]) || 1;
            return [outer[i][0] / l, outer[i][1] / l, 0];
        };
        ring(outer, inner, hz, hz, () => [0, 0, 1]);
        ring(outer, inner, -hz, -hz, () => [0, 0, -1]);
        ring(outer, outer, hz, -hz, out);
        ring(inner, inner, hz, -hz, (i) => out(i).map((v) => -v));
    }
    if (style === 'cross') {
        box(0, 0, w * 0.4, halfH - w * 0.5, hz * 0.8);
        box(0, 0, r - w * 0.5, w * 0.4, hz * 0.8);
    } else if (style === 'grid') {
        box(0, 0, w * 0.4, halfH - w * 0.5, hz * 0.8);
        box(0, halfH / 3, r - w * 0.5, w * 0.4, hz * 0.8);
        box(0, -halfH / 3, r - w * 0.5, w * 0.4, hz * 0.8);
    }
    const mesh = new Mesh(device);
    mesh.setPositions(P);
    mesh.setNormals(N);
    mesh.setIndices(I);
    mesh.update(PRIMITIVE_TRIANGLES);
    return mesh;
};

const mirrorMaterial = (): ShaderMaterial => {
    const mat = new ShaderMaterial({
        uniqueName: `mirrorProjective_${Math.random().toString(36).slice(2)}`,
        attributes: { aPosition: SEMANTIC_POSITION },
        vertexGLSL: MIRROR_SURFACE_VERTEX_GLSL,
        fragmentGLSL: MIRROR_SURFACE_FRAGMENT_GLSL,
        vertexWGSL: MIRROR_SURFACE_VERTEX_WGSL,
        fragmentWGSL: MIRROR_SURFACE_FRAGMENT_WGSL
    });
    mat.cull = CULLFACE_NONE;
    mat.setParameter('reflectivity', REFLECTIVITY);
    mat.setParameter('tint', TINT);
    mat.setParameter('reflectOn', 0);
    mat.setParameter('uEnvColor', ENV_COLOR);
    return mat;
};

const windowMaterial = (cfg: WindowConfig): ShaderMaterial => {
    const mat = new ShaderMaterial({
        uniqueName: 'windowView',
        attributes: { aPosition: SEMANTIC_POSITION },
        vertexGLSL: WINDOW_SURFACE_VERTEX_GLSL,
        fragmentGLSL: WINDOW_SURFACE_FRAGMENT_GLSL,
        vertexWGSL: WINDOW_SURFACE_VERTEX_WGSL,
        fragmentWGSL: WINDOW_SURFACE_FRAGMENT_WGSL
    });
    mat.cull = CULLFACE_NONE;
    mat.setParameter('uRot', (cfg.viewRotation * Math.PI) / 180);
    mat.setParameter('uBright', cfg.brightness);
    return mat;
};

const frameMaterial = (cfg: WindowConfig): ShaderMaterial => {
    const mat = new ShaderMaterial({
        uniqueName: 'windowFrame',
        attributes: { aPosition: SEMANTIC_POSITION, aNormal: SEMANTIC_NORMAL },
        vertexGLSL: FRAME_VERTEX_GLSL,
        fragmentGLSL: FRAME_FRAGMENT_GLSL,
        vertexWGSL: FRAME_VERTEX_WGSL,
        fragmentWGSL: FRAME_FRAGMENT_WGSL
    });
    mat.cull = CULLFACE_NONE;
    mat.setParameter('uColor', cfg.frame.color);
    return mat;
};

// Reflection render target at the canvas size times the quality's resolution
// (the tool's REFLECTION_SCALE). fitReflectionView works in this target's
// pixels, so a smaller target renders the reflection with fewer pixels.
// No flipY - see MIRROR_SURFACE_FRAGMENT_WGSL for how WebGPU is handled.
const makeRT = (device: GraphicsDevice, scale: number): RenderTarget => {
    const colorBuffer = new Texture(device, {
        width: Math.max(1, Math.floor(device.width * scale)),
        height: Math.max(1, Math.floor(device.height * scale)),
        format: PIXELFORMAT_RGBA8,
        mipmaps: false,
        minFilter: FILTER_LINEAR,
        magFilter: FILTER_LINEAR,
        addressU: ADDRESS_CLAMP_TO_EDGE,
        addressV: ADDRESS_CLAMP_TO_EDGE
    });
    return new RenderTarget({ colorBuffer, depth: true, samples: 1 });
};

// r = v - 2(v.n)n
const reflectVec = (out: Vec3, v: Vec3, n: Vec3) => {
    const d = 2 * v.dot(n);
    out.set(v.x - d * n.x, v.y - d * n.y, v.z - d * n.z);
    return out;
};

const poseEntity = (ent: Entity, config: MirrorConfig) => {
    ent.setPosition(config.position[0], config.position[1], config.position[2]);
    ent.setRotation(new Quat(config.rotation[0], config.rotation[1], config.rotation[2], config.rotation[3]));
    ent.setLocalScale(config.scale[0], config.scale[1], config.scale[2]);
};

type Mirror = {
    config: MirrorConfig;
    ent: Entity;
    mi: MeshInstance;
    mat: ShaderMaterial;
    rt: RenderTarget;
    reflCam: Entity;
    texMatrix: Mat4;
    // the projection the reflection camera renders with, and the corner of its
    // render target it renders into (see fitReflectionView)
    renderProj: Mat4;
    viewRect: Vec4;
    facing: boolean;
    cullFront: number;
    cullBack: number;
};

type Window = {
    config: WindowConfig;
    ent: Entity;
    mat: ShaderMaterial;
};

// Scratch objects, shared across frames like the tool's module-level ones.
const _rPos = new Vec3();
const _cPos = new Vec3();
const _n = new Vec3();
const _view = new Vec3();
const _look = new Vec3();
const _tgt = new Vec3();
const _up = new Vec3();
const _r = new Vec3();
const _fit = new Vec3();
const _proj = new Mat4();
const _viewMat = new Mat4();
const _inv = new Mat4();
const _frCamInv = new Mat4();
const _frVP = new Mat4();
const _frustum = new Frustum();
const _frSphere = new BoundingSphere();
const _clipMat = new Mat4();
const _crop = new Mat4();
const _corner = new Vec4();
const _quad = [new Vec4(), new Vec4(), new Vec4(), new Vec4()];
const QUAD_SIGNS = [
    [-1, -1],
    [1, -1],
    [1, 1],
    [-1, 1]
];

// Pixels added around the mirror's footprint in the reflection pass, so
// bilinear sampling at the mirror's edge never reads outside what was rendered.
const VIEW_MARGIN = 2;

// Mirror corners are clipped to w >= this before the perspective divide.
const NEAR_W = 1e-4;

class MirrorPortals {
    private app: AppBase;

    private camEnt: Entity;

    // The scene's bounds, which the reflection cameras fit their clip planes to.
    private sceneBound: () => BoundingBox;

    private quality: MirrorQuality;

    private mirrorLayer: Layer;

    // windows and their frames: drawn by the main camera and by every reflection camera
    private windowLayer: Layer;

    // The layer the reflection cameras render, and the coarse copy of the splats
    // on it when there is one (see createReflectionSplat)
    private reflectionLayerId: number;

    private reflectionLayer: Layer | null = null;

    private reflectionSplat: Entity | null = null;

    private mirrors: Mirror[] = [];

    private windows: Window[] = [];

    // the windows' views, by url: loaded once, shared
    private views = new Map<string, { texture: Texture | null; waiting: ShaderMaterial[] }>();

    private grey: Texture;

    // Mirror data texture: packs every mirror's world->local inverse matrix,
    // world plane, shape and cull params into an RGBA32F texture the gsplat
    // modify chunk samples. Uniform arrays do not reach the unified gsplat
    // draw, but textures do, so this is how N mirrors are fed at once.
    private mirrorDataTex: Texture;

    private mdataArr: Float32Array;

    private cullInstallTries = 0;

    private cullReady = false;

    private destroyed = false;

    private resizeHandler = () => this.rebuildReflectionRTs();

    constructor(
        app: AppBase,
        camera: Entity,
        gsplat: Entity,
        configs: MirrorConfig[],
        sceneBound: BoundingBox | (() => BoundingBox),
        quality: MirrorQuality,
        windows: WindowConfig[] = []
    ) {
        this.app = app;
        this.camEnt = camera;
        this.sceneBound = typeof sceneBound === 'function' ? sceneBound : () => sceneBound;
        this.quality = quality;

        const { graphicsDevice } = app;

        this.mirrorDataTex = new Texture(graphicsDevice, {
            name: 'mirrorData',
            width: MAX_MIRRORS,
            height: MIRROR_DATA_ROWS,
            format: PIXELFORMAT_RGBA32F,
            mipmaps: false,
            minFilter: FILTER_NEAREST,
            magFilter: FILTER_NEAREST,
            addressU: ADDRESS_CLAMP_TO_EDGE,
            addressV: ADDRESS_CLAMP_TO_EDGE
        });
        this.mdataArr = new Float32Array(MAX_MIRRORS * MIRROR_DATA_ROWS * 4);
        // write into mdataArr, then upload()
        (this.mirrorDataTex as unknown as { _levels: Float32Array[] })._levels[0] = this.mdataArr;

        this.grey = new Texture(graphicsDevice, { name: 'windowViewPending', width: 1, height: 1, format: PIXELFORMAT_RGBA8, mipmaps: false });
        const px = this.grey.lock() as Uint8Array;
        px.set([150, 155, 162, 255]);
        this.grey.unlock();

        // Dedicated layers for the mirror and window surfaces so the reflection
        // cameras can exclude the mirrors (a mirror must never sample its own
        // render target - feedback) yet still see the windows. Registered BEFORE
        // World so their opaque meshes write depth first; the (transparent)
        // splats then depth-test against them and get occluded when a mirror or
        // a window sits in front of them.
        this.mirrorLayer = new Layer({ name: 'Mirrors' });
        this.windowLayer = new Layer({ name: 'Windows' });
        const worldLayer = app.scene.layers.getLayerByName('World');
        const worldIndex = worldLayer ? app.scene.layers.layerList.indexOf(worldLayer) : -1;
        if (worldIndex >= 0) {
            app.scene.layers.insert(this.mirrorLayer, worldIndex);
            app.scene.layers.insert(this.windowLayer, worldIndex);
        } else {
            app.scene.layers.push(this.windowLayer);
            app.scene.layers.push(this.mirrorLayer);
        }
        camera.camera.layers = [...camera.camera.layers, this.windowLayer.id, this.mirrorLayer.id];

        this.reflectionLayerId = this.createReflectionSplat(gsplat) ?? worldLayer?.id ?? -1;

        this.set(configs, windows);

        this.installCullChunk();
        window.addEventListener('resize', this.resizeHandler);
    }

    /** All the portals anew (in the world frame): at most MAX_MIRRORS in all, mirrors first. */
    set(configs: MirrorConfig[], windows: WindowConfig[] = []) {
        this.clearPortals();
        for (const config of configs.slice(0, MAX_MIRRORS)) {
            this.mirrors.push(this.createMirror(config));
        }
        for (const config of windows.slice(0, Math.max(0, MAX_MIRRORS - this.mirrors.length))) {
            this.windows.push(this.createWindow(config));
        }
        this.app.renderNextFrame = true;
    }

    /** The reflections' quality: their render targets are made again at the new size. */
    setQuality(quality: MirrorQuality) {
        const resized = quality.resolution !== this.quality.resolution;
        this.quality = quality;
        if (resized) this.rebuildReflectionRTs();
        this.app.renderNextFrame = true;
    }

    // The engine fills every camera's splat budget, so a reflection camera drew as
    // many splats as the main view, however small the mirror on screen - and
    // sorted every one of them. A camera's budget and LOD range cannot be set
    // apart from the main camera's, but a splat entity's LOD range can. So when
    // the quality asks for coarser reflections, the reflection cameras draw a
    // second entity on the same asset, at the same transform, limited to the
    // coarser levels and on a layer only they render. It streams from the same
    // octree, so nothing downloads twice; the main camera never sees it, and the
    // cull chunk (on the shared unified material) clips it like the scene.
    // Returns that layer, or null to keep reflecting the scene itself (no coarser
    // levels asked for, or none in a single-file scene).
    private createReflectionSplat(gsplat: Entity): number | null {
        const levels = (gsplat.gsplat?.resource as { octree?: { lodLevels?: number } } | null)?.octree?.lodLevels ?? 0;
        if (this.quality.lod < 1 || levels < 2 || !gsplat.gsplat || !gsplat.parent) {
            return null;
        }
        const { app } = this;
        this.reflectionLayer = new Layer({ name: 'MirrorReflections' });
        app.scene.layers.push(this.reflectionLayer);

        const copy = new Entity('gsplat-reflection', app);
        copy.setLocalPosition(gsplat.getLocalPosition());
        copy.setLocalRotation(gsplat.getLocalRotation());
        copy.setLocalScale(gsplat.getLocalScale());
        copy.addComponent('gsplat', {
            unified: true,
            asset: gsplat.gsplat.asset,
            layers: [this.reflectionLayer.id]
        });
        copy.gsplat.lodRangeMin = Math.min(this.quality.lod, levels - 1);
        gsplat.parent.addChild(copy);
        this.reflectionSplat = copy;
        return this.reflectionLayer.id;
    }

    private createMirror(config: MirrorConfig): Mirror {
        const { app } = this;
        const camera = this.camEnt.camera;
        const mat = mirrorMaterial();
        const mi = new MeshInstance(outlineMesh(app.graphicsDevice, config), mat);
        const ent = new Entity(`mirror_${config.shape}`);
        ent.addComponent('render', { meshInstances: [mi], layers: [this.mirrorLayer.id] });
        poseEntity(ent, config);
        app.root.addChild(ent);

        // Per-portal reflection camera + render target.
        const rt = makeRT(app.graphicsDevice, this.quality.resolution);
        const reflCam = new Entity('reflCam');
        reflCam.addComponent('camera', {
            fov: camera.fov,
            nearClip: camera.nearClip,
            farClip: camera.farClip,
            clearColor: BG0,
            priority: -1,
            layers: [this.windowLayer.id, ...(this.reflectionLayerId >= 0 ? [this.reflectionLayerId] : [])]
        });
        reflCam.enabled = false;
        reflCam.camera.renderTarget = rt;
        // The aspect stays the full render target's while the viewport shrinks
        // to the mirror: the engine's LOD selection reads it, and fitReflectionView
        // builds the projection itself
        reflCam.camera.aspectRatioMode = ASPECT_MANUAL;
        const renderProj = new Mat4();
        reflCam.camera.calculateProjection = (projMat: Mat4) => {
            projMat.copy(renderProj);
        };
        app.root.addChild(reflCam);

        mat.setParameter('tReflect', rt.colorBuffer);

        return {
            config,
            ent,
            mi,
            mat,
            rt,
            reflCam,
            texMatrix: new Mat4(),
            renderProj,
            viewRect: new Vec4(0, 0, 1, 1),
            facing: true,
            cullFront: config.cullFront,
            cullBack: config.cullBack
        };
    }

    private createWindow(config: WindowConfig): Window {
        const { app } = this;
        const mat = windowMaterial(config);
        mat.setParameter('tView', this.viewTexture(config.view, mat));
        const ent = new Entity(`window_${config.shape}`);
        ent.addComponent('render', { meshInstances: [new MeshInstance(outlineMesh(app.graphicsDevice, config), mat)], layers: [this.windowLayer.id] });
        const frame = frameMesh(app.graphicsDevice, config);
        if (frame) {
            const fe = new Entity('window_frame');
            fe.addComponent('render', { meshInstances: [new MeshInstance(frame, frameMaterial(config))], layers: [this.windowLayer.id] });
            ent.addChild(fe);
        }
        poseEntity(ent, config);
        app.root.addChild(ent);
        return { config, ent, mat };
    }

    // A window's view: its texture once loaded (shared by every window with the same view), grey until then
    private viewTexture(url: string, mat: ShaderMaterial): Texture {
        if (!url) return this.grey;
        let entry = this.views.get(url);
        if (!entry) {
            const made: { texture: Texture | null; waiting: ShaderMaterial[] } = { texture: null, waiting: [] };
            entry = made;
            this.views.set(url, made);
            const img = new Image();
            img.crossOrigin = 'anonymous';
            img.src = url;
            img.decode()
                .then(() => {
                    if (this.destroyed) return;
                    // no mipmaps: the panorama's seam (where atan turns round) would draw a line
                    const texture = new Texture(this.app.graphicsDevice, {
                        name: 'windowView',
                        width: img.naturalWidth,
                        height: img.naturalHeight,
                        format: PIXELFORMAT_RGBA8,
                        mipmaps: false,
                        minFilter: FILTER_LINEAR,
                        magFilter: FILTER_LINEAR,
                        addressU: ADDRESS_REPEAT,
                        addressV: ADDRESS_CLAMP_TO_EDGE
                    });
                    texture.setSource(img);
                    made.texture = texture;
                    for (const m of made.waiting) m.setParameter('tView', texture);
                    made.waiting = [];
                    this.app.renderNextFrame = true;
                })
                .catch((err: unknown) => console.warn('[mirrors] a window view failed to load:', url, err));
        }
        if (entry.texture) return entry.texture;
        entry.waiting.push(mat);
        return this.grey;
    }

    // Installs the splat cull chunk on the shared unified gsplat material. The
    // material doesn't exist until the gsplat asset has loaded, so this retries
    // across frames rather than assuming it's ready.
    private installCullChunk() {
        if (this.destroyed) return;
        const mat = (this.app.scene.gsplat as unknown as { material?: ShaderMaterial })?.material;
        if (!mat) {
            if (++this.cullInstallTries === 180) {
                console.warn(
                    '[mirrors] app.scene.gsplat.material never appeared after 180 frames - cull/clip disabled. Is unified rendering active on the splat?'
                );
            }
            requestAnimationFrame(() => this.installCullChunk());
            return;
        }
        try {
            mat.getShaderChunks('glsl').set('gsplatModifyVS', MIRROR_CULL_GLSL);
            mat.getShaderChunks('wgsl').set('gsplatModifyVS', MIRROR_CULL_WGSL);
            mat.update();
            this.setU('uMirrorData', this.mirrorDataTex);
            this.setU('uMirrorCount', 0);
            this.setU('uCullEnabled', 0);
            this.setU('uReflClipEnabled', 0);
            this.setU('uCullSoft', CULL_SOFT);
            this.setU('uMainCamPos', [0, 0, 0]);
            this.setU('uReflMinOpacity', this.quality.minOpacity);
            this.cullReady = true;
            // a frame to cut the holes with, in case nothing else asks for one
            this.app.renderNextFrame = true;
        } catch (err) {
            console.warn('[mirrors] failed to install splat cull chunk:', err);
        }
    }

    // Device-global scope uniforms. Unified gsplat renders through
    // per-camera/layer material clones, so material.setParameter on
    // app.scene.gsplat.material does not reach the draw; global scope uniforms
    // bind to any shader that declares them.
    private setU(name: string, value: number | number[] | Texture) {
        this.app.graphicsDevice.scope.resolve(name).setValue(value);
    }

    // Rebuild every mirror's reflection RT at the current canvas size.
    private rebuildReflectionRTs() {
        for (const m of this.mirrors) {
            const old = m.rt;
            m.rt = makeRT(this.app.graphicsDevice, this.quality.resolution);
            m.reflCam.camera.renderTarget = m.rt;
            m.mat.setParameter('tReflect', m.rt.colorBuffer);
            old.destroy();
        }
        this.app.renderNextFrame = true;
    }

    // The tool's camera keeps one lens for its whole life; this viewer's
    // changes fov and horizontalFov as you move. Mirror them onto the
    // reflection camera before it renders, so the lens it renders with is the
    // one the texture matrix below projects with.
    private syncReflectionLens(reflCam: CameraComponent) {
        const camera = this.camEnt.camera;
        reflCam.fov = camera.fov;
        reflCam.horizontalFov = camera.horizontalFov;
        reflCam.toneMapping = camera.toneMapping;
        reflCam.gammaCorrection = camera.gammaCorrection;
    }

    // Clip planes are fitted to the scene every frame by viewer.ts's
    // applyCamera, but for the MAIN camera's position. The reflection camera
    // stands on the far side of the mirror, so the room reaches further from it
    // - by twice your distance to the mirror - and the main camera's far plane
    // cut off whatever is behind you (a door frame you stand in), more so the
    // further back you stood. So fit them the same way, from the reflection
    // camera's own pose. Only depth depends on these; the texture matrix's
    // x/y (where the reflection lands on the mirror) do not.
    //
    // The near plane is also kept in front of the mirror: nothing visible in
    // the reflection is closer than the mirror plane (splats behind it are
    // clipped), and the viewer's up-to-1m near would cut into the room right
    // in front of the glass when you stand close.
    private fitReflectionClip(reflCam: Entity, planeDist: number) {
        const { center, halfExtents } = this.sceneBound();
        const boundRadius = halfExtents.length();
        const dist = _fit.sub2(center, reflCam.getPosition()).dot(reflCam.forward);
        const far = Math.max(dist + boundRadius, 1e-2);
        const near = Math.max(Math.min(dist - boundRadius, planeDist * 0.5, 1.0), far / (1024 * 16));
        reflCam.camera.farClip = far;
        reflCam.camera.nearClip = near;
    }

    // Of the reflection camera's full-canvas picture, only the part inside the
    // mirror's outline ever reaches the screen. So find the pixel rectangle the
    // mirror covers in that picture, render only that: a projection cropped to
    // the rectangle, drawn into a viewport of the same pixel size in the render
    // target's corner. Splats outside it now fall outside the reflection camera's
    // view and are dropped before they are drawn. The texture matrix takes the
    // same crop, then scales into that corner, so the reflection lands exactly
    // where it did with the full picture.
    //
    // Expects _proj (the full-canvas projection) and _viewMat (the reflection
    // camera's view) set for this mirror.
    private fitReflectionView(m: Mirror, world: Mat4, aspect: number) {
        const { width, height } = m.rt;
        const camera = this.camEnt.camera;
        const reflCam = m.reflCam.camera;

        // the mirror outline's bounds on its local plane
        const { r, extent } = mirrorDims(m.config);
        const halfH = m.config.shape === 'capsule' ? extent + r : m.config.shape === 'circle' ? r : extent;

        // its corners in clip space, clipped to the near side (you can stand
        // beside a mirror with part of it behind you), then their NDC bounds
        _clipMat.mul2(_proj, _viewMat).mul(world);
        for (let i = 0; i < 4; i++) {
            _corner.set(QUAD_SIGNS[i][0] * r, QUAD_SIGNS[i][1] * halfH, 0, 1);
            _clipMat.transformVec4(_corner, _quad[i]);
        }
        let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
        const include = (x: number, y: number, w: number) => {
            x0 = Math.min(x0, x / w);
            x1 = Math.max(x1, x / w);
            y0 = Math.min(y0, y / w);
            y1 = Math.max(y1, y / w);
        };
        for (let i = 0; i < 4; i++) {
            const a = _quad[i];
            const b = _quad[(i + 1) % 4];
            if (a.w >= NEAR_W) {
                include(a.x, a.y, a.w);
            }
            if (a.w >= NEAR_W !== b.w >= NEAR_W) {
                const t = (NEAR_W - a.w) / (b.w - a.w);
                include(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t, NEAR_W);
            }
        }

        // to whole pixels with a margin, within the target; the full target
        // when nothing of the mirror is in front of the camera (it does not
        // reflect then anyway)
        const toPixels = (lo: number, hi: number, size: number) => {
            if (!(lo <= hi)) return [0, size];
            const p0 = Math.floor((Math.max(lo, -1) * 0.5 + 0.5) * size) - VIEW_MARGIN;
            const p1 = Math.ceil((Math.min(hi, 1) * 0.5 + 0.5) * size) + VIEW_MARGIN;
            const start = Math.min(Math.max(p0, 0), size - 1);
            return [start, Math.min(Math.max(p1, start + 1), size)];
        };
        const [px0, px1] = toPixels(x0, x1, width);
        const [py0, py1] = toPixels(y0, y1, height);

        // crop: maps that rectangle's NDC range onto the whole viewport, in clip
        // space (x' = kx x + tx w), so it composes with any projection
        const ax0 = (px0 / width) * 2 - 1;
        const ax1 = (px1 / width) * 2 - 1;
        const ay0 = (py0 / height) * 2 - 1;
        const ay1 = (py1 / height) * 2 - 1;
        const kx = 2 / (ax1 - ax0);
        const ky = 2 / (ay1 - ay0);
        // prettier-ignore
        _crop.set([
            kx, 0, 0, 0,
            0, ky, 0, 0,
            0, 0, 1, 0,
            -(ax0 + ax1) / (ax1 - ax0), -(ay0 + ay1) / (ay1 - ay0), 0, 1
        ]);

        // what the reflection camera renders with: its own clip planes (see
        // fitReflectionClip), the main camera's lens, cropped
        reflCam.aspectRatio = aspect;
        m.renderProj
            .setPerspective(camera.fov, aspect, reflCam.nearClip, reflCam.farClip, camera.horizontalFov)
            .mul2(_crop, m.renderProj);

        // the viewport: the rectangle's pixel size, in the target's corner. The
        // engine floors rect * size, so nudge it up to land on whole pixels
        m.viewRect.set(0, 0, (px1 - px0 + 0.01) / width, (py1 - py0 + 0.01) / height);
        reflCam.rect = m.viewRect;

        // texMatrix = cornerScale * bias * crop * proj * viewInverse(=camView) * mirrorWorld
        m.texMatrix
            .setScale((px1 - px0) / width, (py1 - py0) / height, 1)
            .mul(BIAS)
            .mul(_crop)
            .mul(_proj)
            .mul(_viewMat)
            .mul(world);
    }

    // Reflected virtual camera + projective texture matrix.
    private updateMirrorCamera(m: Mirror) {
        const { camEnt } = this;
        const camera = camEnt.camera;
        const reflCam = m.reflCam;
        const world = m.ent.getWorldTransform();
        world.getTranslation(_rPos);
        _cPos.copy(camEnt.getPosition());
        _n.set(world.data[8], world.data[9], world.data[10]).normalize(); // local +Z in world

        _view.sub2(_rPos, _cPos);
        const planeDot = _view.dot(_n);
        m.facing = planeDot <= 0; // camera must be in front
        if (!m.facing) {
            return false;
        }

        // reflected camera position: reflect the (mirror->camera) vector across n
        reflectVec(_r, _view, _n); // _view is (mirror - cam)
        _view.copy(_rPos).sub(_r); // reflected eye position

        // reflected look target
        _look.copy(camEnt.forward).add(_cPos); // a point the main cam looks at
        _tgt.sub2(_rPos, _look);
        reflectVec(_r, _tgt, _n);
        _tgt.copy(_rPos).sub(_r);

        // reflected up
        reflectVec(_up, camEnt.up, _n);

        reflCam.setPosition(_view);
        reflCam.lookAt(_tgt, _up);

        this.syncReflectionLens(reflCam.camera);
        this.fitReflectionClip(reflCam, -planeDot); // -planeDot = camera's distance to the mirror plane

        // projection: the main camera's, with the aspect taken from the render
        // target rather than the device, so the pass stays self-consistent
        // even for the frame before a resize rebuild lands.
        const aspect = m.rt.width / m.rt.height;
        _proj.setPerspective(camera.fov, aspect, camera.nearClip, camera.farClip, camera.horizontalFov);

        _viewMat.copy(reflCam.getWorldTransform()).invert();
        this.fitReflectionView(m, world, aspect);
        m.mat.setParameter('textureMatrix', m.texMatrix.data as unknown as number[]);
        m.mat.setParameter('tReflect', m.rt.colorBuffer);
        return true;
    }

    // Main-camera frustum for viewport-visibility culling of mirrors.
    private updateMainFrustum() {
        _frCamInv.copy(this.camEnt.getWorldTransform()).invert();
        _frVP.mul2(this.camEnt.camera.projectionMatrix, _frCamInv);
        _frustum.setFromMat4(_frVP);
    }

    // True if the mirror's world bounds are at least partially inside the viewport.
    private mirrorInView(m: Mirror) {
        const aabb = m.mi.aabb; // world-space, includes transform/scale
        _frSphere.center.copy(aabb.center);
        _frSphere.radius = aabb.halfExtents.length();
        return _frustum.containsSphere(_frSphere) > 0;
    }

    // One portal into column i of the data texture: its inverse, its plane, its
    // shape, whether it is on (1 a mirror, 2 a window, which reflects nothing)
    private pack(i: number, ent: Entity, cfg: MirrorConfig, kind: number) {
        const { mdataArr } = this;
        const on = cfg.enabled !== false;
        const { r, extent } = mirrorDims(cfg);
        const halfT = Math.max((cfg.cullFront + cfg.cullBack) / 2, 1e-4);
        const offset = (cfg.cullFront - cfg.cullBack) / 2;
        const world = ent.getWorldTransform();
        const inv = _inv.copy(world).invert().data;
        world.getTranslation(_rPos);
        _n.set(world.data[8], world.data[9], world.data[10]).normalize();
        for (let c = 0; c < 4; c++) {
            const b = this.texelBase(c, i);
            mdataArr[b] = inv[c * 4];
            mdataArr[b + 1] = inv[c * 4 + 1];
            mdataArr[b + 2] = inv[c * 4 + 2];
            mdataArr[b + 3] = inv[c * 4 + 3];
        }
        const b4 = this.texelBase(4, i);
        mdataArr[b4] = _n.x;
        mdataArr[b4 + 1] = _n.y;
        mdataArr[b4 + 2] = _n.z;
        mdataArr[b4 + 3] = -(_n.x * _rPos.x + _n.y * _rPos.y + _n.z * _rPos.z);
        const b5 = this.texelBase(5, i);
        mdataArr[b5] = SHAPE[cfg.shape] ?? 0;
        mdataArr[b5 + 1] = r;
        mdataArr[b5 + 2] = extent;
        mdataArr[b5 + 3] = on ? kind : 0;
        const b6 = this.texelBase(6, i);
        mdataArr[b6] = halfT;
        mdataArr[b6 + 1] = offset;
        mdataArr[b6 + 2] = 0;
        mdataArr[b6 + 3] = 0;
    }

    // Called once per frame from the viewer's prerender hook - the tool's
    // app.on("prerender") handler, minus its skydome and master toggle. Unlike the
    // tool it asks for no next frame: everything here follows the camera, so the
    // viewer's own on-demand rendering (camera moves, streamed data) is enough,
    // and a still scene with a mirror goes idle instead of drawing both passes
    // every frame.
    update() {
        const { mirrors, windows } = this;
        const camPos = this.camEnt.getPosition();

        // Pose every mirror's reflection camera + refresh its facing flag.
        for (const m of mirrors) {
            this.updateMirrorCamera(m);
        }

        // Main-camera frustum for viewport-visibility culling this frame.
        this.updateMainFrustum();

        // Enable reflection cameras per mirror and pack the data texture. Holes +
        // clip apply to every enabled mirror; windows carve their holes after them.
        const count = Math.min(mirrors.length + windows.length, MAX_MIRRORS);
        for (let i = 0; i < mirrors.length && i < count; i++) {
            const m = mirrors[i];
            const on = m.config.enabled !== false;

            // Only reflect when on, front-facing, and at least partly on-screen.
            // This set must stay stable between frames for a stationary camera:
            // disabling a camera makes the gsplat director drop its per-camera
            // data, and rebuilding it requests another frame.
            const reflects = on && m.facing && this.mirrorInView(m);
            m.ent.enabled = on;
            m.reflCam.enabled = reflects;
            m.mat.setParameter('reflectOn', reflects ? 1 : 0);
            this.pack(i, m.ent, m.config, 1);
        }
        for (let k = 0; k < windows.length && mirrors.length + k < count; k++) {
            const w = windows[k];
            w.ent.enabled = w.config.enabled !== false;
            this.pack(mirrors.length + k, w.ent, w.config, 2);
        }

        if (this.cullReady) {
            const levelsUpdated = (this.mirrorDataTex as unknown as { _levelsUpdated?: boolean[] })._levelsUpdated;
            if (levelsUpdated) {
                levelsUpdated[0] = true;
            }
            this.mirrorDataTex.upload();
            this.setU('uMirrorData', this.mirrorDataTex);
            this.setU('uMirrorCount', count);
            this.setU('uMainCamPos', [camPos.x, camPos.y, camPos.z]);
            this.setU('uCullSoft', CULL_SOFT);
            this.setU('uCullEnabled', count > 0 ? 1 : 0);
            this.setU('uReflClipEnabled', mirrors.length > 0 ? 1 : 0);
            this.setU('uReflMinOpacity', this.quality.minOpacity);
        }
    }

    private texelBase(row: number, col: number) {
        return (row * MAX_MIRRORS + col) * 4;
    }

    private clearPortals() {
        for (const m of this.mirrors) {
            m.reflCam.destroy();
            m.rt.destroy();
            m.ent.destroy();
        }
        for (const w of this.windows) {
            w.ent.destroy();
        }
        this.mirrors = [];
        this.windows = [];
    }

    destroy() {
        this.destroyed = true;
        window.removeEventListener('resize', this.resizeHandler);
        this.clearPortals();
        if (this.cullReady) {
            this.setU('uMirrorCount', 0);
            this.setU('uCullEnabled', 0);
            this.setU('uReflClipEnabled', 0);
        }
        for (const v of this.views.values()) v.texture?.destroy();
        this.views.clear();
        this.grey.destroy();
        this.reflectionSplat?.destroy();
        this.reflectionSplat = null;
        if (this.reflectionLayer) {
            this.app.scene.layers.remove(this.reflectionLayer);
            this.reflectionLayer = null;
        }
        const camera = this.camEnt.camera;
        if (camera) camera.layers = camera.layers.filter((id) => id !== this.mirrorLayer.id && id !== this.windowLayer.id);
        this.app.scene.layers.remove(this.mirrorLayer);
        this.app.scene.layers.remove(this.windowLayer);
        this.app.renderNextFrame = true;
    }
}

export { MirrorPortals, correctOrientation, loadMirrors };
