const TABLE_SNAPSHOTS = 'raya_continuity_snapshots';
const TABLE_BINDINGS = 'raya_continuity_bindings';

const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_ID_LENGTH = 128;
const MAX_SHORT_TEXT_LENGTH = 500;
const MAX_LIST_ITEMS = 20;
const MAX_LIST_ITEM_LENGTH = 240;
const MAX_LIST_JSON_BYTES = 4096;

const CREDENTIAL_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\bsk-[A-Za-z0-9_-]{16,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{16,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bBearer\s+[A-Za-z0-9._-]{12,}/i,
  /\b(?:api[_-]?key|secret|password|passwd|access[_-]?token|private[_-]?key)\s*[:=]\s*['"]?[^\s'"]{4,}/i,
];

const ABSOLUTE_PATH_PATTERNS = [
  /(?:^|[\s"'`(])file:\/\//i,
  /(?:^|[\s"'`(])~\//,
  /\b[A-Za-z]:\\/,
  /(?:^|[\s"'`(])\/(?:Users|home|etc|var|tmp|opt|usr|bin|sbin|private|Volumes|System|Library)(?:\/|$)/,
  /(?:^|[\s"'`(])(?:\/[A-Za-z0-9._-]+){2,}/,
];

const CROSS_WS_REF_RE = /^(?:ws|workspace):([^:\s]+):/i;

function byteLength(str) {
  return Buffer.byteLength(str, 'utf8');
}

function hasCredential(text) {
  return CREDENTIAL_PATTERNS.some((re) => re.test(text));
}

function hasAbsolutePath(text) {
  return ABSOLUTE_PATH_PATTERNS.some((re) => re.test(text));
}

function checkTextSafety(text) {
  if (hasCredential(text)) return 'FORBIDDEN_CREDENTIAL';
  if (hasAbsolutePath(text)) return 'FORBIDDEN_ABSOLUTE_PATH';
  return null;
}

function validateRequiredId(value) {
  if (typeof value !== 'string' || value.length === 0) return 'INVALID_INPUT';
  if (value.length > MAX_ID_LENGTH) return 'CONTENT_TOO_LARGE';
  return checkTextSafety(value);
}

function normalizeOptionalId(value) {
  if (value === undefined || value === null || value === '') {
    return { ok: true, value: '' };
  }
  if (typeof value !== 'string') return { ok: false, code: 'INVALID_INPUT' };
  if (value.length > MAX_ID_LENGTH) return { ok: false, code: 'CONTENT_TOO_LARGE' };
  const safety = checkTextSafety(value);
  if (safety) return { ok: false, code: safety };
  return { ok: true, value };
}

function validateShortText(value) {
  if (typeof value !== 'string') return 'INVALID_INPUT';
  if (value.length > MAX_SHORT_TEXT_LENGTH) return 'CONTENT_TOO_LARGE';
  return checkTextSafety(value);
}

function validateStringList(list, { workspaceId = null, checkWorkspaceRef = false } = {}) {
  if (!Array.isArray(list)) return 'INVALID_INPUT';
  if (list.length > MAX_LIST_ITEMS) return 'CONTENT_TOO_LARGE';
  for (const item of list) {
    if (typeof item !== 'string') return 'INVALID_INPUT';
    if (item.length > MAX_LIST_ITEM_LENGTH) return 'CONTENT_TOO_LARGE';
    const safety = checkTextSafety(item);
    if (safety) return safety;
    if (checkWorkspaceRef && workspaceId) {
      const m = CROSS_WS_REF_RE.exec(item);
      if (m && m[1] !== workspaceId) {
        return 'CROSS_WORKSPACE_REFERENCE';
      }
    }
  }
  if (byteLength(JSON.stringify(list)) > MAX_LIST_JSON_BYTES) {
    return 'CONTENT_TOO_LARGE';
  }
  return null;
}

function isPrimaryKeyConflict(err) {
  const msg = String(err?.message ?? '');
  return (
    err?.errcode === 1555 ||
    err?.errcode === 2067 ||
    /UNIQUE constraint failed|PRIMARY KEY constraint failed/i.test(msg)
  );
}

export class Continuity {
  #db;
  #stmts;

  constructor(db) {
    if (!db || typeof db.exec !== 'function' || typeof db.prepare !== 'function') {
      throw new TypeError('Continuity requires an opened node:sqlite DatabaseSync instance.');
    }
    this.#db = db;
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS ${TABLE_SNAPSHOTS} (
        workspace_id TEXT NOT NULL,
        matter_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        summary TEXT NOT NULL,
        next_step TEXT NOT NULL,
        evidence_json TEXT NOT NULL,
        restrictions_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, matter_id, version)
      );

      CREATE TABLE IF NOT EXISTS ${TABLE_BINDINGS} (
        channel TEXT NOT NULL,
        user_id TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        matter_id TEXT,
        version INTEGER,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        PRIMARY KEY (channel, user_id, chat_id, message_id)
      );
    `);

    this.#stmts = {
      getMaxVersion: this.#db.prepare(
        `SELECT MAX(version) AS max_version FROM ${TABLE_SNAPSHOTS} WHERE workspace_id = ? AND matter_id = ?`
      ),
      insertSnapshot: this.#db.prepare(
        `INSERT INTO ${TABLE_SNAPSHOTS} (workspace_id, matter_id, version, summary, next_step, evidence_json, restrictions_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ),
      getLatestSnapshot: this.#db.prepare(
        `SELECT workspace_id, matter_id, version, summary, next_step, evidence_json, restrictions_json, created_at
         FROM ${TABLE_SNAPSHOTS}
         WHERE workspace_id = ? AND matter_id = ?
         ORDER BY version DESC
         LIMIT 1`
      ),
      getSnapshotByVersion: this.#db.prepare(
        `SELECT workspace_id, matter_id, version, summary, next_step, evidence_json, restrictions_json, created_at
         FROM ${TABLE_SNAPSHOTS}
         WHERE workspace_id = ? AND matter_id = ? AND version = ?`
      ),
      getBinding: this.#db.prepare(
        `SELECT channel, user_id, chat_id, message_id, session_id, workspace_id, matter_id, version, created_at, expires_at
         FROM ${TABLE_BINDINGS}
         WHERE channel = ? AND user_id = ? AND chat_id = ? AND message_id = ?`
      ),
      insertBinding: this.#db.prepare(
        `INSERT INTO ${TABLE_BINDINGS} (channel, user_id, chat_id, message_id, session_id, workspace_id, matter_id, version, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ),
    };
  }

  save(input) {
    if (!input || typeof input !== 'object') {
      return { ok: false, code: 'INVALID_INPUT' };
    }
    const { workspaceId, matterId, expectedVersion, summary, next, evidence, restrictions } = input;

    const wsErr = validateRequiredId(workspaceId);
    if (wsErr) return { ok: false, code: wsErr };

    const matterErr = validateRequiredId(matterId);
    if (matterErr) return { ok: false, code: matterErr };

    if (!Number.isInteger(expectedVersion) || expectedVersion < 0) {
      return { ok: false, code: 'INVALID_VERSION' };
    }

    const summaryErr = validateShortText(summary);
    if (summaryErr) return { ok: false, code: summaryErr };

    const nextErr = validateShortText(next);
    if (nextErr) return { ok: false, code: nextErr };

    const evidenceErr = validateStringList(evidence, { workspaceId, checkWorkspaceRef: true });
    if (evidenceErr) return { ok: false, code: evidenceErr };

    const restrictionsErr = validateStringList(restrictions);
    if (restrictionsErr) return { ok: false, code: restrictionsErr };

    const evidenceJson = JSON.stringify(evidence);
    const restrictionsJson = JSON.stringify(restrictions);
    const now = Date.now();

    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.#stmts.getMaxVersion.get(workspaceId, matterId);
      const currentVersion = row?.max_version ?? 0;
      if (expectedVersion !== currentVersion) {
        this.#db.exec('ROLLBACK');
        return { ok: false, code: 'VERSION_CONFLICT' };
      }
      if (currentVersion > 0) {
        const prev = this.#stmts.getSnapshotByVersion.get(workspaceId, matterId, currentVersion);
        const prevRestrictions = JSON.parse(prev.restrictions_json);
        const nextRestrictionSet = new Set(restrictions);
        if (prevRestrictions.some((item) => !nextRestrictionSet.has(item))) {
          this.#db.exec('ROLLBACK');
          return { ok: false, code: 'RESTRICTION_REMOVAL' };
        }
      }
      const nextVersion = currentVersion + 1;
      this.#stmts.insertSnapshot.run(
        workspaceId,
        matterId,
        nextVersion,
        summary,
        next,
        evidenceJson,
        restrictionsJson,
        now
      );
      this.#db.exec('COMMIT');
      return { ok: true, version: nextVersion };
    } catch (err) {
      this.#db.exec('ROLLBACK');
      if (isPrimaryKeyConflict(err)) {
        return { ok: false, code: 'VERSION_CONFLICT' };
      }
      throw err;
    }
  }

  read(workspaceId, matterId, version) {
    if (validateRequiredId(workspaceId) || validateRequiredId(matterId)) {
      return null;
    }
    let row;
    if (version === undefined || version === null) {
      row = this.#stmts.getLatestSnapshot.get(workspaceId, matterId);
    } else {
      if (!Number.isInteger(version) || version < 1) {
        return null;
      }
      row = this.#stmts.getSnapshotByVersion.get(workspaceId, matterId, version);
    }
    if (!row) return null;
    return {
      workspaceId: row.workspace_id,
      matterId: row.matter_id,
      version: row.version,
      summary: row.summary,
      next: row.next_step,
      evidence: JSON.parse(row.evidence_json),
      restrictions: JSON.parse(row.restrictions_json),
      createdAt: row.created_at,
    };
  }

  bind(input) {
    if (!input || typeof input !== 'object') {
      return { ok: false, code: 'INVALID_INPUT' };
    }
    const {
      channel,
      userId,
      chatId,
      messageId,
      sessionId,
      workspaceId,
      matterId,
      version,
      ttlMs,
    } = input;

    const chErr = validateRequiredId(channel);
    if (chErr) return { ok: false, code: chErr };

    const normUser = normalizeOptionalId(userId);
    if (!normUser.ok) return { ok: false, code: normUser.code };

    const normChat = normalizeOptionalId(chatId);
    if (!normChat.ok) return { ok: false, code: normChat.code };

    const msgErr = validateRequiredId(messageId);
    if (msgErr) return { ok: false, code: msgErr };

    const sidErr = validateRequiredId(sessionId);
    if (sidErr) return { ok: false, code: sidErr };

    const wsErr = validateRequiredId(workspaceId);
    if (wsErr) return { ok: false, code: wsErr };

    let effectiveTtl = DEFAULT_TTL_MS;
    if (ttlMs !== undefined && ttlMs !== null) {
      if (!Number.isInteger(ttlMs) || ttlMs <= 0) {
        return { ok: false, code: 'INVALID_TTL' };
      }
      effectiveTtl = ttlMs;
    }

    let boundMatterId = null;
    let boundVersion = null;
    const hasMatter = matterId !== undefined && matterId !== null && matterId !== '';
    if (hasMatter) {
      const mErr = validateRequiredId(matterId);
      if (mErr) return { ok: false, code: mErr };
      if (!Number.isInteger(version) || version < 1) {
        return { ok: false, code: 'INVALID_VERSION' };
      }
      boundMatterId = matterId;
      boundVersion = version;
    } else if (version !== undefined && version !== null) {
      return { ok: false, code: 'INVALID_INPUT' };
    }

    this.#db.exec('BEGIN IMMEDIATE');
    try {
      if (boundMatterId !== null) {
        const snap = this.#stmts.getSnapshotByVersion.get(workspaceId, boundMatterId, boundVersion);
        if (!snap) {
          this.#db.exec('ROLLBACK');
          return { ok: false, code: 'SNAPSHOT_NOT_FOUND' };
        }
        const maxRow = this.#stmts.getMaxVersion.get(workspaceId, boundMatterId);
        const latestVersion = maxRow?.max_version ?? 0;
        if (boundVersion !== latestVersion) {
          this.#db.exec('ROLLBACK');
          return { ok: false, code: 'STALE_VERSION' };
        }
      }

      const existing = this.#stmts.getBinding.get(
        channel,
        normUser.value,
        normChat.value,
        messageId
      );
      if (existing) {
        const same =
          existing.session_id === sessionId &&
          existing.workspace_id === workspaceId &&
          existing.matter_id === boundMatterId &&
          existing.version === boundVersion;
        this.#db.exec('COMMIT');
        if (!same) {
          return { ok: false, code: 'BINDING_CONFLICT' };
        }
        return {
          ok: true,
          duplicate: true,
          expiresAt: existing.expires_at,
          sessionId: existing.session_id,
          workspaceId: existing.workspace_id,
          matterId: existing.matter_id,
          version: existing.version,
        };
      }

      const now = Date.now();
      const expiresAt = now + effectiveTtl;
      this.#stmts.insertBinding.run(
        channel,
        normUser.value,
        normChat.value,
        messageId,
        sessionId,
        workspaceId,
        boundMatterId,
        boundVersion,
        now,
        expiresAt
      );
      this.#db.exec('COMMIT');
      return {
        ok: true,
        duplicate: false,
        expiresAt,
        sessionId,
        workspaceId,
        matterId: boundMatterId,
        version: boundVersion,
      };
    } catch (err) {
      this.#db.exec('ROLLBACK');
      if (isPrimaryKeyConflict(err)) {
        return { ok: false, code: 'BINDING_CONFLICT' };
      }
      throw err;
    }
  }

  resolve(input) {
    if (!input || typeof input !== 'object') {
      return { ok: false, code: 'INVALID_INPUT' };
    }
    const { channel, userId, chatId, messageId } = input;

    if (validateRequiredId(channel) || validateRequiredId(messageId)) {
      return { ok: false, code: 'INVALID_INPUT' };
    }
    const normUser = normalizeOptionalId(userId);
    if (!normUser.ok) return { ok: false, code: normUser.code };

    const normChat = normalizeOptionalId(chatId);
    if (!normChat.ok) return { ok: false, code: normChat.code };

    const row = this.#stmts.getBinding.get(
      channel,
      normUser.value,
      normChat.value,
      messageId
    );
    if (!row) {
      return { ok: false, code: 'NOT_FOUND' };
    }

    if (row.expires_at <= Date.now()) {
      return { ok: false, code: 'BINDING_EXPIRED' };
    }

    if (row.matter_id !== null) {
      const maxRow = this.#stmts.getMaxVersion.get(row.workspace_id, row.matter_id);
      const latestVersion = maxRow?.max_version ?? 0;
      if (latestVersion !== row.version) {
        return { ok: false, code: 'STALE_VERSION' };
      }
    }

    return {
      ok: true,
      sessionId: row.session_id,
      workspaceId: row.workspace_id,
      matterId: row.matter_id,
      version: row.version,
    };
  }
}
