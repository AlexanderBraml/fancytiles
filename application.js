const Clutter = imports.gi.Clutter;
const GLib = imports.gi.GLib;
const Main = imports.ui.main;
const Meta = imports.gi.Meta;
const Settings = imports.ui.settings;
const SignalManager = imports.misc.signalManager;
const St = imports.gi.St;

const { DefaultColors, drawLayout } = require('./drawing');
const { DragSession } = require('./drag-session');
const { GridEditor } = require('./grid-editor');
const { LayoutIO } = require('./io-utils');
const { LayoutNode } = require('./node_tree');
const { getUsableScreenArea, snapToRect } = require('./window-utils');

// Keyboard shortcuts that switch the layout of the focused window's monitor
// to one of the presets (0-3 user presets, 4-7 built-in ones, numbered as
// in the editor). Each entry is [setting key, preset index].
const LayoutHotkeys = [
    ['switchToLayout1', 0], ['switchToLayout2', 1], ['switchToLayout3', 2],
    ['switchToLayout4', 3], ['switchToLayout5', 4],
];

// how long the new layout is shown after switching, in milliseconds
const LayoutPreviewDuration = 600;

// Keyboard shortcuts that snap the focused window to the layout region at
// one of nine positions of the screen (a 3x3 grid, shaped like the keys
// W E R / S D F / X C V). Each entry is [setting key, column, row].
const PositionHotkeys = [
    ['snapTopLeft', 0, 0], ['snapTop', 1, 0], ['snapTopRight', 2, 0],
    ['snapLeft', 0, 1], ['snapCenter', 1, 1], ['snapRight', 2, 1],
    ['snapBottomLeft', 0, 2], ['snapBottom', 1, 2], ['snapBottomRight', 2, 2],
];

// a hardcoded layout for 2x2 layout as default
const LayoutOf2x2 = new LayoutNode(0, [
    new LayoutNode(0.5, [
        new LayoutNode(-0.5), new LayoutNode(0)
    ]),
    new LayoutNode(0, [
        new LayoutNode(-0.5), new LayoutNode(0)
    ])
]);

const LayoutOf3x2 = new LayoutNode(0, [
    new LayoutNode(1 / 3, [
        new LayoutNode(-0.5), new LayoutNode(0)
    ]),
    new LayoutNode(2 / 3, [
        new LayoutNode(-0.5), new LayoutNode(0)
    ]),
    new LayoutNode(0, [
        new LayoutNode(-0.5), new LayoutNode(0)
    ])
]);

const LayoutOf3x3 = new LayoutNode(0, [
    new LayoutNode(1 / 3, [
        new LayoutNode(-1 / 3), new LayoutNode(-2 / 3), new LayoutNode(0)
    ]),
    new LayoutNode(2 / 3, [
        new LayoutNode(-1 / 3), new LayoutNode(-2 / 3), new LayoutNode(0)
    ]),
    new LayoutNode(0, [
        new LayoutNode(-1 / 3), new LayoutNode(-2 / 3), new LayoutNode(0)
    ])
]);

const LayoutOf2x3 = new LayoutNode(0, [
    new LayoutNode(0.5, [
        new LayoutNode(-1 / 3), new LayoutNode(-2 / 3), new LayoutNode(0)
    ]),
    new LayoutNode(0, [
        new LayoutNode(-1 / 3), new LayoutNode(-2 / 3), new LayoutNode(0)
    ])
]);

// Top edges closer than this fraction of the layout height count as the same
// row, so hand-drawn dividers that are a few pixels apart line up.
const RowTolerance = 0.05;

// Find the region in the given row and column of a layout, counted from the
// upper left corner. Rows start at each distinct top edge of the regions;
// a row contains every region crossing that edge, ordered left to right.
// A layout with only one row is mapped to the middle key row instead.
// Returns null if the layout has no such cell.
function regionAtGridCell(regions, col, row) {
    if (regions.length === 0) return null;

    const layoutTop = Math.min(...regions.map(r => r.rect.y));
    const layoutBottom = Math.max(...regions.map(r => r.rect.y + r.rect.height));
    const tolerance = (layoutBottom - layoutTop) * RowTolerance;

    // group nearly equal top edges; each row starts at the lowest edge of
    // its group so every region of the group crosses it
    const rowTops = [];
    for (const y of regions.map(r => r.rect.y).sort((a, b) => a - b)) {
        const last = rowTops.length - 1;
        if (last >= 0 && y - rowTops[last].first <= tolerance) {
            rowTops[last].top = y;
        } else {
            rowTops.push({ first: y, top: y });
        }
    }
    // a layout with a single row (only columns) sits on the middle key row
    if (rowTops.length === 1) {
        if (row !== 1) return null;
        row = 0;
    }
    if (row >= rowTops.length) return null;

    const top = rowTops[row].top;
    const regionsInRow = regions
        .filter(r => r.rect.y <= top && top < r.rect.y + r.rect.height)
        .sort((a, b) => a.rect.x - b.rect.x);
    return regionsInRow[col] || null;
}

function getFocusedDisplay() {
    let focusWindow = global.display.focus_window;
    if (!focusWindow) {
        global.logError('No focused window');
        return;
    }

    // Get the display index instead of monitor
    return focusWindow.get_monitor();
}

function mapModifierSettingToModifierType(modifierSetting) {
    switch(modifierSetting) {
        case 'CTRL':
            return [Clutter.ModifierType.CONTROL_MASK];
        case 'ALT':
            return [Clutter.ModifierType.MOD1_MASK, Clutter.ModifierType.MOD5_MASK];
        case 'SUPER':
            return [Clutter.ModifierType.SUPER_MASK, Clutter.ModifierType.MOD4_MASK];
        case 'SHIFT':
            return [Clutter.ModifierType.SHIFT_MASK];
        default:
            return [];
    }
}

// The application class is only constructed once and is the main entry
// of the extension.
class Application {
    // the active grid editor
    #gridEditor = null;

    // the active drag session, if any (null between drags)
    #dragSession = null;

    #layoutIO;

    // the layout trees for each display
    #layouts = {};

    // the layout trees for each preset
    #presets = null;

    #signals = new SignalManager.SignalManager(null);

    #settings;

    #colors = DefaultColors;

    // short-lived overlay showing a layout after switching to it
    #layoutPreview = null;
    #layoutPreviewTimeoutId = 0;

    constructor(uuid) {
        this.#layoutIO = new LayoutIO(uuid);
        this.#connectWindowGrabs();

        this.#settings = new Settings.ExtensionSettings(this, uuid);
        this.#settings.bindProperty(Settings.BindingDirection.IN, 'hotkey', 'hotkey', this.#enableHotkey);

        for (const [key] of [...PositionHotkeys, ...LayoutHotkeys]) {
            this.#settings.bindProperty(Settings.BindingDirection.IN, key, key, this.#enableRegionHotkeys.bind(this));
        }

        this.#loadThemeColors();
        this.#enableHotkey();
        this.#enableRegionHotkeys();
    }

    destroy() {
        this.#disableHotkey();
        this.#disableRegionHotkeys();
        this.#hideLayoutPreview();
        this.#signals.disconnectAllSignals();
        this.#signals = null;

        if (this.#gridEditor) {
            this.#gridEditor.destroy();
            this.#gridEditor = null;
        }

        if (this.#dragSession) {
            this.#dragSession.finish();
            this.#dragSession = null;
        }
    }

    #loadThemeColors() {
        // hidden element to fetch the styling
        let stylingActor = new St.DrawingArea({
            style_class: 'tile-preview tile-hud',
            visible: false
        });
        global.stage.add_actor(stylingActor);

        let bgColor = stylingActor.get_theme_node().get_background_color();
        if (bgColor) {
            this.#colors.background = {
                r: bgColor.red / 255,
                g: bgColor.green / 255,
                b: bgColor.blue / 255,
                a: bgColor.alpha / 255
            };
        }

        let borderColor = stylingActor.get_theme_node().get_border_color(St.Side.TOP);
        if (borderColor) {
            this.#colors.border = {
                r: borderColor.red / 128,
                g: borderColor.green / 128,
                b: borderColor.blue / 128,
                a: borderColor.alpha / 128
            };
        }

        // add the snap style class to get the highlighted colors
        stylingActor.add_style_class_name('snap');

        let highlightColor = stylingActor.get_theme_node().get_background_color();
        if (highlightColor) {
            this.#colors.highlight = {
                r: highlightColor.red / 255,
                g: highlightColor.green / 255,
                b: highlightColor.blue / 255,
                a: highlightColor.alpha / 255
            };
        }

        stylingActor.remove_style_class_name('snap');

        global.stage.remove_actor(stylingActor);
    }

    #disableHotkey() {
        Main.keybindingManager.removeHotKey('fancytiles');
    }

    #enableHotkey() {
        this.#disableHotkey();
        Main.keybindingManager.addHotKey('fancytiles', this.#settings.settingsData.hotkey.value, this.#toggleEditor.bind(this));
    }

    #disableRegionHotkeys() {
        for (const [key] of [...PositionHotkeys, ...LayoutHotkeys]) {
            Main.keybindingManager.removeHotKey(`fancytiles-${key}`);
        }
    }

    #enableRegionHotkeys() {
        this.#disableRegionHotkeys();
        const s = this.#settings.settingsData;
        for (const [key, col, row] of PositionHotkeys) {
            const setting = s[key];
            if (!setting || !setting.value) continue;
            Main.keybindingManager.addHotKey(
                `fancytiles-${key}`,
                setting.value,
                () => this.#snapFocusedWindowToPosition(col, row));
        }
        for (const [key, presetIdx] of LayoutHotkeys) {
            const setting = s[key];
            if (!setting || !setting.value) continue;
            Main.keybindingManager.addHotKey(
                `fancytiles-${key}`,
                setting.value,
                () => this.#switchLayout(presetIdx));
        }
    }

    // The monitor to act on: the focused window's, otherwise the pointer's.
    #activeDisplay() {
        const window = global.display.focus_window;
        if (window && window.window_type === Meta.WindowType.NORMAL) {
            return window.get_monitor();
        }
        return global.display.get_current_monitor();
    }

    // Replace the layout of the active monitor with a user preset, save it,
    // and briefly show the new layout.
    #switchLayout(presetIdx) {
        // the editor owns the layout tree while open
        if (this.#gridEditor) return;

        const displayIdx = this.#activeDisplay();
        const workArea = getUsableScreenArea(displayIdx);
        if (!workArea) return;

        if (!this.#presets || this.#presets.length === 0) {
            this.#loadPresets();
        }
        const preset = this.#presets[presetIdx];
        if (!preset) return;

        // same as loading a preset in the editor: keep the current margins
        const layout = this.#readOrCreateLayoutForDisplay(displayIdx);
        const currentMargin = layout.isLeaf() ? 0 : layout.children[0].margin;
        layout.revert(preset.clone());
        layout.forSelfAndDescendants((node) => node.margin = currentMargin);
        layout.calculateRects(workArea.x, workArea.y, workArea.width, workArea.height);

        this.#layoutIO.saveLayoutForDisplay(displayIdx, layout);
        this.#showLayoutPreview(workArea, layout);
    }

    #showLayoutPreview(workArea, layout) {
        this.#hideLayoutPreview();

        const area = new St.DrawingArea({ reactive: false, can_focus: false });
        area.set_position(workArea.x, workArea.y);
        area.set_size(workArea.width, workArea.height);
        area.connect('repaint', (a) => {
            const cr = a.get_context();
            drawLayout(cr, layout, workArea, this.#colors);
            cr.$dispose();
        });
        Main.uiGroup.add_actor(area);
        this.#layoutPreview = area;

        this.#layoutPreviewTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, LayoutPreviewDuration, () => {
            this.#layoutPreviewTimeoutId = 0;
            this.#hideLayoutPreview();
            return GLib.SOURCE_REMOVE;
        });
    }

    #hideLayoutPreview() {
        if (this.#layoutPreviewTimeoutId) {
            GLib.source_remove(this.#layoutPreviewTimeoutId);
            this.#layoutPreviewTimeoutId = 0;
        }
        if (this.#layoutPreview) {
            Main.uiGroup.remove_actor(this.#layoutPreview);
            this.#layoutPreview.destroy();
            this.#layoutPreview = null;
        }
    }

    // Snap the focused window to the region in the given row and column of
    // its monitor's layout, counted from the upper left corner. Rows are the
    // distinct top edges of the regions; a region spanning several rows
    // belongs to each of them. Shortcuts beyond the layout's grid do nothing.
    #snapFocusedWindowToPosition(col, row) {
        // the editor mutates the layout tree; don't interfere with it
        if (this.#gridEditor) return;

        const window = global.display.focus_window;
        if (!window || window.window_type !== Meta.WindowType.NORMAL) return;

        const displayIdx = window.get_monitor();
        const workArea = getUsableScreenArea(displayIdx);
        if (!workArea) return;

        const layout = this.#readOrCreateLayoutForDisplay(displayIdx);
        layout.calculateRects(workArea.x, workArea.y, workArea.width, workArea.height);

        const region = regionAtGridCell(layout.findAllNodes(n => n.isLeaf()), col, row);
        if (!region) return;

        snapToRect(window, region.snapRect());
    }

    #saveLayouts() {
        for (let key in this.#layouts) {
            this.#layoutIO.saveLayoutForDisplay(key, this.#layouts[key]);
        }
        // save user presets
        for (let i = 0; i < 4; i++) {
            this.#layoutIO.saveLayoutForPreset(i, this.#presets[i]);
        }
    }

    #toggleEditor() {
        if (this.#gridEditor) {
            this.#closeEditor();
        } else {
            this.#openEditor();
        }
    }

    #loadPresets() {
        // load all user presets
        let userPresets = [];
        for (let i = 0; i < 4; i++) {
            const preset = this.#layoutIO.loadLayoutForPreset(i) || new LayoutNode(0);
            userPresets.push(preset);
        }

        // load the system preset
        this.#presets = [
            ...userPresets,
            LayoutOf2x2.clone(),
            LayoutOf3x2.clone(),
            LayoutOf2x3.clone(),
            LayoutOf3x3.clone()
        ];
    }

    #openEditor() {
        const displayIdx = getFocusedDisplay();
        if (typeof displayIdx !== 'number') {
            global.logError('No focused display');
            return;
        }

        let layout = this.#readOrCreateLayoutForDisplay(displayIdx);

        if (!this.#presets || this.#presets.length === 0) {
            this.#loadPresets();
        }

        const showGuideLines = this.#settings.settingsData.showGuideLines.value;

        this.#gridEditor = new GridEditor(
            displayIdx,
            layout,
            this.#colors,
            this.#closeEditor.bind(this),
            this.#presets,
            showGuideLines
        );
    }

    #closeEditor() {
        if (this.#gridEditor) {
            this.#gridEditor.destroy();
            this.#gridEditor = null;
            this.#saveLayouts();
        }
    }

    // read the layout from the configuration file, or set the default
    #readOrCreateLayoutForDisplay(displayIdx, defaultLayout = LayoutOf2x2.clone()) {
        if (this.#layouts[displayIdx]) {
            return this.#layouts[displayIdx];
        }

        let tree = this.#layoutIO.loadLayoutForDisplay(displayIdx);
        if (!tree) {
            tree = defaultLayout;
        }
        this.#layouts[displayIdx] = tree;
        return tree;
    }

    #connectWindowGrabs() {
        this.#signals.connect(global.display, 'grab-op-begin',
            (display, screen, window, op) => this.#onGrabBegin(window, op));
        this.#signals.connect(global.display, 'grab-op-end',
            (display, screen, window, op) => this.#onGrabEnd(window, op));
    }

    #onGrabBegin(window, op) {
        if (op !== Meta.GrabOp.MOVING || window.window_type !== Meta.WindowType.NORMAL) return;

        // A grab-begin while a session is alive is our own restart landing.
        if (this.#dragSession) {
            this.#dragSession.onGrabRestart(window);
            return;
        }

        // Fresh drag.
        this.#loadThemeColors();
        this.#dragSession = new DragSession({
            window,
            layoutFor: (i) => this.#readOrCreateLayoutForDisplay(i, LayoutOf2x2.clone()),
            options: this.#snapshotDragOptions(),
        });
    }

    #onGrabEnd(window, op) {
        if (!this.#dragSession) return;
        if (op !== Meta.GrabOp.MOVING || window.window_type !== Meta.WindowType.NORMAL) return;

        if (this.#dragSession.tryRestart()) return;  // session continues

        this.#dragSession.finish();
        this.#dragSession = null;
    }

    #snapshotDragOptions() {
        const s = this.#settings.settingsData;
        return {
            enableSnappingModifiers: mapModifierSettingToModifierType(s.enableSnappingModifiers.value),
            enableMultiSnappingModifiers: mapModifierSettingToModifierType(s.enableMultiSnappingModifiers.value),
            mergeAdjacentOnHover: s.mergeAdjacentOnHover.value,
            mergingRadius: s.mergingRadius.value,
            activateWithNonPrimaryButton: s.activateWithNonPrimaryButton.value,
            autoStartSnapping: s.autoStartSnapping.value,
            unmaximizeOnDrag: s.unmaximizeOnDrag.value,
        };
    }
}

module.exports = { Application, LayoutOf2x2 };
