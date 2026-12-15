import type { Events } from './events';
import type { NovelViewPanelState, NovelViewPose } from './novel-view';
import { generateNovelViews, parseNovelViewPanelState } from './novel-view';

// a named set of novel-view cameras listed in the scene manager
type NovelViewGroup = {
    name: string;
    visible: boolean;
    settings: NovelViewPanelState;
    // generated from settings
    poses: NovelViewPose[];
};

const registerNovelViewGroupEvents = (events: Events) => {
    const groups: NovelViewGroup[] = [];

    const addGroup = (group: NovelViewGroup) => {
        groups.push(group);
        events.fire('novelView.groupAdded', group);
        return group;
    };

    const removeGroup = (group: NovelViewGroup) => {
        const index = groups.indexOf(group);
        if (index !== -1) {
            groups.splice(index, 1);
            events.fire('novelView.groupRemoved', group);
        }
    };

    events.function('novelView.groups', () => groups);
    events.function('novelView.addGroup', addGroup);
    events.on('novelView.removeGroup', removeGroup);

    events.on('novelView.renameGroup', (group: NovelViewGroup, name: string) => {
        const trimmed = name.trim();
        if (trimmed && trimmed !== group.name) {
            group.name = trimmed;
            events.fire('novelView.groupChanged', group);
        }
    });

    events.on('novelView.setGroupVisible', (group: NovelViewGroup, visible: boolean) => {
        if (group.visible !== visible) {
            group.visible = visible;
            events.fire('novelView.groupChanged', group);
        }
    });

    // poses are regenerated from the settings on load, so aren't stored
    const serialize = () => {
        return groups.map((group) => ({
            name: group.name,
            visible: group.visible,
            settings: group.settings
        }));
    };

    // group edits don't go through the edit history, so unsaved changes are
    // found by comparing against a snapshot taken when the document was last
    // saved, loaded or cleared
    let savedSnapshot = '[]';
    const takeSnapshot = () => {
        savedSnapshot = JSON.stringify(serialize());
    };

    events.function('novelView.dirty', () => JSON.stringify(serialize()) !== savedSnapshot);
    events.on('doc.saved', takeSnapshot);

    events.on('scene.clear', () => {
        while (groups.length > 0) {
            removeGroup(groups[groups.length - 1]);
        }
        takeSnapshot();
    });

    events.function('docSerialize.novelViews', serialize);

    events.function('docDeserialize.novelViews', (data: unknown) => {
        if (!Array.isArray(data)) {
            return;
        }

        data.forEach((item: Record<string, unknown>, index: number) => {
            const settings = parseNovelViewPanelState(item?.settings);
            if (!settings) {
                console.warn(`skipping invalid novel view group ${index}`);
                return;
            }

            addGroup({
                name: typeof item.name === 'string' && item.name ? item.name : `Novel Views ${index + 1}`,
                visible: item.visible !== false,
                settings,
                poses: generateNovelViews(settings)
            });
        });

        takeSnapshot();
    });
};

export { registerNovelViewGroupEvents };
export type { NovelViewGroup };
