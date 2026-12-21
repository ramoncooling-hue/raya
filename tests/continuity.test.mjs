import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Continuity } from '../src/continuity.mjs';

function makeMemoryContinuity() {
  const db = new DatabaseSync(':memory:');
  return { db, continuity: new Continuity(db) };
}

describe('Continuity', () => {
  it('saves snapshots with optimistic concurrency and keeps full history', () => {
    const { db, continuity } = makeMemoryContinuity();
    try {
      const r1 = continuity.save({
        workspaceId: 'ws-a',
        matterId: 'matter-1',
        expectedVersion: 0,
        summary: '初版摘要',
        next: '等待确认',
        evidence: ['doc:1', 'notes/item.md'],
        restrictions: ['不得外发', '只读：禁止修改原稿'],
      });
      assert.deepEqual(r1, { ok: true, version: 1 });

      const conflict = continuity.save({
        workspaceId: 'ws-a',
        matterId: 'matter-1',
        expectedVersion: 0,
        summary: '并发写入',
        next: '覆盖尝试',
        evidence: [],
        restrictions: [],
      });
      assert.deepEqual(conflict, { ok: false, code: 'VERSION_CONFLICT' });

      const r2 = continuity.save({
        workspaceId: 'ws-a',
        matterId: 'matter-1',
        expectedVersion: 1,
        summary: '第二版摘要',
        next: '进入复核',
        evidence: ['doc:1', 'ws:ws-a:ref-2'],
        restrictions: ['不得外发', '只读：禁止修改原稿', '  前导空格与原样限制语  ', '仅限内部使用'],
      });
      assert.deepEqual(r2, { ok: true, version: 2 });

      const v1 = continuity.read('ws-a', 'matter-1', 1);
      assert.equal(v1.version, 1);
      assert.equal(v1.summary, '初版摘要');
      assert.deepEqual(v1.restrictions, ['不得外发', '只读：禁止修改原稿']);

      const v2 = continuity.read('ws-a', 'matter-1', 2);
      assert.equal(v2.version, 2);
      assert.equal(v2.summary, '第二版摘要');
      assert.deepEqual(v2.restrictions, ['不得外发', '只读：禁止修改原稿', '  前导空格与原样限制语  ', '仅限内部使用']);

      const latest = continuity.read('ws-a', 'matter-1');
      assert.equal(latest.version, 2);
      assert.equal(latest.next, '进入复核');
    } finally {
      db.close();
    }
  });

  it('isolates identical matterId across different workspaces', () => {
    const { db, continuity } = makeMemoryContinuity();
    try {
      const a = continuity.save({
        workspaceId: 'ws-alpha',
        matterId: 'shared-name',
        expectedVersion: 0,
        summary: 'Alpha 内容',
        next: 'Alpha 下一步',
        evidence: ['ws:ws-alpha:e1'],
        restrictions: ['仅 Alpha 可见'],
      });
      const b = continuity.save({
        workspaceId: 'ws-beta',
        matterId: 'shared-name',
        expectedVersion: 0,
        summary: 'Beta 内容',
        next: 'Beta 下一步',
        evidence: ['ws:ws-beta:e1'],
        restrictions: ['仅 Beta 可见'],
      });
      assert.deepEqual(a, { ok: true, version: 1 });
      assert.deepEqual(b, { ok: true, version: 1 });

      assert.equal(continuity.read('ws-alpha', 'shared-name').summary, 'Alpha 内容');
      assert.equal(continuity.read('ws-beta', 'shared-name').summary, 'Beta 内容');
      assert.equal(continuity.read('ws-gamma', 'shared-name'), null);

      const crossRef = continuity.save({
        workspaceId: 'ws-alpha',
        matterId: 'shared-name',
        expectedVersion: 1,
        summary: '跨区引用测试',
        next: '拒绝',
        evidence: ['ws:ws-beta:secret'],
        restrictions: [],
      });
      assert.deepEqual(crossRef, { ok: false, code: 'CROSS_WORKSPACE_REFERENCE' });
    } finally {
      db.close();
    }
  });

  it('rejects credentials, absolute paths, and oversized content', () => {
    const { db, continuity } = makeMemoryContinuity();
    try {
      assert.equal(
        continuity.save({
          workspaceId: 'ws-a',
          matterId: 'sec-1',
          expectedVersion: 0,
          summary: 'token ' + ['sk', '1234567890abcdefghijklmn'].join('-'),
          next: 'stop',
          evidence: [],
          restrictions: [],
        }).code,
        'FORBIDDEN_CREDENTIAL'
      );

      assert.equal(
        continuity.save({
          workspaceId: 'ws-a',
          matterId: 'sec-2',
          expectedVersion: 0,
          summary: 'ok',
          next: 'see api_key=abcd1234efgh',
          evidence: [],
          restrictions: [],
        }).code,
        'FORBIDDEN_CREDENTIAL'
      );

      assert.equal(
        continuity.save({
          workspaceId: 'ws-a',
          matterId: 'path-1',
          expectedVersion: 0,
          summary: 'file at /Users/alice/private.txt',
          next: 'stop',
          evidence: [],
          restrictions: [],
        }).code,
        'FORBIDDEN_ABSOLUTE_PATH'
      );

      assert.equal(
        continuity.save({
          workspaceId: 'ws-a',
          matterId: 'path-2',
          expectedVersion: 0,
          summary: 'ok',
          next: 'ok',
          evidence: ['C:\\Windows\\System32\\config'],
          restrictions: [],
        }).code,
        'FORBIDDEN_ABSOLUTE_PATH'
      );

      assert.equal(
        continuity.save({
          workspaceId: 'ws-a',
          matterId: 'size-1',
          expectedVersion: 0,
          summary: 'a'.repeat(501),
          next: 'ok',
          evidence: [],
          restrictions: [],
        }).code,
        'CONTENT_TOO_LARGE'
      );
    } finally {
      db.close();
    }
  });

  it('persists snapshots and bindings across DB reopen without touching existing tables', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'raya-continuity-'));
    const dbPath = path.join(tmpDir, 'test.sqlite');
    let db1;
    let db2;
    try {
      db1 = new DatabaseSync(dbPath);
      db1.exec('CREATE TABLE existing_table (id INTEGER PRIMARY KEY, val TEXT NOT NULL);');
      db1.prepare('INSERT INTO existing_table (id, val) VALUES (?, ?)').run(1, 'keep-me');

      const c1 = new Continuity(db1);
      assert.deepEqual(
        c1.save({
          workspaceId: 'ws-persist',
          matterId: 'm1',
          expectedVersion: 0,
          summary: '持久化摘要',
          next: '重开库核对',
          evidence: ['ev:1'],
          restrictions: ['严格原样保留'],
        }),
        { ok: true, version: 1 }
      );

      const b1 = c1.bind({
        channel: 'slack',
        userId: null,
        chatId: null,
        messageId: 'msg-1',
        sessionId: 'sess-1',
        workspaceId: 'ws-persist',
        matterId: 'm1',
        version: 1,
      });
      assert.equal(b1.ok, true);
      assert.equal(b1.duplicate, false);
      db1.close();
      db1 = null;

      db2 = new DatabaseSync(dbPath);
      const existingRow = db2.prepare('SELECT val FROM existing_table WHERE id = ?').get(1);
      assert.equal(existingRow.val, 'keep-me');

      const c2 = new Continuity(db2);
      const snap = c2.read('ws-persist', 'm1');
      assert.equal(snap.summary, '持久化摘要');
      assert.deepEqual(snap.restrictions, ['严格原样保留']);

      const resolved = c2.resolve({
        channel: 'slack',
        userId: null,
        chatId: undefined,
        messageId: 'msg-1',
      });
      assert.deepEqual(resolved, {
        ok: true,
        sessionId: 'sess-1',
        workspaceId: 'ws-persist',
        matterId: 'm1',
        version: 1,
      });
    } finally {
      if (db1) db1.close();
      if (db2) db2.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('handles binding conflicts, duplicate non-renewal, exact matching, expiry, and stale versions', async () => {
    const { db, continuity } = makeMemoryContinuity();
    try {
      continuity.save({
        workspaceId: 'ws-1',
        matterId: 'm-bind',
        expectedVersion: 0,
        summary: 'v1',
        next: 'n1',
        evidence: [],
        restrictions: ['不覆盖'],
      });

      assert.equal(
        continuity.bind({
          channel: 'telegram',
          userId: 'u1',
          chatId: 'c1',
          messageId: 'm1',
          sessionId: 's1',
          workspaceId: 'ws-1',
          matterId: 'm-bind',
          version: 99,
        }).code,
        'SNAPSHOT_NOT_FOUND'
      );

      const first = continuity.bind({
        channel: 'telegram',
        userId: 'u1',
        chatId: 'c1',
        messageId: 'm1',
        sessionId: 's1',
        workspaceId: 'ws-1',
        matterId: 'm-bind',
        version: 1,
        ttlMs: 120,
      });
      assert.equal(first.ok, true);

      const dup = continuity.bind({
        channel: 'telegram',
        userId: 'u1',
        chatId: 'c1',
        messageId: 'm1',
        sessionId: 's1',
        workspaceId: 'ws-1',
        matterId: 'm-bind',
        version: 1,
        ttlMs: 60_000,
      });
      assert.equal(dup.ok, true);
      assert.equal(dup.duplicate, true);
      assert.equal(dup.expiresAt, first.expiresAt);

      const conflict = continuity.bind({
        channel: 'telegram',
        userId: 'u1',
        chatId: 'c1',
        messageId: 'm1',
        sessionId: 's2-different',
        workspaceId: 'ws-1',
        matterId: 'm-bind',
        version: 1,
      });
      assert.deepEqual(conflict, { ok: false, code: 'BINDING_CONFLICT' });

      assert.deepEqual(
        continuity.resolve({ channel: 'telegram', userId: 'u2', chatId: 'c1', messageId: 'm1' }),
        { ok: false, code: 'NOT_FOUND' }
      );

      // Wait for short TTL expiry
      await new Promise((r) => setTimeout(r, 150));
      assert.deepEqual(
        continuity.resolve({ channel: 'telegram', userId: 'u1', chatId: 'c1', messageId: 'm1' }),
        { ok: false, code: 'BINDING_EXPIRED' }
      );

      // Stale version check after saving v2
      const b2 = continuity.bind({
        channel: 'telegram',
        userId: 'u1',
        chatId: 'c1',
        messageId: 'm2',
        sessionId: 's1',
        workspaceId: 'ws-1',
        matterId: 'm-bind',
        version: 1,
      });
      assert.equal(b2.ok, true);

      continuity.save({
        workspaceId: 'ws-1',
        matterId: 'm-bind',
        expectedVersion: 1,
        summary: 'v2',
        next: 'n2',
        evidence: [],
        restrictions: ['不覆盖'],
      });

      assert.deepEqual(
        continuity.resolve({ channel: 'telegram', userId: 'u1', chatId: 'c1', messageId: 'm2' }),
        { ok: false, code: 'STALE_VERSION' }
      );

      assert.equal(
        continuity.bind({
          channel: 'telegram',
          userId: 'u1',
          chatId: 'c1',
          messageId: 'm3',
          sessionId: 's1',
          workspaceId: 'ws-1',
          matterId: 'm-bind',
          version: 1,
        }).code,
        'STALE_VERSION'
      );
    } finally {
      db.close();
    }
  });

  it('rejects removal of previous restrictions after version check and keeps prior version readable', () => {
    const { db, continuity } = makeMemoryContinuity();
    try {
      assert.deepEqual(
        continuity.save({
          workspaceId: 'ws-r',
          matterId: 'm-r',
          expectedVersion: 0,
          summary: '初版受限',
          next: '核验',
          evidence: ['doc:r1'],
          restrictions: ['不得外发', '仅限内网'],
        }),
        { ok: true, version: 1 }
      );

      assert.deepEqual(
        continuity.save({
          workspaceId: 'ws-r',
          matterId: 'm-r',
          expectedVersion: 0,
          summary: '旧版本号尝试删限制',
          next: '拦截',
          evidence: ['doc:r2'],
          restrictions: [],
        }),
        { ok: false, code: 'VERSION_CONFLICT' }
      );

      assert.deepEqual(
        continuity.save({
          workspaceId: 'ws-r',
          matterId: 'm-r',
          expectedVersion: 1,
          summary: '尝试删限制',
          next: '拦截',
          evidence: ['doc:r3'],
          restrictions: ['不得外发'],
        }),
        { ok: false, code: 'RESTRICTION_REMOVAL' }
      );

      const prev = continuity.read('ws-r', 'm-r', 1);
      assert.equal(prev.version, 1);
      assert.equal(prev.summary, '初版受限');
      assert.deepEqual(prev.restrictions, ['不得外发', '仅限内网']);
      assert.equal(continuity.read('ws-r', 'm-r').version, 1);
    } finally {
      db.close();
    }
  });
});
