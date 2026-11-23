// A mirror portal as exported by the Splat Portal Mirror Tool's "Export
// mirrors.json" button (see /splat-portal-mirror-tool), or by Scanity Studio's
// Editor. Position/rotation are world-space; rotation is a quaternion (x, y, z, w)
// to avoid Euler ambiguity and round-trip straight into Entity.setRotation().
// radius is the full width for "rect", the cap radius for "capsule", or the
// radius for "circle". height is the full height for rect/capsule, null for circle.
type MirrorShape = 'circle' | 'rect' | 'capsule';

type MirrorConfig = {
    shape: MirrorShape;
    position: [number, number, number];
    rotation: [number, number, number, number];
    scale: [number, number, number];
    radius: number;
    height: number | null;
    cullFront: number;
    cullBack: number;
    enabled: boolean;
};

// A window (Scanity Studio): the same placement and hole as a mirror, a view
// behind it instead of a reflection, and a frame.
//   view: a panorama (equirectangular image) beside mirrors.json, by its file name
//   viewRotation: the panorama turned about the vertical, in degrees
//   brightness: the panorama's brightness, 1 as it is
//   frame: none, or a frame round the opening (frame), with a cross (cross) or
//   with a bar across and two up (grid); its colour (0-1 rgb), its bars'
//   width and depth in metres
type FrameStyle = 'none' | 'frame' | 'cross' | 'grid';

type WindowConfig = MirrorConfig & {
    view: string;
    viewRotation: number;
    brightness: number;
    frame: {
        style: FrameStyle;
        color: [number, number, number];
        width: number;
        depth: number;
    };
};

// The optional "quality" section of mirrors.json (see SCANITY.md): the
// reflection's size as a fraction of the canvas, the opacity below which
// splats are left out of reflections, and the finest LOD level reflections use.
type MirrorQuality = {
    resolution: number;
    minOpacity: number;
    lod: number;
};

export type { FrameStyle, MirrorConfig, MirrorQuality, MirrorShape, WindowConfig };
