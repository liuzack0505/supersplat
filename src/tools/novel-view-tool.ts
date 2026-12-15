import { BooleanInput, Button, Container, Label, NumericInput, SelectInput } from '@playcanvas/pcui';

import type { Events } from '../events';
import type { GridOrder, NovelViewPanelState, NovelViewType } from '../novel-view';
import { generateNovelViews } from '../novel-view';
import type { NovelViewGroup } from '../novel-view-groups';
import type { Scene } from '../scene';
import { i18n } from '../ui/localization';
import arrowSvg from '../ui/svg/arrow.svg';
import collapseSvg from '../ui/svg/collapse.svg';

// whether a group's settings produce a usable camera set
const isRenderable = (group: NovelViewGroup) => {
    const { settings, poses } = group;
    const { type } = settings;
    const lineValid = type !== 'line' || settings.startX !== settings.endX || settings.startZ !== settings.endZ;
    const ovalValid = type !== 'oval' || (settings.radiusX > 0 && settings.radiusZ > 0);
    const gridValid =
        type !== 'grid' ||
        ((settings.columns === 1 || settings.width > 0) && (settings.rows === 1 || settings.length > 0));
    return poses.length > 0 && poses.length <= 10000 && lineValid && ovalValid && gridValid;
};

const createSvg = (svgString: string) => {
    const decoded = decodeURIComponent(svgString.substring('data:image/svg+xml,'.length));
    return new DOMParser().parseFromString(decoded, 'image/svg+xml').documentElement;
};

class NovelViewTool {
    activate: () => void;
    deactivate: () => void;
    canDeactivate: () => boolean;

    constructor(events: Events, scene: Scene, canvasContainer: Container) {
        let active = false;
        let rendering = false;
        let collapsed = false;
        // set while the panel inputs are populated from a group, so their
        // change events don't write half-loaded values back into it
        let loading = false;
        // the scene-manager group the panel is editing
        let group: NovelViewGroup | null = null;

        const panel = new Container({
            class: ['novel-view-panel', 'blocks-shortcuts'],
            hidden: true
        });
        panel.dom.addEventListener('pointerdown', (event) => event.stopPropagation());

        const header = new Container({ class: 'novel-view-header' });
        const title = new Label({ class: 'novel-view-title' });
        const collapseButton = new Button({ class: 'novel-view-collapse' });
        collapseButton.dom.appendChild(createSvg(collapseSvg));
        collapseButton.dom.setAttribute('aria-label', i18n.t('novel-view.collapse'));
        header.append(title);
        header.append(collapseButton);
        panel.append(header);

        const controls = new Container({ class: 'novel-view-controls' });
        panel.append(controls);

        const row = (key: string, input: NumericInput) => {
            const container = new Container({ class: 'novel-view-row' });
            const label = new Label({ class: 'novel-view-label' });
            i18n.bindText(label, key);
            container.append(label);
            container.append(input);
            controls.append(container);
            return container;
        };

        const numberInput = (value: number, min: number, max: number, precision = 2) =>
            new NumericInput({
                class: 'novel-view-input',
                value,
                min,
                max,
                precision
            });

        const countInput = numberInput(10, 1, 10000, 0);
        const offsetXInput = numberInput(0, -100000, 100000);
        const heightInput = numberInput(0, -100000, 100000);
        const offsetZInput = numberInput(0, -100000, 100000);
        const yawInput = numberInput(0, -180, 180, 1);
        const pitchInput = numberInput(0, -89, 89, 1);
        const fovInput = numberInput(60, 10, 120, 1);
        const radiusXInput = numberInput(1, 0.0001, 100000);
        const radiusZInput = numberInput(1, 0.0001, 100000);
        const widthInput = numberInput(1, 0, 100000);
        const lengthInput = numberInput(1, 0, 100000);
        const columnsInput = numberInput(5, 1, 10000, 0);
        const rowsInput = numberInput(5, 1, 10000, 0);
        const gridOrderInput = new SelectInput({
            class: 'novel-view-input',
            defaultValue: 'row-first'
        });
        i18n.bindOptions(gridOrderInput, () => [
            { v: 'row-first', t: i18n.t('novel-view.order.row-first') },
            { v: 'column-first', t: i18n.t('novel-view.order.column-first') }
        ]);

        const countRow = row('novel-view.view-count', countInput);
        const radiusXRow = row('novel-view.radius-x', radiusXInput);
        const radiusZRow = row('novel-view.radius-z', radiusZInput);
        const lockAspectRow = new Container({ class: 'novel-view-row' });
        const lockAspectLabel = new Label({ class: 'novel-view-label' });
        i18n.bindText(lockAspectLabel, 'novel-view.lock-aspect');
        const lockAspectInput = new BooleanInput({ type: 'toggle', value: true });
        lockAspectRow.append(lockAspectLabel);
        lockAspectRow.append(lockAspectInput);
        controls.append(lockAspectRow);
        const widthRow = row('novel-view.width', widthInput);
        const lengthRow = row('novel-view.length', lengthInput);
        const columnsRow = row('novel-view.columns', columnsInput);
        const rowsRow = row('novel-view.rows', rowsInput);
        const gridOrderRow = new Container({ class: 'novel-view-row' });
        const gridOrderLabel = new Label({ class: 'novel-view-label' });
        i18n.bindText(gridOrderLabel, 'novel-view.order');
        gridOrderRow.append(gridOrderLabel);
        gridOrderRow.append(gridOrderInput);
        controls.append(gridOrderRow);
        const offsetXRow = row('novel-view.offset-x', offsetXInput);
        row('novel-view.height', heightInput);
        const offsetZRow = row('novel-view.offset-z', offsetZInput);
        row('novel-view.yaw', yawInput);
        row('novel-view.pitch', pitchInput);
        row('novel-view.fov', fovInput);

        const endpointRow = new Container({ class: 'novel-view-actions' });
        const startButton = new Button({ class: 'novel-view-button' });
        const endButton = new Button({ class: 'novel-view-button' });
        i18n.bindText(startButton, 'novel-view.set-start');
        i18n.bindText(endButton, 'novel-view.set-end');
        endpointRow.append(startButton);
        endpointRow.append(endButton);
        controls.append(endpointRow);

        const footer = new Container({ class: 'novel-view-actions' });
        const renderButton = new Button({ class: ['novel-view-button', 'primary'] });
        const exitButton = new Button({ class: 'novel-view-button' });
        i18n.bindText(renderButton, 'novel-view.render');
        i18n.bindText(exitButton, 'novel-view.exit');
        footer.append(renderButton);
        footer.append(exitButton);
        panel.append(footer);
        canvasContainer.append(panel);

        // Standalone restore control above the side toolbar. It deliberately
        // lives in the canvas container rather than inside either toolbar.
        const expandButton = new Button({
            class: 'novel-view-expand',
            hidden: true
        });
        expandButton.dom.appendChild(createSvg(arrowSvg));
        expandButton.dom.setAttribute('aria-label', i18n.t('novel-view.expand'));
        expandButton.dom.addEventListener('pointerdown', (event) => event.stopPropagation());
        canvasContainer.append(expandButton);

        const setCollapsed = (value: boolean) => {
            if (!active || collapsed === value) return;
            collapsed = value;
            panel.hidden = collapsed;
            expandButton.hidden = !collapsed;
            events.fire('novelView.panelCollapsed', collapsed);
        };

        collapseButton.dom.addEventListener('click', () => setCollapsed(true));
        expandButton.dom.addEventListener('click', () => setCollapsed(false));
        events.on('novelView.setPanelCollapsed', setCollapsed);

        let syncingAspect = false;
        const regenerate = (changedInput?: NumericInput) => {
            if (!active || loading || !group) return;
            const settings = group.settings;
            if (
                !syncingAspect &&
                lockAspectInput.value &&
                (changedInput === radiusXInput || changedInput === radiusZInput)
            ) {
                syncingAspect = true;
                if (changedInput === radiusXInput) radiusZInput.value = radiusXInput.value;
                if (changedInput === radiusZInput) radiusXInput.value = radiusZInput.value;
                syncingAspect = false;
            }
            settings.count = countInput.value;
            settings.offsetX = offsetXInput.value;
            settings.height = heightInput.value;
            settings.offsetZ = offsetZInput.value;
            settings.yaw = yawInput.value;
            settings.pitch = pitchInput.value;
            settings.fov = fovInput.value;
            settings.radiusX = radiusXInput.value;
            settings.radiusZ = radiusZInput.value;
            settings.width = widthInput.value;
            settings.length = lengthInput.value;
            settings.columns = columnsInput.value;
            settings.rows = rowsInput.value;
            settings.gridOrder = gridOrderInput.value as GridOrder;
            settings.lockAspect = lockAspectInput.value;
            group.poses = generateNovelViews(settings);
            renderButton.enabled = !rendering && isRenderable(group);
            events.fire('novelView.changed', group);
            scene.forceRender = true;
        };

        [
            countInput,
            offsetXInput,
            heightInput,
            offsetZInput,
            yawInput,
            pitchInput,
            fovInput,
            radiusXInput,
            radiusZInput,
            widthInput,
            lengthInput,
            columnsInput,
            rowsInput
        ].forEach((input) => {
            input.on('change', () => regenerate(input));
        });

        lockAspectInput.on('change', () => regenerate(radiusXInput));
        gridOrderInput.on('change', () => regenerate());

        startButton.on('click', () => {
            if (!group) return;
            const p = scene.camera.position;
            group.settings.startX = p.x;
            group.settings.startZ = p.z;
            regenerate();
        });

        endButton.on('click', () => {
            if (!group) return;
            const p = scene.camera.position;
            group.settings.endX = p.x;
            group.settings.endZ = p.z;
            regenerate();
        });

        const toJob = (target: NovelViewGroup) => ({
            name: target.name,
            poses: target.poses
        });

        // ask for the output settings, then run the export while blocking
        // edits and further exports
        const runExport = async (task: (imageSettings: unknown) => Promise<unknown>, options = {}) => {
            if (rendering) return;
            const imageSettings = await events.invoke('show.novelViewImageSettings', options);
            if (!imageSettings) return;
            rendering = true;
            renderButton.enabled = false;
            try {
                await task(imageSettings);
            } finally {
                rendering = false;
                renderButton.enabled = !group || isRenderable(group);
            }
        };

        renderButton.on('click', () => {
            if (group) {
                const job = toJob(group);
                runExport((imageSettings) => events.invoke('render.novelViews', job, imageSettings));
            }
        });

        // export the cameras of every visible group to one file
        events.on('novelView.exportAll', async () => {
            if (rendering) return;
            const targets = (events.invoke('novelView.groups') as NovelViewGroup[]).filter((g) => g.visible);
            const invalid = targets.filter((g) => !isRenderable(g));
            if (targets.length === 0 || invalid.length > 0) {
                await events.invoke('showPopup', {
                    type: 'error',
                    header: i18n.t('popup.error'),
                    message:
                        targets.length === 0
                            ? i18n.t('novel-view.nothing-to-export')
                            : i18n.t('novel-view.invalid-groups', {
                                  names: invalid.map((g) => `'${g.name}'`).join(', ')
                              })
                });
                return;
            }
            const jobs = targets.map(toJob);
            await runExport((imageSettings) => events.invoke('render.novelViewCameras', jobs, imageSettings), {
                camerasOnly: true
            });
        });

        exitButton.on('click', () => events.fire('tool.deactivate'));

        // populate the panel from the edited group
        const load = () => {
            const { settings } = group;
            const { type } = settings;

            loading = true;
            countInput.value = settings.count;
            offsetXInput.value = settings.offsetX;
            heightInput.value = settings.height;
            offsetZInput.value = settings.offsetZ;
            yawInput.value = settings.yaw;
            pitchInput.value = settings.pitch;
            fovInput.value = settings.fov;
            radiusXInput.value = settings.radiusX;
            radiusZInput.value = settings.radiusZ;
            widthInput.value = settings.width;
            lengthInput.value = settings.length;
            columnsInput.value = settings.columns;
            rowsInput.value = settings.rows;
            gridOrderInput.value = settings.gridOrder;
            lockAspectInput.value = settings.lockAspect;
            loading = false;

            countRow.hidden = type === 'grid';
            offsetXRow.hidden = type === 'line';
            offsetZRow.hidden = type === 'line';
            endpointRow.hidden = type !== 'line';
            radiusXRow.hidden = type !== 'oval';
            radiusZRow.hidden = type !== 'oval';
            lockAspectRow.hidden = type !== 'oval';
            widthRow.hidden = type !== 'grid';
            lengthRow.hidden = type !== 'grid';
            columnsRow.hidden = type !== 'grid';
            rowsRow.hidden = type !== 'grid';
            gridOrderRow.hidden = type !== 'grid';
            title.text = group.name;

            regenerate();
            events.fire('novelView.editing', group);
        };

        // default names count up per base name: "Line 1", "Line 2", ...
        const uniqueName = (base: string) => {
            const names = new Set((events.invoke('novelView.groups') as NovelViewGroup[]).map((g) => g.name));
            let index = 1;
            while (names.has(`${base} ${index}`)) index++;
            return `${base} ${index}`;
        };

        const createGroup = (type: NovelViewType): NovelViewGroup => {
            const p = scene.camera.position;
            const settings: NovelViewPanelState = {
                type,
                centerX: p.x,
                centerY: p.y,
                centerZ: p.z,
                offsetX: 0,
                height: 0,
                offsetZ: 0,
                yaw: 0,
                pitch: 0,
                fov: scene.camera.fov,
                count: type === 'oval' ? 36 : 10,
                startX: p.x - 0.5,
                startZ: p.z,
                endX: p.x + 0.5,
                endZ: p.z,
                radiusX: 1,
                radiusZ: 1,
                width: 1,
                length: 1,
                columns: 5,
                rows: 5,
                gridOrder: 'row-first',
                lockAspect: true
            };
            return events.invoke('novelView.addGroup', {
                name: uniqueName(i18n.t(`novel-view.${type}`)),
                visible: true,
                settings,
                poses: generateNovelViews(settings)
            });
        };

        const editGroup = (target: NovelViewGroup) => {
            if (rendering) return;
            events.fire('novelView.setGroupVisible', target, true);
            group = target;
            if (active) {
                load();
            } else {
                events.fire('tool.novelView');
            }
        };

        events.on('novelView.create', (type: NovelViewType) => {
            if (!rendering) {
                editGroup(createGroup(type));
            }
        });

        events.on('novelView.editGroup', editGroup);

        events.on('novelView.groupChanged', (changed: NovelViewGroup) => {
            if (active && changed === group) {
                title.text = group.name;
            }
        });

        events.on('novelView.groupRemoved', (removed: NovelViewGroup) => {
            if (removed === group) {
                if (active) {
                    events.fire('tool.deactivate');
                }
                group = null;
            }
        });

        events.function('novelView.active', () => active);
        events.function('novelView.rendering', () => rendering);
        events.function('novelView.editingGroup', () => (active ? group : null));
        this.canDeactivate = () => !rendering;

        this.activate = () => {
            // the tool always edits a group; fall back to a new line group
            // when activated without one
            group ??= createGroup('line');

            active = true;
            collapsed = false;
            events.fire('timeline.setPlaying', false);

            panel.hidden = false;
            load();
            events.fire('novelView.active', true);
            events.fire('novelView.panelCollapsed', false);
        };

        this.deactivate = () => {
            if (rendering) return;
            active = false;
            group = null;
            panel.hidden = true;
            expandButton.hidden = true;
            events.fire('novelView.editing', null);
            events.fire('novelView.active', false);
            events.fire('novelView.panelCollapsed', false);
            scene.forceRender = true;
        };
    }
}

export { NovelViewTool };
