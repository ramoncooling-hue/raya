import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const indexHtml = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');

function extractFunction(name) {
  const re = new RegExp(`      function ${name}\\([\\s\\S]*?\\n      \\}(?=\\r?\\n)`);
  const match = indexHtml.match(re);
  assert.ok(match, `expected function ${name} in public/index.html`);
  return match[0];
}

function loadHelpers() {
  const code = [
    extractFunction('computeControlTowerDataSignature'),
    extractFunction('getStageViewKey'),
    extractFunction('captureStageScrollState'),
    extractFunction('restoreStageScrollState'),
    '({ computeControlTowerDataSignature, getStageViewKey, captureStageScrollState, restoreStageScrollState })'
  ].join('\n');
  return vm.runInNewContext(code, {
    state: {},
    document: null,
    focusQueue: false
  });
}

function createFakeEl({
  scrollLeft = 0,
  scrollTop = 0,
  scrollWidth = 0,
  clientWidth = 0,
  scrollHeight = 0,
  clientHeight = 0,
  dataset = {}
} = {}) {
  const behaviorHistory = [];
  let behaviorValue = '';
  const style = {
    get scrollBehavior() {
      return behaviorValue;
    },
    set scrollBehavior(val) {
      behaviorValue = val;
      behaviorHistory.push(val);
    }
  };
  return {
    scrollLeft,
    scrollTop,
    scrollWidth,
    clientWidth,
    scrollHeight,
    clientHeight,
    dataset,
    style,
    behaviorHistory
  };
}

function createFakeDoc(map) {
  return {
    querySelector(sel) {
      return map[sel] || null;
    }
  };
}

test('same-project redraw preserves #receiptTrack.scrollLeft and temporarily disables smooth scroll', () => {
  const { captureStageScrollState, restoreStageScrollState } = loadHelpers();
  const appState = {
    layoutMode: 'wide',
    viewLayer: 'project',
    activeProjectId: '02',
    trackScrollByProject: new Map(),
    _renderedProjectId: '02'
  };

  const trackBefore = createFakeEl({
    scrollLeft: 2400,
    scrollTop: 0,
    scrollWidth: 4200,
    clientWidth: 1000,
    dataset: { projectId: '02' }
  });
  const snap = captureStageScrollState(createFakeDoc({ '#receiptTrack': trackBefore }), appState);

  const trackAfter = createFakeEl({
    scrollLeft: 0,
    scrollTop: 0,
    scrollWidth: 4200,
    clientWidth: 1000,
    dataset: { projectId: '02' }
  });
  restoreStageScrollState(createFakeDoc({ '#receiptTrack': trackAfter }), appState, snap);

  assert.equal(trackAfter.scrollLeft, 2400);
  assert.deepEqual(trackAfter.behaviorHistory, ['auto', '']);
  assert.equal(trackAfter.style.scrollBehavior, '');
});

test('tearing rightmost card clamps scrollLeft to new scrollWidth - clientWidth instead of resetting to 0', () => {
  const { captureStageScrollState, restoreStageScrollState } = loadHelpers();
  const appState = {
    layoutMode: 'wide',
    viewLayer: 'project',
    activeProjectId: '02',
    trackScrollByProject: new Map(),
    _renderedProjectId: '02'
  };

  const trackBefore = createFakeEl({
    scrollLeft: 2400,
    scrollWidth: 3400,
    clientWidth: 1000,
    dataset: { projectId: '02' }
  });
  const snap = captureStageScrollState(createFakeDoc({ '#receiptTrack': trackBefore }), appState);

  const trackAfter = createFakeEl({
    scrollLeft: 0,
    scrollWidth: 2900,
    clientWidth: 1000,
    dataset: { projectId: '02' }
  });
  restoreStageScrollState(createFakeDoc({ '#receiptTrack': trackAfter }), appState, snap);

  assert.equal(trackAfter.scrollLeft, 1900);
  assert.equal(appState.trackScrollByProject.get('project:02').scrollLeft, 1900);
});

test('switching projects isolates track scroll positions and recalls saved scroll on return', () => {
  const { captureStageScrollState, restoreStageScrollState } = loadHelpers();
  const appState = {
    layoutMode: 'wide',
    viewLayer: 'project',
    activeProjectId: '02',
    trackScrollByProject: new Map(),
    _renderedProjectId: '02'
  };

  const track02Before = createFakeEl({
    scrollLeft: 2400,
    scrollWidth: 4000,
    clientWidth: 1000,
    dataset: { projectId: '02' }
  });
  const snapFrom02 = captureStageScrollState(createFakeDoc({ '#receiptTrack': track02Before }), appState);

  appState.activeProjectId = '09';
  const track09After = createFakeEl({
    scrollLeft: 0,
    scrollWidth: 3200,
    clientWidth: 1000,
    dataset: { projectId: '09' }
  });
  restoreStageScrollState(createFakeDoc({ '#receiptTrack': track09After }), appState, snapFrom02);
  assert.equal(track09After.scrollLeft, 0);

  track09After.scrollLeft = 640;
  const snapFrom09 = captureStageScrollState(createFakeDoc({ '#receiptTrack': track09After }), appState);

  appState.activeProjectId = '02';
  const track02Return = createFakeEl({
    scrollLeft: 0,
    scrollWidth: 4000,
    clientWidth: 1000,
    dataset: { projectId: '02' }
  });
  restoreStageScrollState(createFakeDoc({ '#receiptTrack': track02Return }), appState, snapFrom09);
  assert.equal(track02Return.scrollLeft, 2400);
  assert.equal(appState.trackScrollByProject.get('project:09').scrollLeft, 640);
});

test('sidebar-scroll, overview-wrap, and hud containers preserve and clamp scrollTop after redraw', () => {
  const { captureStageScrollState, restoreStageScrollState } = loadHelpers();

  const wideState = {
    layoutMode: 'wide',
    viewLayer: 'overview',
    activeProjectId: '02',
    trackScrollByProject: new Map()
  };
  const sidebarBefore = createFakeEl({ scrollTop: 420, scrollHeight: 1200, clientHeight: 600 });
  const overviewBefore = createFakeEl({ scrollTop: 880, scrollHeight: 1600, clientHeight: 500 });
  const wideSnap = captureStageScrollState(
    createFakeDoc({ '.sidebar-scroll': sidebarBefore, '.overview-wrap': overviewBefore }),
    wideState
  );

  const sidebarAfter = createFakeEl({ scrollTop: 0, scrollHeight: 1200, clientHeight: 600 });
  const overviewAfter = createFakeEl({ scrollTop: 0, scrollHeight: 1100, clientHeight: 500 });
  restoreStageScrollState(
    createFakeDoc({ '.sidebar-scroll': sidebarAfter, '.overview-wrap': overviewAfter }),
    wideState,
    wideSnap
  );
  assert.equal(sidebarAfter.scrollTop, 420);
  assert.equal(overviewAfter.scrollTop, 600);

  const hudState = {
    layoutMode: 'hud',
    viewLayer: 'project',
    activeProjectId: '02',
    focusQueue: true,
    trackScrollByProject: new Map()
  };
  const hudFrameBefore = createFakeEl({ scrollTop: 180, scrollHeight: 900, clientHeight: 500 });
  const hudUpnextBefore = createFakeEl({ scrollTop: 260, scrollHeight: 700, clientHeight: 300 });
  const hudSnap = captureStageScrollState(
    createFakeDoc({ '.hud-frame': hudFrameBefore, '.hud-upnext': hudUpnextBefore }),
    hudState
  );

  const hudFrameAfter = createFakeEl({ scrollTop: 0, scrollHeight: 900, clientHeight: 500 });
  const hudUpnextAfter = createFakeEl({ scrollTop: 0, scrollHeight: 500, clientHeight: 300 });
  restoreStageScrollState(
    createFakeDoc({ '.hud-frame': hudFrameAfter, '.hud-upnext': hudUpnextAfter }),
    hudState,
    hudSnap
  );
  assert.equal(hudFrameAfter.scrollTop, 180);
  assert.equal(hudUpnextAfter.scrollTop, 200);
});

test('computeControlTowerDataSignature is stable on identical data and sensitive to status, archive, and node changes', () => {
  const { computeControlTowerDataSignature } = loadHelpers();
  const makePayload = () => ({
    quietCronCount: 2,
    archivedHistory: [{ id: 'old-1', status: 'archived', archivedAt: '2026-12-20T00:00:00Z' }],
    overview: {
      pulse: { active: 1 },
      agentLoads: [{ agent: 'Gemini', active: 1 }],
      workspaces: [{ id: '02', name: '02-Agent' }],
      recentActivity: []
    },
    projectDag: { stages: [{ id: 's1', status: 'done' }] },
    runs: [
      {
        id: 'run-1',
        workspaceId: '02',
        archived: false,
        status: 'running',
        headTone: 'run',
        needsReview: false,
        accepted: false,
        unresolvedErrorCount: 0,
        code: 'R-01',
        title: 'Task 1',
        agent: 'Gemini',
        updatedAt: '2026-12-21T01:00:00Z',
        receiptFlow: {
          readState: 'awaiting_read',
          businessAcceptance: 'pending',
          technicalCloseout: { status: 'passed' },
          nodes: [{ id: 'rf-1', runId: 'run-1', phase: 'review_passed', status: 'done', actor: 'DSH', at: 't1' }]
        },
        nodes: [
          {
            id: 'n-1',
            runId: 'run-1',
            status: 'running',
            eventType: 'started',
            reviewStatus: 'pending',
            resolvedStatus: '',
            recovered: false,
            title: 'Step 1',
            updatedAt: '2026-12-21T01:00:00Z'
          }
        ]
      }
    ]
  });

  const baseSig = computeControlTowerDataSignature(makePayload());
  assert.equal(baseSig, computeControlTowerDataSignature(makePayload()));

  const statusChanged = makePayload();
  statusChanged.runs[0].status = 'done';
  assert.notEqual(computeControlTowerDataSignature(statusChanged), baseSig);

  const archiveChanged = makePayload();
  archiveChanged.runs[0].archived = true;
  assert.notEqual(computeControlTowerDataSignature(archiveChanged), baseSig);

  const nodeChanged = makePayload();
  nodeChanged.runs[0].nodes[0].status = 'done';
  assert.notEqual(computeControlTowerDataSignature(nodeChanged), baseSig);

  const rfChanged = makePayload();
  rfChanged.runs[0].receiptFlow.readState = 'read';
  assert.notEqual(computeControlTowerDataSignature(rfChanged), baseSig);

  const dagChanged = makePayload();
  dagChanged.projectDag.stages[0].status = 'running';
  assert.notEqual(computeControlTowerDataSignature(dagChanged), baseSig);
});
