import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';

const POOL_SLOT_RE = /Gapp-Pool|Raya-Pool|Gemini\s*槽位\s*\d+|·#[0-9a-zA-Z]{4}/i;
const MAX_AGE_MS = 48 * 60 * 60 * 1000;
const MAX_SESSIONS = 40;

export function cleanSidebarDesc(desc) {
  let s = String(desc || '').trim();
  if (!s) return 'Gemini 手动对话';

  const statusSuffixRe = /(?:[，,]\s*(?:进行中|需要注意|已固定|已完成|in\s+progress|needs\s+attention|pinned|completed))+$/i;
  const outerQuotesRe = /^[“"'「『]+|["”'」』]+$/g;

  for (let i = 0; i < 4; i += 1) {
    const prev = s;
    s = s.replace(statusSuffixRe, '').trim();
    s = s.replace(outerQuotesRe, '').trim();
    if (s === prev) break;
  }

  return s || 'Gemini 手动对话';
}

export class GeminiManualWatcher {
  constructor({
    helperPath = path.join(os.homedir(), '.local', 'share', 'geminidock', 'gemini-ax-helper'),
    stateFilePath = path.join(os.homedir(), '.config', 'raya', 'data', 'gemini-manual-sessions.json'),
    pollIntervalMs = 12000,
    execFileFn = execFile,
    getExcludedConvIds = null,
    onChanged = null,
  } = {}) {
    this.helperPath = helperPath;
    this.stateFilePath = stateFilePath;
    this.pollIntervalMs = Number(pollIntervalMs) > 0 ? Number(pollIntervalMs) : 12000;
    this.execFileFn = execFileFn;
    this.getExcludedConvIds = typeof getExcludedConvIds === 'function' ? getExcludedConvIds : () => new Set();
    this.onChanged = typeof onChanged === 'function' ? onChanged : null;

    this._timer = null;
    this._polling = false;
    this._sessions = new Map();
    this._loadState();
  }

  _loadState() {
    this._sessions.clear();
    if (!this.stateFilePath) return;
    try {
      if (!fs.existsSync(this.stateFilePath)) return;
      const raw = fs.readFileSync(this.stateFilePath, 'utf8');
      const parsed = JSON.parse(raw);
      const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.sessions) ? parsed.sessions : []);
      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const convId = String(item.convId || item.id || '').trim();
        if (!convId) continue;
        this._sessions.set(convId, {
          convId,
          title: String(item.title || '').trim() || 'Gemini 手动对话',
          status: item.status === 'needs_attention' ? 'needs_attention' : (item.status === 'done' ? 'done' : 'running'),
          inProgress: Boolean(item.inProgress),
          needsAttention: Boolean(item.needsAttention),
          selected: Boolean(item.selected),
          firstSeenAt: item.firstSeenAt || new Date().toISOString(),
          updatedAt: item.updatedAt || item.firstSeenAt || new Date().toISOString(),
          completedAt: item.completedAt || null,
        });
      }
      this._pruneSessions();
    } catch {
      // Ignore malformed or unreadable state file
    }
  }

  _saveState() {
    if (!this.stateFilePath) return;
    try {
      const dir = path.dirname(this.stateFilePath);
      fs.mkdirSync(dir, { recursive: true });
      const payload = {
        updatedAt: new Date().toISOString(),
        sessions: Array.from(this._sessions.values()),
      };
      fs.writeFileSync(this.stateFilePath, JSON.stringify(payload, null, 2), 'utf8');
    } catch {
      // Ignore write errors
    }
  }

  _pruneSessions(nowMs = Date.now()) {
    let pruned = false;
    for (const [convId, item] of this._sessions.entries()) {
      const ts = Date.parse(item.updatedAt || item.firstSeenAt || '') || 0;
      if (ts > 0 && nowMs - ts > MAX_AGE_MS) {
        this._sessions.delete(convId);
        pruned = true;
      }
    }
    if (this._sessions.size > MAX_SESSIONS) {
      const sorted = Array.from(this._sessions.values()).sort(
        (a, b) => (Date.parse(b.updatedAt || '') || 0) - (Date.parse(a.updatedAt || '') || 0)
      );
      this._sessions.clear();
      for (const item of sorted.slice(0, MAX_SESSIONS)) {
        this._sessions.set(item.convId, item);
      }
      pruned = true;
    }
    return pruned;
  }

  _getExcludedSet() {
    try {
      const raw = this.getExcludedConvIds();
      if (raw instanceof Set) return raw;
      if (Array.isArray(raw)) return new Set(raw.map((x) => String(x || '').trim()).filter(Boolean));
    } catch {
      // Ignore callback error
    }
    return new Set();
  }

  _execListSidebar() {
    return new Promise((resolve, reject) => {
      if (typeof this.execFileFn !== 'function') {
        reject(new Error('execFileFn is not a function'));
        return;
      }
      let settled = false;
      const done = (err, stdout) => {
        if (settled) return;
        settled = true;
        if (err) reject(err);
        else resolve(String(stdout || ''));
      };
      try {
        const ret = this.execFileFn(
          this.helperPath,
          ['list-sidebar'],
          { timeout: 4000, maxBuffer: 2 * 1024 * 1024 },
          (err, stdout) => done(err, stdout)
        );
        if (ret && typeof ret.then === 'function') {
          ret.then(
            (res) => {
              const out = typeof res === 'string' ? res : (res?.stdout ?? '');
              done(null, out);
            },
            (err) => done(err)
          );
        }
      } catch (err) {
        done(err);
      }
    });
  }

  async pollOnce() {
    if (this._polling) {
      return { ok: false, skipped: true, reason: 'already_polling', changed: false };
    }
    this._polling = true;
    try {
      let stdout = '';
      try {
        stdout = await this._execListSidebar();
      } catch {
        return { ok: false, changed: false };
      }

      let data = null;
      try {
        data = JSON.parse(stdout);
      } catch {
        return { ok: false, changed: false };
      }

      if (!data || data.ok === false || data.gemini_running === false || !Array.isArray(data.conversations)) {
        return { ok: false, changed: false };
      }

      const excludedIds = this._getExcludedSet();
      const nowIso = new Date().toISOString();
      let changed = false;

      // Immediately purge any previously cached session that is now managed by Scheme B
      for (const convId of excludedIds) {
        if (this._sessions.delete(convId)) {
          changed = true;
        }
      }

      for (const conv of data.conversations) {
        if (!conv || typeof conv !== 'object') continue;
        const convId = String(conv.id || '').trim();
        if (!convId) continue;

        // Layer 1: Scheme B absolute dedup
        if (excludedIds.has(convId)) {
          if (this._sessions.delete(convId)) changed = true;
          continue;
        }

        // Layer 2: Pool slot filter
        const rawDesc = String(conv.desc || '');
        if (POOL_SLOT_RE.test(rawDesc)) {
          if (this._sessions.delete(convId)) changed = true;
          continue;
        }

        const inProgress = Boolean(conv.in_progress);
        const needsAttention = Boolean(conv.needs_attention);
        const selected = Boolean(conv.selected);
        const title = cleanSidebarDesc(rawDesc);
        const existing = this._sessions.get(convId);

        // Layer 3: Active & just-completed only (zero historical spam)
        if (inProgress || needsAttention) {
          const nextStatus = needsAttention ? 'needs_attention' : 'running';
          if (!existing) {
            this._sessions.set(convId, {
              convId,
              title,
              status: nextStatus,
              inProgress,
              needsAttention,
              selected,
              firstSeenAt: nowIso,
              updatedAt: nowIso,
              completedAt: null,
            });
            changed = true;
          } else {
            const stateDiffers =
              existing.status !== nextStatus ||
              existing.title !== title ||
              existing.inProgress !== inProgress ||
              existing.needsAttention !== needsAttention ||
              existing.selected !== selected;
            if (stateDiffers) {
              existing.status = nextStatus;
              existing.title = title;
              existing.inProgress = inProgress;
              existing.needsAttention = needsAttention;
              existing.selected = selected;
              existing.updatedAt = nowIso;
              existing.completedAt = null;
              changed = true;
            }
          }
        } else if (existing && (existing.status === 'running' || existing.status === 'needs_attention')) {
          existing.status = 'done';
          existing.inProgress = false;
          existing.needsAttention = false;
          existing.selected = selected;
          existing.title = title || existing.title;
          existing.updatedAt = nowIso;
          existing.completedAt = nowIso;
          changed = true;
        }
      }

      if (this._pruneSessions()) {
        changed = true;
      }

      if (changed) {
        this._saveState();
        if (this.onChanged) {
          try {
            this.onChanged(this.listManualSessions());
          } catch {
            // Ignore listener errors
          }
        }
      }

      return { ok: true, changed, count: this._sessions.size };
    } finally {
      this._polling = false;
    }
  }

  start() {
    if (this._timer) return;
    this.pollOnce().catch(() => {});
    this._timer = setInterval(() => {
      this.pollOnce().catch(() => {});
    }, this.pollIntervalMs);
    if (typeof this._timer.unref === 'function') {
      this._timer.unref();
    }
  }

  stop() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }

  listManualSessions() {
    const excludedIds = this._getExcludedSet();
    let changed = false;
    for (const convId of excludedIds) {
      if (this._sessions.delete(convId)) changed = true;
    }
    if (this._pruneSessions()) changed = true;
    if (changed) this._saveState();

    return Array.from(this._sessions.values())
      .sort((a, b) => (Date.parse(b.updatedAt || '') || 0) - (Date.parse(a.updatedAt || '') || 0))
      .map((item) => ({ ...item }));
  }
}

export default GeminiManualWatcher;
