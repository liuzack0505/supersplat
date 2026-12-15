import { Container, Label, TextInput } from '@playcanvas/pcui';

import type { Events } from '../events';
import type { NovelViewGroup } from '../novel-view-groups';

import { i18n } from './localization';
import { SplatItem } from './splat-list';
import exportSvg from './svg/export.svg';
import type { Tooltips } from './tooltips';

const createSvg = (svgString: string) => {
    const decodedStr = decodeURIComponent(svgString.substring('data:image/svg+xml,'.length));
    return new DOMParser().parseFromString(decodedStr, 'image/svg+xml').documentElement;
};

// scene manager section listing the novel-view camera groups. Clicking a
// group opens it in the novel-view tool. Hidden while there are no groups.
class NovelViewList extends Container {
    constructor(events: Events, tooltips: Tooltips, args = {}) {
        args = {
            ...args,
            class: 'novel-view-list',
            hidden: true
        };

        super(args);

        const header = new Container({
            class: 'panel-header'
        });

        const icon = new Label({
            text: '',
            class: 'panel-header-icon'
        });

        const label = new Label({
            class: 'panel-header-label'
        });
        i18n.bindText(label, 'novel-view.groups');

        // exports every visible group in one pass
        const exportAll = new Container({
            class: 'panel-header-button'
        });
        exportAll.dom.appendChild(createSvg(exportSvg));
        exportAll.on('click', () => events.fire('novelView.exportAll'));
        tooltips.register(exportAll, () => i18n.t('novel-view.export-all'), 'top');

        header.append(icon);
        header.append(label);
        header.append(exportAll);

        const list = new Container({
            class: 'splat-list'
        });

        const listContainer = new Container({
            class: 'splat-list-container'
        });
        listContainer.append(list);

        this.append(header);
        this.append(listContainer);

        const items = new Map<NovelViewGroup, SplatItem>();

        // edit input used during renames
        const edit = new TextInput({
            class: 'novel-view-edit'
        });

        events.on('novelView.groupAdded', (group: NovelViewGroup) => {
            const item = new SplatItem(group.name, edit);
            item.visible = group.visible;
            list.append(item);
            items.set(group, item);
            this.hidden = false;

            item.on('click', () => {
                events.fire('novelView.editGroup', group);
            });
            item.on('visible', () => {
                events.fire('novelView.setGroupVisible', group, true);
            });
            item.on('invisible', () => {
                events.fire('novelView.setGroupVisible', group, false);
            });
            item.on('rename', (value: string) => {
                events.fire('novelView.renameGroup', group, value);
                // restore the current name if the rename was rejected
                item.name = group.name;
            });
            item.on('removeClicked', async () => {
                const result = await events.invoke('showPopup', {
                    type: 'yesno',
                    header: i18n.t('novel-view.remove-group'),
                    message: i18n.t('novel-view.remove-group-message', { name: group.name })
                });

                if (result?.action === 'yes') {
                    events.fire('novelView.removeGroup', group);
                }
            });
        });

        events.on('novelView.groupRemoved', (group: NovelViewGroup) => {
            const item = items.get(group);
            if (item) {
                item.destroy();
                list.remove(item);
                items.delete(group);
            }
            this.hidden = items.size === 0;
        });

        events.on('novelView.groupChanged', (group: NovelViewGroup) => {
            const item = items.get(group);
            if (item) {
                item.name = group.name;
                item.visible = group.visible;
            }
        });

        events.on('novelView.editing', (editing: NovelViewGroup | null) => {
            items.forEach((item, group) => {
                item.selected = group === editing;
            });
        });
    }
}

export { NovelViewList };
