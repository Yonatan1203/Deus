/**
 * Login watch: tell the operator when a Claude Code account's background
 * supervisor loses its claude.ai login.
 *
 * Each account's supervisor renews its login every few hours and logs the
 * outcome in `<CLAUDE_CONFIG_DIR>/daemon.log`. When a renewal fails, every
 * session on that account drops off Remote Control until someone runs
 * /login, and nothing says so. This module reads only the tail of that log
 * (never credential files, never the claude CLI, which could itself race the
 * renewal), keeps a small state file, and sends one-line notices: the loss
 * (after a 3-minute debounce, because the supervisor often heals itself), one
 * reminder after 3 hours, and "back" once a login marker newer than the loss
 * appears.
 *
 * Config: LOGIN_WATCH_ACCOUNTS = "Label=/abs/config/dir,Other=/abs/dir2".
 * Unset or empty means off.
 */
import fs from 'fs';
import path from 'path';

import { logger } from './logger.js';

export interface LoginWatchAccount {
  label: string;
  dir: string;
}

export type MarkerKind = 'lost' | 'ok';
export interface Marker {
  kind: MarkerKind;
  ts: number;
}

interface AccountState {
  status: 'ok' | 'lost' | 'unknown';
  lostAt?: string;
  alertedAt?: string;
  remindedAt?: string;
}
type State = Record<string, AccountState>;

interface Log {
  warn: (obj: object, msg: string) => void;
  info: (obj: object, msg: string) => void;
}

export interface LoginWatchDeps {
  accounts: LoginWatchAccount[];
  statePath: string;
  notify: (text: string) => void;
  now?: () => number;
  /** Bytes read from the end of each log on a normal tick. */
  tailBytes?: number;
  /** Bytes read on an account's first tick when no state is saved for it. */
  backScanBytes?: number;
  log?: Log;
}

const MIN = 60_000;
export const LOSS_DEBOUNCE_MS = 3 * MIN;
export const REMINDER_AFTER_MS = 3 * 60 * MIN;
export const LOGIN_WATCH_INTERVAL_MS = MIN;
const DEFAULT_TAIL = 64 * 1024;
const DEFAULT_BACK_SCAN = 1024 * 1024;

const LABEL_RE = /^[\p{L}\p{N} ._-]{1,30}$/u;
const PREFIX = '[supervisor] auth: ';
const LOST_PHRASES = [
  'no token found',
  'proactive refresh failed, signalling re-auth required',
];
const OK_PHRASES = [
  'proactive refresh succeeded',
  'token found via keychain re-check',
  'token still valid',
  'scheduling proactive refresh',
];
const TS_RE = /^\[(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\]/;

/** Parse "Label=/abs/dir,..." into accounts; bad entries are warned and skipped. */
export function parseLoginWatchAccounts(
  raw: string | undefined,
  warn: (msg: string) => void = () => {},
): LoginWatchAccount[] {
  const out: LoginWatchAccount[] = [];
  for (const part of (raw ?? '').split(',')) {
    const entry = part.trim();
    if (!entry) continue;
    const eq = entry.indexOf('=');
    const label = eq > 0 ? entry.slice(0, eq).trim() : '';
    const dir = eq > 0 ? entry.slice(eq + 1).trim() : '';
    if (!LABEL_RE.test(label)) {
      warn(`login watch: skipped an entry with a bad or missing label`);
      continue;
    }
    if (!path.isAbsolute(dir) || dir.split(/[\\/]/).includes('..')) {
      warn(
        `login watch: skipped "${label}": the path must be absolute with no ".."`,
      );
      continue;
    }
    out.push({ label, dir });
  }
  return out;
}

/** 'lost' / 'ok' for a supervisor auth marker line, null for anything else. */
export function classifyLine(line: string): MarkerKind | null {
  const at = line.indexOf(PREFIX);
  if (at < 0) return null;
  const rest = line.slice(at + PREFIX.length);
  if (LOST_PHRASES.some((p) => rest.startsWith(p))) return 'lost';
  if (OK_PHRASES.some((p) => rest.startsWith(p))) return 'ok';
  return null;
}

/** The last auth marker in a block of complete log lines. */
export function lastMarker(
  text: string,
  fallbackTs = Date.now(),
): Marker | null {
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const kind = classifyLine(lines[i]);
    if (!kind) continue;
    const m = TS_RE.exec(lines[i]);
    const ts = m ? Date.parse(m[1]) : NaN;
    return { kind, ts: Number.isFinite(ts) ? ts : fallbackTs };
  }
  return null;
}

const MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];
/** "HH:MM" within 24 h of now, "D Mon HH:MM" beyond (UTC). */
export function formatWhen(ts: number, now: number): string {
  const d = new Date(ts);
  const hm = `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
  return now - ts < 24 * 60 * MIN
    ? hm
    : `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${hm}`;
}

/** Complete lines from the last `bytes` of a regular file; null if it is missing or not a regular file. */
async function readTail(file: string, bytes: number): Promise<string | null> {
  let st: fs.Stats;
  try {
    st = await fs.promises.lstat(file);
  } catch {
    return null;
  }
  if (!st.isFile()) return null;
  const fh = await fs.promises.open(file, 'r');
  try {
    const size = (await fh.stat()).size;
    const start = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - start);
    const { bytesRead } = await fh.read(buf, 0, buf.length, start);
    let text = buf.subarray(0, bytesRead).toString('utf8');
    if (start > 0) text = text.slice(text.indexOf('\n') + 1); // partial first line
    const lastNl = text.lastIndexOf('\n');
    return lastNl < 0 ? '' : text.slice(0, lastNl + 1); // partial last line
  } finally {
    await fh.close();
  }
}

const validIso = (v: unknown): v is string =>
  typeof v === 'string' && Number.isFinite(Date.parse(v));

/** Saved state, with unusable entries dropped and a lost entry's bad lostAt replaced by `nowIso`. */
function loadState(file: string, nowIso: string): State {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const out: State = {};
  for (const [label, raw] of Object.entries(
    parsed as Record<string, unknown>,
  )) {
    const e = raw as Partial<AccountState> | null;
    if (
      !e ||
      (e.status !== 'ok' && e.status !== 'lost' && e.status !== 'unknown')
    )
      continue;
    const st: AccountState = { status: e.status };
    if (e.status === 'lost') {
      st.lostAt = validIso(e.lostAt) ? e.lostAt : nowIso;
      if (validIso(e.alertedAt)) st.alertedAt = e.alertedAt;
      if (validIso(e.remindedAt)) st.remindedAt = e.remindedAt;
    }
    out[label] = st;
  }
  return out;
}

function saveState(file: string, state: State): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function createLoginWatch(deps: LoginWatchDeps) {
  const now = deps.now ?? Date.now;
  const log: Log = deps.log ?? logger;
  const tailBytes = deps.tailBytes ?? DEFAULT_TAIL;
  const backScanBytes = Math.max(
    deps.backScanBytes ?? DEFAULT_BACK_SCAN,
    tailBytes,
  );
  const labels = new Set(deps.accounts.map((a) => a.label));
  const warned = new Set<string>();
  const seen = new Set<string>();
  let polling = false;
  // Kept in memory between ticks so a failing state write can't make a notice
  // repeat every minute; loaded from disk once, on the first tick.
  let state: State | null = null;
  let outbox: string[] = [];

  const send = (text: string) => {
    outbox.push(text);
  };
  const deliver = (text: string) => {
    try {
      deps.notify(text);
    } catch (err) {
      log.warn(
        {
          event: 'login_watch_notify_failed',
          err: err instanceof Error ? err.message : String(err),
        },
        'Login watch notice not sent',
      );
    }
  };

  async function checkAccount(
    a: LoginWatchAccount,
    state: State,
  ): Promise<boolean> {
    const prev = state[a.label];
    const bytes = !seen.has(a.label) && !prev ? backScanBytes : tailBytes;
    let text: string | null;
    try {
      text = await readTail(path.join(a.dir, 'daemon.log'), bytes);
    } catch {
      text = null;
    }
    if (text === null) {
      if (!warned.has(a.label)) {
        warned.add(a.label);
        log.warn(
          { event: 'login_watch_log_unreadable', label: a.label },
          'Login watch: daemon.log missing or not a regular file',
        );
      }
      return false;
    }
    seen.add(a.label);
    const t = now();
    const marker = lastMarker(text, t);
    const st: AccountState = { ...(prev ?? { status: 'unknown' }) };
    if (marker?.kind === 'lost' && st.status !== 'lost') {
      Object.assign(st, {
        status: 'lost',
        lostAt: new Date(marker.ts).toISOString(),
      });
      delete st.alertedAt;
      delete st.remindedAt;
    } else if (marker?.kind === 'ok') {
      if (st.status === 'lost') {
        if (marker.ts >= Date.parse(st.lostAt!)) {
          if (st.alertedAt)
            send(
              `${a.label}'s Claude login is back (${formatWhen(marker.ts, t)} UTC).`,
            );
          state[a.label] = { status: 'ok' };
          return JSON.stringify(prev) !== JSON.stringify(state[a.label]);
        }
      } else {
        st.status = 'ok';
      }
    }
    if (st.status === 'lost' && st.lostAt) {
      const lostAt = Date.parse(st.lostAt);
      const when = formatWhen(lostAt, t);
      if (!st.alertedAt && t - lostAt >= LOSS_DEBOUNCE_MS) {
        send(
          `${a.label}'s Claude login dropped at ${when} UTC, so ${a.label}'s Claude sessions are off Remote Control. ` +
            `Fix: open any of ${a.label}'s Claude sessions and type /login (or run that account's "claude auth login" in a terminal).`,
        );
        st.alertedAt = new Date(t).toISOString();
        // Already past the reminder point (e.g. first check after a restart
        // during a long outage): the alert says it all, no reminder a minute later.
        if (t - lostAt >= REMINDER_AFTER_MS) st.remindedAt = st.alertedAt;
        log.info(
          { event: 'login_watch_lost', label: a.label },
          'Login watch: login lost',
        );
      } else if (
        st.alertedAt &&
        !st.remindedAt &&
        t - lostAt >= REMINDER_AFTER_MS
      ) {
        send(
          `Reminder: ${a.label}'s Claude login is still down (since ${when} UTC). Type /login in one of ${a.label}'s sessions.`,
        );
        st.remindedAt = new Date(t).toISOString();
      }
    }
    state[a.label] = st;
    return JSON.stringify(prev) !== JSON.stringify(st);
  }

  async function tick(): Promise<void> {
    if (polling) return;
    polling = true;
    try {
      if (!state)
        state = loadState(deps.statePath, new Date(now()).toISOString());
      let changed = false;
      for (const k of Object.keys(state)) {
        if (!labels.has(k)) {
          delete state[k];
          changed = true;
        }
      }
      for (const a of deps.accounts) {
        if (await checkAccount(a, state)) changed = true;
      }
      if (changed) {
        try {
          saveState(deps.statePath, state);
        } catch (err) {
          log.warn(
            {
              event: 'login_watch_save_failed',
              err: err instanceof Error ? err.message : String(err),
            },
            'Login watch could not save its state',
          );
        }
      }
      const due = outbox;
      outbox = [];
      for (const text of due) deliver(text);
    } catch (err) {
      log.warn(
        {
          event: 'login_watch_tick_failed',
          err: err instanceof Error ? err.message : String(err),
        },
        'Login watch tick failed',
      );
    } finally {
      polling = false;
    }
  }

  return { tick };
}

/** Start the watch (no-op when no accounts are configured). Returns a stop function. */
export function startLoginWatch(
  deps: LoginWatchDeps & { intervalMs?: number },
): () => void {
  if (deps.accounts.length === 0) return () => {};
  const watch = createLoginWatch(deps);
  const run = () => void watch.tick();
  run();
  const timer = setInterval(run, deps.intervalMs ?? LOGIN_WATCH_INTERVAL_MS);
  timer.unref();
  (deps.log ?? logger).info(
    {
      event: 'login_watch_started',
      accounts: deps.accounts.map((a) => a.label),
    },
    'Login watch started',
  );
  return () => clearInterval(timer);
}
