import assert from 'node:assert/strict';
import { FakeWindow, installGlobals, makeSettings, setFocus, wsm } from './stubs.mjs';

installGlobals();
const { StageSidebar } = await import('./ext-under-test.mjs');
const settings = makeSettings({ 'sidebar-width': 220, 'card-opacity': 80 });
const workspaceSettings = makeSettings({ 'workspace-names': [] });
const sidebar = new StageSidebar(settings, workspaceSettings);
const area = { width: 1920, height: 1040 };
function preview(frame) {
    return sidebar._thumbSize(1, {
        get_frame_rect: () => frame,
        get_work_area_current_monitor: () => area,
    });
}

const [maxWidth, maxHeight] = preview(area);
for (const frame of [{width: 500, height: 900}, {width: 900, height: 500}]) {
    const [w, h] = preview(frame);
    assert.ok(w < maxWidth && h < maxHeight);
    assert.ok(Math.abs(w / h - frame.width / frame.height) < 1e-6);
}
settings.set('sidebar-width', 300);
assert.ok(preview(area)[0] > maxWidth);
assert.equal(sidebar._CARD_REST_OPACITY, 204);

const [ws] = wsm.reset(1);
const [first, second, outgoing, selected] = ['a', 'b', 'c', 'd'].map(id => new FakeWindow(id));
for (const win of [outgoing, second, first, selected]) ws.adopt(win);
setFocus(selected);
sidebar._box = { add_child() {} };
sidebar._makeWindowCard = win => win;
sidebar._refreshAllWindows(new Map([[first, {index: 0}], [second, {index: 1}]]));
assert.deepEqual(sidebar._cards, [first, second, outgoing]);
workspaceSettings.set('workspace-names', ['IVMS']);
const headings = [];
sidebar._addWorkspaceHeader = index => headings.push(index);
sidebar._refreshAllWindows(new Map());
assert.deepEqual(headings, [0], 'A named workspace should have a heading even when it is the only section');
console.log('Passed custom preview sizing, opacity, window ordering and workspace heading checks.');
