// The 360° background (skybox.webp) as Scanity Studio set it in the scene's settings.json:
//
//   "background": {
//     "color": [0, 0, 0],
//     "skyboxRotation": 90,
//     "skyboxProjection": { "type": "dome", "size": 20, "height": 1.6 }
//   }
//
// skyboxRotation turns the panorama about the vertical, in degrees. skyboxProjection
// "dome" draws it on a dome over a floor instead of infinitely far: the dome's radius
// is `size` (metres), the floor lies on the scene's base plane (y = 0) and the
// panorama was taken from `height` above it. Up close the scene then stands in the
// panorama's surroundings, at their scale, instead of floating in front of a far
// picture. Both keys are Scanity's own; upstream's schema passes them by.
//
// The engine projects a sky onto its dome only from a cubemap (scene.skybox), while
// the viewer loads skybox.webp as a plain equirect (scene.envAtlas, see index.ts and
// the skyboxPS patch in viewer.ts). So for a dome the loaded panorama is reprojected
// once into a cubemap in the same RGBP encoding, which the sky then draws from.
import { Quat, Texture, Vec3, reprojectTexture, ADDRESS_CLAMP_TO_EDGE, PIXELFORMAT_RGBA8, SKYTYPE_DOME, TEXTUREPROJECTION_EQUIRECT, TEXTURETYPE_RGBP } from 'playcanvas';

import type { ViewerHandle } from '../src/index';

type Background = {
    skyboxRotation?: unknown;
    skyboxProjection?: { type?: unknown; size?: unknown; height?: unknown };
};

const num = (value: unknown, min: number, max: number) =>
    typeof value === 'number' && Number.isFinite(value) ? Math.min(Math.max(value, min), max) : null;

/** An equirect panorama as a cubemap the sky's dome can draw from, in the panorama's own encoding */
const domeCubemap = (source: Texture) => {
    const size = Math.min(2048, Math.max(256, 2 ** Math.round(Math.log2(source.width / 4))));
    const cube = new Texture(source.device, {
        name: 'skyboxDome',
        cubemap: true,
        width: size,
        height: size,
        format: PIXELFORMAT_RGBA8,
        type: TEXTURETYPE_RGBP,
        mipmaps: false,
        addressU: ADDRESS_CLAMP_TO_EDGE,
        addressV: ADDRESS_CLAMP_TO_EDGE
    });
    source.projection = TEXTUREPROJECTION_EQUIRECT;
    reprojectTexture(source, cube, { numSamples: 1 });
    return cube;
};

const initSkyboxProjection = (viewer: ViewerHandle, settings: unknown) => {
    const background = (settings as { background?: Background } | null)?.background;
    if (!background) return;
    const { app } = viewer;
    const rotation = num(background.skyboxRotation, -360, 360);
    if (rotation !== null) {
        app.scene.skyboxRotation = new Quat().setFromEulerAngles(0, rotation, 0);
    }
    const projection = background.skyboxProjection;
    if (projection?.type === 'dome') {
        const size = num(projection.size, 0.5, 10000) ?? 20;
        const height = num(projection.height, 0, size) ?? 1.6;
        // once the panorama has loaded (it may come after the settings)
        const tryDome = () => {
            const source = app.scene.envAtlas;
            if (!source) return;
            app.off('frameend', tryDome);
            app.scene.skybox = domeCubemap(source);
            const sky = app.scene.sky;
            sky.type = SKYTYPE_DOME;
            sky.node.setLocalScale(size, size, size);
            sky.node.setLocalPosition(0, 0, 0);
            // the tripod, in the dome's own units (its radius is 1)
            sky.center = new Vec3(0, height / size, 0);
            app.renderNextFrame = true;
        };
        app.on('frameend', tryDome);
        tryDome();
    }
    app.renderNextFrame = true;
};

export { initSkyboxProjection };
