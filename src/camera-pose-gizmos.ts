import {
    PRIMITIVE_LINES,
    SEMANTIC_COLOR,
    SEMANTIC_POSITION,
    Entity,
    Mesh,
    MeshInstance,
    ShaderMaterial,
    Vec3
} from 'playcanvas';

import { Element, ElementType } from './element';
import type { NovelViewGroup } from './novel-view-groups';
import { vertexShader, fragmentShader } from './shaders/debug-shader';

type GizmoPose = { position: Vec3; target: Vec3; up?: Vec3 };

// temp vectors for frustum geometry calculation (module-scope to avoid allocations)
const tmpForward = new Vec3();
const tmpRight = new Vec3();
const tmpUp = new Vec3();
const tmpBase = new Vec3();
const tmpTL = new Vec3();
const tmpTR = new Vec3();
const tmpBL = new Vec3();
const tmpBR = new Vec3();
const tmpUpTip = new Vec3();

// lines per camera icon: 4 pyramid + 4 base rect + 2 up indicator = 10
const LINES_PER_CAMERA = 10;
const VERTS_PER_CAMERA = LINES_PER_CAMERA * 2;

class CameraPoseGizmos extends Element {
    entity: Entity;
    mesh: Mesh;
    material: ShaderMaterial;
    meshInstance: MeshInstance;
    dirty = true;

    constructor() {
        super(ElementType.debug);
    }

    add() {
        const scene = this.scene;
        const device = scene.graphicsDevice;

        this.material = new ShaderMaterial({
            uniqueName: 'cameraPoseGizmoMaterial',
            attributes: {
                vertex_position: SEMANTIC_POSITION,
                vertex_color: SEMANTIC_COLOR
            },
            vertexWGSL: vertexShader,
            fragmentWGSL: fragmentShader
        });
        this.material.depthWrite = true;
        this.material.depthTest = true;
        this.material.update();

        this.mesh = new Mesh(device);
        this.mesh.primitive[0] = {
            baseVertex: 0,
            type: PRIMITIVE_LINES,
            base: 0,
            count: 0
        };

        this.meshInstance = new MeshInstance(this.mesh, this.material, null);
        this.meshInstance.cull = false;

        this.entity = new Entity('cameraPoseGizmos');
        this.entity.addComponent('render', {
            meshInstances: [this.meshInstance],
            layers: [scene.worldLayer.id]
        });

        scene.app.root.addChild(this.entity);

        // mark dirty when poses or scene bound change
        const markDirty = () => {
            this.dirty = true;
            if (scene.events.invoke('camera.showPoses') || this.novelViewGroups().length > 0) {
                scene.forceRender = true;
            }
        };
        const { events } = scene;
        events.on('track.keyAdded', markDirty);
        events.on('track.keyRemoved', markDirty);
        events.on('track.keyMoved', markDirty);
        events.on('track.keyUpdated', markDirty);
        events.on('track.keysCleared', markDirty);
        events.on('track.keysLoaded', markDirty);
        events.on('scene.boundChanged', markDirty);
        events.on('camera.poseSize', markDirty);
        events.on('camera.showPoses', markDirty);
        events.on('novelView.active', markDirty);
        events.on('novelView.changed', markDirty);
        events.on('novelView.editing', markDirty);
        events.on('novelView.groupAdded', markDirty);
        events.on('novelView.groupRemoved', markDirty);
        events.on('novelView.groupChanged', markDirty);
    }

    destroy() {
        this.entity?.destroy();
    }

    private invokeIfRegistered<T = unknown>(name: string): T | null {
        const { events } = this.scene;
        return events.functions.has(name) ? events.invoke<T>(name) : null;
    }

    private novelViewGroups(): NovelViewGroup[] {
        const groups: NovelViewGroup[] = this.invokeIfRegistered<NovelViewGroup[]>('novelView.groups') ?? [];
        return groups.filter((group) => group.visible);
    }

    // timeline cameras are hidden while a novel-view group is being edited
    private showTimelinePoses() {
        return !this.invokeIfRegistered('novelView.active') && !!this.scene.events.invoke('camera.showPoses');
    }

    onPreRender() {
        const { scene } = this;
        const novelViewRendering = !!this.invokeIfRegistered('novelView.rendering');
        const visible =
            !novelViewRendering &&
            scene.camera.renderOverlays &&
            (this.showTimelinePoses() || this.novelViewGroups().length > 0);

        if (visible && this.dirty) {
            this.dirty = false;
            this.rebuildMesh();
        }

        // with no poses the mesh has never been given a vertex buffer, and a
        // count-0 non-instanced draw is still submitted and still validates its
        // attributes - so stay disabled until there is geometry
        this.entity.enabled = visible && this.mesh.primitive[0].count > 0;
    }

    private rebuildMesh() {
        // timeline cameras are cyan, novel-view groups orange, and the group
        // being edited yellow
        const batches: { poses: readonly GizmoPose[]; color: number[] }[] = [];
        if (this.showTimelinePoses()) {
            batches.push({ poses: this.scene.events.invoke('camera.poses') ?? [], color: [0, 255, 255] });
        }
        const editing = this.invokeIfRegistered('novelView.editingGroup');
        for (const group of this.novelViewGroups()) {
            batches.push({ poses: group.poses, color: group === editing ? [255, 220, 0] : [255, 128, 0] });
        }

        const poses = batches.flatMap((batch) => batch.poses);
        if (poses.length === 0) {
            this.mesh.primitive[0].count = 0;
            return;
        }

        const size = this.scene.events.invoke('camera.poseSize') as number;
        const depth = 0.08 * size;
        const halfW = 0.06 * size;
        const halfH = 0.04 * size;

        const numVerts = poses.length * VERTS_PER_CAMERA;
        const positions: number[] = [];
        const colors = new Uint8Array(numVerts * 4);

        const pushLine = (a: Vec3, b: Vec3) => {
            positions.push(a.x, a.y, a.z, b.x, b.y, b.z);
        };

        for (const pose of poses) {
            const { position, target } = pose;

            // forward direction
            tmpForward.sub2(target, position).normalize();

            // right direction (handle degenerate case when looking straight up/down)
            if (pose.up) {
                tmpRight.cross(tmpForward, pose.up).normalize();
            } else {
                if (Math.abs(tmpForward.y) > 0.999) {
                    tmpRight.cross(tmpForward, Vec3.BACK).normalize();
                } else {
                    tmpRight.cross(tmpForward, Vec3.UP).normalize();
                }
            }

            // up direction
            tmpUp.cross(tmpRight, tmpForward);

            // base center (in front of camera position)
            tmpBase.copy(position).addScaled(tmpForward, depth);

            // frustum corners
            tmpTL.copy(tmpBase).addScaled(tmpUp, halfH).addScaled(tmpRight, -halfW);
            tmpTR.copy(tmpBase).addScaled(tmpUp, halfH).addScaled(tmpRight, halfW);
            tmpBL.copy(tmpBase).addScaled(tmpUp, -halfH).addScaled(tmpRight, -halfW);
            tmpBR.copy(tmpBase).addScaled(tmpUp, -halfH).addScaled(tmpRight, halfW);

            // pyramid edges from position to corners
            pushLine(position, tmpTL);
            pushLine(position, tmpTR);
            pushLine(position, tmpBL);
            pushLine(position, tmpBR);

            // base rectangle
            pushLine(tmpTL, tmpTR);
            pushLine(tmpTR, tmpBR);
            pushLine(tmpBR, tmpBL);
            pushLine(tmpBL, tmpTL);

            // up indicator triangle
            tmpUpTip.copy(tmpBase).addScaled(tmpUp, halfH * 1.5);
            pushLine(tmpTL, tmpUpTip);
            pushLine(tmpTR, tmpUpTip);
        }

        let off = 0;
        for (const { poses: batchPoses, color } of batches) {
            for (let i = 0; i < batchPoses.length * VERTS_PER_CAMERA; i++) {
                colors[off++] = color[0];
                colors[off++] = color[1];
                colors[off++] = color[2];
                colors[off++] = 255;
            }
        }

        this.mesh.setPositions(positions);
        this.mesh.setColors32(colors);
        this.mesh.update(PRIMITIVE_LINES);
    }
}

export { CameraPoseGizmos };
