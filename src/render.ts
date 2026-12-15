import { MemoryFileSystem, WebPCodec, ZipFileSystem } from '@playcanvas/splat-transform';
import {
    BufferTarget,
    EncodedPacket,
    EncodedVideoPacketSource,
    MkvOutputFormat,
    MovOutputFormat,
    Mp4OutputFormat,
    Output,
    StreamTarget,
    WebMOutputFormat
} from 'mediabunny';
import { Color, Mat4, path, Quat, Vec3 } from 'playcanvas';

import type { TrackPose } from './camera-poses';
import { ElementType } from './element';
import type { Events } from './events';
import type { LensSettings } from './lens';
import type { NovelViewPose } from './novel-view';
import { encodePng } from './png-writer';
import { ReferenceRenderer } from './reference-renderer';
import type { CameraPose, ReferenceProjection, ReferenceSampling } from './reference-renderer';
import type { Scene } from './scene';
import { injectSphericalMetadata } from './spherical-metadata';
import type { Splat } from './splat';
import { i18n } from './ui/localization';
import type { VideoSettings } from './video-config';
import { buildVideoEncoderConfig, getVideoCodecType } from './video-config';

const nullClr = new Color(0, 0, 0, 0);

// a novel-view group to render or export
type NovelViewJob = {
    name: string;
    poses: NovelViewPose[];
};

// one camera of a transforms.json export
type NovelViewFrame = {
    w: number;
    h: number;
    fl: number; // focal length in pixels (square pixels)
    transform: number[][]; // camera-to-world, 4x4 rows
    file_path?: string; // rendered image, when there is one
};

const novelViewPoseTransform = new Mat4();
const novelViewPoseRotation = new Quat();
const novelViewPoseForward = new Vec3();
const novelViewModelCamera = new Mat4();

// Lookup maps for video output format and codec configuration
const FORMAT_CONFIG: Record<
    string,
    {
        create: (streaming: boolean) => Mp4OutputFormat | MovOutputFormat | MkvOutputFormat | WebMOutputFormat;
        extension: string;
    }
> = {
    mp4: {
        create: (streaming) => new Mp4OutputFormat({ fastStart: streaming ? false : 'in-memory' }),
        extension: 'mp4'
    },
    webm: { create: () => new WebMOutputFormat(), extension: 'webm' },
    mov: {
        create: (streaming) => new MovOutputFormat({ fastStart: streaming ? false : 'in-memory' }),
        extension: 'mov'
    },
    mkv: { create: () => new MkvOutputFormat(), extension: 'mkv' }
};

// backpressure high-water mark for the encoder queue and pending muxer writes
const MAX_QUEUE_SIZE = 5;

type ImageSettings = {
    width: number;
    height: number;
    transparentBg: boolean;
    format: 'png' | 'jpeg' | 'webp';
    quality?: number; // 0..1, jpeg only
    projection?: 'standard' | 'equirect';
    levelHorizon?: boolean;
    convertCoordinates?: boolean;
    camerasOnly?: boolean; // novel views: export cameras.json without rendering
    modelCoordinates?: boolean; // novel views: express cameras in the model's frame
};

const removeExtension = (filename: string) => {
    return filename.substring(0, filename.length - path.getExtension(filename).length);
};

const isInvalidFilenameChar = (char: string) => {
    return /[<>:"/\\|?*]/.test(char) || char.charCodeAt(0) < 32;
};

const sanitizeFilename = (filename: string) => {
    const sanitized = Array.from(filename, (char) => (isInvalidFilenameChar(char) ? '_' : char))
        .join('')
        .trim();
    return sanitized.length > 0 ? sanitized : 'supersplat';
};

// extract a plain filename from url-style names (e.g. splats imported via ?load=)
const getImportedFilename = (filename: string) => {
    const trimmed = filename.split(/[?#]/)[0];

    if (trimmed.includes('://') || trimmed.startsWith('blob:')) {
        try {
            return path.getBasename(new URL(trimmed).pathname);
        } catch {
            // fall through to the raw filename below
        }
    }

    return path.getBasename(trimmed);
};

const downloadFile = (
    data: ArrayBuffer | Uint8Array<ArrayBuffer>,
    filename: string,
    type = 'application/octet-stream'
) => {
    const blob = new Blob([data], { type });
    const url = window.URL.createObjectURL(blob);
    const el = document.createElement('a');
    el.download = filename;
    el.href = url;
    el.click();
    window.URL.revokeObjectURL(url);
};

type RenderCamera = {
    id: number;
    img_name: string;
    timestamp: number;
    source_frame: number;
    width: number;
    height: number;
    projection: 'perspective' | 'orthographic' | 'equirectangular';
    position: number[];
    rotation: number[][];
    fx: number | null;
    fy: number | null;
    cx: number;
    cy: number;
    fov: number | null;
    ortho_height?: number;
};

// Serialize the camera-to-world transform and pixel-space intrinsics of the
// pose a frame was rendered from. Matrix values are emitted as rows for easy
// consumption; camera axes are x right, y up, looking down -z.
const serializeRenderCamera = (
    pose: CameraPose,
    referenceProjection: ReferenceProjection,
    settings: VideoSettings,
    id: number,
    timestamp: number,
    sourceFrame: number
): RenderCamera => {
    const { width, height } = settings;
    const projection =
        referenceProjection === 'equirect'
            ? 'equirectangular'
            : referenceProjection === 'ortho'
              ? 'orthographic'
              : 'perspective';

    const back = pose.forward.clone().mulScalar(-1).normalize();
    const right = new Vec3().cross(pose.up, back).normalize();
    const up = new Vec3().cross(back, right);

    let fx: number | null = null;
    let fy: number | null = null;
    let fov: number | null = null;
    if (projection === 'perspective') {
        const focal = (0.5 * height) / Math.tan(0.5 * pose.fovY);
        fx = focal;
        fy = focal;
        // the editor's field of view, which spans the larger image axis
        const fovLarger = width > height ? 2 * Math.atan((Math.tan(0.5 * pose.fovY) * width) / height) : pose.fovY;
        fov = (fovLarger * 180) / Math.PI;
    }

    return {
        id,
        img_name: id.toString().padStart(6, '0'),
        timestamp,
        source_frame: sourceFrame,
        width,
        height,
        projection,
        position: [pose.position.x, pose.position.y, pose.position.z],
        rotation: [
            [right.x, up.x, back.x],
            [right.y, up.y, back.y],
            [right.z, up.z, back.z]
        ],
        fx,
        fy,
        cx: width * 0.5,
        cy: height * 0.5,
        fov,
        ...(projection === 'orthographic' ? { ortho_height: pose.orthoHeight } : {})
    };
};

const registerRenderEvents = (scene: Scene, events: Events) => {
    let webpCodec: WebPCodec;

    // default base filename for rendered output: the project document name if
    // set, otherwise the first visible splat's name
    const baseFilename = () => {
        const docName = events.invoke('doc.name');
        const splats = (scene.getElementsByType(ElementType.splat) as Splat[]).filter((splat) => splat.visible);
        const source = docName || (splats[0]?.name ?? 'supersplat');
        return sanitizeFilename(removeExtension(getImportedFilename(source)));
    };

    events.function('render.baseFilename', baseFilename);

    // largest render target dimension the device supports; used by the render
    // dialogs to disable resolutions the gpu cannot produce
    events.function('render.maxTextureSize', () => scene.graphicsDevice.maxTextureSize);

    // a reference renderer framed like the export: the editor's background
    // (alpha 0 when transparent) and its camera's projection
    const createReferenceRenderer = (width: number, height: number, is360: boolean, transparentBg: boolean) => {
        const bg = events.invoke('bgClr') as Color;
        const projection: ReferenceProjection = is360 ? 'equirect' : scene.camera.ortho ? 'ortho' : 'pinhole';
        return new ReferenceRenderer(scene, events, {
            width,
            height,
            projection,
            background: transparentBg ? { r: 0, g: 0, b: 0, a: 0 } : { r: bg.r, g: bg.g, b: bg.b, a: 1 }
        });
    };

    // how a reference render samples the camera's lens: its depth of field
    // (standard projections only) and the sample count; the shutter is passed
    // only when the camera moves across it
    const lensSampling = (quality: ReferenceSampling['quality'], projection: ReferenceProjection, motion: boolean) => {
        const lens = events.invoke('camera.lens') as LensSettings;
        const dof = lens.depthOfField && projection === 'pinhole';
        return {
            quality,
            fStop: dof ? lens.fStop : undefined,
            focusDistance: dof ? (events.invoke('camera.focusDistance') as number) : undefined,
            shutter: motion ? lens.shutterAngle / 360 : 0
        };
    };

    // The camera across the lens's shutter, centred on animation time
    // `center` (in frames). Only a camera on its animation track moves: the
    // shutter's poses are then the track's, evaluated without moving the
    // camera. A camera moved off the track counts as still, and every sample
    // is its current pose.
    const shutterPoses = (renderer: ReferenceRenderer, center: number, shutterFrames: number, level: boolean) => {
        const centerPose = renderer.currentPose(level);
        const trackPose = (frame: number) => events.invoke('camera.trackPose', frame) as TrackPose | null;
        const onTrack = (() => {
            const track = trackPose(center);
            const camera = events.invoke('camera.getPose');
            if (!track || !camera || (events.invoke('camera.poses') as unknown[]).length < 2) return false;
            // within a hair of the track's pose, relative to the viewing distance
            const tolerance = 1e-4 * Math.max(1e-3, track.position.distance(track.target));
            const off = (a: { x: number; y: number; z: number }, b: Vec3) =>
                Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z) > tolerance;
            // the field of view too: changing it keeps the position and target
            return (
                !off(camera.position, track.position) &&
                !off(camera.target, track.target) &&
                Math.abs(camera.fov - track.fov) <= 1e-3
            );
        })();
        const motion = shutterFrames > 0 && onTrack;
        const poseAt = (t: number): CameraPose => {
            if (!motion) return centerPose;
            return renderer.trackPose(trackPose(Math.max(0, center + (t - 0.5) * shutterFrames)), level);
        };
        return { poseAt, motion };
    };

    // The render preview: the current view through the reference renderer at
    // width x height (framed for that aspect as the image export frames it),
    // with the camera's lens: depth of field, and motion blur over one animation
    // frame's shutter when the camera is animated. The renderer and its
    // working buffers are kept between renders (rebuilt when the size or
    // background changes) until render.releasePreview.
    let previewRenderer: { renderer: ReferenceRenderer; key: string } | null = null;

    // onProgress receives the frame so far while it renders, with an estimate
    // of how far it has come (pixels reused: draw them before returning)
    type PreviewFrame = { pixels: Uint8Array; width: number; height: number; progress?: number };
    events.function(
        'render.preview',
        async (width: number, height: number, signal?: AbortSignal, onProgress?: (frame: PreviewFrame) => void) => {
            const projection: ReferenceProjection = scene.camera.ortho ? 'ortho' : 'pinhole';
            const bg = events.invoke('bgClr') as Color;
            const key = `${width}x${height} ${projection} ${bg.r},${bg.g},${bg.b}`;
            if (previewRenderer?.key !== key) {
                previewRenderer?.renderer.destroy();
                previewRenderer = { renderer: createReferenceRenderer(width, height, false, false), key };
            }
            const { renderer } = previewRenderer;
            const lens = events.invoke('camera.lens') as LensSettings;
            await renderer.sync();
            // the paused animation time, fractional after playback, where the camera is posed
            const center = events.invoke('timeline.time') as number;
            const { poseAt, motion } = shutterPoses(
                renderer,
                center,
                lens.motionBlur ? lens.shutterAngle / 360 : 0,
                true
            );
            const frame = await renderer.renderFrame(poseAt, lensSampling(lens.samples, projection, motion), {
                signal,
                onProgress:
                    onProgress &&
                    ((progress) => onProgress({ pixels: progress.pixels, width, height, progress: progress.progress }))
            });
            return { pixels: frame.pixels, width, height } as PreviewFrame;
        }
    );

    events.on('render.releasePreview', () => {
        previewRenderer?.renderer.destroy();
        previewRenderer = null;
    });

    // wait for postrender to fire
    const postRender = () => {
        return new Promise<boolean>((resolve, reject) => {
            const handle = scene.events.on('postrender', () => {
                handle.off();
                try {
                    resolve(true);
                } catch (error) {
                    reject(error);
                }
            });
        });
    };

    // wait for postrender, giving up on abort or after timeout ms (a hidden
    // tab stops rendering, so the frame may never come)
    const postRenderWithin = (signal: AbortSignal | undefined, timeout: number) => {
        return new Promise<void>((resolve, reject) => {
            let timer: ReturnType<typeof setTimeout> = null;
            const done = (error?: Error) => {
                handle.off();
                clearTimeout(timer);
                signal?.removeEventListener('abort', onAbort);
                if (error) reject(error);
                else resolve();
            };
            const onAbort = () => done(new DOMException('The render was cancelled.', 'AbortError'));
            const handle = scene.events.on('postrender', () => done());
            if (Number.isFinite(timeout)) timer = setTimeout(() => done(new Error('render_timeout')), timeout);
            if (signal?.aborted) onAbort();
            else signal?.addEventListener('abort', onAbort);
        });
    };

    // options.signal and options.timeout bound the wait for the frame; without
    // them it waits for the next frame however long that takes
    events.function(
        'render.offscreen',
        async (
            width: number,
            height: number,
            options?: { signal?: AbortSignal; timeout?: number }
        ): Promise<Uint8Array> => {
            try {
                // start rendering to offscreen buffer only
                scene.camera.startOffscreenMode(width, height);
                scene.camera.renderOverlays = false;
                scene.gizmoLayer.enabled = false;
                scene.centersLayer.enabled = false;

                // render the next frame
                scene.forceRender = true;

                // for render to finish
                if (options) await postRenderWithin(options.signal, options.timeout ?? Infinity);
                else await postRender();

                // cpu-side buffer to read pixels into
                const data = new Uint8Array(width * height * 4);

                const { mainTarget, workTarget } = scene.camera;

                scene.dataProcessor.copyRt(mainTarget, workTarget);

                // read the rendered frame. the read must be immediate: nothing
                // submits the shared command encoder outside the frame, so a
                // deferred read maps the staging buffer before the copy above has
                // run and returns zeros.
                await workTarget.colorBuffer.read(0, 0, width, height, {
                    renderTarget: workTarget,
                    data,
                    immediate: true
                });

                // rows are read back top-down (0,0 at the top)
                return data;
            } finally {
                scene.camera.endOffscreenMode();
                scene.camera.renderOverlays = true;
                scene.gizmoLayer.enabled = true;
                scene.centersLayer.enabled = true;
                scene.camera.camera.clearColor.set(0, 0, 0, 0);
                scene.forceRender = true; // repaint the viewport with normal rendering
            }
        }
    );

    events.function('render.image', async (imageSettings: ImageSettings, fileStream?: FileSystemWritableFileStream) => {
        events.fire('startSpinner');

        try {
            const { width, height, transparentBg, format, quality, projection, levelHorizon } = imageSettings;
            const is360 = projection === 'equirect';

            // cpu-side buffer to read pixels into
            const data = new Uint8Array(width * height * 4);

            const renderer = createReferenceRenderer(width, height, is360, transparentBg);
            // keep playback from swapping a sequence frame (and destroying the
            // resources the render binds) between its samples, and let a frame
            // already loading land before binding
            events.invoke('sequence.suspendPlayback');
            try {
                await events.invoke('sequence.idle');
                await renderer.sync();
                // the lens as the render preview uses it: depth of field, and
                // one animation frame's shutter when the camera moves
                const lens = events.invoke('camera.lens') as LensSettings;
                // the paused animation time, fractional after playback, where the camera is posed
                const center = events.invoke('timeline.time') as number;
                const level = levelHorizon ?? true;
                const shutter = lens.motionBlur ? lens.shutterAngle / 360 : 0;
                const { poseAt, motion } = shutterPoses(renderer, center, shutter, level);
                const sampling = lensSampling(lens.samples, renderer.projection, motion);
                const frame = await renderer.renderFrame(poseAt, sampling);
                data.set(frame.pixels);
            } finally {
                renderer.destroy();
                events.invoke('sequence.resumePlayback');
            }

            let bytes: Uint8Array<ArrayBuffer>;
            let extension: string;
            let mimeType: string;

            if (format === 'png') {
                bytes = await encodePng(data, width, height);
                extension = 'png';
                mimeType = 'image/png';
            } else if (format === 'jpeg') {
                // jpeg has no alpha channel and canvas encoding flattens
                // transparent pixels toward black, so force full opacity
                for (let i = 3; i < data.length; i += 4) {
                    data[i] = 255;
                }

                const imageData = new ImageData(
                    new Uint8ClampedArray(data.buffer, data.byteOffset, data.length),
                    width,
                    height
                );
                let blob: Blob;
                if (typeof OffscreenCanvas !== 'undefined') {
                    const canvas = new OffscreenCanvas(width, height);
                    const context = canvas.getContext('2d');
                    if (!context) {
                        throw new Error('failed to create 2d context');
                    }
                    context.putImageData(imageData, 0, 0);
                    blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: quality ?? 0.9 });
                } else {
                    // fallback for browsers without OffscreenCanvas
                    const canvas = document.createElement('canvas');
                    canvas.width = width;
                    canvas.height = height;
                    const context = canvas.getContext('2d');
                    if (!context) {
                        throw new Error('failed to create 2d context');
                    }
                    context.putImageData(imageData, 0, 0);
                    blob = await new Promise<Blob>((resolve, reject) => {
                        canvas.toBlob(
                            (b) => (b ? resolve(b) : reject(new Error('failed to encode jpeg'))),
                            'image/jpeg',
                            quality ?? 0.9
                        );
                    });
                }
                bytes = new Uint8Array(await blob.arrayBuffer());
                extension = 'jpg';
                mimeType = 'image/jpeg';
            } else {
                // construct the webp codec
                if (!webpCodec) {
                    webpCodec = await WebPCodec.create();
                }

                bytes = webpCodec.encodeLosslessRGBA(data, width, height);
                extension = 'webp';
                mimeType = 'image/webp';
            }

            if (fileStream) {
                await fileStream.write(bytes);
                await fileStream.close();
            } else {
                downloadFile(bytes, `${baseFilename()}.${extension}`, mimeType);
            }

            return true;
        } catch (error) {
            // close the stream even on failure so the caller can remove the
            // empty file
            if (fileStream) {
                try {
                    await fileStream.close();
                } catch {
                    // stream already closed or errored
                }
            }

            await events.invoke('showPopup', {
                type: 'error',
                header: i18n.t('panel.render.failed'),
                message: `'${error.message ?? error}'`
            });

            return false;
        } finally {
            events.fire('stopSpinner');
        }
    });

    // place the camera at a novel-view pose
    const applyNovelViewPose = (pose: NovelViewPose) => {
        novelViewPoseForward.sub2(pose.target, pose.position).normalize();
        scene.camera.fitClippingPlanes(pose.position, novelViewPoseForward);
        novelViewPoseTransform.setLookAt(pose.position, pose.target, pose.up);
        novelViewPoseRotation.setFromMat4(novelViewPoseTransform);
        scene.camera.setPoseOverride({
            position: pose.position,
            rotation: novelViewPoseRotation,
            fov: pose.fov,
            near: scene.camera.near,
            far: scene.camera.far
        });
    };

    // world-to-model transform of the splat that model-coordinate cameras are
    // expressed in: the selected splat, else the first visible one. This
    // undoes the 180 degree flip applied at load as well as any user edits, so
    // cameras land in the frame of the original splat data
    const novelViewModelTransform = () => {
        const splats = scene.getElementsByType(ElementType.splat) as Splat[];
        const splat = (events.invoke('selection') as Splat) ?? splats.find((s) => s.visible) ?? splats[0];
        if (!splat) {
            throw new Error(i18n.t('novel-view.no-model'));
        }

        // a non-uniform scale would shear the camera axes
        const world = splat.entity.getWorldTransform();
        const { x, y, z } = world.getScale(new Vec3());
        const tolerance = 1e-4 * Math.max(x, y, z);
        if (Math.abs(x - y) > tolerance || Math.abs(x - z) > tolerance) {
            throw new Error(i18n.t('novel-view.non-uniform-scale', { name: splat.name }));
        }

        return world.clone().invert();
    };

    // the current camera as a transforms.json frame for a width x height image:
    // pinhole focal length in pixels and the camera-to-world transform as 4x4
    // rows. Camera axes follow the opengl convention used by transforms.json
    // (x right, y up, looking down -z) unless opencvAxes is set (y down,
    // looking down +z). With toModel the transform is in that model's frame
    const novelViewFrame = (
        fov: number,
        width: number,
        height: number,
        opencvAxes: boolean,
        toModel: Mat4 | null
    ): NovelViewFrame => {
        const world = toModel
            ? novelViewModelCamera.mul2(toModel, scene.camera.mainCamera.getWorldTransform()).data
            : scene.camera.mainCamera.getWorldTransform().data;

        // a uniform model scale also scales the rotation axes; normalize them
        const sx = Math.hypot(world[0], world[1], world[2]);
        const sy = Math.hypot(world[4], world[5], world[6]) * (opencvAxes ? -1 : 1);
        const sz = Math.hypot(world[8], world[9], world[10]) * (opencvAxes ? -1 : 1);

        // matches the horizontalFov the offscreen targets set for this size,
        // which camera-only export never creates
        const focal = (0.5 * (width > height ? width : height)) / Math.tan((0.5 * fov * Math.PI) / 180);

        return {
            w: width,
            h: height,
            fl: focal,
            transform: [
                [world[0] / sx, world[4] / sy, world[8] / sz, world[12]],
                [world[1] / sx, world[5] / sy, world[9] / sz, world[13]],
                [world[2] / sx, world[6] / sy, world[10] / sz, world[14]],
                [0, 0, 0, 1]
            ]
        };
    };

    // encode frames as a transforms.json: intrinsics shared at the top level,
    // repeated on a frame only where they differ from it
    const encodeTransformsJson = (frames: NovelViewFrame[]) => {
        const intrinsics = (frame: NovelViewFrame) => ({
            w: frame.w,
            h: frame.h,
            fl_x: frame.fl,
            fl_y: frame.fl,
            cx: frame.w * 0.5,
            cy: frame.h * 0.5
        });
        const shared = intrinsics(frames[0]);

        const json = {
            camera_model: 'OPENCV',
            ...shared,
            frames: frames.map((frame) => {
                const own = intrinsics(frame);
                const differs = (Object.keys(own) as (keyof typeof own)[]).some((key) => own[key] !== shared[key]);
                return {
                    ...(frame.file_path ? { file_path: frame.file_path } : {}),
                    ...(differs ? own : {}),
                    transform_matrix: frame.transform
                };
            })
        };

        return new TextEncoder().encode(`${JSON.stringify(json, null, 2)}\n`);
    };

    // render a novel-view group to images plus cameras.json, or with
    // camerasOnly set, export just its cameras.json without rendering
    events.function('render.novelViews', async (job: NovelViewJob, imageSettings: ImageSettings) => {
        const { name, poses } = job;
        if (poses.length === 0 || poses.length > 10000) {
            return false;
        }

        const { width, height, transparentBg, format, quality, convertCoordinates, camerasOnly, modelCoordinates } =
            imageSettings;

        let cancelled = false;
        const cancelHandler = events.on('progressCancel', () => {
            cancelled = true;
        });
        events.fire(
            'progressStart',
            i18n.t(camerasOnly ? 'novel-view.exporting-cameras' : 'novel-view.rendering'),
            true
        );

        const extension = format === 'jpeg' ? 'jpg' : format;
        const groupName = sanitizeFilename(name);
        const camerasFilename = `${baseFilename()}-${groupName}-cameras.json`;
        const originalPose = events.invoke('camera.getPose');
        const frames: NovelViewFrame[] = [];
        let writeFile: (filename: string, data: Uint8Array<ArrayBuffer>) => Promise<void>;
        let zipFs: ZipFileSystem | null = null;
        let zipMemory: MemoryFileSystem | null = null;
        let camerasFile: FileSystemWritableFileStream | null = null;
        let offscreen = false;

        try {
            const toModel = modelCoordinates ? novelViewModelTransform() : null;
            if (camerasOnly) {
                // without a save picker, cameras.json is downloaded at the end
                if (window.showSaveFilePicker) {
                    const handle = await window.showSaveFilePicker({
                        id: 'SuperSplatNovelViewCameras',
                        types: [
                            {
                                description: 'JSON',
                                accept: { 'application/json': ['.json'] }
                            }
                        ],
                        suggestedName: camerasFilename
                    });
                    camerasFile = await handle.createWritable();
                }
            } else if (window.showDirectoryPicker) {
                // each group renders into its own novel-views/<group> folder
                const parent = await window.showDirectoryPicker({ id: 'SuperSplatNovelViewExport', mode: 'readwrite' });
                const root = await parent.getDirectoryHandle('novel-views', { create: true });
                const directory = await root.getDirectoryHandle(groupName, { create: true });
                const firstEntry = await directory.values().next();
                if (!firstEntry.done) {
                    throw new Error(i18n.t('novel-view.output-not-empty', { folder: `novel-views/${groupName}` }));
                }
                writeFile = async (filename, data) => {
                    const handle = await directory.getFileHandle(filename, { create: true });
                    const stream = await handle.createWritable();
                    await stream.write(data);
                    await stream.close();
                };
            } else {
                zipMemory = new MemoryFileSystem();
                const zipWriter = await zipMemory.createWriter('novel-views.zip');
                zipFs = new ZipFileSystem(zipWriter);
                writeFile = async (filename, data) => {
                    const writer = await zipFs.createWriter(filename);
                    await writer.write(data);
                    await writer.close();
                };
            }

            if (!camerasOnly) {
                scene.camera.startOffscreenMode(width, height);
                offscreen = true;
                scene.camera.renderOverlays = false;
                scene.gizmoLayer.enabled = false;
                scene.centersLayer.enabled = false;
                scene.camera.clearPass.setClearColor(transparentBg ? nullClr : events.invoke('bgClr'));
                scene.lockedRenderMode = true;
            }

            const data = camerasOnly ? null : new Uint8Array(width * height * 4);
            // cancelled is changed asynchronously by the progress callback

            for (let i = 0; i < poses.length && !cancelled; i++) {
                const pose = poses[i];
                applyNovelViewPose(pose);

                const imgName = `${i.toString().padStart(5, '0')}.${extension}`;

                if (!camerasOnly) {
                    scene.lockedRender = true;
                    await postRender();

                    const { mainTarget, workTarget } = scene.camera;
                    scene.dataProcessor.copyRt(mainTarget, workTarget);
                    await workTarget.colorBuffer.read(0, 0, width, height, {
                        renderTarget: workTarget,
                        data,
                        immediate: true
                    });

                    let bytes: Uint8Array<ArrayBuffer>;
                    if (format === 'png') {
                        bytes = await encodePng(data, width, height);
                    } else if (format === 'jpeg') {
                        for (let p = 3; p < data.length; p += 4) data[p] = 255;
                        const canvas = new OffscreenCanvas(width, height);
                        const context = canvas.getContext('2d');
                        if (!context) throw new Error('failed to create 2d context');
                        context.putImageData(new ImageData(new Uint8ClampedArray(data), width, height), 0, 0);
                        const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: quality ?? 0.9 });
                        bytes = new Uint8Array(await blob.arrayBuffer());
                    } else {
                        if (!webpCodec) webpCodec = await WebPCodec.create();
                        bytes = webpCodec.encodeLosslessRGBA(data, width, height);
                    }

                    await writeFile(imgName, bytes);
                }

                frames.push({
                    ...novelViewFrame(pose.fov, width, height, !!convertCoordinates, toModel),
                    // only rendered frames have an image to point at
                    ...(camerasOnly ? {} : { file_path: imgName })
                });

                events.fire('progressUpdate', {
                    text: i18n.t('novel-view.rendering-view', { current: i + 1, total: poses.length }),
                    progress: (100 * (i + 1)) / poses.length
                });
            }

            if (!cancelled) {
                const json = encodeTransformsJson(frames);
                if (camerasFile) {
                    await camerasFile.write(json);
                    await camerasFile.close();
                    camerasFile = null;
                } else if (camerasOnly) {
                    downloadFile(json, camerasFilename, 'application/json');
                } else {
                    await writeFile('cameras.json', json);
                }
            }

            if (zipFs) {
                await zipFs.close();
                if (!cancelled) {
                    const zipData = zipMemory.results.get('novel-views.zip');
                    if (!zipData) throw new Error('failed to create novel-view archive');
                    downloadFile(
                        new Uint8Array(zipData),
                        `${baseFilename()}-novel-views-${groupName}.zip`,
                        'application/zip'
                    );
                }
            }
            return !cancelled;
        } catch (error) {
            if (!(error instanceof DOMException && error.name === 'AbortError')) {
                await events.invoke('showPopup', {
                    type: 'error',
                    header: i18n.t('panel.render.failed'),
                    message: `'${(error as Error).message ?? error}'`
                });
            }
            return false;
        } finally {
            cancelHandler.off();
            // discard a partially written cameras.json
            await camerasFile?.abort().catch((): void => undefined);
            if (offscreen) {
                scene.camera.endOffscreenMode();
                scene.camera.renderOverlays = true;
                scene.gizmoLayer.enabled = true;
                scene.centersLayer.enabled = true;
                scene.camera.clearPass.setClearColor(nullClr);
                scene.lockedRenderMode = false;
            }
            scene.camera.setPoseOverride(null);
            if (originalPose) events.fire('camera.setPose', originalPose, 0);
            scene.forceRender = true;
            events.fire('progressEnd');
        }
    });

    // export the cameras of several novel-view groups to a single
    // transforms.json: intrinsics and camera-to-world transforms only
    events.function('render.novelViewCameras', async (jobs: NovelViewJob[], imageSettings: ImageSettings) => {
        if (jobs.length === 0 || jobs.some((job) => job.poses.length === 0 || job.poses.length > 10000)) {
            return false;
        }

        const { width, height, convertCoordinates, modelCoordinates } = imageSettings;
        const filename = `${baseFilename()}-novel-view-cameras.json`;
        const originalPose = events.invoke('camera.getPose');
        let file: FileSystemWritableFileStream | null = null;

        try {
            const toModel = modelCoordinates ? novelViewModelTransform() : null;

            // without a save picker, the json is downloaded instead
            if (window.showSaveFilePicker) {
                const handle = await window.showSaveFilePicker({
                    id: 'SuperSplatNovelViewCameras',
                    types: [
                        {
                            description: 'JSON',
                            accept: { 'application/json': ['.json'] }
                        }
                    ],
                    suggestedName: filename
                });
                file = await handle.createWritable();
            }

            // frames are written group by group, in scene manager order
            const frames: NovelViewFrame[] = [];
            for (const { poses } of jobs) {
                for (const pose of poses) {
                    applyNovelViewPose(pose);
                    frames.push(novelViewFrame(pose.fov, width, height, !!convertCoordinates, toModel));
                }
            }

            const json = encodeTransformsJson(frames);
            if (file) {
                await file.write(json);
                await file.close();
                file = null;
            } else {
                downloadFile(json, filename, 'application/json');
            }
            return true;
        } catch (error) {
            if (!(error instanceof DOMException && error.name === 'AbortError')) {
                await events.invoke('showPopup', {
                    type: 'error',
                    header: i18n.t('panel.render.failed'),
                    message: `'${(error as Error).message ?? error}'`
                });
            }
            return false;
        } finally {
            // discard a partially written file
            await file?.abort().catch((): void => undefined);
            scene.camera.setPoseOverride(null);
            if (originalPose) events.fire('camera.setPose', originalPose, 0);
            scene.forceRender = true;
        }
    });

    events.function('render.video', (videoSettings: VideoSettings, fileStream: FileSystemWritableFileStream) => {
        const renderImpl = async () => {
            events.fire('progressStart', i18n.t('panel.render.render-video'), true);

            // cancelling stops between frames, and between a frame's samples
            let cancelled = false;
            const cancelController = new AbortController();
            const cancelHandler = events.on('progressCancel', () => {
                cancelled = true;
                cancelController.abort();
            });

            let encoder: VideoEncoder | null = null;
            let referenceRenderer: ReferenceRenderer | null = null;
            let output: Output | null = null;
            let muxerWrites = Promise.resolve();

            // keep playback from swapping a sequence frame in between preparing and capturing one
            events.invoke('sequence.suspendPlayback');

            try {
                const {
                    startFrame,
                    endFrame,
                    frameRate,
                    width,
                    height,
                    transparentBg,
                    exportCameras,
                    format,
                    codec: codecChoice,
                    projection,
                    levelHorizon
                } = videoSettings;

                const is360 = projection === 'equirect';

                // 360 mp4/mov exports have spherical metadata patched into the
                // finished buffer, so they render to memory with moov written
                // last (fastStart false) instead of streaming to disk
                const taggable = is360 && (format === 'mp4' || format === 'mov');

                const target = fileStream && !taggable ? new StreamTarget(fileStream) : new BufferTarget();

                // Configure output format and codec from lookup maps (default to mp4/h264)
                const formatConfig = FORMAT_CONFIG[format] ?? FORMAT_CONFIG.mp4;
                const outputFormat = formatConfig.create(taggable || !!fileStream);
                const fileExtension = formatConfig.extension;

                const encoderConfig = buildVideoEncoderConfig(videoSettings);
                const codecType = getVideoCodecType(codecChoice);

                output = new Output({
                    format: outputFormat,
                    target
                });

                const videoSource = new EncodedVideoPacketSource(codecType);
                output.addVideoTrack(videoSource, {
                    rotation: 0,
                    frameRate
                });

                await output.start();

                let encoderError: Error | null = null;
                let muxerError: Error | null = null;
                let muxerQueueSize = 0;

                // helper to create and configure a VideoEncoder instance
                const createEncoder = () => {
                    encoderError = null;
                    const enc = new VideoEncoder({
                        output: (chunk, meta) => {
                            const encodedPacket = EncodedPacket.fromEncodedChunk(chunk);
                            muxerQueueSize++;

                            // WebCodecs ignores a Promise returned by its output
                            // callback: awaiting the muxer here provides no
                            // backpressure, and a rejected write becomes an
                            // unhandled rejection that silently drops packets
                            // from the finished file. Chain the writes instead
                            // so failures surface via muxerError, muxerQueueSize
                            // drives backpressure in the encode loop, and every
                            // write has settled before output.finalize().
                            muxerWrites = muxerWrites
                                .then(async () => {
                                    if (!muxerError) {
                                        await videoSource.add(encodedPacket, meta);
                                    }
                                })
                                .catch((error) => {
                                    muxerError = error instanceof Error ? error : new Error(String(error));
                                })
                                .finally(() => {
                                    muxerQueueSize--;
                                });
                        },
                        error: (error) => {
                            encoderError = error;
                        }
                    });
                    enc.configure(encoderConfig);
                    return enc;
                };

                // fail fast on unsupported configurations (e.g. encoder
                // dimension limits) instead of erroring mid-render
                const support = await VideoEncoder.isConfigSupported(encoderConfig);
                if (!support.supported) {
                    throw new Error(`Unsupported video configuration (${codecChoice} @ ${width}x${height})`);
                }

                encoder = createEncoder();

                // the viewport doesn't redraw as the timeline moves the camera
                scene.lockedRenderMode = true;

                // cpu-side buffer to read pixels into
                const data = new Uint8Array(width * height * 4);

                // move to a frame: the timeline poses the camera and sequences load
                // their frame
                const prepareFrame = async (frameTime: number) => {
                    events.fire('timeline.time', frameTime);
                    await events.invoke('plysequence.setFrameAsync', Math.floor(frameTime));
                    // manually update the camera so position and rotation are correct
                    scene.camera.onUpdate(0);
                };

                // wrap and submit the pixels currently in the data buffer
                const encodeFrame = async (frameTime: number) => {
                    // construct the video frame
                    const videoFrame = new VideoFrame(data, {
                        format: 'RGBA',
                        codedWidth: width,
                        codedHeight: height,
                        timestamp: Math.floor(1e6 * frameTime),
                        duration: Math.floor(1e6 / frameRate)
                    });

                    // wait for encoder queue to drain if necessary (backpressure handling)
                    while (encoder.encodeQueueSize > MAX_QUEUE_SIZE) {
                        await new Promise<void>((resolve) => {
                            setTimeout(resolve, 1);
                        });
                    }
                    // muxerQueueSize is decremented by the write chain settling
                    // during the await

                    while (muxerQueueSize > MAX_QUEUE_SIZE) {
                        await muxerWrites;
                    }

                    // if the codec was reclaimed (e.g. browser backgrounded the tab),
                    // recreate the encoder and continue
                    let forceKeyFrame = false;
                    if (encoder.state === 'closed' && encoderError?.message?.includes('reclaimed')) {
                        encoder = createEncoder();
                        forceKeyFrame = true;
                    }

                    // check for non-recoverable encoder errors
                    if (encoderError || muxerError) {
                        videoFrame.close();
                        throw encoderError ?? muxerError;
                    }

                    encoder.encode(videoFrame, { keyFrame: forceKeyFrame });
                    videoFrame.close();
                };

                const animFrameRate = events.invoke('timeline.frameRate');
                const duration = (endFrame - startFrame) / animFrameRate;
                const renderCameras: RenderCamera[] = [];

                // each frame: the editor's gaussians read in place, the camera
                // sampled across the shutter for motion blur
                referenceRenderer = createReferenceRenderer(width, height, is360, transparentBg);
                for (let frameTime = 0; frameTime <= duration; frameTime += 1.0 / frameRate) {
                    // check for cancellation
                    if (cancelled) break;

                    const center = startFrame + frameTime * animFrameRate;
                    await prepareFrame(center);
                    await referenceRenderer.sync();

                    // the lens's shutter spans that fraction of the frame interval, in animation frames
                    const lens = events.invoke('camera.lens') as LensSettings;
                    const shutterFrames = lens.motionBlur ? ((lens.shutterAngle / 360) * animFrameRate) / frameRate : 0;
                    const level = levelHorizon ?? true;
                    const { poseAt, motion } = shutterPoses(referenceRenderer, center, shutterFrames, level);
                    const sampling = lensSampling(lens.samples, referenceRenderer.projection, motion);

                    // the camera at the centre of the frame's shutter
                    if (exportCameras) {
                        renderCameras.push(
                            serializeRenderCamera(
                                poseAt(0.5),
                                referenceRenderer.projection,
                                videoSettings,
                                renderCameras.length,
                                frameTime,
                                center
                            )
                        );
                    }

                    let frame;
                    try {
                        frame = await referenceRenderer.renderFrame(poseAt, sampling, {
                            signal: cancelController.signal
                        });
                    } catch (error) {
                        // a cancelled frame is dropped, not a failure
                        if (cancelled) break;
                        throw error;
                    }
                    data.set(frame.pixels);
                    await encodeFrame(frameTime);

                    events.fire('progressUpdate', {
                        text: i18n.t('panel.render.rendering', { ellipsis: true }),
                        progress: (100 * frameTime) / duration
                    });
                }

                // Flush and finalize output
                await encoder.flush();
                await muxerWrites;
                if (muxerError) {
                    throw muxerError;
                }
                await output.finalize();

                const filename = () => `${baseFilename()}.${fileExtension}`;

                if (taggable) {
                    // patch spherical metadata into the finished buffer so
                    // players auto-detect the equirectangular projection
                    if (!cancelled) {
                        let buffer = (target as BufferTarget).buffer;
                        try {
                            buffer = injectSphericalMetadata(buffer);
                        } catch (error) {
                            console.warn(`failed to inject spherical metadata: ${error.message ?? error}`);
                        }

                        if (fileStream) {
                            await fileStream.write(buffer);
                        } else {
                            downloadFile(buffer, filename());
                        }
                    }

                    // close the stream even when cancelled so the caller can
                    // remove the empty file
                    if (fileStream) {
                        await fileStream.close();
                    }
                } else if (!cancelled && !fileStream) {
                    // Download (skip if cancelled -- the caller will delete the file)
                    downloadFile((target as BufferTarget).buffer, filename());
                }

                if (!cancelled && exportCameras) {
                    const json = new TextEncoder().encode(`${JSON.stringify(renderCameras, null, 2)}\n`);
                    downloadFile(json, 'cameras.json', 'application/json');
                }

                return !cancelled;
            } catch (error) {
                // stop the encoder so no further packets are queued while
                // cleaning up
                if (encoder && encoder.state !== 'closed') {
                    encoder.close();
                }

                // the output's stream target holds a writer lock on the
                // destination file stream. drain in-flight muxer writes and
                // cancel the output to release it, otherwise the caller
                // cannot remove the partial file
                if (output) {
                    try {
                        await muxerWrites;
                        await output.cancel();
                    } catch {
                        // output already finalized or its target already closed
                    }
                }

                // tagged 360 exports write to the file stream directly, so
                // close it here too (mirrors render.image failure handling)
                if (fileStream) {
                    try {
                        await fileStream.close();
                    } catch {
                        // stream already closed or still locked by the output
                    }
                }

                await events.invoke('showPopup', {
                    type: 'error',
                    header: i18n.t('panel.render.failed'),
                    message: `'${(error as Error).message ?? error}'`
                });
                return false;
            } finally {
                if (encoder && encoder.state !== 'closed') {
                    encoder.close();
                }
                cancelHandler.off();

                referenceRenderer?.destroy();
                referenceRenderer = null;

                scene.lockedRenderMode = false;
                scene.forceRender = true; // camera likely moved, finish with normal render

                events.invoke('sequence.resumePlayback');
                events.fire('progressEnd');
            }
        };

        // Acquire a Web Lock during encoding to signal the browser that this tab is
        // actively working, which helps prevent aggressive background throttling and
        // codec reclamation.
        if (navigator.locks) {
            return navigator.locks.request('supersplat-video-render', renderImpl);
        }
        return renderImpl();
    });

    // the video's frames as numbered PNG files (name_0000.png, ...) written into
    // a folder, one frame encoded and written at a time. Returns false when
    // cancelled, declined or failed; frames already written stay on disk.
    events.function('render.sequence', async (videoSettings: VideoSettings, directory: FileSystemDirectoryHandle) => {
        const base = baseFilename();

        // An earlier sequence of the same name in the folder would be overwritten
        // frame by frame, and a longer one would leave its trailing frames mixed
        // in. Ask first, then remove all of its frames.
        const escaped = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const frameName = new RegExp(`^${escaped}_\\d{4,}\\.png$`);
        const existing: string[] = [];
        for await (const [name, handle] of directory.entries()) {
            if (handle.kind === 'file' && frameName.test(name)) {
                existing.push(name);
            }
        }
        if (existing.length > 0) {
            const result = await events.invoke('showPopup', {
                type: 'yesno',
                header: i18n.t('popup.render-video.replace-sequence'),
                message: i18n.t('popup.render-video.replace-sequence-message', {
                    number: existing.length,
                    name: `${base}_0000.png`
                })
            });
            if (result?.action !== 'yes') {
                return false;
            }
            for (const name of existing) {
                await directory.removeEntry(name);
            }
        }

        const renderImpl = async () => {
            events.fire('progressStart', i18n.t('panel.render.render-video'), true);

            let cancelled = false;
            const cancelController = new AbortController();
            const cancelHandler = events.on('progressCancel', () => {
                cancelled = true;
                cancelController.abort();
            });

            let referenceRenderer: ReferenceRenderer | null = null;

            // keep playback from swapping a sequence frame in between preparing and capturing one
            events.invoke('sequence.suspendPlayback');

            try {
                const { startFrame, endFrame, frameRate, width, height, transparentBg, projection, levelHorizon } =
                    videoSettings;

                const animFrameRate = events.invoke('timeline.frameRate');
                const duration = (endFrame - startFrame) / animFrameRate;
                const frameCount = Math.floor(duration * frameRate + 1e-6) + 1;
                const digits = Math.max(4, String(frameCount - 1).length);

                // the viewport doesn't redraw as the timeline moves the camera
                scene.lockedRenderMode = true;

                referenceRenderer = createReferenceRenderer(width, height, projection === 'equirect', transparentBg);
                for (let index = 0; index < frameCount; index++) {
                    if (cancelled) break;

                    // move to the frame: the timeline poses the camera and sequences load their frame
                    const frameTime = index / frameRate;
                    const center = startFrame + frameTime * animFrameRate;
                    events.fire('timeline.time', center);
                    await events.invoke('plysequence.setFrameAsync', Math.floor(center));
                    scene.camera.onUpdate(0);
                    await referenceRenderer.sync();

                    // the lens's shutter spans that fraction of the frame interval, in animation frames
                    const lens = events.invoke('camera.lens') as LensSettings;
                    const shutterFrames = lens.motionBlur ? ((lens.shutterAngle / 360) * animFrameRate) / frameRate : 0;
                    const { poseAt, motion } = shutterPoses(
                        referenceRenderer,
                        center,
                        shutterFrames,
                        levelHorizon ?? true
                    );
                    const sampling = lensSampling(lens.samples, referenceRenderer.projection, motion);
                    let frame;
                    try {
                        frame = await referenceRenderer.renderFrame(poseAt, sampling, {
                            signal: cancelController.signal
                        });
                    } catch (error) {
                        // a cancelled frame is dropped, not a failure
                        if (cancelled) break;
                        throw error;
                    }

                    const bytes = await encodePng(frame.pixels, width, height);
                    const name = `${base}_${String(index).padStart(digits, '0')}.png`;
                    const file = await directory.getFileHandle(name, { create: true });
                    const writable = await file.createWritable();
                    try {
                        await writable.write(bytes);
                    } finally {
                        await writable.close();
                    }

                    events.fire('progressUpdate', {
                        text: i18n.t('panel.render.rendering', { ellipsis: true }),
                        progress: (100 * (index + 1)) / frameCount
                    });
                }

                return !cancelled;
            } catch (error) {
                await events.invoke('showPopup', {
                    type: 'error',
                    header: i18n.t('panel.render.failed'),
                    message: `'${(error as Error).message ?? error}'`
                });
                return false;
            } finally {
                cancelHandler.off();

                referenceRenderer?.destroy();
                referenceRenderer = null;

                scene.lockedRenderMode = false;
                scene.forceRender = true; // camera likely moved, finish with normal render

                events.invoke('sequence.resumePlayback');
                events.fire('progressEnd');
            }
        };

        // as for video: keep the tab from being throttled while it renders
        if (navigator.locks) {
            return navigator.locks.request('supersplat-video-render', renderImpl);
        }
        return renderImpl();
    });
};

export { ImageSettings, registerRenderEvents };
export type { VideoSettings } from './video-config';
