/**
 * Stage Manager — macOS-style window grouping sidebar for GNOME Shell (46+, ESM).
 */

import Gio from 'gi://Gio';
import Meta from 'gi://Meta';
import St from 'gi://St';
import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Graphene from 'gi://Graphene';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { Extension, gettext as _, ngettext } from 'resource:///org/gnome/shell/extensions/extension.js';


// Stage coordinates are PHYSICAL pixels, so every logical length below (and
// every user-facing "pixel" setting) is multiplied by scale_factor before use.
const THUMB_W = 170;   // reference width: sets the fan-out ratio and fallback aspect
const THUMB_H = 110;
const ICON_SIZE = 36;
const MAX_GROUPS = 8;
const BELL_SIGMA = 0.9;   // tight: only 1-2 neighbors affected
const MAX_STACK = 3;
const STACK_H = 14;   // horizontal fan-out at THUMB_W; scaled proportionally
const STACK_V = 4;    // vertical offset at THUMB_W; scaled proportionally
// Safety floor only; must stay below the narrowest fit the settings allow (~57px)
// or it fights _thumbSize()'s own fit.
const MIN_THUMB_W = 48;
// Match horizontal padding in a column and vertical padding in the bottom row.
const CARD_PAD_X = 14;
const CARD_PAD_Y = 8;
const CARD_MARGIN = 8;    // breathing room between the card and the panel edges
const SCROLL_STEP = 55;   // wheel travel per notch
// Clamp window shape so an extreme window (sliver, ultrawide) can't produce an absurd card.
const THUMB_ASPECT_MIN = 0.7;
const THUMB_ASPECT_MAX = 2.4;
const CARD_HOVER_OPACITY = 255;   // fully opaque at the centre of the bell curve
// Fallback stills are full-resolution textures, so only a handful are kept.
const MAX_SNAPSHOTS = 8;
const KEYBIND_NAME = 'toggle-sidebar';
const WORKSPACE_NAMES_KEY = 'workspace-names';
const APP_DRAG_THRESHOLD = 18;    // logical px — past this, a press+release is a drag, not a click
// Last-resort geometry when the compositor reports no monitor at all (see _getMon).
const MON_FALLBACK = { x: 0, y: 0, width: 1920, height: 1080, index: 0 };


// ─── Helpers ────────────────────────────────────────────────────────────────

/** Primary monitor, from Meta.Display — Main.layoutManager.primaryMonitor is
 *  empty under gnome-remote-desktop (issue #8). Always carries `index`, which
 *  _fullscreen() needs. Never returns null. */
function _getMon() {
    const display = global.display;
    const primary = display.get_primary_monitor();
    const index = primary >= 0 ? primary : 0;   // -1 before the config is read

    if (display.get_n_monitors() > index) {
        const rect = display.get_monitor_geometry(index);
        return { x: rect.x, y: rect.y, width: rect.width, height: rect.height, index };
    }
    return Main.layoutManager.primaryMonitor ?? MON_FALLBACK;
}


function _isNormal(win) {
    if (!win) return false;
    if (win.get_window_type() !== Meta.WindowType.NORMAL) return false;
    if (win.skip_taskbar || win.is_attached_dialog()) return false;
    if (win.is_always_on_all_workspaces()) return false;
    return true;
}

function _nullCloneSources(actor) {
    if (!actor) return;
    if (actor instanceof Clutter.Clone)
        actor.set_source(null);
    for (const child of actor.get_children?.() ?? [])
        _nullCloneSources(child);
}

function _bellCurve(dist, sigma) {
    return Math.exp(-(dist * dist) / (2 * sigma * sigma));
}

// CSS rounds the background. Mask the live window pixels at the same corners.
const PreviewCorners = GObject.registerClass(
class StageManagerPreviewCorners extends Shell.GLSLEffect {
    _init(width, height) {
        super._init();
        this.set_uniform_float(this.get_uniform_location('previewSize'), 2, [width, height]);
    }

    vfunc_build_pipeline() {
        this.add_glsl_snippet(Cogl.SnippetHook.FRAGMENT, 'uniform vec2 previewSize;', `
            vec2 p = abs(cogl_tex_coord_in[0].xy - 0.5) * previewSize;
            vec2 corner = max(p - previewSize * 0.5 + 9.0, 0.0);
            cogl_color_out *= 1.0 - smoothstep(8.0, 9.0, length(corner));
        `, false);
    }
});

/** Group windows by app ('apps' mode). Merged apps (drag-to-merge) fold into
 *  one group; every group carries `key` and `apps` so callers never branch. */
function _groupByApp(workspace, focusedWindow, mergeMap = new Map()) {
    const tracker = Shell.WindowTracker.get_default();
    const appMap = new Map();

    const allWins = workspace.list_windows().filter(w => _isNormal(w));
    const sorted = allWins.sort((a, b) =>
        (b.get_user_time() || 0) - (a.get_user_time() || 0)
    );

    let activeAppId = null;
    if (focusedWindow) {
        const fa = tracker.get_window_app(focusedWindow);
        if (fa) activeAppId = fa.get_id();
    }

    for (const win of sorted) {
        const app = tracker.get_window_app(win);
        if (!app) continue;
        const id = app.get_id();
        if (id === activeAppId) continue;

        if (!appMap.has(id))
            appMap.set(id, { app, windows: [] });
        appMap.get(id).windows.push(win);
    }

    const byGroup = new Map(); // resolved key -> { apps: [], windows: [] }
    for (const [appId, entry] of appMap) {
        const key = mergeMap.get(appId) ?? appId;
        if (!byGroup.has(key)) byGroup.set(key, { apps: [], windows: [] });
        const bucket = byGroup.get(key);
        bucket.apps.push(entry.app);
        bucket.windows.push(...entry.windows);
    }

    return [...byGroup.entries()].map(([key, g]) =>
        ({ key, app: g.apps[0], apps: g.apps, windows: g.windows }));
}


// ─── MaximizeToWorkspace ────────────────────────────────────────────────────

class MaximizeToWorkspace {
    constructor(settings) {
        this._settings = settings;
        this._sigSources = new Set();
        this._timers = [];
        this._moved = new Set();
        // win → origin Meta.Workspace, never an index — mutter reaps empty
        // workspaces, so a stored index can end up pointing at the wrong one.
        this._origin = new Map();
    }

    enable() {
        this._sig(global.window_manager, 'size-change', this._onSize.bind(this));
        this._sig(global.window_manager, 'destroy', (_wm, actor) => {
            const w = actor?.meta_window;
            if (w) {
                this._moved.delete(w);
                this._origin.delete(w);
            }
        });
    }

    disable() {
        this._sigSources.forEach(o => o.disconnectObject(this));
        this._sigSources.clear();
        this._timers.splice(0).forEach(id => GLib.source_remove(id));
        this._moved.clear();
        this._origin.clear();
    }

    _sig(o, s, cb) {
        o.connectObject(s, cb, this);
        this._sigSources.add(o);
    }

    /** Drop an id from this._timers once its source is gone. Every timeout is
     *  pushed to that array at creation so disable() can loop over the rest. */
    _untrackTimer(id) {
        const i = this._timers.indexOf(id);
        if (i >= 0) this._timers.splice(i, 1);
    }

    /** True while `ws` is still one of the live workspaces. */
    _workspaceAlive(ws) {
        if (!ws) return false;
        const wsm = global.workspace_manager;
        for (let i = 0; i < wsm.get_n_workspaces(); i++) {
            if (wsm.get_workspace_by_index(i) === ws) return true;
        }
        return false;
    }

    _onSize(_wm, actor, change) {
        const win = actor.meta_window;
        if (!win || !_isNormal(win)) return;

        if (change === Meta.SizeChange.MAXIMIZE) {
            // Only the outbound move is opt-in — a window already parked must
            // still be able to return even if the setting was since changed.
            if (this._settings.get_string('maximize-behavior') !== 'workspace') return;
            this._handleMaximize(win);
        } else if (change === Meta.SizeChange.UNMAXIMIZE) {
            this._handleUnmaximize(win);
        }
    }

    _handleMaximize(win) {
        if (this._moved.has(win)) return;

        const wsm = global.workspace_manager;
        const ci = wsm.get_active_workspace_index();
        const cws = wsm.get_workspace_by_index(ci);
        const siblings = cws.list_windows().filter(w => w !== win && _isNormal(w) && !w.minimized);
        if (siblings.length === 0) return;

        let ti = -1;
        for (let i = 0; i < wsm.get_n_workspaces(); i++) {
            if (i === ci) continue;
            if (wsm.get_workspace_by_index(i).list_windows().filter(w => w !== win && _isNormal(w)).length === 0) {
                ti = i; break;
            }
        }
        if (ti === -1) {
            wsm.append_new_workspace(false, global.get_current_time());
            ti = wsm.get_n_workspaces() - 1;
        }
        if (ti === ci) return;

        this._moved.add(win);
        this._origin.set(win, cws);
        win.change_workspace_by_index(ti, false);
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 50, () => {
            this._untrackTimer(id);
            const ws = wsm.get_workspace_by_index(ti);
            if (ws) { ws.activate(global.get_current_time()); win.activate(global.get_current_time()); }
            return GLib.SOURCE_REMOVE;
        });
        this._timers.push(id);
    }

    _handleUnmaximize(win) {
        const originWs = this._origin.get(win);
        if (!originWs) return;

        this._origin.delete(win);
        this._moved.delete(win);

        // The origin may be gone entirely (user closed all its windows and
        // mutter reaped it), in which case leave the window where it is.
        if (!this._workspaceAlive(originWs)) return;
        if (win.get_workspace() === originWs) return;

        win.change_workspace(originWs);
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 50, () => {
            this._untrackTimer(id);
            if (this._workspaceAlive(originWs)) {
                originWs.activate(global.get_current_time());
                win.activate(global.get_current_time());
            }
            return GLib.SOURCE_REMOVE;
        });
        this._timers.push(id);
    }
}


// ─── StageSidebar ───────────────────────────────────────────────────────────

function _workspaceName(settings, index) {
    return settings?.get_strv(WORKSPACE_NAMES_KEY)[index] ||
        _('Workspace %d').replace('%d', `${index + 1}`);
}

class StageSidebar {
    constructor(settings, workspaceSettings = null) {
        this._settings = settings;
        this._workspaceSettings = workspaceSettings;
        this._sigSources = new Set();      // persistent signal sources (cleared in disable)
        this._cardSigSources = new Set();  // per-card signal sources (cleared each refresh)
        this._cards = [];
        this._panel = null;
        this._edge = null;
        this._box = null;
        this._scroll = null;
        this._preview = null;
        this._timers = [];               // every live timeout id (drained in disable)
        this._hoverTimer = null;
        this._refreshTimer = null;
        this._hideTimer = null;
        this._swapTimer = null;
        this._edgeTimer = null;          // pointer-dwell before an edge reveal
        this._visible = false;
        this._hoveredIdx = -1;
        this._scrollTarget = null;
        this._keybindingAdded = false;

        // Cached HiDPI / theme state — recomputed on relevant signals.
        this._scaleFactor = 1;
        this._themeClass = '';     // '' (dark default) or 'light'

        // Group tracking ('groups' mode) — every group carries its workspace, so
        // a stage never pulls in or minimizes windows from another workspace.
        this._groups = [];          // [{ id, ws, windows: Set }]
        this._activeIds = new Map();   // Meta.Workspace → active group id
        this._nextGid = 0;

        // Windows whose next minimize/unminimize was caused by us during a swap
        // (consumed by the handlers, so it's never mistaken for the user's own action).
        this._expectMinimize = new Set();
        this._expectUnminimize = new Set();

        this._signature = null;     // fingerprint of what is currently rendered

        // Chrome registration state — the panel is re-registered when its
        // struts setting changes (see _applyChrome).
        this._chromeAdded = false;
        this._chromeStruts = false;

        // win → cached still, used only when the live actor is unusable at draw
        // time. Insertion-ordered, capped at MAX_SNAPSHOTS (oldest evicted).
        this._snapshots = new Map();

        this._appMergeMap = new Map();   // appId -> resolved merge-group key, see _groupByApp
        this._appDrag = null;            // in-flight drag-to-merge candidate, see _startAppDragCandidate

        // win → group id it was promoted out of by maximize-behavior='stage',
        // so unmaximize can put it back instead of stranding it in a lone stage.
        this._maxOrigin = new Map();
    }

    // ── Signal & timer tracking ─────────────────────────────────────────
    // Every signal must flow through _sig()/_cardSig() (connectObject, tracked
    // per-source) so disable() can disconnectObject(this) on each (EGO-L-003).

    _sig(obj, signal, cb) {
        obj.connectObject(signal, cb, this);
        this._sigSources.add(obj);
    }

    _cardSig(obj, signal, cb) {
        obj.connectObject(signal, cb, this);
        this._cardSigSources.add(obj);
    }

    _disconnectCardSigs() {
        this._cardSigSources.forEach(o => o.disconnectObject(this));
        this._cardSigSources.clear();
    }

    // ── Settings getters ──
    // User "pixel" settings are logical units (like CSS px) — scaled to stage
    // (physical) coordinates here.
    get _PANEL_W() { return this._settings.get_int('sidebar-width') * this._scaleFactor; }
    get _SLIDE_MS() { return this._settings.get_int('animation-duration'); }
    get _HIDE_DELAY_MS() { return this._settings.get_int('auto-hide-delay'); }
    get _EDGE_W() { return this._settings.get_int('edge-trigger-width') * this._scaleFactor; }
    /** Pointer dwell before an edge reveal. A duration, so it is NOT scaled. */
    get _EDGE_DELAY_MS() { return this._settings.get_int('edge-trigger-delay'); }
    get _BASE_SCALE() { return this._settings.get_int('card-base-scale') / 100.0; }
    get _CARD_REST_OPACITY() { return Math.round(this._settings.get_int('card-opacity') * 255 / 100); }
    get _PERSP_ANGLE() { return this._settings.get_int('perspective-angle'); }
    get _POS() { return this._settings.get_string('stack-panel-position'); }
    /** Left/right stack the cards in a column; bottom lays them in a row.
     *  Everything position-dependent branches on this, not on _POS. */
    get _VERTICAL() { return this._POS !== 'bottom'; }
    get _stackAlignment() {
        return this._POS === 'right' ? Clutter.ActorAlign.END : Clutter.ActorAlign.START;
    }

    // ── Position-aware geometry (left = default; right mirrors, bottom rotates).
    // sidebar-width is the panel's THICKNESS on whichever edge it occupies. ──
    _panelSize(mon, topH) {
        return this._VERTICAL
            ? [this._PANEL_W, mon.height - topH]
            : [mon.width, this._PANEL_W];
    }
    _panelVisiblePos(mon, topH) {
        if (!this._VERTICAL) return [mon.x, mon.y + mon.height - this._PANEL_W];
        return [this._POS === 'right' ? mon.x + mon.width - this._PANEL_W : mon.x, mon.y + topH];
    }
    _panelHiddenPos(mon, topH) {
        if (!this._VERTICAL) return [mon.x, mon.y + mon.height];
        return [this._POS === 'right' ? mon.x + mon.width : mon.x - this._PANEL_W, mon.y + topH];
    }
    /** [x, y, w, h] of the edge trigger strip. */
    _edgeGeom(mon, topH) {
        const t = this._EDGE_W;
        return this._VERTICAL
            ? [this._POS === 'right' ? mon.x + mon.width - t : mon.x, mon.y + topH, t, mon.height - topH]
            : [mon.x, mon.y + mon.height - t, mon.width, t];
    }
    /** Preview floats on the panel's inward-facing side, tracking the card. */
    _previewPos(mon, topH, previewW, previewH, gap, cardX, cardY) {
        if (!this._VERTICAL) {
            const x = Math.max(mon.x + gap,
                Math.min(cardX, mon.x + mon.width - previewW - gap));
            return [x, mon.y + mon.height - this._PANEL_W - previewH - gap];
        }
        const x = this._POS === 'right'
            ? mon.x + mon.width - this._PANEL_W - previewW - gap
            : mon.x + this._PANEL_W + gap;
        return [x, Math.max(mon.y + topH + gap,
            Math.min(cardY, mon.y + mon.height - previewH - 20 * this._scaleFactor))];
    }

    enable() {
        this._recomputeScale();
        this._recomputeThemeClass();
        this._loadAppMergeMap();
        this._build();
        this._wire();
        this._initGroups();
        this._addKeybinding();
        if (!this._settings.get_boolean('sidebar-auto-hide'))
            this._show();
        else if (this._shouldForceShow())
            this._show();
        this._syncEdge();
    }

    disable() {
        // Timers first — must run before any actor destroy so timer callbacks
        // can't fire against half-destroyed state.
        this._killRefreshTimer();
        this._killHideTimer();
        this._killHoverTimer();
        this._killSwapTimer();
        this._killEdgeTimer();
        // Anything the named fields above did not cover.
        this._timers.splice(0).forEach(id => GLib.source_remove(id));
        // Keybinding before signals so the wm doesn't keep a stale handler.
        this._removeKeybinding();
        // Signals next (EGO-L-003).
        this._sigSources.forEach(o => o.disconnectObject(this));
        this._sigSources.clear();
        this._disconnectCardSigs();
        this._cancelAppDrag();
        // Then preview + card content (cards live inside _box).
        this._destroyPreview();
        this._safeDestroyContent();
        this._cards = [];
        this._groups = [];
        this._activeIds.clear();
        this._expectMinimize.clear();
        this._expectUnminimize.clear();
        this._snapshots.clear();
        this._appMergeMap.clear();
        this._maxOrigin.clear();
        this._signature = null;
        // Explicit destroy for every actor created in _build() (EGO-L-002).
        // Destroy children before parents so set_child(null) calls don't dangle.
        if (this._box) {
            this._box.destroy();
            this._box = null;
        }
        if (this._scroll) {
            this._scroll.destroy();
            this._scroll = null;
        }
        if (this._panel) {
            Main.layoutManager.removeChrome(this._panel);
            this._panel.destroy();
            this._panel = null;
        }
        if (this._edge) {
            Main.layoutManager.removeChrome(this._edge);
            this._edge.destroy();
            this._edge = null;
        }
    }

    // ── Build UI ──

    _build() {
        const mon = _getMon();
        const topH = Main.panel ? Main.panel.height : 0;
        const vertical = this._VERTICAL;
        const [panelW, panelH] = this._panelSize(mon, topH);
        const [edgeX, edgeY, edgeW, edgeH] = this._edgeGeom(mon, topH);

        // Edge trigger — reactive by necessity, kept hidden except when needed
        // (_syncEdge), or it eats clicks/resize-grabs along the screen edge.
        this._edge = new St.Widget({
            reactive: true,
            style: 'background-color: transparent;',
        });
        this._edge.set_size(edgeW, edgeH);
        this._edge.set_position(edgeX, edgeY);
        Main.layoutManager.addChrome(this._edge, { trackFullscreen: false });
        this._sig(this._edge, 'enter-event', () => {
            if (this._fullscreen()) return;
            const delay = this._EDGE_DELAY_MS;
            if (delay <= 0) {
                this._show();
                return;
            }
            this._killEdgeTimer();
            this._edgeTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
                this._untrackTimer(this._edgeTimer); this._edgeTimer = null;
                // Re-checked: the dwell is long enough for a window to have
                // gone fullscreen since the pointer arrived.
                if (!this._fullscreen()) this._show();
                return GLib.SOURCE_REMOVE;
            });
            this._timers.push(this._edgeTimer);
        });
        // Pointer left before the dwell elapsed — it was a brush-past, not an
        // intent to open (issue #2: apps with their own left-edge hover UI).
        this._sig(this._edge, 'leave-event', () => this._killEdgeTimer());

        // reactive MUST stay false (here and on the scroll view) — a reactive
        // full-height panel would swallow every click/scroll in its column.
        this._panel = new St.Widget({
            reactive: false,
            style: 'background-color: transparent;',
        });
        this._panel.set_size(panelW, panelH);
        this._panel.set_position(...this._panelHiddenPos(mon, topH));
        this._visible = false;
        this._applyChrome();

        // ScrollView → BoxLayout. EXTERNAL, not NEVER, on the scrolling axis —
        // NEVER gives the adjustment no range, so scrolling could never move it.
        // EXTERNAL keeps the range and just hides the bar. The axis follows the
        // edge: a bottom strip scrolls horizontally, a side column vertically.
        this._scroll = new St.ScrollView({
            reactive: false,
            overlay_scrollbars: true,
            hscrollbar_policy: vertical ? St.PolicyType.NEVER : St.PolicyType.EXTERNAL,
            vscrollbar_policy: vertical ? St.PolicyType.EXTERNAL : St.PolicyType.NEVER,
            clip_to_allocation: true,
        });
        this._scroll.set_size(panelW, panelH);
        this._panel.add_child(this._scroll);

        // Unlike the panel and scroll view, the card column IS reactive — the
        // smallest region that fixes scrolling without swallowing clicks elsewhere.
        this._box = new St.BoxLayout({
            reactive: true,
            x_align: this._stackAlignment,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: vertical ? 'stage-column' : 'stage-row',
        });
        this._setOrientation(this._box, vertical);
        this._scroll.set_child(this._box);

        // Bound on the column, on each card (_wireCardEvents) and on the scroll
        // view — never rely on one alone, since the scroll view isn't reactive.
        this._sig(this._box, 'scroll-event', (_actor, event) => this._onScrollEvent(event));
        this._sig(this._scroll, 'scroll-event', (_actor, event) => this._onScrollEvent(event));
        this._sig(this._box, 'button-release-event', () => { this._endAppDragCandidate(); return Clutter.EVENT_PROPAGATE; });
    }

    /** Whether the sidebar should claim a strut right now. Struts are
     *  geometry-based and can't animate, so only true while genuinely parked on screen. */
    _wantStruts() {
        return this._settings.get_boolean('sidebar-reserve-space') &&
               !this._settings.get_boolean('sidebar-auto-hide') &&
               this._visible && !this._fullscreen();
    }

    /** Re-register the panel's chrome with the struts setting it needs. addChrome()
     *  throws if already tracked, so untrack first; skip when the answer is unchanged. */
    _applyChrome() {
        if (!this._panel) return;
        const wanted = this._wantStruts();
        if (this._chromeAdded && this._chromeStruts === wanted) return;

        if (this._chromeAdded)
            Main.layoutManager.removeChrome(this._panel);
        Main.layoutManager.addChrome(this._panel, {
            trackFullscreen: false,
            affectsStruts: wanted,
        });
        this._chromeAdded = true;
        this._chromeStruts = wanted;
    }

    /** Scroll the card list. Bound on the scroll view and every card; EVENT_STOP
     *  from whichever fires first stops the other from moving the adjustment twice. */
    _onScrollEvent(event) {
        // The scrolling axis follows the edge — a bottom strip scrolls its
        // hadjustment, a side column its vadjustment.
        const adj = this._VERTICAL ? this._scroll?.vadjustment : this._scroll?.hadjustment;
        if (!adj) return Clutter.EVENT_PROPAGATE;

        // Legacy mice only report a direction; get_scroll_delta() only means
        // something for SMOOTH, so branch on direction first, not probe it.
        let delta = 0;
        const vertical = this._VERTICAL;
        const dir = event.get_scroll_direction();
        if (dir === Clutter.ScrollDirection.SMOOTH) {
            const [dx, dy] = event.get_scroll_delta();
            // A plain wheel reports only dy, so a bottom strip takes either axis.
            delta = vertical ? dy : (dx || dy);
        } else if (dir === Clutter.ScrollDirection.UP) {
            delta = -1;
        } else if (dir === Clutter.ScrollDirection.DOWN) {
            delta = 1;
        } else if (!vertical && dir === Clutter.ScrollDirection.LEFT) {
            delta = -1;
        } else if (!vertical && dir === Clutter.ScrollDirection.RIGHT) {
            delta = 1;
        }
        // A smooth-scroll gesture ends with a zero-delta event; let it through
        // instead of swallowing it.
        if (delta === 0) return Clutter.EVENT_PROPAGATE;

        const step = SCROLL_STEP * this._scaleFactor;
        const max = Math.max(0, adj.upper - adj.page_size);
        if (max <= 0) return Clutter.EVENT_PROPAGATE;
        const smooth = dir === Clutter.ScrollDirection.SMOOTH;
        const from = smooth ? adj.value : (this._scrollTarget ?? adj.value);
        const target = Math.max(0, Math.min(max, from + delta * step));

        // Keep the list stable while it moves under a stationary pointer.
        if (this._scrollTarget === null) {
            this._hoveredIdx = -1;
            this._destroyPreview();
            this._resetAllCardScales();
        }
        this._scrollTarget = target;
        this._killHoverTimer();
        if (smooth || !St.Settings.get().enable_animations) {
            adj.remove_transition('value');
            adj.value = target;
        } else {
            adj.ease(target, { duration: 150, mode: Clutter.AnimationMode.EASE_OUT_QUAD });
        }
        this._hoverTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 180, () => {
            this._untrackTimer(this._hoverTimer);
            this._hoverTimer = null;
            this._scrollTarget = null;
            const [x, y] = global.get_pointer();
            const hit = global.stage.get_actor_at_pos(Clutter.PickMode.REACTIVE, x, y);
            const card = this._cards.find(c => c === hit || (hit && c.contains(hit)));
            card?._enter();
            return GLib.SOURCE_REMOVE;
        });
        this._timers.push(this._hoverTimer);
        return Clutter.EVENT_STOP;
    }

    /** Merge gesture: press starts a candidate, stage motion flags it as a
     *  drag past threshold, release on a different app card commits it. */
    _startAppDragCandidate(group, card) {
        this._cancelAppDrag();
        const [px, py] = global.get_pointer();
        this._appDrag = { group, card, startX: px, startY: py, moved: false };
        this._sig(global.stage, 'motion-event', (_a, event) => this._onAppDragMotion(event));
    }

    _onAppDragMotion(event) {
        if (!this._appDrag) return Clutter.EVENT_PROPAGATE;
        const [px, py] = event.get_coords();
        const dx = px - this._appDrag.startX;
        const dy = py - this._appDrag.startY;
        if (Math.hypot(dx, dy) > APP_DRAG_THRESHOLD * this._scaleFactor)
            this._appDrag.moved = true;
        return Clutter.EVENT_PROPAGATE;
    }

    /** Resolve a pending drag on release; true = consumed, caller skips its
     *  click-activate. Target is hit-tested live — Clutter's implicit grab means release always fires on the origin card, not the pointer's target. */
    _endAppDragCandidate() {
        const drag = this._appDrag;
        if (!drag) return false;
        this._cancelAppDrag();
        this._scheduleRefresh();
        if (!drag.moved) return false;
        const releaseGroup = this._appCardGroupAtPointer();
        if (releaseGroup && releaseGroup !== drag.group) this._onDragCommit(drag.group, releaseGroup);
        return true;
    }

    /** Group under the pointer, or null over blank space. Walks up from the
     *  hit actor since the pick can land on a card's child, not the card itself. */
    _appCardGroupAtPointer() {
        const [px, py] = global.get_pointer();
        let actor = global.stage.get_actor_at_pos(Clutter.PickMode.ALL, px, py);
        while (actor) {
            if (actor._group) return actor._group;
            actor = actor.get_parent();
        }
        return null;
    }

    _cancelAppDrag() {
        this._appDrag = null;
        global.stage.disconnectObject(this);
    }

    _onDragCommit(sourceGroup, targetGroup) {
        for (const app of sourceGroup.apps) this._applyMerge(app.get_id(), targetGroup.key);
        this._saveAppMergeMap();
        this._scheduleRefresh();
    }

    /** The actor a crossing event is travelling to/from, if the event exposes one. */
    _crossingRelated(event) {
        return event?.get_related() ?? null;
    }

    /** `vertical` is deprecated in favor of `orientation` on GNOME 48+ — set
     *  whichever the running shell offers. */
    _setOrientation(box, vertical) {
        if ('orientation' in St.BoxLayout.prototype)
            box.orientation = vertical ? Clutter.Orientation.VERTICAL : Clutter.Orientation.HORIZONTAL;
        else
            box.vertical = vertical;
    }

    /** Show the edge trigger only while actually needed (off screen, not
     *  fullscreen) — otherwise it steals input along the screen edge. */
    _syncEdge() {
        if (!this._edge) return;
        const wanted = !this._visible && !this._fullscreen();
        if (wanted) this._edge.show();
        else this._edge.hide();
    }

    // ── Layout rebuild (monitor / scale / size setting change) ───────────

    _rebuildLayout() {
        if (!this._panel || !this._edge || !this._scroll) return;
        const mon = _getMon();
        const topH = Main.panel ? Main.panel.height : 0;
        const vertical = this._VERTICAL;
        const [panelW, panelH] = this._panelSize(mon, topH);
        const [edgeX, edgeY, edgeW, edgeH] = this._edgeGeom(mon, topH);

        this._edge.set_size(edgeW, edgeH);
        this._edge.set_position(edgeX, edgeY);

        // The edge can change axis, not just size — re-apply orientation and the
        // scrolling axis so a left↔bottom switch doesn't keep the old ones.
        this._setOrientation(this._box, vertical);
        this._box.x_align = this._stackAlignment;
        this._box.set_style_class_name(vertical ? 'stage-column' : 'stage-row');
        this._scroll.hscrollbar_policy = vertical ? St.PolicyType.NEVER : St.PolicyType.EXTERNAL;
        this._scroll.vscrollbar_policy = vertical ? St.PolicyType.EXTERNAL : St.PolicyType.NEVER;

        // Drop any in-flight slide first — it's aimed at the old edge and
        // would otherwise leave the panel at a stale offset.
        this._panel.remove_all_transitions();
        this._panel.set_size(panelW, panelH);
        this._panel.set_position(...(this._visible
            ? this._panelVisiblePos(mon, topH)
            : this._panelHiddenPos(mon, topH)));
        this._scroll.set_size(panelW, panelH);
        this._syncEdge();

        if (this._visible) this._refresh();
    }

    _recomputeScale() {
        this._scaleFactor = St.ThemeContext.get_for_stage(global.stage).scale_factor || 1;
    }

    _recomputeThemeClass() {
        // GNOME 47+ exposes color_scheme; PREFER_LIGHT is the light variant.
        const cs = St.Settings.get().color_scheme;
        this._themeClass = (cs === St.SystemColorScheme.PREFER_LIGHT) ? 'light' : '';
    }

    // ── Wire signals ──

    _wire() {
        this._sig(global.window_manager, 'map', (_wm, actor) => {
            const win = actor?.meta_window;
            if (win) this._onWindowMap(win);
        });
        for (const actor of global.get_window_actors())
            this._watchWindow(actor.meta_window);
        this._sig(global.window_manager, 'minimize', (_wm, actor) => {
            const win = actor?.meta_window;
            if (win) this._onWindowMinimize(win);
        });
        this._sig(global.window_manager, 'unminimize', (_wm, actor) => {
            const win = actor?.meta_window;
            if (win) this._onWindowUnminimize(win);
        });
        this._sig(global.window_manager, 'size-change', (_wm, actor, change) => {
            const win = actor?.meta_window;
            if (win) this._onWindowSizeChange(win, change);
        });

        this._sig(global.display, 'notify::focus-window', () => this._scheduleRefresh());
        this._sig(global.workspace_manager, 'active-workspace-changed', () => this._initGroups());
        this._sig(global.workspace_manager, 'workspace-added', () => this._scheduleRefresh());
        this._sig(global.workspace_manager, 'workspace-removed', () => {
            // A dead workspace's stages would otherwise keep their windows alive forever.
            this._pruneDeadWorkspaces();
            this._scheduleRefresh();
        });
        this._sig(global.display, 'in-fullscreen-changed', () => this._onFullscreen());
        this._sig(Main.layoutManager, 'monitors-changed', () => this._rebuildLayout());

        const themeCtx = St.ThemeContext.get_for_stage(global.stage);
        this._sig(themeCtx, 'notify::scale-factor', () => {
            this._recomputeScale();
            this._rebuildLayout();
        });

        this._sig(St.Settings.get(), 'notify::color-scheme', () => {
            this._recomputeThemeClass();
            if (this._visible) this._refresh();
        });

        this._sig(this._settings, 'changed::sidebar-reserve-space', () => this._applyChrome());
        this._sig(this._settings, 'changed::sidebar-mode', () => {
            this._initGroups();
            if (this._visible) this._refresh();
        });
        this._sig(this._settings, 'changed::app-merge-map', () => {
            this._loadAppMergeMap();
            if (this._visible) this._refresh();
        });

        this._sig(this._settings, 'changed::sidebar-width', () => this._rebuildLayout());
        this._sig(this._settings, 'changed::edge-trigger-width', () => this._rebuildLayout());
        this._sig(this._settings, 'changed::stack-panel-position', () => this._rebuildLayout());
        this._sig(this._settings, 'changed::sidebar-auto-hide', () => {
            if (this._settings.get_boolean('sidebar-auto-hide')) {
                this._syncForceShow();
            } else {
                this._killHideTimer();
                this._show();
            }
            this._applyChrome();
        });
        this._sig(this._settings, 'changed::show-on-empty-workspace', () => {
            this._syncForceShow();
        });
        this._sig(this._settings, 'changed::show-app-icons', () => {
            if (this._visible) this._refresh();
        });
        this._sig(this._settings, 'changed::show-group-count', () => {
            if (this._visible) this._refresh();
        });
        this._sig(this._settings, 'changed::card-base-scale', () => {
            if (this._visible) this._refresh();
        });
        this._sig(this._settings, 'changed::card-magnification', () => {
            if (this._hoveredIdx >= 0) this._applyBellCurve(this._focus);
        });
        this._sig(this._settings, 'changed::card-opacity', () => {
            if (this._hoveredIdx >= 0)
                this._applyBellCurve(this._hoveredIdx);
            else
                this._resetAllCardScales();
        });
        this._sig(this._settings, 'changed::perspective-angle', () => {
            if (this._visible) this._refresh();
        });
    }

    // ── Group management (for 'groups' mode) ─────────────────────────────

    _activeWs() {
        return global.workspace_manager.get_active_workspace();
    }

    /** Groups belonging to one workspace. */
    _groupsFor(ws) {
        return this._groups.filter(g => g.ws === ws);
    }

    /** Sync stages for the active workspace. Seeded from window state only the
     *  FIRST time a workspace becomes active, or switching back collapsed the user's arrangement. */
    _initGroups() {
        this._pruneDeadWorkspaces();
        this._reapMovedWindows();
        const ws = this._activeWs();
        if (!ws) return;

        if (this._groupsFor(ws).length === 0)
            this._seedGroups(ws);
        else
            this._adoptStrayWindows(ws);

        if (this._visible) this._refresh();
        this._syncForceShow();
    }

    _seedGroups(ws) {
        const allWins = ws.list_windows().filter(w => _isNormal(w));

        const visible = allWins.filter(w => !w.minimized);
        if (visible.length > 0) {
            const g = { id: this._nextGid++, ws, windows: new Set(visible) };
            this._groups.push(g);
            this._activeIds.set(ws, g.id);
        }

        const tracker = Shell.WindowTracker.get_default();
        const byApp = new Map();
        for (const win of allWins.filter(w => w.minimized)) {
            const app = tracker.get_window_app(win);
            const key = app ? app.get_id() : `_anon_${win.get_id()}`;
            if (!byApp.has(key)) byApp.set(key, []);
            byApp.get(key).push(win);
        }
        for (const [, wins] of byApp) {
            this._groups.push({ id: this._nextGid++, ws, windows: new Set(wins) });
        }
    }

    /** Fold windows that appeared on `ws` while it was off screen into its stages. */
    _adoptStrayWindows(ws) {
        const known = new Set();
        for (const g of this._groupsFor(ws)) {
            for (const win of g.windows) known.add(win);
        }

        const strays = ws.list_windows().filter(w => _isNormal(w) && !known.has(w));
        if (strays.length === 0) return;

        const visible = strays.filter(w => !w.minimized);
        if (visible.length > 0) {
            const active = this._ensureActiveGroup(ws);
            for (const win of visible) active.windows.add(win);
        }
        for (const win of strays.filter(w => w.minimized))
            this._groups.push({ id: this._nextGid++, ws, windows: new Set([win]) });
    }

    /** Forget stages whose workspace no longer exists. */
    _pruneDeadWorkspaces() {
        const wsm = global.workspace_manager;
        const live = new Set();
        for (let i = 0; i < wsm.get_n_workspaces(); i++)
            live.add(wsm.get_workspace_by_index(i));

        this._groups = this._groups.filter(g => live.has(g.ws));
        for (const ws of [...this._activeIds.keys()]) {
            if (!live.has(ws)) this._activeIds.delete(ws);
        }
    }

    _getActiveGroup(ws = this._activeWs()) {
        const id = this._activeIds.get(ws);
        if (id === undefined) return null;
        return this._groups.find(g => g.id === id) || null;
    }

    _ensureActiveGroup(ws = this._activeWs()) {
        let active = this._getActiveGroup(ws);
        if (!active) {
            active = { id: this._nextGid++, ws, windows: new Set() };
            this._groups.push(active);
            this._activeIds.set(ws, active.id);
        }
        return active;
    }

    _getInactiveGroups() {
        const ws = this._activeWs();
        const activeId = this._activeIds.get(ws);
        return this._groups.filter(g =>
            g.ws === ws && g.id !== activeId && this._groupWindows(g).length > 0);
    }

    /** Windows of `group` still on its workspace, most recent first — a window
     *  dragged elsewhere is skipped rather than minimized/cloned from the wrong stage. */
    _groupWindows(group) {
        return [...group.windows]
            .filter(w => w.get_workspace() === group.ws)
            .sort((a, b) => (b.get_user_time() || 0) - (a.get_user_time() || 0));
    }

    _findGroupForWindow(win) {
        return this._groups.find(g => g.windows.has(win)) || null;
    }

    _isActiveGroup(group) {
        return !!group && this._activeIds.get(group.ws) === group.id;
    }

    // ── App merge/un-merge ('apps' mode) ─────────────────────────────

    _loadAppMergeMap() {
        const raw = this._settings.get_string('app-merge-map');
        let obj = {};
        // JSON.parse genuinely throws on malformed input (hand-edited dconf) —
        // the one deliberate exception to this file's zero-try-catch rule.
        try { obj = JSON.parse(raw); } catch (_e) { obj = {}; }
        this._appMergeMap = new Map(Object.entries(obj));
    }

    _saveAppMergeMap() {
        const obj = Object.fromEntries(this._appMergeMap);
        this._settings.set_string('app-merge-map', JSON.stringify(obj));
    }

    /** Point sourceAppId at targetKey, flattening anyone already pointing at
     *  sourceAppId onto targetKey — keeps every entry a single hop. Map-only; callers save once. */
    _applyMerge(sourceAppId, targetKey) {
        if (sourceAppId === targetKey) return;
        this._appMergeMap.set(sourceAppId, targetKey);
        for (const [appId, key] of [...this._appMergeMap]) {
            if (key === sourceAppId) this._appMergeMap.set(appId, targetKey);
        }
    }

    _mergeApp(sourceAppId, targetKey) {
        this._applyMerge(sourceAppId, targetKey);
        this._saveAppMergeMap();
    }

    _unmergeGroup(group) {
        if (group.apps.length <= 1) return;
        for (const app of group.apps) this._appMergeMap.delete(app.get_id());
        this._saveAppMergeMap();
    }

    _workspaceOf(win) {
        return win.get_workspace();
    }

    /** Drop `win` from a stage whose workspace it no longer lives on — otherwise
     *  it ends up a member of two stages at once. */
    _evictIfMoved(win) {
        const group = this._findGroupForWindow(win);
        if (!group) return;
        const ws = this._workspaceOf(win);
        if (ws && group.ws !== ws) {
            group.windows.delete(win);
            this._cleanupEmptyGroups();
        }
    }

    /** Sweep every stage for windows that have since changed workspace. */
    _reapMovedWindows() {
        for (const group of this._groups) {
            for (const win of [...group.windows]) {
                if (this._workspaceOf(win) !== group.ws) group.windows.delete(win);
            }
        }
        this._cleanupEmptyGroups();
    }

    _cleanupEmptyGroups() {
        this._groups = this._groups.filter(g => g.windows.size > 0);
        for (const [ws, id] of [...this._activeIds]) {
            if (!this._groups.some(g => g.id === id)) this._activeIds.delete(ws);
        }
    }

    _onWindowMinimize(win) {
        if (!_isNormal(win)) return;
        this._watchWindow(win);
        // Our own swap minimized this one — consume it, it is not the user
        // parking a window. (The swap already captured its snapshot.)
        if (this._expectMinimize.delete(win)) return;

        // Grab a still before the actor goes quiet — best-effort, the icon
        // fallback covers it if the compositor already unmapped the window.
        this._captureSnapshot(win);

        if (this._settings.get_string('sidebar-mode') === 'groups') {
            const ws = this._workspaceOf(win);
            this._evictIfMoved(win);
            const group = this._findGroupForWindow(win);
            if (!group) {
                // Held by no stage — park it as its own stage on the workspace it lives on.
                if (ws) this._groups.push({ id: this._nextGid++, ws, windows: new Set([win]) });
            } else if (this._isActiveGroup(group)) {
                group.windows.delete(win);
                this._groups.push({ id: this._nextGid++, ws: group.ws, windows: new Set([win]) });
                this._cleanupEmptyGroups();
            }
        }
        this._scheduleRefresh();
        this._syncForceShow();
    }

    _onWindowUnminimize(win) {
        if (!_isNormal(win)) return;
        // The window is live again, so its cached still is now stale.
        this._dropSnapshot(win);
        if (this._expectUnminimize.delete(win)) return;

        if (this._settings.get_string('sidebar-mode') === 'groups') {
            const ws = this._workspaceOf(win);
            if (!ws) return;
            this._evictIfMoved(win);
            const group = this._findGroupForWindow(win);
            if (group && !this._isActiveGroup(group)) group.windows.delete(win);
            this._ensureActiveGroup(ws).windows.add(win);
            this._cleanupEmptyGroups();
        }
        this._scheduleRefresh();
        this._syncForceShow();
    }

    _onWindowMap(win) {
        if (!_isNormal(win)) return;
        this._watchWindow(win);
        if (this._settings.get_string('sidebar-mode') === 'groups') {
            // A window opening on another workspace belongs to THAT workspace's
            // stages, not the one currently on screen.
            const ws = win.get_workspace();
            if (ws) this._ensureActiveGroup(ws).windows.add(win);
        }
        this._scheduleRefresh();
        this._syncForceShow();
    }

    /** Opt-in (issue #10): maximizing gives a window a stage of its own and
     *  parks its former stage-mates as a card; unmaximizing returns it.
     *  Groups mode only — apps/workspaces modes derive their stages elsewhere. */
    _onWindowSizeChange(win, change) {
        if (!_isNormal(win)) return;
        // Only the outbound promotion is gated (same rule as maximize-to-
        // workspace): a window promoted earlier must still get home if the
        // setting or the mode changed while it was maximized.
        if (change === Meta.SizeChange.UNMAXIMIZE) { this._returnFromOwnGroup(win); return; }
        if (change !== Meta.SizeChange.MAXIMIZE) return;

        // One enum, so 'workspace' and 'stage' can no longer both fire — which
        // used to park the stage-mates and then strand an empty stage.
        if (this._settings.get_string('maximize-behavior') !== 'stage') return;
        if (this._settings.get_string('sidebar-mode') !== 'groups') return;
        this._promoteToOwnGroup(win);
    }

    _promoteToOwnGroup(win) {
        const group = this._findGroupForWindow(win);
        // Already alone on its stage — promoting would just renumber it.
        if (!group || this._groupWindows(group).length < 2) return;
        // _swapToGroup only acts on the active workspace, so promoting a
        // background stage would split it and never park anything.
        if (group.ws !== this._activeWs()) return;

        group.windows.delete(win);
        this._maxOrigin.set(win, group.id);
        const promoted = { id: this._nextGid++, ws: group.ws, windows: new Set([win]) };
        this._groups.push(promoted);
        this._swapToGroup(promoted);
    }

    _returnFromOwnGroup(win) {
        const originId = this._maxOrigin.get(win);
        if (originId === undefined) return;
        this._maxOrigin.delete(win);

        const origin = this._groups.find(g => g.id === originId);
        // The origin stage can be gone (its windows were all closed) or the
        // window dragged away since — leave it where it is rather than rebuild.
        if (!origin || origin.ws !== this._workspaceOf(win)) return;

        const promoted = this._findGroupForWindow(win);
        // Read before _cleanupEmptyGroups drops the emptied stage and its active id.
        const onPromoted = this._isActiveGroup(promoted);
        promoted?.windows.delete(win);
        origin.windows.add(win);
        this._cleanupEmptyGroups();
        // Only follow the window home if the user is still on its stage —
        // unmaximizing a parked window is bookkeeping, not a navigation request.
        if (onPromoted) this._swapToGroup(origin);
        else this._scheduleRefresh();
    }

    // A minimized window can disappear without a compositor destroy animation.
    _watchWindow(win) {
        if (!_isNormal(win) || this._sigSources.has(win)) return;
        this._sig(win, 'size-changed', () => {
            if (this._visible && this._cards.some(c => c._thumb._frontWindow === win))
                this._scheduleRefresh(100);
        });
        this._sig(win, 'unmanaged', () => this._onWindowDestroy(win));
    }

    _onWindowDestroy(win) {
        win.disconnectObject(this);
        this._sigSources.delete(win);
        const card = this._cards.find(c => c._thumb._frontWindow === win);
        if (card) {
            card.reactive = false;
            if (this._cards[this._hoveredIdx] === card) {
                this._killHoverTimer();
                this._destroyPreview();
            }
        }
        if (this._appDrag?.group.windows.includes(win)) this._cancelAppDrag();
        this._expectMinimize.delete(win);
        this._expectUnminimize.delete(win);
        this._maxOrigin.delete(win);
        this._dropSnapshot(win);
        for (const group of this._groups) {
            group.windows.delete(win);
        }
        this._cleanupEmptyGroups();
        this._killRefreshTimer();
        this._scheduleRefresh();
        this._syncForceShow();
    }

    _swapToGroup(targetGroup) {
        const ws = this._activeWs();
        if (!targetGroup || targetGroup.ws !== ws) return;
        if (targetGroup.id === this._activeIds.get(ws)) return;

        this._destroyPreview();

        const activeGroup = this._getActiveGroup(ws);
        if (activeGroup) {
            for (const win of this._groupWindows(activeGroup)) {
                if (!win.minimized) {
                    // Freeze how it looks now: once minimized its actor stops
                    // producing frames and a live clone would go blank.
                    this._captureSnapshot(win);
                    this._expectMinimize.add(win);
                    win.minimize();
                }
            }
        }

        const targetWins = this._groupWindows(targetGroup);
        for (const win of targetWins) {
            if (win.minimized) {
                this._expectUnminimize.add(win);
                win.unminimize();
            }
        }

        if (targetWins.length > 0) {
            targetWins[0].activate(global.get_current_time());
        }

        this._activeIds.set(ws, targetGroup.id);

        // Safety net only: a compositor that refuses a minimize would otherwise
        // leave a stale expectation behind that swallows the user's next one.
        this._killSwapTimer();
        this._swapTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 2000, () => {
            this._untrackTimer(this._swapTimer); this._swapTimer = null;
            this._expectMinimize.clear();
            this._expectUnminimize.clear();
            return GLib.SOURCE_REMOVE;
        });
        this._timers.push(this._swapTimer);

        // Reuses the single _refreshTimer slot — killing it first means a swap
        // refresh and a debounced refresh can never both be queued.
        this._killRefreshTimer();
        this._refreshTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 120, () => {
            this._untrackTimer(this._refreshTimer); this._refreshTimer = null;
            if (this._visible) this._refresh();
            return GLib.SOURCE_REMOVE;
        });
        this._timers.push(this._refreshTimer);
    }

    // ── Fullscreen ──

    _fullscreen() {
        return global.display.get_monitor_in_fullscreen(_getMon().index);
    }

    _onFullscreen() {
        if (this._fullscreen()) {
            this._killHideTimer();
            this._killHoverTimer();
            this._hoveredIdx = -1;
            this._stopMotion();
            this._destroyPreview();
            if (this._visible) {
                this._visible = false;
                this._signature = null;
                if (this._panel) {
                    this._panel.remove_all_transitions();
                    const m = _getMon();
                    this._panel.set_position(
                        ...this._panelHiddenPos(m, Main.panel ? Main.panel.height : 0));
                }
            }
            this._syncEdge();
            this._applyChrome();
        } else {
            this._syncEdge();
            // An always-visible sidebar has to come back on its own; it used to
            // stay hidden until the user happened to brush the screen edge.
            if (!this._settings.get_boolean('sidebar-auto-hide') || this._shouldForceShow())
                this._show();
        }
    }

    // ── Keybinding ──

    _addKeybinding() {
        Main.wm.addKeybinding(
            KEYBIND_NAME,
            this._settings,
            Meta.KeyBindingFlags.NONE,
            Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW,
            () => this._toggleVisible(),
        );
        this._keybindingAdded = true;
    }

    _removeKeybinding() {
        if (!this._keybindingAdded) return;
        Main.wm.removeKeybinding(KEYBIND_NAME);
        this._keybindingAdded = false;
    }

    _toggleVisible() {
        if (this._visible) this._hide();
        else this._show();
    }

    // ── Show / Hide ──

    // `_visible` alone gates entry — no separate `_animating` flag. Gating on
    // one meant a pointer returning mid-slide-out was dropped with nothing to retry.
    _show() {
        if (this._visible || !this._panel) return;
        if (this._fullscreen()) return;

        this._visible = true;
        this._scheduleHide();
        this._refresh();
        this._syncEdge();

        const [vx, vy] = this._panelVisiblePos(_getMon(), Main.panel ? Main.panel.height : 0);
        this._panel.remove_all_transitions();
        this._panel.ease({
            x: vx, y: vy,
            duration: this._SLIDE_MS,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            // Claimed only once settled — mid-slide would resize every window on every frame.
            onComplete: () => this._applyChrome(),
        });
    }

    _hide() {
        if (!this._visible || !this._panel) return;

        this._visible = false;
        this._killHideTimer();
        this._killHoverTimer();
        this._hoveredIdx = -1;
        this._stopMotion();
        this._destroyPreview();
        this._syncEdge();
        // Give the space back before moving, so windows reflow once rather than
        // tracking the panel across the screen.
        this._applyChrome();
        // Rebuild at rest when reopening after a hover.
        this._signature = null;

        const [hx, hy] = this._panelHiddenPos(_getMon(), Main.panel ? Main.panel.height : 0);
        this._panel.remove_all_transitions();
        this._panel.ease({
            x: hx, y: hy,
            duration: this._SLIDE_MS,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
    }

    _scheduleHide() {
        if (this._hideTimer || !this._visible || !this._settings.get_boolean('sidebar-auto-hide') ||
            this._shouldForceShow()) return;

        // Empty space passes clicks through, so it cannot reliably emit leave events.
        let outsideSince = null;
        this._hideTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 80, () => {
            const [x, y] = global.get_pointer();
            const [left, top] = this._panelVisiblePos(_getMon(), Main.panel?.height ?? 0);
            if (x >= left && x < left + this._panel.width && y >= top && y < top + this._panel.height) {
                outsideSince = null;
                return GLib.SOURCE_CONTINUE;
            }
            const now = GLib.get_monotonic_time();
            outsideSince ??= now;
            if (now - outsideSince < this._HIDE_DELAY_MS * 1000)
                return GLib.SOURCE_CONTINUE;
            this._untrackTimer(this._hideTimer);
            this._hideTimer = null;
            if (!this._shouldForceShow()) this._hide();
            return GLib.SOURCE_REMOVE;
        });
        this._timers.push(this._hideTimer);
    }

    _scheduleRefresh(delay = 16) {
        if (!this._visible || this._refreshTimer) return;
        this._refreshTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
            this._untrackTimer(this._refreshTimer);
            this._refreshTimer = null;
            if (this._visible && !this._appDrag) this._refresh();
            return GLib.SOURCE_REMOVE;
        });
        this._timers.push(this._refreshTimer);
    }

    // ── Render ──────────────────────────────────────────────────────────

    _animateCards(previous) {
        // Wait for the new rows to be allocated, then move them from their old positions.
        global.stage.connectObject('before-paint', () => {
            global.stage.disconnectObject(this._box);
            const axis = this._VERTICAL ? 1 : 0;
            const offset = axis ? 'translation_y' : 'translation_x';
            for (const card of this._cards) {
                if (!card.has_allocation()) continue;
                const key = card._thumb._frontWindow ?? card._thumb._face.text;
                const old = previous.get(key)?.position;
                if (old) {
                    const delta = old[axis] - card.get_transformed_position()[axis];
                    if (Math.abs(delta) < 1) continue;
                    card[offset] = delta;
                    card.ease({ [offset]: 0, duration: 210, mode: Clutter.AnimationMode.EASE_OUT_QUAD });
                } else if (card._thumb._frontWindow) {
                    const thumb = card._thumb;
                    const slide = axis ? 'translation_x' : 'translation_y';
                    thumb[slide] = this._POS === 'left' ? -this._PANEL_W : this._PANEL_W;
                    thumb.opacity = 0;
                    thumb.ease({ [slide]: 0, opacity: 255, duration: 240, mode: Clutter.AnimationMode.EASE_OUT_CUBIC });
                } else {
                    card.set_pivot_point(0.5, 0.5);
                    card.set_scale(0.8, 0.8);
                    card.ease({ scale_x: 1, scale_y: 1, duration: 210, mode: Clutter.AnimationMode.EASE_OUT_QUAD });
                }
            }
        }, this._box);
    }

    _refresh() {
        if (!this._box) return;

        // Nothing to redraw? Then don't — every rebuild recreates a window clone
        // per thumbnail, and this runs on every focus change.
        const signature = this._renderSignature();
        if (signature === this._signature) return;
        const mode = this._settings.get_string('sidebar-mode');
        const animate = mode === 'all-windows' && St.Settings.get().enable_animations;
        const reflow = animate && this._signature?.startsWith('all-windows|');
        const previous = mode === 'all-windows' ? new Map(this._cards.map((card, index) => [
            card._thumb._frontWindow ?? card._thumb._face.text,
            { index, position: reflow && card.has_allocation() ? card.get_transformed_position() : null },
        ])) : null;
        this._signature = signature;

        this._killHoverTimer();
        this._destroyPreview();

        this._disconnectCardSigs();
        this._cards = [];
        this._hoveredIdx = -1;
        this._safeDestroyContent();

        if (mode === 'workspaces')
            this._refreshWorkspaces();
        else if (mode === 'apps')
            this._refreshApps();
        else if (mode === 'all-windows')
            this._refreshAllWindows(previous);
        else
            this._refreshGroups();

        this._layoutCards();
        if (reflow && this._cards.length) this._animateCards(previous);
    }

    /** Fingerprint of everything _refresh() would draw, so a refresh is skipped
     *  when the result would be pixel-identical. */
    _renderSignature() {
        const mode = this._settings.get_string('sidebar-mode');
        const parts = [
            mode, this._scaleFactor, this._themeClass, this._PANEL_W, this._POS, this._scroll.height,
            this._BASE_SCALE, this._PERSP_ANGLE,
            this._settings.get_boolean('show-app-icons') ? 1 : 0,
            this._settings.get_boolean('show-group-count') ? 1 : 0,
        ];
        if ((mode === 'workspaces' || mode === 'all-windows') && this._workspaceSettings)
            parts.push(JSON.stringify(this._workspaceSettings.get_strv(WORKSPACE_NAMES_KEY)));

        // A resize can change both dimensions without changing the aspect ratio.
        const size = win => {
            const { width, height } = win.get_frame_rect();
            return width + 'x' + height;
        };
        const ids = wins => wins.map(w => w.get_id()).join('.') +
            (wins.length ? '@' + size(wins[0]) : '');

        if (mode === 'workspaces') {
            const wsm = global.workspace_manager;
            const activeIdx = wsm.get_active_workspace_index();
            parts.push(activeIdx, this._settings.get_boolean('show-workspace-current') ? 1 : 0);
            for (let i = 0; i < wsm.get_n_workspaces(); i++) {
                const ws = wsm.get_workspace_by_index(i);
                parts.push(`${i}:${ids(ws.list_windows().filter(w => _isNormal(w)))}`);
            }
        } else if (mode === 'apps') {
            const groups = _groupByApp(this._activeWs(), global.display.get_focus_window(), this._appMergeMap);
            for (const g of groups)
                parts.push(`${g.key}:${ids(g.windows)}`);
        } else if (mode === 'all-windows') {
            const wsm = global.workspace_manager;
            const focused = this._foregroundWindow();
            const winSig = w => w.get_id() + '@' + size(w);
            parts.push(focused ? focused.get_id() : 0);
            for (let i = 0; i < wsm.get_n_workspaces(); i++) {
                const ws = wsm.get_workspace_by_index(i);
                if (!ws) continue;
                const wins = ws.list_windows().filter(w => _isNormal(w) && w !== focused);
                parts.push(`${i}:${wins.map(winSig).join('.')}`);
            }
        } else {
            for (const g of this._getInactiveGroups())
                parts.push(`${g.id}:${ids(this._groupWindows(g))}`);
        }
        return parts.join('|');
    }

    _refreshGroups() {
        const all = this._getInactiveGroups();
        for (const group of all.slice(0, MAX_GROUPS)) {
            const card = this._makeGroupCard(group);
            if (card) { this._box.add_child(card); this._cards.push(card); }
        }
        this._addOverflowLabel(all.length - MAX_GROUPS);
    }

    _refreshApps() {
        const focusedWin = global.display.get_focus_window();
        const all = _groupByApp(this._activeWs(), focusedWin, this._appMergeMap);
        for (const group of all.slice(0, MAX_GROUPS)) {
            const card = this._makeAppCard(group);
            if (card) { this._box.add_child(card); this._cards.push(card); }
        }
        this._addOverflowLabel(all.length - MAX_GROUPS);
    }

    // The focus notification can arrive a frame after the minimize signal.
    _foregroundWindow() {
        const focused = global.display.get_focus_window();
        return focused?.minimized ? null : focused;
    }

    /** Preserve each workspace's current order and append newly inactive windows. */
    _refreshAllWindows(previous) {
        const wsm = global.workspace_manager;
        const focused = this._foregroundWindow();
        const n = wsm.get_n_workspaces();
        const sections = [];
        const rank = win => previous.get(win)?.index ?? Number.MAX_SAFE_INTEGER;

        for (let i = 0; i < n; i++) {
            const ws = wsm.get_workspace_by_index(i);
            if (!ws) continue;
            // The focused window is already in front of you — showing it would
            // just be a card of what you are looking at.
            const wins = ws.list_windows()
                .filter(w => _isNormal(w) && w !== focused)
                .sort((a, b) => rank(a) - rank(b) || b.get_user_time() - a.get_user_time());
            if (wins.length === 0) continue;
            sections.push({ index: i, wins });
        }

        const names = this._workspaceSettings?.get_strv(WORKSPACE_NAMES_KEY) ?? [];
        for (const { index, wins } of sections) {
            if (sections.length > 1 || names[index])
                this._addWorkspaceHeader(index);

            for (const win of wins) {
                const card = this._makeWindowCard(win);
                this._box.add_child(card);
                this._cards.push(card);
            }
        }
    }

    /** Headings share the cards' hover and scroll path, without a window preview. */
    _addWorkspaceHeader(wsIndex) {
        const card = this._wrapCard();
        if (this._VERTICAL) card.x_align = Clutter.ActorAlign.FILL;
        const thumb = new St.Widget({ x_align: this._stackAlignment });
        const label = new St.Label({
            text: _workspaceName(this._workspaceSettings, wsIndex),
            style_class: this._cls('stage-ws-header'),
        });
        thumb.add_child(label);
        card.add_child(thumb);
        this._box.add_child(card);

        // Measure after parenting so the theme and display scale are applied.
        const width = label.get_preferred_width(-1)[1];
        thumb._stackWidth = this._VERTICAL
            ? Math.min(width, this._PANEL_W - 2 * CARD_PAD_X * this._scaleFactor) : width;
        thumb._stackHeight = label.get_preferred_height(thumb._stackWidth)[1];
        label.set_size(thumb._stackWidth, thumb._stackHeight);
        thumb._face = label;
        card._thumb = thumb;
        this._wireCardEvents(card, null, this._cards.length);
        this._cards.push(card);
    }

    /** A single-window card for all-windows mode. */
    _makeWindowCard(win) {
        const windows = [win];
        const card = this._wrapCard();
        const thumb = this._makeStackedThumb(windows);
        card.add_child(thumb);
        card._thumb = thumb;

        const idx = this._cards.length;
        this._wireCardEvents(card, windows, idx);
        this._cardSig(card, 'button-release-event', () => {
            this._activateWindow(card);
            return Clutter.EVENT_STOP;
        });
        return card;
    }

    _activateWindow(card) {
        const win = card._thumb._frontWindow;
        this._destroyPreview();
        if (win.minimized) win.unminimize();
        win.activate(global.get_current_time());
        this._scheduleRefresh();
    }

    /** Show "+N" for stages beyond MAX_GROUPS instead of dropping them silently.
     *  Not pushed to `_cards` — it's a label, not a hover/bell-curve target. */
    _addOverflowLabel(hidden) {
        if (hidden <= 0) return;
        if (!this._box) return;
        this._box.add_child(new St.Label({
            text: `+${hidden}`,
            reactive: false,
            x_align: Clutter.ActorAlign.CENTER,
            style_class: this._cls('stage-overflow'),
        }));
    }

    _refreshWorkspaces() {
        const wsm = global.workspace_manager;
        const activeIdx = wsm.get_active_workspace_index();
        const n = wsm.get_n_workspaces();
        const showCurrent = this._settings.get_boolean('show-workspace-current');
        for (let i = 0; i < n; i++) {
            if (!showCurrent && i === activeIdx) continue;
            const ws = wsm.get_workspace_by_index(i);
            const wins = ws.list_windows().filter(w => _isNormal(w));
            if (wins.length === 0 && i !== activeIdx) continue;
            const card = this._makeWorkspaceCard(ws, wins, i, i === activeIdx);
            if (card) { this._box.add_child(card); this._cards.push(card); }
        }
    }

    _stopMotion() {
        if (this._box) global.stage.disconnectObject(this._box);
        this._layoutTimeline?.stop();
        this._layoutTimeline = null;
        this._motion = null;
        if (this._scrollTarget !== null) {
            this._scroll?.vadjustment.remove_transition('value');
            this._scroll?.hadjustment.remove_transition('value');
            this._scrollTarget = null;
        }
    }

    _safeDestroyContent() {
        this._stopMotion();
        if (!this._box) return;
        _nullCloneSources(this._box);
        this._box.destroy_all_children();
    }

    // Each boundary is shared by the bottom of one card and the top of the
    // next. Measure slope from the outside edge toward the desktop.
    _edgeSlopes(hoveredIdx) {
        const count = this._cards.length;
        const center = hoveredIdx < 0 ? count / 2 : hoveredIdx;
        const span = Math.max(1, center, count - center - (hoveredIdx < 0 ? 0 : 1));
        const depth = 0.28 * Math.sin(this._PERSP_ANGLE * Math.PI / 180);
        // Prevent the far edge of an ultrawide window from folding over.
        const minHeightRatio = Math.min(...this._cards.map(({ _thumb }) =>
            _thumb._face instanceof St.Label ? Infinity : _thumb._face.height / _thumb._face.width));
        const step = Math.min(depth / (1 + depth), 0.38 / span, minHeightRatio / 2);
        return Array.from({ length: count + 1 }, (_, i) => {
            // Both edges of the flat, hovered window have slope zero.
            const boundary = hoveredIdx >= 0 && i > hoveredIdx ? i - 1 : i;
            return (center - boundary) * step;
        });
    }

    _previewTransform(face, { top, bottom, scale, scaleY, angle }) {
        const width = face.width;
        const height = face.height;
        const matrix = new Graphene.Matrix();
        if (!this._VERTICAL) {
            const depth = 0.52 * Math.sin(angle * Math.PI / 180);
            matrix.init_from_float([
                scale, 0, 0, 0,
                -depth * width * scale / (2 * height), scale, 0, -depth / height,
                0, 0, 1, 0,
                depth * width * scale / 2, 0, 0, 1 + depth,
            ]);
            return matrix;
        }

        // Project the inside edge to the requested height while keeping the
        // outside edge fixed. This also works for mixed portrait/landscape stacks.
        const fromRight = this._POS === 'right';
        // Tilt the entire line along the row's midpoint without pinching the letters.
        if (face instanceof St.Label) {
            top = (top + bottom) / 2;
            bottom = top;
        }
        const farHeight = height * scaleY - width * scale * (top - bottom);
        const divisor = height * scaleY / farHeight;
        const slope = top * divisor;
        const depth = (divisor - 1) / width;
        matrix.init_from_float([
            scale * (fromRight ? 1 : divisor), scale * (fromRight ? -slope : slope), 0, fromRight ? -depth : depth,
            0, scaleY, 0, 0,
            0, 0, 1, 0,
            0, fromRight ? scale * slope * width : 0, 0, fromRight ? divisor : 1,
        ]);
        return matrix;
    }

    // Allocate only the visible size. The face gets the perspective, while
    // the badge layer tracks its bounds at native scale.
    _layoutThumbnail(thumb, pose) {
        const { scale, scaleY } = pose;
        const face = thumb._face;
        const width = Math.round(face.width * scale);
        const height = Math.round(face.height * scaleY);
        thumb._pose = pose;
        thumb._badges?.set_size(width, height);
        thumb.set_size(Math.round(thumb._stackWidth * scale), Math.round(thumb._stackHeight * scaleY));
        face.set_transform(this._previewTransform(face, pose));
    }

    // Spend only part of the available zoom on perspective, leaving room for hover.
    _restScaleY(base, angle) {
        return this._VERTICAL ? base + (1 - base) * Math.sin(angle * Math.PI / 180) : base;
    }

    _layoutCards() {
        const base = this._BASE_SCALE;
        const angle = this._PERSP_ANGLE;
        const opacity = this._CARD_REST_OPACITY;
        const slopes = this._edgeSlopes(-1);
        const scaleY = this._restScaleY(base, angle);

        for (let i = 0; i < this._cards.length; i++) {
            const card = this._cards[i];

            card.set_opacity(opacity);
            this._layoutThumbnail(card._thumb, {
                top: slopes[i], bottom: slopes[i + 1], scale: base, scaleY, angle,
            });
        }

        // Measure after sizing the cards, including workspace labels and padding.
        this._restingLength = this._VERTICAL
            ? this._box.get_preferred_height(this._scroll.width)[1]
            : this._box.get_preferred_width(this._scroll.height)[1];
    }

    // ── Card builders ───────────────────────────────────────────────────

    /** Transparent hit area shared by the thumbnail and the flat icon. */
    _wrapCard() {
        const card = new St.BoxLayout({
            reactive: true,
            x_align: this._stackAlignment,
            style_class: this._cls('stage-card'),
        });
        // Keep workspace captions below their thumbnails on every panel edge.
        this._setOrientation(card, true);
        return card;
    }

    /** Build a style_class string with the active theme variant appended. */
    _cls(...names) {
        if (this._themeClass)
            return [...names, this._themeClass].join(' ');
        return names.join(' ');
    }

    _makeGroupCard(group) {
        const windows = this._groupWindows(group);
        if (windows.length === 0) return null;

        const card = this._wrapCard();
        const thumb = this._makeStackedThumb(windows);
        card.add_child(thumb);
        card._thumb = thumb;

        const idx = this._cards.length;
        this._wireCardEvents(card, windows, idx);

        this._cardSig(card, 'button-release-event', () => {
            this._destroyPreview();
            this._swapToGroup(group);
            return Clutter.EVENT_STOP;
        });

        return card;
    }

    _makeAppCard(group) {
        const { windows } = group;
        const card = this._wrapCard();
        // Tagged so _appCardGroupAtPointer() can resolve a drag's drop target
        // by hit-testing, without trusting which card's own handler fired.
        card._group = group;
        const thumb = this._makeStackedThumb(windows, { apps: group.apps });
        card.add_child(thumb);
        card._thumb = thumb;

        const idx = this._cards.length;
        this._wireCardEvents(card, windows, idx);

        this._cardSig(card, 'button-press-event', (_a, event) => {
            if (event.get_button() === 3 && group.apps.length > 1) {
                this._unmergeGroup(group);
                return Clutter.EVENT_STOP;
            }
            if (event.get_button() === 1) this._startAppDragCandidate(group, card);
            return Clutter.EVENT_PROPAGATE;
        });
        this._cardSig(card, 'button-release-event', () => {
            this._destroyPreview();
            if (this._endAppDragCandidate()) return Clutter.EVENT_STOP;
            this._activateApp(group);
            return Clutter.EVENT_STOP;
        });

        return card;
    }

    _activateApp(group) {
        const { windows } = group;
        if (windows.length === 0) return;
        for (const win of windows) { if (win.minimized) win.unminimize(); }
        windows[0].activate(global.get_current_time());
        this._scheduleRefresh();
    }

    /** Fit a window in the preview, or cover the back layers of a stack. */
    _makeWindowClone(win, maxW, maxH, { cover = false, maxScale = Infinity } = {}) {
        // Live clone preferred (works for minimized windows too, like alt-tab);
        // the cached still is only a fallback for a gone/unusable actor.
        const geom = this._windowGeometry(win) ?? this._snapshots.get(win);
        if (!geom) return null;

        const { aw, ah } = geom;
        const fit = cover ? Math.max : Math.min;
        const scale = Math.min(fit(maxW / aw, maxH / ah), maxScale);

        const inner = geom.content
            ? new St.Widget({ reactive: false, content: geom.content })
            : new Clutter.Clone({ source: geom.actor, reactive: false });
        inner.set_size(Math.round(aw * scale), Math.round(ah * scale));
        return inner;
    }

    /** Size of `win`'s compositor actor — the whole thing, shadow included. */
    _windowGeometry(win) {
        const actor = win.get_compositor_private?.();
        if (!actor) return null;

        const [aw, ah] = actor.get_size();
        if (!(aw > 0) || !(ah > 0)) return null;

        return { aw, ah, actor, content: null };
    }

    /** Freeze win's appearance as a last-resort thumbnail for when its actor is
     *  gone by draw time. Call while still on screen; cache is capped, oldest evicted first. */
    _captureSnapshot(win) {
        const geom = this._windowGeometry(win);
        if (!geom) return;

        // Returns null when the actor has no drawable buffer; the icon
        // fallback covers that case.
        const content = geom.actor.paint_to_content(null);
        if (!content) return;
        this._snapshots.delete(win);   // re-insert so it counts as newest
        this._snapshots.set(win, { aw: geom.aw, ah: geom.ah, actor: null, content });
        while (this._snapshots.size > MAX_SNAPSHOTS)
            this._snapshots.delete(this._snapshots.keys().next().value);
    }

    _dropSnapshot(win) {
        this._snapshots.delete(win);
    }

    /** Clamp an aspect ratio into the range a card can sensibly display. */
    _clampAspect(ratio) {
        if (!(ratio > 0)) return null;
        return Math.min(THUMB_ASPECT_MAX, Math.max(THUMB_ASPECT_MIN, ratio));
    }

    /** Shape of the display — what a maximized window looks like. */
    _monitorAspect() {
        const mon = _getMon();
        return (mon && this._clampAspect(mon.width / mon.height)) ??
               this._clampAspect(THUMB_W / THUMB_H);
    }

    /** Thumbnail size for a stack of `count` windows, derived from the sidebar
     *  width — a fixed THUMB_W doesn't fit once fan-out + card padding are added. */
    _thumbSize(count, win) {
        const sf = this._scaleFactor;
        const layers = Math.min(Math.max(count, 1), MAX_STACK);
        const frame = win?.get_frame_rect();
        const hasFrame = frame?.width > 0 && frame.height > 0;
        const ratio = hasFrame ? frame.width / frame.height : this._monitorAspect();

        // Fan-out is a fraction of the thumbnail, not a fixed offset, so
        // `size + (layers-1)·size·k ≤ budget` always has a solution.
        if (!this._VERTICAL) {
            // The bottom panel's thickness caps the height.
            const budgetH = this._PANEL_W - (CARD_MARGIN + 2 * CARD_PAD_Y) * sf;
            const kv = STACK_V / THUMB_W;
            const fittedH = budgetH / (1 + (layers - 1) * kv);
            const h = Math.round(Math.max(MIN_THUMB_W * sf / THUMB_ASPECT_MAX, fittedH));
            return [h * Math.min(ratio, THUMB_ASPECT_MAX), h * Math.min(1, THUMB_ASPECT_MAX / ratio)];
        }

        const budget = this._PANEL_W - (CARD_MARGIN + 2 * CARD_PAD_X) * sf;
        const k = STACK_H / THUMB_W;
        const fitted = budget / (1 + (layers - 1) * k);

        const maxWidth = Math.max(MIN_THUMB_W * sf, fitted);
        if (!hasFrame) return [maxWidth, maxWidth / ratio];

        // Both dimensions share the same reference: a maximized window on this monitor.
        const area = win.get_work_area_current_monitor();
        const desktopScale = maxWidth / Math.max(1, area.width);
        const maxHeight = desktopScale * Math.max(1, area.height);
        const maximized = frame.width >= area.width && frame.height >= area.height;
        const limit = maximized ? 1 : 0.94;
        const minScale = maxWidth * 0.48 / Math.max(frame.width, frame.height);
        const fit = Math.min(Math.max(desktopScale, minScale),
            limit * maxWidth / frame.width, limit * maxHeight / frame.height);
        return [frame.width * fit, frame.height * fit];
    }

    /** Per-layer stack offsets, kept proportional to the thumbnail size. */
    _stackStep(thumbW) {
        return [thumbW * (STACK_H / THUMB_W), thumbW * (STACK_V / THUMB_W)];
    }

    _makeStackedThumb(windows, { showIcons = true, apps = null } = {}) {
        const sf = this._scaleFactor;
        const [tw, th] = this._thumbSize(windows.length, windows[0]);
        for (const win of windows) this._watchWindow(win);
        const [sh, sv] = this._stackStep(tw);
        const n = Math.min(windows.length, MAX_STACK);
        // An empty stage still renders one empty slot; `n - 1` would otherwise
        // give the container a negative fan-out and shrink it below the layer.
        const layers = Math.max(n, 1);
        const totalH = (layers - 1) * sh;
        const totalV = (layers - 1) * sv;
        const container = new St.Widget({ reactive: false });
        container._frontWindow = windows[0] ?? null;
        container._stackWidth = tw + totalH;
        container._stackHeight = th + totalV;
        const face = new St.Widget({ reactive: false });
        face.set_size(tw, th);
        container.add_child(face);
        container._face = face;

        // Render back → front: back cards fan out to the right
        for (let i = n - 1; i >= 0; i--) {
            const win = windows[i];
            const x = i * sh;
            const y = i * sv;
            const isFront = (i === 0);
            const layerOpacity = isFront ? 255 : Math.max(140, 210 - i * 30);

            const layer = new St.Widget({
                reactive: false,
                style_class: this._cls(isFront ? 'stage-thumb-layer' : 'stage-thumb-layer-back'),
                opacity: layerOpacity,
            });
            layer.set_size(tw, th);
            layer.set_position(x, y);

            const content = this._makeWindowClone(win, tw, th, { cover: !isFront && this._VERTICAL });
            if (content) {
                const viewport = new St.Widget({ reactive: false, clip_to_allocation: true });
                viewport.set_size(tw, th);
                viewport.add_effect(new PreviewCorners(tw / sf, th / sf));
                const frame = win.get_frame_rect();
                const buffer = win.get_buffer_rect();
                if (isFront && frame.width > 0 && frame.height > 0 &&
                    frame.x >= buffer.x && frame.y >= buffer.y &&
                    frame.x + frame.width <= buffer.x + buffer.width &&
                    frame.y + frame.height <= buffer.y + buffer.height) {
                    const fit = tw / frame.width;
                    content.set_size(buffer.width * fit, buffer.height * fit);
                    content.set_position((buffer.x - frame.x) * fit, (buffer.y - frame.y) * fit);
                } else {
                    content.set_position((tw - content.width) / 2, (th - content.height) / 2);
                }
                viewport.add_child(content);
                layer.add_child(viewport);
            } else {
                this._addIconFallback(layer, win, tw, th);
            }

            face.add_child(layer);
        }

        const showAppIcons = showIcons && n > 0 && this._settings.get_boolean('show-app-icons');
        const showGroupCount = windows.length > 1 && this._settings.get_boolean('show-group-count');
        if (!showAppIcons && !showGroupCount)
            return container;

        const badges = new St.Widget({
            reactive: false,
            layout_manager: new Clutter.BinLayout(),
        });
        badges.set_size(tw, th);
        badges.set_position(0, 0);
        container.add_child(badges);
        container._badges = badges;

        if (showAppIcons) {
            const tracker = Shell.WindowTracker.get_default();
            const thumbnailApps = apps ?? windows.map(win => tracker.get_window_app(win));
            this._addThumbnailIcons(badges, thumbnailApps, tw / sf, th / sf);
        }

        // The opposite corner keeps the count clear of the app icons.
        if (showGroupCount) {
            badges.add_child(new St.Label({
                text: `${windows.length}`,
                style_class: this._cls('stage-badge'),
                reactive: false,
                x_expand: true,
                y_expand: true,
                x_align: Clutter.ActorAlign.END,
                y_align: Clutter.ActorAlign.START,
            }));
        }

        return container;
    }

    _addThumbnailIcons(badges, apps, width, height) {
        // Match the padding and spacing in .stage-app-badge.
        const edge = 2;
        const spacing = 4;
        const available = Math.min(width, height) * this._BASE_SCALE;
        const iconSize = Math.max(1, Math.min(ICON_SIZE, Math.floor(available * 0.75)));
        const slots = Math.max(1, Math.floor((width * this._BASE_SCALE - 2 * edge + spacing) / (iconSize + spacing)));
        const overlap = 8 * this._scaleFactor;
        const iconBox = new St.BoxLayout({
            reactive: false,
            style_class: 'stage-app-badge',
            x_expand: true,
            y_expand: true,
            x_align: this._stackAlignment,
            y_align: Clutter.ActorAlign.END,
            translation_y: overlap,
            translation_x: this._POS === 'right' ? overlap : -overlap,
        });
        const seenApps = new Set();
        for (const app of apps) {
            if (seenApps.size >= slots)
                break;
            if (!app || seenApps.has(app.get_id()))
                continue;

            iconBox.add_child(app.create_icon_texture(iconSize));
            seenApps.add(app.get_id());
        }

        if (seenApps.size > 0)
            badges.add_child(iconBox);
        else
            iconBox.destroy();
    }

    _addIconFallback(layer, win, tw, th) {
        const tracker = Shell.WindowTracker.get_default();
        const app = tracker.get_window_app(win);
        if (app) {
            const sf = this._scaleFactor;
            const iconPx = 48 * sf;
            const icon = app.create_icon_texture(48);  // px arg is logical
            icon.set_position((tw - iconPx) / 2, (th - iconPx) / 2);
            layer.add_child(icon);
        }
    }

    _makeWorkspaceCard(ws, wins, wsIndex, isCurrent) {
        const card = this._wrapCard();
        const thumb = this._makeStackedThumb(wins, { showIcons: false });
        card.add_child(thumb);
        card._thumb = thumb;

        const wsName = _workspaceName(this._workspaceSettings, wsIndex);
        card.add_child(new St.Label({
            text: isCurrent ? _('%s (current)').replace('%s', () => wsName) : wsName,
            x_align: Clutter.ActorAlign.CENTER,
            style_class: this._cls(isCurrent ? 'stage-ws-label-current' : 'stage-ws-label'),
        }));
        if (wins.length > 0) {
            card.add_child(new St.Label({
                text: ngettext('%d window', '%d windows', wins.length)
                    .replace('%d', `${wins.length}`),
                x_align: Clutter.ActorAlign.CENTER,
                style_class: this._cls('stage-ws-meta'),
            }));
        }

        const idx = this._cards.length;
        this._wireCardEvents(card, wins, idx);
        this._cardSig(card, 'button-release-event', () => {
            this._destroyPreview();
            if (!isCurrent) ws.activate(global.get_current_time());
            this._scheduleRefresh();
            return Clutter.EVENT_STOP;
        });
        return card;
    }

    // ── Bell curve scaling ──────────────────────────────────────────────

    /** Ease all cards back to resting state. Eases rather than snaps — snapping
     *  cancelled a card's own in-flight leave-event ease, causing a visible jump. */
    _resetAllCardScales() {
        this._applyBellCurve(-1);
    }

    _applyBellCurve(focus) {
        if (!this._cards.length) return;
        this._focus = focus;
        const base = this._BASE_SCALE;
        const angle = this._PERSP_ANGLE;
        const restY = this._restScaleY(base, angle);
        const restingOpacity = this._CARD_REST_OPACITY;
        const vertical = this._VERTICAL;
        const viewport = vertical ? this._scroll.height : this._scroll.width;
        const available = Math.max(0, viewport - this._restingLength - this._cards.length);

        // Blend the two adjacent projections so each shared edge stays parallel.
        const lower = Math.floor(focus);
        const frac = focus - lower;
        const slopes = this._edgeSlopes(lower);
        if (frac) {
            const upper = this._edgeSlopes(lower + 1);
            for (let i = 0; i < slopes.length; i++)
                slopes[i] += (upper[i] - slopes[i]) * frac;
        }

        let growth = 0;
        let spare = 0;
        const factors = this._cards.map((card, i) => {
            const factor = focus < 0 ? 0 : _bellCurve(i - focus, BELL_SIGMA);
            const extent = vertical ? card._thumb._stackHeight : card._thumb._stackWidth;
            growth += extent * factor;
            spare += extent * (1 - factor);
            return factor;
        });
        // On a full strip, borrow space from the other cards without moving the scroll limits.
        const maxZoom = growth ? Math.min(1 - restY, (available + spare * 0.10) / growth) : 0;
        // A flat card needs the same scale on both axes, even at zero magnification.
        const strength = this._settings.get_int('card-magnification') / 100;
        const hoverScale = base + (restY + maxZoom - base) * strength;
        const zoom = hoverScale - restY;
        const shrink = spare ? Math.max(0, growth * zoom - available) / spare : 0;
        const changes = this._cards.map((card, i) => {
            const factor = factors[i];
            const reduction = shrink * (1 - factor);
            const target = {
                top: slopes[i], bottom: slopes[i + 1],
                scale: base + (hoverScale - base) * factor - reduction,
                scaleY: restY + zoom * factor - reduction,
                angle: angle * (1 - factor),
                opacity: Math.round(restingOpacity + (CARD_HOVER_OPACITY - restingOpacity) * factor),
            };
            return { card, thumb: card._thumb, target };
        });
        this._animateLayout(changes, focus < 0 ? 220 : 190);
    }

    // Retarget a single running timeline instead of restarting it for every pointer event.
    _animateLayout(changes, duration) {
        if (!St.Settings.get().enable_animations || !this._box.mapped) {
            this._layoutTimeline?.stop();
            this._layoutTimeline = null;
            this._motion = null;
            for (const { card, thumb, target } of changes) {
                card.opacity = target.opacity;
                this._layoutThumbnail(thumb, target);
            }
            return;
        }
        const now = GLib.get_monotonic_time();
        this._motion = { changes, duration, end: now + duration * 1000 };
        if (this._layoutTimeline) return;

        let previous = now;
        const timeline = new Clutter.Timeline({ actor: this._box, duration: 1000, repeat_count: -1 });
        this._layoutTimeline = timeline;
        timeline.connect('new-frame', () => {
            const { changes, duration, end } = this._motion;
            const time = GLib.get_monotonic_time();
            const done = time >= end;
            const progress = 1 - Math.exp(-5 * (time - previous) / (duration * 1000));
            previous = time;
            const mix = (from, to) => done ? to : from + (to - from) * progress;
            for (const { card, thumb, target } of changes) {
                const start = thumb._pose;
                const opacity = mix(start.opacity ?? card.opacity, target.opacity);
                card.opacity = Math.round(opacity);
                this._layoutThumbnail(thumb, {
                    top: mix(start.top, target.top), bottom: mix(start.bottom, target.bottom),
                    scale: mix(start.scale, target.scale), scaleY: mix(start.scaleY, target.scaleY),
                    angle: mix(start.angle, target.angle), opacity,
                });
            }
            if (done) {
                timeline.stop();
                this._layoutTimeline = null;
                this._motion = null;
            }
        });
        timeline.start();
    }

    // ── Card events ─────────────────────────────────────────────────────

    _wireCardEvents(card, windows, cardIdx) {
        // Cards are the only reactive actors in the sidebar, so the wheel has to
        // be handled here — not just on the (non-reactive) scroll view.
        this._cardSig(card, 'scroll-event', (_actor, event) => this._onScrollEvent(event));

        card._enter = () => {
            if (!this._visible || this._scrollTarget !== null || this._appDrag)
                return Clutter.EVENT_PROPAGATE;
            const axis = this._VERTICAL ? 1 : 0;
            const extent = axis ? card.height : card.width;
            const local = global.get_pointer()[axis] - card.get_transformed_position()[axis];
            const offset = extent > 0 ? Math.max(-0.5, Math.min(0.5, local / extent - 0.5)) : 0;
            const focus = Math.max(0, Math.min(this._cards.length - 1, cardIdx + offset));
            if (this._hoveredIdx === cardIdx && Math.abs(focus - this._focus) < 0.02)
                return Clutter.EVENT_PROPAGATE;
            this._hoveredIdx = cardIdx;
            this._applyBellCurve(focus);

            // Only open the full preview once the pointer has settled.
            this._killHoverTimer();
            this._hoverTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 220, () => {
                this._untrackTimer(this._hoverTimer);
                this._hoverTimer = null;
                if (this._focus !== cardIdx) this._applyBellCurve(cardIdx);
                if (windows && !this._preview) this._showPreview(card, windows);
                return GLib.SOURCE_REMOVE;
            });
            this._timers.push(this._hoverTimer);
            return Clutter.EVENT_PROPAGATE;
        };
        this._cardSig(card, 'enter-event', card._enter);
        this._cardSig(card, 'motion-event', card._enter);

        this._cardSig(card, 'leave-event', (_actor, event) => {
            const next = this._crossingRelated(event);
            if (this._hoveredIdx !== cardIdx || (next && card.contains(next)))
                return;
            this._hoveredIdx = -1;
            this._killHoverTimer();
            this._destroyPreview();

            // Crossing the gap into another card cancels this return to rest.
            this._hoverTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 40, () => {
                this._untrackTimer(this._hoverTimer); this._hoverTimer = null;
                this._resetAllCardScales();
                return GLib.SOURCE_REMOVE;
            });
            this._timers.push(this._hoverTimer);
        });
    }

    // ── Preview ─────────────────────────────────────────────────────────

    /** Larger preview of ALL windows in the group, tiled vertically. Falls back
     *  to an icon grid when no compositor actors are available. */
    _showPreview(card, windows) {
        this._destroyPreview();

        const mon = _getMon();
        const topH = Main.panel ? Main.panel.height : 0;
        const [cardX, cardY] = card.get_transformed_position();

        // Collect windows that have compositor actors (cloneable)
        const cloneable = windows.filter(w => !!w.get_compositor_private());

        if (cloneable.length === 0) {
            this._showIconPreview(windows, cardX, cardY);
            return;
        }

        // Tile vertically; capped in logical units so the preview is the same
        // physical size at any display density.
        const sf = this._scaleFactor;
        const maxPreviewW = Math.min(mon.width * 0.32, 500 * sf);
        const padding = 8 * sf;
        const gap = 6 * sf;
        const shown = Math.min(cloneable.length, 4);
        const maxWinH = (mon.height * 0.45 - padding * 2 - gap * (shown - 1)) / shown;
        const clones = [];
        let maxCloneW = 0;
        let totalH = padding * 2;

        for (const w of cloneable.slice(0, 4)) {
            // Shares the thumbnail clone helper; capped at 1:1 so a small window
            // is never magnified into blur.
            const holder = this._makeWindowClone(w, maxPreviewW - padding * 2, maxWinH, { maxScale: 1 });
            if (!holder) continue;
            clones.push(holder);
            totalH += holder.height + gap;
            maxCloneW = Math.max(maxCloneW, holder.width);
        }

        if (clones.length === 0) {
            this._showIconPreview(windows, cardX, cardY);
            return;
        }

        totalH -= gap; // remove trailing gap
        const previewW = maxCloneW + padding * 2;
        const previewH = totalH;

        this._preview = new St.Widget({
            style_class: this._cls('stage-preview'),
            reactive: false,
        });
        this._preview.set_size(previewW, previewH);
        this._preview.set_position(
            ...this._previewPos(mon, topH, previewW, previewH, 8 * sf, cardX, cardY));

        let yOff = padding;
        for (const holder of clones) {
            holder.set_position(padding + (maxCloneW - holder.width) / 2, yOff);
            this._preview.add_child(holder);
            yOff += holder.height + gap;
        }

        Main.layoutManager.addChrome(this._preview, { trackFullscreen: false });
        this._preview.set_opacity(0);
        this._preview.ease({ opacity: 255, duration: 150, mode: Clutter.AnimationMode.EASE_OUT_QUAD });
    }

    /** Fallback preview: app icons + names when clones aren't available. */
    _showIconPreview(windows, cardX, cardY) {
        const tracker = Shell.WindowTracker.get_default();
        const mon = _getMon();
        const topH = Main.panel ? Main.panel.height : 0;
        const sf = this._scaleFactor;

        const previewW = 220 * sf;
        const previewH = 160 * sf;

        this._preview = new St.Widget({
            style_class: this._cls('stage-preview'),
            reactive: false,
        });
        this._preview.set_size(previewW, previewH);
        this._preview.set_position(
            ...this._previewPos(mon, topH, previewW, previewH, 8, cardX, cardY));

        const seenApps = new Map();
        for (const w of windows) {
            const app = tracker.get_window_app(w);
            if (app && !seenApps.has(app.get_id())) seenApps.set(app.get_id(), app);
        }

        let yOff = 14 * sf;
        const names = [...seenApps.values()].map(a => a.get_name()).join(', ');
        const title = new St.Label({
            text: names || _('Application'),
            style_class: this._cls('stage-preview-title'),
        });
        title.set_position(14 * sf, yOff);
        title.set_width(previewW - 28 * sf);
        this._preview.add_child(title);
        yOff += 28 * sf;

        let xOff = 14 * sf;
        const iconStep = 56 * sf;
        const iconPx = 48 * sf;
        for (const [, app] of seenApps) {
            const icon = app.create_icon_texture(48);
            icon.set_position(xOff, yOff);
            this._preview.add_child(icon);
            xOff += iconStep;
            if (xOff + iconPx > previewW) { xOff = 14 * sf; yOff += iconStep; }
        }

        this._preview.add_child(new St.Label({
            text: ngettext('%d window (minimized)', '%d windows (minimized)', windows.length)
                .replace('%d', `${windows.length}`),
            style_class: this._cls('stage-preview-meta'),
            x: 14 * sf, y: previewH - 24 * sf,
        }));

        Main.layoutManager.addChrome(this._preview, { trackFullscreen: false });
        this._preview.set_opacity(0);
        this._preview.ease({ opacity: 255, duration: 150, mode: Clutter.AnimationMode.EASE_OUT_QUAD });
    }

    _destroyPreview() {
        if (this._preview) {
            _nullCloneSources(this._preview);
            Main.layoutManager.removeChrome(this._preview);
            this._preview.destroy();
            this._preview = null;
        }
    }

    // ── Util ──
    // Per-timer kill helpers — named explicitly so shexli (EGO-L-004) can trace
    // GLib.source_remove(this._fooTimer) statically.

    _untrackTimer(id) {
        const i = this._timers.indexOf(id);
        if (i >= 0) this._timers.splice(i, 1);
    }

    _killRefreshTimer() {
        if (this._refreshTimer) { GLib.source_remove(this._refreshTimer); this._untrackTimer(this._refreshTimer); this._refreshTimer = null; }
    }

    _killHideTimer() {
        if (this._hideTimer) { GLib.source_remove(this._hideTimer); this._untrackTimer(this._hideTimer); this._hideTimer = null; }
    }

    _killHoverTimer() {
        if (this._hoverTimer) { GLib.source_remove(this._hoverTimer); this._untrackTimer(this._hoverTimer); this._hoverTimer = null; }
    }

    _killSwapTimer() {
        if (this._swapTimer) { GLib.source_remove(this._swapTimer); this._untrackTimer(this._swapTimer); this._swapTimer = null; }
    }

    _killEdgeTimer() {
        if (this._edgeTimer) { GLib.source_remove(this._edgeTimer); this._untrackTimer(this._edgeTimer); this._edgeTimer = null; }
    }

    // ── Show-on-empty-workspace ──────────────────────────────────────────

    /**
      * Whether the active workspace has any visible (non-minimized) normal
      * windows. Returns false when every window is minimized, i.e. the user
      * is looking at bare wallpaper.
      */
    _wsHasVisibleWindows() {
        const ws = this._activeWs();
        if (!ws) return false;
        return ws.list_windows().some(w => _isNormal(w) && !w.minimized);
    }

    /**
      * Whether the sidebar should be force-shown right now, overriding
      * auto-hide. True only when ALL of:
      *   1. The 'show-on-empty-workspace' setting is on.
      *   2. The sidebar is enabled.
      *   3. The active workspace has no visible (non-minimized) normal windows.
      * Works in all 3 sidebar modes (groups, apps, workspaces).
      */
    _shouldForceShow() {
        return this._settings.get_boolean('show-on-empty-workspace') &&
            !this._wsHasVisibleWindows();
    }

    /**
      * Re-evaluate whether force-show should kick in or recede. Called on
      * every state change that could flip the answer: workspace switch,
      * minimize, unminimize, window map/destroy, and setting toggle.
      */
    _syncForceShow() {
        if (this._fullscreen()) return;

        if (this._shouldForceShow()) {
            // Empty desktop — make sure sidebar is visible.
            this._killHideTimer();
            if (!this._visible) this._show();
        } else {
            this._scheduleHide();
        }
    }
}


// ─── ArcSidebar ─────────────────────────────────────────────────────────────
// Carousel-style sidebar; owns its own actors/settings/timers/signals, never
// shares state with StageSidebar. Spec: docs/superpowers/specs/2026-07-30-arc-sidebar-design.md.

const ARC_BASE_GRID_W    = 158;
const ARC_BASE_GRID_H    = 89;
const ARC_BASE_ICON_SIZE = 42;
const ARC_ICON_OVL       = 20;
const ARC_PAD_H          = 12;
const ARC_MAX_ANGLE      = 52;
const ARC_SCROLL_FRICTION = 0.82;
const ARC_SCROLL_MIN_VEL  = 0.005;
const ARC_DRAG_THRESHOLD  = 18;   // logical px — scaled by _scaleFactor before use
const ARC_GHOST_SIZE      = 100;  // logical px — scaled by _scaleFactor before use
const ARC_RADIUS_RATIO   = 0.48;  // fraction of workarea height/width
const ARC_MIN_RADIUS     = 200;   // logical px floor for a degenerate (very short) workarea

const ARC_KEYBINDINGS = [
    'toggle-sidebar',
    'keybinding-arc-next',
    'keybinding-arc-prev',
    'keybinding-arc-activate',
    'keybinding-arc-close',
];

class ArcSidebar {
    constructor(settings) {
        this._settings = settings;
        this._sigSources = new Set();
        this._cardSigSources = new Set();

        this._monitor = null;
        this._isVisible = false;
        this._persistMode = false;
        this._persistEnabled = false;
        this._scaleFactor = 1;

        this._timers = [];               // every live timeout id (drained in disable)
        this._hideTimer = null;
        this._physicsTimer = null;
        this._persistTimer = null;
        this._scrollTimer = null;
        this._refreshTimer = null;
        this._dragPollTimer = null;
        this._edgeTimer = null;          // pointer-dwell before an edge reveal

        this._groups = [];
        this._offset = 0;
        this._velocity = 0;
        this._containers = [];
        this._drag = null;
        this._dragGhost = null;

        this._mergeMap = new Map();
        this._orderMap = new Map();
        this._groupStates = new Map();

        this._panel = null;
        this._edge = null;
        this._geo = null;

        this._boundKeys = [];
    }

    enable() {
        this._scaleFactor = St.ThemeContext.get_for_stage(global.stage).scale_factor || 1;
        this._monitor = this._pickMonitor();
        this._loadMergeMap();
        this._loadOrderMap();
        this._loadConfig();
        this._buildUI();
        this._addKeybindings();

        this._sig(global.display, 'notify::focus-window', () => {
            this._trackFocus();
            this._scheduleRefresh();
        });
        this._sig(Main.layoutManager, 'monitors-changed', () => this._rebuild());
        this._sig(this._settings, 'changed', (_s, key) => {
            if (key === 'arc-order-map') { this._loadOrderMap(); this._scheduleRefresh(); }
            else if (key === 'arc-merge-map') { this._loadMergeMap(); this._scheduleRefresh(); }
            else if (key === 'arc-persistent-mode') {
                this._persistEnabled = this._settings.get_boolean('arc-persistent-mode');
                if (this._persistEnabled) this._armPersistTimer();
                else { this._killPersistTimer(); this._persistMode = false; }
            }
            else if (ARC_KEYBINDINGS.includes(key)) { this._removeKeybindings(); this._addKeybindings(); }
            else this._rebuild();
        });

        this._scheduleRefresh();
        if (this._settings.get_boolean('arc-persistent-mode')) this._armPersistTimer();
    }

    disable() {
        this._cancelDrag();
        this._removeKeybindings();
        this._killHideTimer();
        this._killPhysicsTimer();
        this._killScrollTimer();
        this._killPersistTimer();
        this._killRefreshTimer();
        this._killEdgeTimer();
        this._killCardTimers();
        // Anything the named fields above did not cover.
        this._timers.splice(0).forEach(id => GLib.source_remove(id));

        this._sigSources.forEach(o => o.disconnectObject(this));
        this._sigSources.clear();
        this._disconnectCardSigs();

        this._destroyUI();
        this._settings = null;
    }

    // ── Signal / timer helpers (same pattern as StageSidebar, EGO-L-003/004) ──

    _sig(obj, signal, cb) {
        obj.connectObject(signal, cb, this);
        this._sigSources.add(obj);
    }

    _cardSig(obj, signal, cb) {
        obj.connectObject(signal, cb, this);
        this._cardSigSources.add(obj);
    }

    _disconnectCardSigs() {
        this._cardSigSources.forEach(o => o.disconnectObject(this));
        this._cardSigSources.clear();
    }

    _untrackTimer(id) {
        const i = this._timers.indexOf(id);
        if (i >= 0) this._timers.splice(i, 1);
    }

    _killHideTimer() { if (this._hideTimer) { GLib.source_remove(this._hideTimer); this._untrackTimer(this._hideTimer); this._hideTimer = null; } }
    _killPhysicsTimer() { if (this._physicsTimer) { GLib.source_remove(this._physicsTimer); this._untrackTimer(this._physicsTimer); this._physicsTimer = null; } }
    _killScrollTimer() { if (this._scrollTimer) { GLib.source_remove(this._scrollTimer); this._untrackTimer(this._scrollTimer); this._scrollTimer = null; } }
    _killPersistTimer() { if (this._persistTimer) { GLib.source_remove(this._persistTimer); this._untrackTimer(this._persistTimer); this._persistTimer = null; } }
    _killRefreshTimer() { if (this._refreshTimer) { GLib.source_remove(this._refreshTimer); this._untrackTimer(this._refreshTimer); this._refreshTimer = null; } }
    _killDragPollTimer() { if (this._dragPollTimer) { GLib.source_remove(this._dragPollTimer); this._untrackTimer(this._dragPollTimer); this._dragPollTimer = null; } }
    _killEdgeTimer() { if (this._edgeTimer) { GLib.source_remove(this._edgeTimer); this._untrackTimer(this._edgeTimer); this._edgeTimer = null; } }

    _killCardTimers() {
        this._containers.forEach(c => this._killGridTimers(c._grid));
    }

    /** Drop a grid's fan/close timeouts. Also what its 'destroy' handler runs,
     *  so a card that goes away on its own takes its timeouts with it. */
    _killGridTimers(g) {
        if (!g) return;
        if (g._fanTimer) { GLib.source_remove(g._fanTimer); this._untrackTimer(g._fanTimer); g._fanTimer = null; }
        if (g._closeTimer) { GLib.source_remove(g._closeTimer); this._untrackTimer(g._closeTimer); g._closeTimer = null; }
    }

    _armPersistTimer() {
        this._killPersistTimer();
        this._persistTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 500, () => {
            this._checkPersistence();
            return GLib.SOURCE_CONTINUE;
        });
        this._timers.push(this._persistTimer);
    }

    // ── Filled in by later tasks ──

    _pickMonitor() { return _getMon(); }

    _loadMergeMap() {
        const raw = this._settings.get_string('arc-merge-map');
        try {
            this._mergeMap = new Map(Object.entries(JSON.parse(raw)));
        } catch (_) {
            this._mergeMap = new Map();
        }
        // Repair maps from versions that folded a group key back in as an app id:
        // drop those phantom entries (no app id contains the join separator),
        // then collapse the duplicate segments they left behind.
        for (const [aId, gKey] of [...this._mergeMap]) {
            if (aId.includes('|')) this._mergeMap.delete(aId);
            else this._mergeMap.set(aId, [...new Set(gKey.split('|'))].sort().join('|'));
        }
    }

    _saveMergeMap() {
        this._settings.set_string('arc-merge-map', JSON.stringify(Object.fromEntries(this._mergeMap)));
    }

    _loadOrderMap() {
        const raw = this._settings.get_string('arc-order-map');
        try {
            this._orderMap = new Map(Object.entries(JSON.parse(raw)).map(([k, v]) => [k, Number(v)]));
        } catch (_) {
            this._orderMap = new Map();
        }
    }

    _saveOrderMap() {
        this._settings.set_string('arc-order-map', JSON.stringify(Object.fromEntries(this._orderMap)));
    }

    _mergeApps(sourceAppId, targetAppId) {
        const targetKey = this._mergeMap.get(targetAppId) ?? targetAppId;
        // Seed with the target's app id, never its group key: a key is a join of
        // ids, so folding one back in as an id doubles the key on every merge.
        const members = new Set([targetAppId, sourceAppId]);
        this._mergeMap.forEach((gKey, aId) => { if (gKey === targetKey) members.add(aId); });
        const newKey = [...members].sort().join('|');
        members.forEach(aId => this._mergeMap.set(aId, newKey));
        this._saveMergeMap();
    }

    _unmergeApp(appId) {
        this._mergeMap.delete(appId);
        const counts = new Map();
        this._mergeMap.forEach(gKey => counts.set(gKey, (counts.get(gKey) ?? 0) + 1));
        const toDelete = [];
        this._mergeMap.forEach((gKey, aId) => { if ((counts.get(gKey) ?? 0) <= 1) toDelete.push(aId); });
        toDelete.forEach(aId => this._mergeMap.delete(aId));
        this._saveMergeMap();
    }

    _buildGroups() {
        const workspace = global.workspace_manager.get_active_workspace();
        const tracker   = Shell.WindowTracker.get_default();
        const byApp     = new Map();

        workspace.list_windows().forEach(win => {
            if (!_isNormal(win)) return;
            const app = tracker.get_window_app(win);
            if (!app) return;
            const id = app.get_id();
            if (!byApp.has(id)) byApp.set(id, { app, windows: [] });
            byApp.get(id).windows.push(win);
        });

        const byGroup = new Map();
        byApp.forEach(({ app, windows }, appId) => {
            const groupKey = this._mergeMap.get(appId) ?? appId;
            if (!byGroup.has(groupKey)) byGroup.set(groupKey, { appIds: [], apps: [], windows: [], key: groupKey });
            const g = byGroup.get(groupKey);
            g.appIds.push(appId);
            g.apps.push(app);
            g.windows.push(...windows);
        });

        this._groups = [...byGroup.values()].map(g => {
            g.appIds.sort();
            g.app = g.apps[0];
            return g;
        });

        const liveAppIds = new Set(byApp.keys());
        this._groupStates.forEach((_, id) => { if (!liveAppIds.has(id)) this._groupStates.delete(id); });

        this._groups.sort((a, b) => {
            const oa = this._orderMap.has(a.key) ? this._orderMap.get(a.key) : Number.MAX_SAFE_INTEGER;
            const ob = this._orderMap.has(b.key) ? this._orderMap.get(b.key) : Number.MAX_SAFE_INTEGER;
            return oa - ob;
        });

        this._offset = Math.max(0, Math.min(this._offset, this._groups.length - 1));

        const focused = global.display.get_focus_window();
        if (focused) {
            this._groups.forEach(g => {
                const fi = g.windows.indexOf(focused);
                if (fi > 0) {
                    g.windows.splice(fi, 1);
                    g.windows.unshift(focused);
                    const fApp = Shell.WindowTracker.get_default().get_window_app(focused);
                    if (fApp) g.app = fApp;
                }
            });
        }
    }

    _loadConfig() {
        const s   = this._settings;
        const pct = s.get_int('arc-card-scale') / 100;

        this._gW        = Math.round(ARC_BASE_GRID_W * pct * this._scaleFactor);
        this._gH        = Math.round(ARC_BASE_GRID_H * pct * this._scaleFactor);
        this._iS        = Math.round(ARC_BASE_ICON_SIZE * pct * this._scaleFactor);
        this._panelSize = Math.ceil(this._gW * 1.12 + ARC_PAD_H * this._scaleFactor * 2);
        this._cxOffset  = ARC_PAD_H * this._scaleFactor + this._gW / 2;
        this._angleStep = s.get_int('arc-angle-step');
        this._hideDelay = s.get_int('auto-hide-delay');
        this._scrollStep = this._mapSpeed(s.get_int('arc-scroll-speed'));
        this._pos       = s.get_string('arc-panel-position');
        this._persistEnabled = s.get_boolean('arc-persistent-mode');
        this._geo       = this._computeGeo();
    }

    _mapSpeed(val) {
        return 0.01 + (val - 1) * (0.15 - 0.01) / 19;
    }

    get _EDGE_W() { return this._settings.get_int('edge-trigger-width') * this._scaleFactor; }
    /** Pointer dwell before an edge reveal. A duration, so it is NOT scaled. */
    get _EDGE_DELAY_MS() { return this._settings.get_int('edge-trigger-delay'); }

    _computeGeo() {
        const mon = this._monitor;
        const PS  = this._panelSize;
        const CX  = this._cxOffset;
        const sf  = this._scaleFactor;

        const monIdx = Main.layoutManager.monitors.indexOf(mon);
        const wa = Main.layoutManager.getWorkAreaForMonitor(monIdx >= 0 ? monIdx : 0);

        const R_side   = Math.max(Math.round(ARC_MIN_RADIUS * sf), Math.round(wa.height * ARC_RADIUS_RATIO));
        const R_bottom = Math.max(Math.round(ARC_MIN_RADIUS * sf), Math.round(wa.width  * ARC_RADIUS_RATIO));

        const waCY = wa.y - mon.y + wa.height / 2;
        const waCX = wa.x - mon.x + wa.width  / 2;
        const hotLen = Math.round(Math.min(wa.height, wa.width) * 0.35);
        const latY = wa.y - mon.y;
        const latH = wa.height;

        switch (this._pos) {
            case 'right':
                return {
                    panelX: mon.x + mon.width,       panelY: mon.y + latY,
                    panelW: PS,                       panelH: latH,
                    visX:   mon.x + mon.width - PS,   visY:   mon.y + latY,
                    hidX:   mon.x + mon.width,        hidY:   mon.y + latY,
                    edgeX:  mon.x + mon.width - this._EDGE_W,
                    edgeY:  mon.y + waCY - hotLen / 2,
                    edgeW:  this._EDGE_W, edgeH: hotLen,
                    arcCX:  PS - CX + R_side,
                    arcCY:  waCY - latY,
                    centerAngle: 180,
                    arcR: R_side,
                };
            case 'bottom':
                return {
                    panelX: mon.x,      panelY: mon.y + mon.height,
                    panelW: mon.width,  panelH: PS,
                    visX:   mon.x,      visY:   mon.y + mon.height - PS,
                    hidX:   mon.x,      hidY:   mon.y + mon.height,
                    edgeX:  mon.x + waCX - hotLen / 2,
                    edgeY:  mon.y + mon.height - this._EDGE_W,
                    edgeW:  hotLen, edgeH: this._EDGE_W,
                    arcCX:  waCX,
                    arcCY:  PS - CX + R_bottom,
                    centerAngle: -90,
                    arcR: R_bottom,
                };
            default: // left
                return {
                    panelX: mon.x - PS, panelY: mon.y + latY,
                    panelW: PS,         panelH: latH,
                    visX:   mon.x,      visY:   mon.y + latY,
                    hidX:   mon.x - PS, hidY:   mon.y + latY,
                    edgeX:  mon.x,
                    edgeY:  mon.y + waCY - hotLen / 2,
                    edgeW:  this._EDGE_W, edgeH: hotLen,
                    arcCX:  CX - R_side,
                    arcCY:  waCY - latY,
                    centerAngle: 0,
                    arcR: R_side,
                };
        }
    }

    _buildGrid(group, gridW, gridH, scale) {
        const windows = group.windows.slice(0, 4);
        const r = Math.round(10 * scale);

        const grid = new St.Widget({
            reactive: false,
            width: gridW, height: gridH,
            clip_to_allocation: false,
            style: `border-radius: ${Math.round(14 * scale)}px;`,
        });
        grid._cards = [];
        grid._fanned = false;
        grid._fanTimer = null;
        grid._closeTimer = null;
        this._cardSig(grid, 'destroy', () => this._killGridTimers(grid));
        grid._gridW = gridW;
        grid._gridH = gridH;
        grid._scale = scale;

        windows.forEach((win, idx) => {
            const actor = win.get_compositor_private();
            const fr    = win.get_frame_rect();
            const winW  = fr.width  || gridW;
            const winH  = fr.height || gridH;
            const s     = Math.min(gridW / winW, gridH / winH);
            const cW    = Math.round(winW * s);
            const cH    = Math.round(winH * s);

            const card = new St.Widget({
                reactive: true, width: cW, height: cH,
                clip_to_allocation: true,
                style: `border-radius: ${r}px;`,
            });
            card.set_pivot_point(0.5, 0.5);

            if (actor)
                card.add_child(new Clutter.Clone({ source: actor, width: cW, height: cH }));
            else
                card.add_child(new St.Widget({ style: `background-color:#2a2a2a; border-radius:${r}px;`, width: cW, height: cH }));

            const dim = new St.Widget({
                reactive: false, width: cW, height: cH,
                style: 'background-color: rgba(0,0,0,0.45); border-radius: inherit;',
                opacity: 0,
            });

            this._cardSig(card, 'button-release-event', (_a, ev) => {
                if (ev.get_button() === 2) {
                    win.delete(global.get_current_time());
                    this._scheduleRefresh();
                    return Clutter.EVENT_STOP;
                }
                if (ev.get_button() !== 1) return Clutter.EVENT_PROPAGATE;
                if (idx > 0) { group.windows.splice(idx, 1); group.windows.unshift(win); }
                this._activateGroup(group, win);
                return Clutter.EVENT_STOP;
            });

            grid._cards.push({ card, dim, win, cW, cH });
        });

        [...grid._cards].reverse().forEach(({ card, dim }) => {
            grid.add_child(card);
            grid.add_child(dim);
        });

        this._positionStack(grid, false);
        return grid;
    }

    _positionStack(grid, animate = true) {
        const scale = grid._scale;
        const OFFSETS = [
            { dx: 0,                      dy: 0,                      rot:  0.0 },
            { dx: Math.round(10 * scale), dy: Math.round( 7 * scale), rot:  3.8 },
            { dx: Math.round(19 * scale), dy: Math.round(13 * scale), rot: -2.6 },
            { dx: Math.round(27 * scale), dy: Math.round(18 * scale), rot:  2.0 },
        ];
        grid._cards.forEach(({ card, dim, icon, iconBaseX, iconBaseY }, i) => {
            const off = OFFSETS[i] ?? OFFSETS[OFFSETS.length - 1];
            if (animate) {
                card.ease({
                    x: off.dx, y: off.dy, rotation_angle_z: off.rot, opacity: 255,
                    duration: 240, mode: Clutter.AnimationMode.EASE_OUT_QUAD
                });
            } else {
                card.set_position(off.dx, off.dy);
                card.opacity = 255;
            }
            dim.set_position(off.dx, off.dy);
            if (icon && iconBaseX !== undefined) {
                if (animate) icon.ease({ x: iconBaseX, y: iconBaseY, duration: 240, mode: Clutter.AnimationMode.EASE_OUT_QUAD });
                else icon.set_position(iconBaseX, iconBaseY);
            }
        });
        grid._fanned = false;
    }

    _positionFan(grid) {
        const count = grid._cards.length;
        if (count <= 1) return { shift: 0, isBottom: this._pos === 'bottom' };
        const isBottom = this._pos === 'bottom';
        const step = isBottom ? Math.round(grid._gridW * 0.90) : Math.round(grid._gridH * 0.88);

        const padH = grid._padH ?? 0;
        const sz   = grid._iconSz ?? 0;
        const ovf  = grid._iconOvf ?? 0;

        grid._cards.forEach(({ card, dim, icon, cW, cH }, i) => {
            const dx = isBottom ? i * step : 0;
            const dy = isBottom ? 0 : i * step;
            card.ease({
                x: dx, y: dy, rotation_angle_z: 0, opacity: 255,
                duration: 280, mode: Clutter.AnimationMode.EASE_OUT_BACK
            });
            dim.set_position(dx, dy);
            if (icon && sz) {
                let ix, iy;
                if (isBottom) { ix = padH + dx - ovf; iy = dy - ovf; }
                else if (this._pos === 'right') { ix = padH + dx + cW - sz + ovf; iy = dy + cH - sz + ovf; }
                else { ix = padH + dx - ovf; iy = dy + cH - sz + ovf; }
                icon.ease({ x: ix, y: iy, duration: 280, mode: Clutter.AnimationMode.EASE_OUT_BACK });
            }
        });
        grid._fanned = true;
        return { shift: (count - 1) * step, isBottom };
    }

    _buildIconRow(container, group, gridW, iconSize, iconOvl, padH, scale, grid) {
        const tracker = Shell.WindowTracker.get_default();
        const sz  = Math.round(iconSize * 0.92);
        const ovf = Math.round(sz * 0.28);
        const dX  = Math.round(sz * 0.72);
        const dY  = Math.round(sz * 0.14);

        grid._padH = padH;
        grid._iconSz = sz;
        grid._iconOvf = ovf;

        grid._cards.forEach(({ win, cW, cH }, i) => {
            const app = tracker.get_window_app(win);
            if (!app) return;

            // Anchor to the card's own fitted size (cW/cH), not the nominal box —
            // a letterboxed card is smaller, so anchoring to the box's far edge stranded the badge in blank space.
            let bx, by;
            if (this._pos === 'right') { bx = padH + cW - sz + ovf - i * dX; by = cH - sz + ovf - i * dY; }
            else if (this._pos === 'bottom') { bx = padH - ovf + i * dX; by = -ovf + i * dY; }
            else { bx = padH - ovf + i * dX; by = cH - sz + ovf - i * dY; }

            const icon = new St.Widget({ width: sz, height: sz, reactive: true });
            icon.add_child(app.create_icon_texture(sz));
            icon.set_position(bx, by);
            container.add_child(icon);

            this._cardSig(icon, 'button-release-event', (_a, ev) => {
                if (ev.get_button() === 2) {
                    win.delete(global.get_current_time());
                    this._scheduleRefresh();
                    return Clutter.EVENT_STOP;
                }
                if (ev.get_button() !== 1) return Clutter.EVENT_PROPAGATE;
                if (i > 0) { group.windows.splice(i, 1); group.windows.unshift(win); }
                this._activateGroup(group, win);
                return Clutter.EVENT_STOP;
            });

            grid._cards[i].icon = icon;
            grid._cards[i].iconBaseX = bx;
            grid._cards[i].iconBaseY = by;
        });
    }

    _buildUI() {
        const geo = this._geo;

        // Not clipped: cards extend past this nominal box as they curve away
        // from the front — clipping would hide cards the angle cull already chose to show.
        this._panel = new St.Widget({
            reactive: true, clip_to_allocation: false,
            width: geo.panelW, height: geo.panelH,
        });
        this._panel.set_position(geo.panelX, geo.panelY);
        Main.layoutManager.addChrome(this._panel, { trackFullscreen: true });

        this._edge = new St.Widget({ reactive: true, width: geo.edgeW, height: geo.edgeH });
        this._edge.set_position(geo.edgeX, geo.edgeY);
        Main.layoutManager.addChrome(this._edge, { trackFullscreen: false });

        // Same dwell as StageSidebar — see the enter-event there and issue #2.
        this._sig(this._edge, 'enter-event', () => {
            if (this._isVisible) return;
            const delay = this._EDGE_DELAY_MS;
            if (delay <= 0) {
                this._showPanel();
                return;
            }
            this._killEdgeTimer();
            this._edgeTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
                this._untrackTimer(this._edgeTimer); this._edgeTimer = null;
                if (!this._isVisible) this._showPanel();
                return GLib.SOURCE_REMOVE;
            });
            this._timers.push(this._edgeTimer);
        });
        this._sig(this._edge, 'leave-event', () => this._killEdgeTimer());
        this._sig(this._panel, 'enter-event', () => { if (!this._drag) this._cancelHide(); });
        this._sig(this._panel, 'leave-event', () => { if (this._isVisible && !this._drag) this._startHide(); });
        this._sig(this._panel, 'scroll-event', (_a, event) => { this._handleScroll(event); return Clutter.EVENT_STOP; });
    }

    _destroyUI() {
        this._cancelHide();
        this._containers.forEach(c => c.destroy());
        this._containers = [];
        if (this._edge)  { this._edge.destroy();  this._edge = null; }
        if (this._panel) { this._panel.destroy(); this._panel = null; }
    }

    _rebuild() {
        const wasVisible = this._isVisible;
        this._isVisible = false;
        this._monitor = this._pickMonitor();
        this._destroyUI();
        this._loadConfig();
        this._buildUI();
        if (wasVisible) this._showPanel();
        else this._scheduleRefresh();
    }

    _scheduleRefresh() {
        this._killRefreshTimer();
        this._refreshTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 50, () => {
            this._untrackTimer(this._refreshTimer); this._refreshTimer = null;
            this._buildGroups();
            this._redraw();
            return GLib.SOURCE_REMOVE;
        });
        this._timers.push(this._refreshTimer);
    }

    _trackFocus() {
        const focused = global.display.get_focus_window();
        if (!focused) return;
        const app = Shell.WindowTracker.get_default().get_window_app(focused);
        if (!app) return;
        const id = app.get_id();
        if (!this._groupStates.has(id)) this._groupStates.set(id, { savedLayout: new Map(), lastFocused: focused });
        else this._groupStates.get(id).lastFocused = focused;
    }

    _redraw() {
        if (!this._panel) return;

        this._killCardTimers();
        this._disconnectCardSigs();
        this._containers.forEach(c => c.destroy());
        this._containers = [];
        if (this._groups.length === 0) return;

        const geo = this._geo;

        this._groups.forEach((group, idx) => {
            const relIdx = idx - this._offset;
            if (Math.abs(relIdx * this._angleStep) > ARC_MAX_ANGLE + this._angleStep) return;

            const angleDeg = geo.centerAngle + relIdx * this._angleStep;
            const angleRad = angleDeg * Math.PI / 180;
            const itemCX = geo.arcCX + geo.arcR * Math.cos(angleRad);
            const itemCY = geo.arcCY + geo.arcR * Math.sin(angleRad);

            const dist  = Math.abs(relIdx);
            const scale = Math.pow(0.78, dist);

            const sW = Math.round(this._gW * scale);
            const sH = Math.round(this._gH * scale);
            const sI = Math.round(this._iS * scale);
            const sOvl = Math.round(ARC_ICON_OVL * this._scaleFactor * scale);
            const sP = Math.round(ARC_PAD_H * this._scaleFactor * scale);
            const totH = sH + sI - sOvl;

            const baseX = Math.round(itemCX - sW / 2 - sP);
            const baseY = Math.round(itemCY - totH / 2);

            const container = new St.Widget({
                reactive: true, track_hover: true,
                width: sW + sP * 2, height: totH,
            });
            container.set_pivot_point(0.5, 0.5);
            container.set_position(baseX, baseY);
            container._baseX = baseX;
            container._baseY = baseY;
            container._groupRef = group;

            const grid = this._buildGrid(group, sW, sH, scale);
            grid.set_position(sP, 0);
            container.add_child(grid);
            container._grid = grid;

            this._buildIconRow(container, group, sW, sI, sOvl, sP, scale, grid);

            this._cardSig(container, 'notify::hover', () => this._onCardHover(container));
            this._cardSig(container, 'button-press-event', (_a, event) => this._onCardPress(container, group, event));
            this._cardSig(container, 'button-release-event', (_a, event) => this._onCardRelease(container, group, idx, event));

            this._containers.push(container);
            this._panel.add_child(container);
        });
    }

    _onCardHover(container) {
        if (container.hover) {
            this._containers.forEach(c => {
                const isThis = c === container;
                c.ease({
                    scale_x: isThis ? 1.08 : 0.95, scale_y: isThis ? 1.08 : 0.95,
                    duration: 180, mode: Clutter.AnimationMode.EASE_OUT_QUAD
                });
            });
            this._panel.set_child_above_sibling(container, null);
            const g = container._grid;
            if (g && !g._fanned && !g._fanTimer) {
                g._fanTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 350, () => {
                    this._untrackTimer(g._fanTimer); g._fanTimer = null;
                    if (container.hover) {
                        const { shift, isBottom } = this._positionFan(g);
                        this._pushSiblings(container, shift, isBottom);
                    }
                    return GLib.SOURCE_REMOVE;
                });
                this._timers.push(g._fanTimer);
            }
        } else {
            const g = container._grid;
            this._killGridTimers(g);
            if (g?._fanned) {
                if (g._closeTimer) { GLib.source_remove(g._closeTimer); this._untrackTimer(g._closeTimer); g._closeTimer = null; }
                g._closeTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 470, () => {
                    this._untrackTimer(g._closeTimer); g._closeTimer = null;
                    if (!container.hover) {
                        this._positionStack(g);
                        this._pushSiblings(container, 0, this._pos === 'bottom');
                    }
                    return GLib.SOURCE_REMOVE;
                });
                this._timers.push(g._closeTimer);
            }
        }
    }

    /** Shoves arc siblings out of a fanned card's way (else the fan just paints
     *  over the next group). Only siblings ahead of `container` move, matching _positionFan()'s direction. */
    _pushSiblings(container, shift, isBottom) {
        const idx = this._containers.indexOf(container);
        this._containers.forEach((c, i) => {
            if (c === container || i <= idx) return;
            c.ease({
                x: c._baseX + (isBottom ? shift : 0),
                y: c._baseY + (isBottom ? 0 : shift),
                duration: 240, mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        });
    }

    _activateGroup(group, focusWin = null) {
        const tracker = Shell.WindowTracker.get_default();
        const focused = global.display.get_focus_window();
        if (focused) {
            const app = tracker.get_window_app(focused);
            if (app) {
                const fid = app.get_id();
                if (!this._groupStates.has(fid)) this._groupStates.set(fid, { savedLayout: new Map(), lastFocused: focused });
                const state = this._groupStates.get(fid);
                state.savedLayout.clear();
                global.workspace_manager.get_active_workspace().list_windows().forEach(win => {
                    const wa = tracker.get_window_app(win);
                    if (wa && wa.get_id() === fid) state.savedLayout.set(win, win.get_frame_rect());
                });
            }
        }

        global.workspace_manager.get_active_workspace().list_windows().forEach(win => {
            if (_isNormal(win) && !group.windows.includes(win) && !win.minimized) win.minimize();
        });

        group.windows.forEach(win => {
            if (win.minimized) win.unminimize();
            const app = tracker.get_window_app(win);
            if (app) {
                const state = this._groupStates.get(app.get_id());
                if (state?.savedLayout.has(win)) {
                    const rect = state.savedLayout.get(win);
                    win.move_resize_frame?.(true, rect.x, rect.y, rect.width, rect.height);
                }
            }
        });

        let target = focusWin ?? null;
        if (!target) group.appIds.forEach(id => { if (!target) target = this._groupStates.get(id)?.lastFocused; });
        (target ?? group.windows[0])?.activate(global.get_current_time());

        this._hidePanel();
    }

    _onCardPress(container, group, event) {
        if (event.get_button() === 3 && group.appIds.length > 1) {
            group.appIds.forEach(id => this._unmergeApp(id));
            this._scheduleRefresh();
            return Clutter.EVENT_STOP;
        }
        if (event.get_button() === 1) {
            this._cancelDrag();
            const [px, py] = global.get_pointer();
            this._drag = { group, card: container, startX: px, startY: py, moved: false };
            this._sig(global.stage, 'motion-event', (_a, ev) => this._onDragMotion(ev));
            this._armDragPollTimer();
        }
        return Clutter.EVENT_PROPAGATE;
    }

    /** Safety net: resolves the drag from live pointer-button state, not just
     *  release-event — covers the origin card dying mid-drag, which kills Clutter's implicit grab before release fires. */
    _armDragPollTimer() {
        this._killDragPollTimer();
        this._dragPollTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 50, () => {
            if (!this._drag) { this._untrackTimer(this._dragPollTimer); this._dragPollTimer = null; return GLib.SOURCE_REMOVE; }
            const [px, py, mask] = global.get_pointer();
            if (mask & Clutter.ModifierType.BUTTON1_MASK) return GLib.SOURCE_CONTINUE;

            this._dragPollTimer = null;
            const drag = this._drag;
            this._cancelDrag();
            if (drag.moved) this._commitDrag(drag.group, px, py);
            else this._activateGroup(drag.group);
            return GLib.SOURCE_REMOVE;
        });
        this._timers.push(this._dragPollTimer);
    }

    _onDragMotion(event) {
        if (!this._drag) return Clutter.EVENT_PROPAGATE;
        const [px, py] = event.get_coords();
        const dx = px - this._drag.startX;
        const dy = py - this._drag.startY;
        if (!this._drag.moved && Math.hypot(dx, dy) > ARC_DRAG_THRESHOLD * this._scaleFactor) {
            this._drag.moved = true;
            this._startDragGhost(this._drag.group);
        }
        if (this._drag.moved) this._updateDragGhost(px, py);
        return Clutter.EVENT_PROPAGATE;
    }

    _onCardRelease(_container, group, idx, event) {
        if (event.get_button() !== 1) return Clutter.EVENT_PROPAGATE;
        const drag = this._drag;
        if (!drag) return Clutter.EVENT_PROPAGATE;
        const [px, py] = global.get_pointer();
        this._cancelDrag();

        if (!drag.moved) {
            if (idx !== Math.round(this._offset)) this._scrollTo(idx, () => this._activateGroup(group));
            else this._activateGroup(group);
            return Clutter.EVENT_STOP;
        }

        this._commitDrag(drag.group, px, py);
        return Clutter.EVENT_STOP;
    }

    _commitDrag(group, px, py) {
        const geo = this._geo;
        const inside = px >= geo.visX && px <= geo.visX + geo.panelW &&
                       py >= geo.visY && py <= geo.visY + geo.panelH;
        if (inside) this._reorderGroup(group, px, py);
        else this._mergeIntoActive(group);
    }

    _mergeIntoActive(sourceGroup) {
        const focused = global.display.get_focus_window();
        const activeApp = focused ? Shell.WindowTracker.get_default().get_window_app(focused) : null;
        const sourceAppId = sourceGroup.app.get_id ? sourceGroup.app.get_id() : sourceGroup.appIds[0];
        const activeAppId = activeApp?.get_id();

        // No distinct app to merge into — dropping outside the panel still
        // opens the group rather than stranding it mid-drag.
        if (!activeApp || activeAppId === sourceAppId) {
            this._activateGroup(sourceGroup);
            return;
        }

        this._mergeApps(sourceAppId, activeAppId);
        sourceGroup.windows.forEach(win => { if (win.minimized) win.unminimize(); win.raise?.(); });
        this._hidePanel();
        this._scheduleRefresh();
    }

    _reorderGroup(group, px, py) {
        if (this._groups.length < 2 || this._containers.length < 2) return;
        const sourceIdx = this._groups.indexOf(group);
        if (sourceIdx === -1) return;

        let targetIdx = sourceIdx;
        let minDist = Infinity;
        this._containers.forEach((c, i) => {
            const cx = c.x + c.width / 2;
            const cy = c.y + c.height / 2;
            const dist = this._pos === 'bottom' ? Math.abs(px - cx) : Math.abs(py - cy);
            if (dist < minDist) { minDist = dist; targetIdx = i; }
        });
        if (targetIdx === sourceIdx) return;

        const ordered = [...this._groups];
        const [moved] = ordered.splice(sourceIdx, 1);
        ordered.splice(targetIdx, 0, moved);
        this._orderMap.clear();
        ordered.forEach((g, i) => this._orderMap.set(g.key, i));
        this._saveOrderMap();
        this._scheduleRefresh();
    }

    _startDragGhost(group) {
        const size = Math.round(ARC_GHOST_SIZE * this._scaleFactor);
        const ghost = new St.Widget({
            width: size, height: size, opacity: 220,
            style: 'background-color: rgba(30,30,30,0.88); border-radius: 18px; border: 2px solid rgba(255,255,255,0.28);',
        });
        ghost.set_pivot_point(0.5, 0.5);
        const iconSize = Math.round(48 * this._scaleFactor);
        const icon = new St.Widget({ width: iconSize, height: iconSize });
        icon.add_child(group.app.create_icon_texture(iconSize));
        icon.set_position(size / 2 - iconSize / 2, size / 2 - iconSize / 2);
        ghost.add_child(icon);
        Main.uiGroup.add_child(ghost);
        this._dragGhost = ghost;
    }

    _updateDragGhost(px, py) {
        if (!this._dragGhost) return;
        const size = Math.round(ARC_GHOST_SIZE * this._scaleFactor);
        this._dragGhost.set_position(px - size / 2, py - size / 2);
    }

    _killDragGhost() { if (this._dragGhost) { this._dragGhost.destroy(); this._dragGhost = null; } }

    _cancelDrag() {
        this._killDragPollTimer();
        this._killDragGhost();
        // Unconditional — disable() calls this, and an early return here would
        // read as selective disable (same fix as _cancelAppDrag).
        this._drag = null;
        global.stage.disconnectObject(this);
    }

    _handleScroll(event) {
        const dir = event.get_scroll_direction();
        const isBottom = this._pos === 'bottom';
        if (dir === Clutter.ScrollDirection.SMOOTH) {
            const [dx, dy] = event.get_scroll_delta();
            const delta = isBottom ? dx : dy;
            if (Math.abs(delta) > 0.01) { this._velocity += delta * this._scrollStep; this._startPhysics(); }
        } else if (dir === Clutter.ScrollDirection.DOWN || dir === Clutter.ScrollDirection.RIGHT) {
            this._velocity += this._scrollStep; this._startPhysics();
        } else if (dir === Clutter.ScrollDirection.UP || dir === Clutter.ScrollDirection.LEFT) {
            this._velocity -= this._scrollStep; this._startPhysics();
        }
    }

    _startPhysics() {
        this._killScrollTimer();
        // EGO-L-007: inlined, not via _killPhysicsTimer — shexli wants the
        // remove textually adjacent to this re-arm (see _scrollTo() below).
        if (this._physicsTimer) { GLib.source_remove(this._physicsTimer); this._untrackTimer(this._physicsTimer); this._physicsTimer = null; }
        this._physicsTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 16, () => {
            this._offset += this._velocity;
            this._velocity *= ARC_SCROLL_FRICTION;
            const max = Math.max(0, this._groups.length - 1);
            if (this._offset < 0) { this._offset = 0; this._velocity = 0; }
            if (this._offset > max) { this._offset = max; this._velocity = 0; }
            this._redraw();
            if (Math.abs(this._velocity) < ARC_SCROLL_MIN_VEL) {
                this._velocity = 0;
                this._untrackTimer(this._physicsTimer); this._physicsTimer = null;
                return GLib.SOURCE_REMOVE;
            }
            return GLib.SOURCE_CONTINUE;
        });
        this._timers.push(this._physicsTimer);
    }

    _scrollTo(targetIdx, onComplete) {
        this._velocity = 0;
        targetIdx = Math.max(0, Math.min(targetIdx, this._groups.length - 1));
        const start = this._offset;
        const frames = Math.max(8, Math.round(Math.abs(targetIdx - start) * 12));
        let frame = 0;
        this._killPhysicsTimer();
        // EGO-L-007: inlined, not via _killScrollTimer — shexli wants the
        // remove textually adjacent to this re-arm.
        if (this._scrollTimer) { GLib.source_remove(this._scrollTimer); this._untrackTimer(this._scrollTimer); this._scrollTimer = null; }
        this._scrollTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 16, () => {
            frame++;
            this._offset = start + (targetIdx - start) * (1 - Math.pow(1 - frame / frames, 3));
            this._redraw();
            if (frame >= frames) {
                this._offset = targetIdx;
                this._untrackTimer(this._scrollTimer); this._scrollTimer = null;
                this._redraw();
                onComplete?.();
                return GLib.SOURCE_REMOVE;
            }
            return GLib.SOURCE_CONTINUE;
        });
        this._timers.push(this._scrollTimer);
    }

    _showPanel() {
        if (this._isVisible || !this._panel) return;
        this._isVisible = true;
        this._cancelHide();
        this._scheduleRefresh();
        const geo = this._geo;
        this._panel.ease({ x: geo.visX, y: geo.visY, duration: 220, mode: Clutter.AnimationMode.EASE_OUT_QUAD });
    }

    _hidePanel() {
        if (!this._isVisible || !this._panel) return;
        this._isVisible = false;
        this._cancelHide();
        const geo = this._geo;
        this._panel.ease({ x: geo.hidX, y: geo.hidY, duration: 220, mode: Clutter.AnimationMode.EASE_OUT_QUAD });
    }

    _startHide() {
        if (this._persistMode) return;
        this._cancelHide();
        this._hideTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, this._hideDelay, () => {
            this._hidePanel();
            this._untrackTimer(this._hideTimer); this._hideTimer = null;
            return GLib.SOURCE_REMOVE;
        });
        this._timers.push(this._hideTimer);
    }

    _cancelHide() { this._killHideTimer(); }

    _checkPersistence() {
        if (!this._persistEnabled) {
            if (this._persistMode) { this._persistMode = false; this._hidePanel(); }
            return;
        }
        const ws = global.workspace_manager.get_active_workspace();
        const geo = this._geo;
        const px1 = geo.visX, py1 = geo.visY, px2 = geo.visX + geo.panelW, py2 = geo.visY + geo.panelH;
        const clear = !ws.list_windows().some(win => {
            if (win.minimized || !_isNormal(win)) return false;
            const r = win.get_frame_rect();
            return r.x < px2 && r.x + r.width > px1 && r.y < py2 && r.y + r.height > py1;
        });
        if (clear && !this._persistMode) { this._persistMode = true; if (!this._isVisible) this._showPanel(); }
        else if (!clear && this._persistMode) { this._persistMode = false; this._hidePanel(); }
    }

    _addKeybindings() {
        this._boundKeys = [];
        ARC_KEYBINDINGS.forEach(key => {
            const binding = this._settings.get_strv(key)[0];
            if (!binding || binding === '') return;
            Main.wm.addKeybinding(
                key, this._settings,
                Meta.KeyBindingFlags.NONE,
                Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW,
                this._keybindingCallback(key),
            );
            this._boundKeys.push(key);
        });
    }

    _keybindingCallback(key) {
        switch (key) {
            case 'toggle-sidebar': return () => this._toggleVisible();
            case 'keybinding-arc-next': return () => this._scrollTo(Math.round(this._offset) + 1);
            case 'keybinding-arc-prev': return () => this._scrollTo(Math.round(this._offset) - 1);
            case 'keybinding-arc-activate': return () => {
                const idx = Math.round(this._offset);
                if (this._groups[idx]) { if (!this._isVisible) this._showPanel(); this._activateGroup(this._groups[idx]); }
            };
            case 'keybinding-arc-close': return () => {
                const idx = Math.round(this._offset);
                const grp = this._groups[idx];
                if (grp?.windows[0]) {
                    grp.windows[0].delete(global.get_current_time());
                    this._scheduleRefresh();
                }
            };
        }
        return () => {};
    }

    _removeKeybindings() {
        this._boundKeys.forEach(key => Main.wm.removeKeybinding(key));
        this._boundKeys = [];
    }

    _toggleVisible() {
        if (this._isVisible) this._hidePanel();
        else this._showPanel();
    }
}


// ─── Main ───────────────────────────────────────────────────────────────────

export default class StageManagerExtension extends Extension {
    enable() {
        this._sigSources = new Set();
        this._settings = this.getSettings();
        this._workspaceSettings = new Gio.Settings({ schema_id: 'org.gnome.desktop.wm.preferences' });
        this._migrateMaximize();
        this._max = new MaximizeToWorkspace(this._settings);
        this._max.enable();
        this._buildActiveSidebar();
        this._addOverviewWorkspaceName();
        this._sig(this._workspaceSettings, `changed::${WORKSPACE_NAMES_KEY}`, () => {
            if (this._side instanceof StageSidebar)
                this._side._scheduleRefresh();
        });
        this._sig(this._settings, 'changed::sidebar-layout', () => this._swapSidebar());
    }

    _addOverviewWorkspaceName() {
        // Let the overview's search container allocate space for the name.
        const controls = Main.overview?._overview?.controls;
        const search = controls?.searchEntry;
        const searchBin = search?.get_parent();
        if (!(searchBin instanceof St.Bin) || searchBin.child !== search)
            return;

        const column = new St.BoxLayout({ style_class: 'stage-overview-workspace-column' });
        if ('orientation' in St.BoxLayout.prototype)
            column.orientation = Clutter.Orientation.VERTICAL;
        else
            column.vertical = true;
        const row = new St.BoxLayout({
            style_class: 'stage-overview-workspace',
            x_align: Clutter.ActorAlign.CENTER,
        });
        const label = new St.Label({
            style_class: 'stage-overview-workspace-name',
            y_align: Clutter.ActorAlign.CENTER,
        });
        const entry = new St.Entry({
            style_class: 'stage-overview-workspace-entry',
            hint_text: _('Workspace name'),
            accessible_name: _('Workspace name'),
            can_focus: true,
            visible: false,
        });
        const icon = new St.Icon({ icon_name: 'document-edit-symbolic', icon_size: 14 });
        const button = new St.Button({
            style_class: 'button stage-overview-workspace-edit',
            accessible_name: _('Rename workspace'),
            can_focus: true,
            child: icon,
        });
        row.add_child(label);
        row.add_child(entry);
        row.add_child(button);
        searchBin.set_child(null);
        column.add_child(search);
        column.add_child(row);
        searchBin.set_child(column);
        this._removeOverviewWorkspaceName = () => {
            if (searchBin.child === column) {
                column.remove_child(search);
                searchBin.set_child(search);
            }
            column.destroy();
        };

        const manager = global.workspace_manager;
        let editing = null;
        const stopEditing = () => {
            editing = null;
            entry.hide();
            label.show();
            icon.icon_name = 'document-edit-symbolic';
            button.accessible_name = _('Rename workspace');
        };
        const syncName = () => {
            label.text = _workspaceName(this._workspaceSettings, manager.get_active_workspace_index());
        };
        const saveName = () => {
            if (editing !== manager.get_active_workspace())
                return;
            const index = editing.index();
            const names = this._workspaceSettings.get_strv(WORKSPACE_NAMES_KEY);
            while (names.length <= index)
                names.push('');
            names[index] = entry.get_text().trim();
            if (!this._workspaceSettings.set_strv(WORKSPACE_NAMES_KEY, names))
                return;
            button.grab_key_focus();
            stopEditing();
        };
        button.connect('clicked', () => {
            if (editing) {
                saveName();
                return;
            }
            editing = manager.get_active_workspace();
            entry.set_text(label.text);
            label.hide();
            entry.show();
            icon.icon_name = 'emblem-ok-symbolic';
            button.accessible_name = _('Save workspace name');
            entry.clutter_text.grab_key_focus();
            entry.clutter_text.set_selection(0, -1);
        });
        entry.clutter_text.connect('activate', saveName);
        entry.clutter_text.connect('key-press-event', (_actor, event) => {
            if (event.get_key_symbol() !== Clutter.KEY_Escape)
                return Clutter.EVENT_PROPAGATE;
            button.grab_key_focus();
            stopEditing();
            return Clutter.EVENT_STOP;
        });
        this._sig(manager, 'active-workspace-changed', () => {
            stopEditing();
            syncName();
        });
        this._sig(manager, 'workspaces-reordered', syncName);
        this._sig(this._workspaceSettings, `changed::${WORKSPACE_NAMES_KEY}`, syncName);
        this._sig(Main.overview, 'hiding', stopEditing);
        const syncVisibility = () => {
            row.visible = !controls._searchController.searchActive && !controls.dash.showAppsButton.checked;
            if (!row.visible)
                stopEditing();
        };
        this._sig(controls._searchController, 'notify::search-active', syncVisibility);
        this._sig(controls.dash.showAppsButton, 'notify::checked', syncVisibility);
        syncName();
        syncVisibility();
    }

    /** Fold the two deprecated maximize switches into maximize-behavior once.
     *  Workspace wins when both were on — that was the old precedence. */
    _migrateMaximize() {
        if (this._settings.get_boolean('maximize-migrated')) return;
        if (this._settings.get_boolean('enable-maximize-to-workspace'))
            this._settings.set_string('maximize-behavior', 'workspace');
        else if (this._settings.get_boolean('maximize-to-new-group'))
            this._settings.set_string('maximize-behavior', 'stage');
        this._settings.set_boolean('maximize-migrated', true);
    }

    _sig(obj, signal, cb) {
        obj.connectObject(signal, cb, this);
        this._sigSources.add(obj);
    }

    _buildActiveSidebar() {
        const arc = this._settings.get_string('sidebar-layout') === 'arc';
        this._side = arc ? new ArcSidebar(this._settings) : new StageSidebar(this._settings, this._workspaceSettings);
        this._side.enable();
    }

    _swapSidebar() {
        if (this._side) this._side.disable();
        this._buildActiveSidebar();
    }

    disable() {
        // Null-guarded: if enable() threw part-way through, one of these is
        // still unset and an unguarded call would throw again out of disable().
        if (this._side) this._side.disable();
        if (this._max) this._max.disable();
        this._side = null;
        this._max = null;
        this._sigSources.forEach(o => o.disconnectObject(this));
        this._sigSources.clear();
        this._removeOverviewWorkspaceName?.();
        this._removeOverviewWorkspaceName = null;
        this._workspaceSettings = null;
        this._settings = null;
    }
}
