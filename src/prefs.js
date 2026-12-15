/**
 * Stage Manager - Preferences UI
 */

import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import { ExtensionPreferences, gettext as _ } from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';
import * as Config from 'resource:///org/gnome/Shell/Extensions/js/misc/config.js';


export default class StageManagerPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();

        // ── Behavior Page ──
        const behaviorPage = new Adw.PreferencesPage({
            title: _('Behavior'),
            icon_name: 'preferences-system-symbolic',
        });
        window.add(behaviorPage);

        const maxGroup = new Adw.PreferencesGroup({
            title: _('Maximize Behaviour'),
            description: _('What happens when a window is maximized'),
        });
        behaviorPage.add(maxGroup);

        // One enum instead of two switches: the old pair both answered "maximize"
        // and one silently won, so the exclusion is now structural.
        const maxRow = new Adw.ActionRow({
            title: _('When a Window Is Maximized'),
            subtitle: _('Unmaximizing always returns the window, whatever this is set to'),
        });
        const maxKeys = ['none', 'workspace', 'stage'];
        const maxLabels = [
            _('Do nothing'),
            _('Move it to a new workspace'),
            _('Give it its own stage'),
        ];
        const maxDropdown = new Gtk.DropDown({
            model: Gtk.StringList.new(maxLabels),
            valign: Gtk.Align.CENTER,
        });
        maxDropdown.set_selected(Math.max(0, maxKeys.indexOf(settings.get_string('maximize-behavior'))));
        maxDropdown.connect('notify::selected', () => {
            settings.set_string('maximize-behavior', maxKeys[maxDropdown.get_selected()] || 'none');
        });
        maxRow.add_suffix(maxDropdown);
        maxGroup.add(maxRow);

        // Stage Sidebar
        const sideGroup = new Adw.PreferencesGroup({
            title: _('Stage Manager Sidebar'),
            description: _('Thumbnail cards for your inactive stages, at the screen edge'),
        });
        behaviorPage.add(sideGroup);

        const autoHideSwitch = new Adw.SwitchRow({
            title: _('Auto-hide Sidebar'),
            subtitle: _('Off = always visible (macOS default). On = hover to reveal.'),
        });
        settings.bind('sidebar-auto-hide', autoHideSwitch, 'active', Gio.SettingsBindFlags.DEFAULT);
        sideGroup.add(autoHideSwitch);

        const reserveSwitch = new Adw.SwitchRow({
            title: _('Reserve Space for Sidebar'),
            subtitle: _('Maximized windows stop at the sidebar instead of being covered. Needs auto-hide off.'),
        });
        settings.bind('sidebar-reserve-space', reserveSwitch, 'active', Gio.SettingsBindFlags.DEFAULT);
        sideGroup.add(reserveSwitch);

        const contentGroup = new Adw.PreferencesGroup({
            title: _('Sidebar Content'),
        });
        behaviorPage.add(contentGroup);

        const modeRow = new Adw.ActionRow({
            title: _('Card Grouping'),
            subtitle: _('Groups = Stage Manager (swap), Apps = per-app (focus), Workspaces, All Windows'),
        });
        const modeKeys = ['groups', 'apps', 'workspaces', 'all-windows'];
        const modeLabels = [
            _('Groups (Stage Manager)'),
            _('Apps (per-app focus)'),
            _('Workspaces'),
            _('All Windows (every workspace)'),
        ];
        const modeDropdown = new Gtk.DropDown({
            model: Gtk.StringList.new(modeLabels),
            valign: Gtk.Align.CENTER,
        });
        // Sync setting → dropdown
        const modeVal = settings.get_string('sidebar-mode');
        modeDropdown.set_selected(Math.max(0, modeKeys.indexOf(modeVal)));
        // Sync dropdown → setting
        modeDropdown.connect('notify::selected', () => {
            const sel = modeDropdown.get_selected();
            settings.set_string('sidebar-mode', modeKeys[sel] || 'groups');
        });
        modeRow.add_suffix(modeDropdown);
        contentGroup.add(modeRow);

        const iconSwitch = new Adw.SwitchRow({
            title: _('Show App Icons'),
            subtitle: _('Display app icons overlapping the lower corner of thumbnails'),
        });
        settings.bind('show-app-icons', iconSwitch, 'active', Gio.SettingsBindFlags.DEFAULT);
        contentGroup.add(iconSwitch);

        const groupCountSwitch = new Adw.SwitchRow({
            title: _('Show Window Count Badge'),
            subtitle: _('Show number of windows on group thumbnails'),
        });
        settings.bind('show-group-count', groupCountSwitch, 'active', Gio.SettingsBindFlags.DEFAULT);
        contentGroup.add(groupCountSwitch);

        const showCurrentWsSwitch = new Adw.SwitchRow({
            title: _('Show Current Workspace'),
            subtitle: _('In workspace mode, also show the current workspace card'),
        });
        settings.bind('show-workspace-current', showCurrentWsSwitch, 'active', Gio.SettingsBindFlags.DEFAULT);
        contentGroup.add(showCurrentWsSwitch);

        // Smart Visibility
        const smartGroup = new Adw.PreferencesGroup({
            title: _('Smart Visibility'),
            description: _('Automatically show the sidebar based on desktop state'),
        });
        behaviorPage.add(smartGroup);

        const emptyWsSwitch = new Adw.SwitchRow({
            title: _('Show on Empty Desktop'),
            subtitle: _('Always show sidebar when all windows on the current workspace are minimized'),
        });
        settings.bind('show-on-empty-workspace', emptyWsSwitch, 'active', Gio.SettingsBindFlags.DEFAULT);
        smartGroup.add(emptyWsSwitch);

        // Shortcuts
        const shortcutGroup = new Adw.PreferencesGroup({
            title: _('Shortcuts'),
            description: _('No shortcut is set by default. Click Set to choose one — it takes effect immediately, no restart needed.'),
        });
        behaviorPage.add(shortcutGroup);

        this._addShortcutRow(shortcutGroup, settings, 'toggle-sidebar',
            _('Toggle Sidebar'),
            _('Reveal or hide the sidebar without moving the mouse to the screen edge'));

        // ── Appearance Page ──
        const lookPage = new Adw.PreferencesPage({
            title: _('Appearance'),
            icon_name: 'applications-graphics-symbolic',
        });
        window.add(lookPage);

        const sizeGroup = new Adw.PreferencesGroup({ title: _('Dimensions') });
        lookPage.add(sizeGroup);

        this._addSliderRow(sizeGroup, settings, 'sidebar-width',
            _('Card Size'), _('Adjusts the sidebar width and scales all cards proportionally'), 120, 400, ' px');
        this._addSpinRow(sizeGroup, settings, 'edge-trigger-width',
            _('Edge Trigger Width'), _('Hot zone at screen edge (pixels)'), 1, 20, 1);
        this._addSpinRow(sizeGroup, settings, 'edge-trigger-delay',
            _('Edge Trigger Delay'),
            _('Pointer must rest on the edge this long before the sidebar opens (ms, 0 = instant)'),
            0, 1000, 50);

        const stackGroup = new Adw.PreferencesGroup({
            title: _('Stack Layout'),
        });
        lookPage.add(stackGroup);

        const stackPosRow = new Adw.ActionRow({
            title: _('Panel Position'),
            subtitle: _('Screen edge the stack sidebar attaches to. Bottom lays the cards out as a horizontal strip.'),
        });
        const stackPosKeys = ['left', 'right', 'bottom'];
        const stackPosLabels = [_('Left'), _('Right'), _('Bottom')];
        const stackPosDropdown = new Gtk.DropDown({
            model: Gtk.StringList.new(stackPosLabels),
            valign: Gtk.Align.CENTER,
        });
        const stackPosVal = settings.get_string('stack-panel-position');
        stackPosDropdown.set_selected(Math.max(0, stackPosKeys.indexOf(stackPosVal)));
        stackPosDropdown.connect('notify::selected', () => {
            const sel = stackPosDropdown.get_selected();
            settings.set_string('stack-panel-position', stackPosKeys[sel] || 'left');
        });
        stackPosRow.add_suffix(stackPosDropdown);
        stackGroup.add(stackPosRow);

        const cardGroup = new Adw.PreferencesGroup({ title: _('Cards') });
        lookPage.add(cardGroup);

        this._addSpinRow(cardGroup, settings, 'card-base-scale',
            _('Card Base Scale'), _('Default card size percentage (40-100)'), 40, 100, 5);
        this._addSpinRow(cardGroup, settings, 'card-opacity',
            _('Card Opacity'), _('Opacity at rest (10–100%). The hovered card reaches 100%.'), 10, 100, 1);
        this._addSpinRow(cardGroup, settings, 'perspective-angle',
            _('Perspective Angle'), _('3D rotation in degrees (0 = flat)'), 0, 45, 1);

        const animGroup = new Adw.PreferencesGroup({ title: _('Animation') });
        lookPage.add(animGroup);

        this._addSliderRow(animGroup, settings, 'card-magnification',
            _('Magnification'), _('How much cards and workspace titles grow on hover'), 0, 100, '%');
        this._addSpinRow(animGroup, settings, 'animation-duration',
            _('Animation Duration'), _('Slide speed in milliseconds'), 0, 1000, 25);
        this._addSpinRow(animGroup, settings, 'auto-hide-delay',
            _('Hide Delay'), _('Delay before hiding after mouse leaves (ms)'), 100, 5000, 100);

        // ── About & Logs Page ──
        const aboutPage = new Adw.PreferencesPage({
            title: _('About'),
            icon_name: 'dialog-information-symbolic',
        });
        window.add(aboutPage);

        const infoGroup = new Adw.PreferencesGroup({ title: _('Stage Manager') });
        aboutPage.add(infoGroup);

        const versionRow = new Adw.ActionRow({
            title: _('Version'),
            subtitle: this.metadata['version-name'] || '1.4.0',
        });
        infoGroup.add(versionRow);

        const gnomeRow = new Adw.ActionRow({
            title: _('GNOME Shell'),
            subtitle: this._getGnomeVersion(),
        });
        infoGroup.add(gnomeRow);

        const sessionRow = new Adw.ActionRow({
            title: _('Session Type'),
            subtitle: GLib.getenv('XDG_SESSION_TYPE') || _('unknown'),
        });
        infoGroup.add(sessionRow);

        // Project links — the repo URL comes from metadata.json so it stays in
        // step with what EGO shows on the extension's page.
        const repoUrl = this.metadata.url || 'https://github.com/blessonkb/gnome-stage-manager';
        const linkGroup = new Adw.PreferencesGroup({
            title: _('Project'),
            description: _('Stage Manager Custom on GitHub'),
        });
        aboutPage.add(linkGroup);

        linkGroup.add(this._addLinkRow(_('Repository'),
            _('Browse the source, licence and commit history'), repoUrl, _('Open')));

        // Logs section
        const logGroup = new Adw.PreferencesGroup({
            title: _('Extension Logs'),
            description: _('Recent errors from this extension (for bug reports)'),
        });
        aboutPage.add(logGroup);

        const showLogsRow = new Adw.ActionRow({
            title: _('Show Logs'),
            subtitle: _('The journal is read only when you ask for it'),
        });
        const showLogsBtn = new Gtk.Button({
            label: _('Show'),
            valign: Gtk.Align.CENTER,
        });
        showLogsRow.add_suffix(showLogsBtn);
        logGroup.add(showLogsRow);

        const logView = new Gtk.TextView({
            editable: false,
            monospace: true,
            wrap_mode: Gtk.WrapMode.WORD_CHAR,
            vexpand: true,
        });
        logView.set_size_request(-1, 200);

        const scrollWin = new Gtk.ScrolledWindow({
            hscrollbar_policy: Gtk.PolicyType.AUTOMATIC,
            vscrollbar_policy: Gtk.PolicyType.AUTOMATIC,
            min_content_height: 200,
        });
        scrollWin.set_child(logView);

        const logRow = new Adw.PreferencesRow();
        logRow.set_child(scrollWin);
        logGroup.add(logRow);

        // Not loaded on open — spawning `journalctl` unprompted is an EGO reviewer objection.
        logView.get_buffer().set_text(
            _('Press Refresh to load recent log messages.'), -1);

        // Refresh button
        const refreshRow = new Adw.ActionRow({ title: _('Refresh Logs') });
        const refreshBtn = new Gtk.Button({
            label: _('Refresh'),
            valign: Gtk.Align.CENTER,
        });
        refreshBtn.connect('clicked', () => this._loadLogs(logView));
        refreshRow.add_suffix(refreshBtn);
        logGroup.add(refreshRow);

        // Copy button
        const copyRow = new Adw.ActionRow({ title: _('Copy Logs') });
        const copyBtn = new Gtk.Button({
            label: _('Copy to Clipboard'),
            valign: Gtk.Align.CENTER,
        });
        copyBtn.connect('clicked', () => {
            const buf = logView.get_buffer();
            const [start, end] = [buf.get_start_iter(), buf.get_end_iter()];
            const text = buf.get_text(start, end, false);
            const clipboard = logView.get_clipboard();
            if (clipboard)
                clipboard.set(text);
        });
        copyRow.add_suffix(copyBtn);
        logGroup.add(copyRow);

        // Hidden until asked for; the first reveal is also what triggers the
        // journal read, so opening preferences never spawns a subprocess.
        [logRow, refreshRow, copyRow].forEach(r => { r.visible = false; });
        showLogsBtn.connect('clicked', () => {
            const showing = !logRow.visible;
            [logRow, refreshRow, copyRow].forEach(r => { r.visible = showing; });
            showLogsBtn.label = showing ? _('Hide') : _('Show');
            if (showing) this._loadLogs(logView);
        });

        // Reset — destructive, so it sits last and asks first.
        const resetGroup = new Adw.PreferencesGroup({
            title: _('Reset'),
            description: _('Return every Stage Manager preference to its default'),
        });
        aboutPage.add(resetGroup);

        const resetRow = new Adw.ActionRow({
            title: _('Reset All Settings'),
            subtitle: _('Layout, sidebar, cards, shortcuts and merged groups'),
        });
        const resetBtn = new Gtk.Button({
            label: _('Reset'),
            valign: Gtk.Align.CENTER,
            css_classes: ['destructive-action'],
        });
        resetBtn.connect('clicked', () => this._confirmReset(window, settings));
        resetRow.add_suffix(resetBtn);
        resetGroup.add(resetRow);
    }

    /** An ActionRow whose suffix button opens `uri` in the default browser. */
    _addLinkRow(title, subtitle, uri, label) {
        const row = new Adw.ActionRow({ title, subtitle });
        const button = new Gtk.LinkButton({
            label,
            uri,
            valign: Gtk.Align.CENTER,
        });
        row.add_suffix(button);
        return row;
    }

    /** Ask before wiping settings — a reset is not undoable. */
    _confirmReset(window, settings) {
        const dialog = new Adw.AlertDialog({
            heading: _('Reset All Settings?'),
            body: _('Every preference returns to its default, including merged groups and keyboard shortcuts. This cannot be undone.'),
        });
        dialog.add_response('cancel', _('Cancel'));
        dialog.add_response('reset', _('Reset'));
        dialog.set_response_appearance('reset', Adw.ResponseAppearance.DESTRUCTIVE);
        dialog.set_default_response('cancel');
        dialog.set_close_response('cancel');
        dialog.connect('response', (_d, response) => {
            if (response === 'reset') {
                for (const key of settings.settings_schema.list_keys())
                    settings.reset(key);
            }
        });
        dialog.present(window);
    }

    _addSliderRow(group, settings, key, title, subtitle, min, max, unit) {
        const row = new Adw.ActionRow({ title, subtitle });
        const slider = Gtk.Scale.new_with_range(Gtk.Orientation.HORIZONTAL, min, max, 1);
        slider.width_request = 180;
        slider.valign = Gtk.Align.CENTER;
        slider.draw_value = true;
        slider.set_format_value_func((_scale, value) => `${Math.round(value)}${unit}`);
        settings.bind(key, slider.get_adjustment(), 'value', Gio.SettingsBindFlags.DEFAULT);
        row.add_suffix(slider);
        row.activatable_widget = slider;
        group.add(row);
    }

    _addSpinRow(group, settings, key, title, subtitle, min, max, step) {
        const row = new Adw.ActionRow({ title, subtitle });
        const adj = new Gtk.Adjustment({
            lower: min, upper: max,
            step_increment: step, page_increment: step * 5,
        });
        const spin = new Gtk.SpinButton({ adjustment: adj, valign: Gtk.Align.CENTER });
        settings.bind(key, spin, 'value', Gio.SettingsBindFlags.DEFAULT);
        row.add_suffix(spin);
        group.add(row);
    }

    _addShortcutRow(group, settings, key, title, subtitle) {
        const row = new Adw.ActionRow({ title, subtitle });

        const label = new Gtk.ShortcutLabel({
            disabled_text: _('Disabled'),
            valign: Gtk.Align.CENTER,
        });
        const refreshLabel = () => {
            const accels = settings.get_strv(key);
            label.set_accelerator(accels.length > 0 ? accels[0] : '');
        };
        refreshLabel();
        const settingsId = settings.connect(`changed::${key}`, refreshLabel);
        row.connect('destroy', () => settings.disconnect(settingsId));

        const setBtn = new Gtk.Button({
            label: _('Set'),
            valign: Gtk.Align.CENTER,
        });
        setBtn.connect('clicked', () => this._captureShortcut(setBtn.get_root(), settings, key));

        const clearBtn = new Gtk.Button({
            icon_name: 'edit-clear-symbolic',
            valign: Gtk.Align.CENTER,
            tooltip_text: _('Clear shortcut'),
        });
        clearBtn.connect('clicked', () => settings.set_strv(key, []));

        row.add_suffix(label);
        row.add_suffix(setBtn);
        row.add_suffix(clearBtn);
        group.add(row);
    }

    _captureShortcut(parent, settings, key) {
        // Adw.MessageDialog is deprecated in favor of Adw.AlertDialog (1.6+) — prefer it when available.
        const useAlert = typeof Adw.AlertDialog === 'function';
        const dialog = useAlert
            ? new Adw.AlertDialog({
                heading: _('Press shortcut'),
                body: _('Press the key combination you want to use, or Escape to cancel.'),
            })
            : new Adw.MessageDialog({
                transient_for: parent,
                modal: true,
                heading: _('Press shortcut'),
                body: _('Press the key combination you want to use, or Escape to cancel.'),
            });
        dialog.add_response('cancel', _('Cancel'));

        const controller = new Gtk.EventControllerKey();
        controller.connect('key-pressed', (_c, keyval, _kc, state) => {
            // Ignore modifier-only presses.
            if (this._isModifierKey(keyval)) return Gdk.EVENT_PROPAGATE;

            const mask = state & Gtk.accelerator_get_default_mod_mask();
            if (keyval === Gdk.KEY_Escape && mask === 0) {
                dialog.close();
                return Gdk.EVENT_STOP;
            }

            const accel = Gtk.accelerator_name(keyval, mask);
            if (accel && accel.length > 0) {
                settings.set_strv(key, [accel]);
                dialog.close();
            }
            return Gdk.EVENT_STOP;
        });
        dialog.add_controller(controller);
        if (useAlert) dialog.present(parent);
        else dialog.present();
    }

    _isModifierKey(keyval) {
        return keyval === Gdk.KEY_Control_L || keyval === Gdk.KEY_Control_R ||
               keyval === Gdk.KEY_Shift_L   || keyval === Gdk.KEY_Shift_R   ||
               keyval === Gdk.KEY_Alt_L     || keyval === Gdk.KEY_Alt_R     ||
               keyval === Gdk.KEY_Super_L   || keyval === Gdk.KEY_Super_R   ||
               keyval === Gdk.KEY_Meta_L    || keyval === Gdk.KEY_Meta_R    ||
               keyval === Gdk.KEY_Hyper_L   || keyval === Gdk.KEY_Hyper_R;
    }

    _getGnomeVersion() {
        return Config.PACKAGE_VERSION || _('unknown');
    }

    /** Read this extension's recent log lines out of the journal (Refresh button
     *  only) — no GIO API for the journal, so an async read-only subprocess is unavoidable. */
    _loadLogs(textView) {
        const buf = textView.get_buffer();
        let proc;
        try {
            // Matches both '[stage-manager] …' lines and the shell's own UUID-quoted errors.
            proc = Gio.Subprocess.new(
                ['journalctl', '--user', '-b', '--no-pager', '-n', '50',
                 '-g', 'stage.?manager'],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE
            );
        } catch (_e) {
            buf.set_text(`${_('Could not load logs. Run manually:')}\njournalctl --user -b -g stage-manager`, -1);
            return;
        }
        proc.communicate_utf8_async(null, null, (p, res) => {
            let text = '';
            try {
                const [, stdout] = p.communicate_utf8_finish(res);
                text = (stdout || '').trim();
            } catch (_e) { /* leave text empty */ }
            buf.set_text(text || _('No recent logs found.'), -1);
        });
    }
}
