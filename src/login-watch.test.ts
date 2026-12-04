import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  classifyLine,
  createLoginWatch,
  startLoginWatch,
  formatWhen,
  lastMarker,
  parseLoginWatchAccounts,
} from './login-watch.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = Date.parse('2026-12-01T10:00:00.000Z');

const LOST_SEQ = (iso: string) =>
  [
    `[${iso}] [supervisor] auth: proactive refresh starting`,
    `[${iso}] [supervisor] auth: proactive refresh failed, signalling re-auth required`,
    `[${iso}] [supervisor] auth: headless daemon cannot complete OAuth — run \`claude auth login\` to refresh`,
    `[${iso}] [supervisor] auth: no token found, will re-check keychain every 30s`,
  ].join('\n') + '\n';
const BACK_SEQ = (iso: string) =>
  [
    `[${iso}] [supervisor] auth: scheduling proactive refresh in 28800s`,
    `[${iso}] [supervisor] auth: token found via keychain re-check`,
  ].join('\n') + '\n';
const NOISE = (iso: string) => `[${iso}] [bg] bg settled abcd1234 (done)\n`;

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'login-watch-'));
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function account(label: string) {
  const dir = path.join(root, label);
  fs.mkdirSync(dir, { recursive: true });
  return { label, dir };
}
const logOf = (a: { dir: string }) => path.join(a.dir, 'daemon.log');
const write = (a: { dir: string }, text: string) =>
  fs.writeFileSync(logOf(a), text);
const append = (a: { dir: string }, text: string) =>
  fs.appendFileSync(logOf(a), text);

function harness(
  accounts: { label: string; dir: string }[],
  opts: { tailBytes?: number; backScanBytes?: number; statePath?: string } = {},
) {
  let now = T0;
  const sent: string[] = [];
  const watch = createLoginWatch({
    accounts,
    statePath: opts.statePath ?? path.join(root, 'state.json'),
    notify: (t) => sent.push(t),
    now: () => now,
    tailBytes: opts.tailBytes,
    backScanBytes: opts.backScanBytes,
    log: { warn: () => {}, info: () => {} },
  });
  return {
    watch,
    sent,
    advance: (ms: number) => {
      now += ms;
    },
    at: () => now,
  };
}

describe('parseLoginWatchAccounts', () => {
  it('parses Label=/abs/dir pairs', () => {
    expect(
      parseLoginWatchAccounts('Alice=/home/alice/.claude, Bob B=/srv/b'),
    ).toEqual([
      { label: 'Alice', dir: '/home/alice/.claude' },
      { label: 'Bob B', dir: '/srv/b' },
    ]);
  });
  it('is off when unset or empty', () => {
    expect(parseLoginWatchAccounts(undefined)).toEqual([]);
    expect(parseLoginWatchAccounts('  ')).toEqual([]);
  });
  it('skips bad labels, relative paths and .. segments, warning for each', () => {
    const warned: string[] = [];
    const out = parseLoginWatchAccounts(
      'ok=/a,=/b,x=rel/dir,y=/a/../etc,bad;label=/c,noequals',
      (m) => warned.push(m),
    );
    expect(out).toEqual([{ label: 'ok', dir: '/a' }]);
    expect(warned).toHaveLength(5);
  });
});

describe('classifyLine / lastMarker', () => {
  it('ignores the transient "retrying" failure line', () => {
    expect(
      classifyLine(
        '[2026-12-01T10:00:00.000Z] [supervisor] auth: proactive refresh failed, retrying in ~60s (token still valid)',
      ),
    ).toBeNull();
  });
  it('needs the [supervisor] auth: prefix', () => {
    expect(classifyLine('[x] [bg] no token found')).toBeNull();
    expect(
      classifyLine(
        '[2026-12-01T10:00:00.000Z] [supervisor] auth: no token found, will re-check',
      ),
    ).toBe('lost');
    expect(
      classifyLine(
        '[2026-12-01T10:00:00.000Z] [supervisor] auth: token still valid (cross-process refresh)',
      ),
    ).toBe('ok');
  });
  it('returns the last marker with its timestamp', () => {
    const m = lastMarker(
      LOST_SEQ('2026-12-01T09:00:00.000Z') +
        BACK_SEQ('2026-12-01T09:30:00.000Z'),
    );
    expect(m).toEqual({
      kind: 'ok',
      ts: Date.parse('2026-12-01T09:30:00.000Z'),
    });
  });
});

describe('formatWhen', () => {
  it('shows HH:MM within a day and the date beyond', () => {
    expect(formatWhen(T0 - 2 * HOUR, T0)).toBe('08:00');
    expect(formatWhen(T0 - 30 * HOUR, T0)).toBe('30 Nov 04:00');
  });
});

describe('createLoginWatch', () => {
  it('alerts once after 3 minutes of a lost login, then says when it is back', async () => {
    const a = account('Alice');
    write(
      a,
      BACK_SEQ('2026-12-01T09:00:00.000Z') +
        LOST_SEQ('2026-12-01T10:00:00.000Z'),
    );
    const h = harness([a]);
    await h.watch.tick();
    expect(h.sent).toEqual([]); // < 3 min
    h.advance(2 * MIN);
    await h.watch.tick();
    expect(h.sent).toEqual([]);
    h.advance(1 * MIN);
    await h.watch.tick();
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]).toContain("Alice's Claude login dropped at 10:00 UTC");
    expect(h.sent[0]).toContain('/login');
    h.advance(5 * MIN);
    await h.watch.tick();
    expect(h.sent).toHaveLength(1); // no duplicate
    append(a, BACK_SEQ('2026-12-01T10:10:00.000Z'));
    await h.watch.tick();
    expect(h.sent).toHaveLength(2);
    expect(h.sent[1]).toBe("Alice's Claude login is back (10:10 UTC).");
  });

  it('stays quiet when a loss heals within the debounce', async () => {
    const a = account('Alice');
    write(a, LOST_SEQ('2026-12-01T10:00:00.000Z'));
    const h = harness([a]);
    await h.watch.tick();
    h.advance(MIN);
    append(a, BACK_SEQ('2026-12-01T10:01:00.000Z'));
    await h.watch.tick();
    h.advance(10 * MIN);
    await h.watch.tick();
    expect(h.sent).toEqual([]);
  });

  it('sends one reminder after 3 hours', async () => {
    const a = account('Alice');
    write(a, LOST_SEQ('2026-12-01T10:00:00.000Z'));
    const h = harness([a]);
    h.advance(3 * MIN);
    await h.watch.tick();
    h.advance(3 * HOUR);
    await h.watch.tick();
    h.advance(3 * HOUR);
    await h.watch.tick();
    expect(h.sent).toHaveLength(2);
    expect(h.sent[1]).toMatch(
      /^Reminder: Alice's Claude login is still down \(since 10:00 UTC\)/,
    );
  });

  it('keeps the loss when repeated "no token found" lines follow (supervisor restart while lost)', async () => {
    const a = account('Alice');
    write(a, LOST_SEQ('2026-12-01T10:00:00.000Z'));
    const h = harness([a]);
    h.advance(4 * MIN);
    await h.watch.tick();
    append(
      a,
      '[2026-12-01T10:05:00.000Z] [supervisor] auth: no token found, will re-check keychain every 30s\n',
    );
    await h.watch.tick();
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]).toContain('10:00 UTC');
  });

  it('carries the loss when the marker scrolls out of the tail window', async () => {
    const a = account('Alice');
    write(a, LOST_SEQ('2026-12-01T10:00:00.000Z'));
    const h = harness([a], { tailBytes: 2048 });
    h.advance(3 * MIN);
    await h.watch.tick();
    expect(h.sent).toHaveLength(1);
    append(a, NOISE('2026-12-01T10:04:00.000Z').repeat(200)); // pushes markers out of 2 KiB
    h.advance(3 * HOUR);
    await h.watch.tick();
    expect(h.sent).toHaveLength(2); // reminder still fires
    append(a, BACK_SEQ('2026-12-01T13:30:00.000Z'));
    await h.watch.tick();
    expect(h.sent[2]).toBe("Alice's Claude login is back (13:30 UTC).");
  });

  it('finds a marker beyond the tail on the first tick (back-scan)', async () => {
    const a = account('Alice');
    write(
      a,
      LOST_SEQ('2026-12-01T10:00:00.000Z') +
        NOISE('2026-12-01T10:00:01.000Z').repeat(200),
    );
    const h = harness([a], { tailBytes: 2048 });
    h.advance(3 * MIN);
    await h.watch.tick();
    expect(h.sent).toHaveLength(1);
  });

  it('ignores an OK marker older than the loss, accepts a same-millisecond one', async () => {
    const a = account('Alice');
    write(a, LOST_SEQ('2026-12-01T10:00:00.000Z'));
    const h = harness([a]);
    h.advance(3 * MIN);
    await h.watch.tick();
    append(
      a,
      '[2026-12-01T09:00:00.000Z] [supervisor] auth: token still valid (x)\n',
    );
    await h.watch.tick();
    expect(h.sent).toHaveLength(1);
    append(a, BACK_SEQ('2026-12-01T10:00:00.000Z'));
    await h.watch.tick();
    expect(h.sent).toHaveLength(2);
  });

  it('ignores an unterminated last line (still being written)', async () => {
    const a = account('Alice');
    write(
      a,
      LOST_SEQ('2026-12-01T10:00:00.000Z') +
        '[2026-12-01T10:00:01.000Z] [supervisor] auth: token still valid (cross-process refresh)',
    );
    const h = harness([a]);
    h.advance(3 * MIN);
    await h.watch.tick();
    expect(h.sent).toHaveLength(1); // the unfinished OK line did not count
  });

  it('ignores a partial first line when the read starts mid-line', async () => {
    const a = account('Alice');
    const okLine =
      '[2026-12-01T10:00:00.000Z] [supervisor] auth: token still valid (x)\n';
    write(a, NOISE('2026-12-01T09:00:00.000Z') + okLine);
    // The window cuts into the OK line's timestamp, so that line is partial
    // even though it still holds the "[supervisor] auth:" prefix.
    const w = okLine.length - 5;
    const statePath = path.join(root, 'state.json');
    const h = harness([a], { tailBytes: w, backScanBytes: w, statePath });
    await h.watch.tick();
    expect(JSON.parse(fs.readFileSync(statePath, 'utf8')).Alice.status).toBe(
      'unknown',
    );
  });

  it('keeps accounts independent', async () => {
    const a = account('Alice');
    const b = account('Bob');
    write(a, LOST_SEQ('2026-12-01T10:00:00.000Z'));
    write(b, BACK_SEQ('2026-12-01T10:00:00.000Z'));
    const h = harness([a, b]);
    h.advance(3 * MIN);
    await h.watch.tick();
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]).toMatch(/^Alice's/);
  });

  it('persists state: a new watcher neither re-alerts nor forgets the "back" message', async () => {
    const a = account('Alice');
    write(a, LOST_SEQ('2026-12-01T10:00:00.000Z'));
    const statePath = path.join(root, 'state.json');
    const h1 = harness([a], { statePath });
    h1.advance(3 * MIN);
    await h1.watch.tick();
    expect(h1.sent).toHaveLength(1);
    const h2 = harness([a], { statePath });
    h2.advance(10 * MIN);
    await h2.watch.tick();
    expect(h2.sent).toEqual([]);
    append(a, BACK_SEQ('2026-12-01T10:20:00.000Z'));
    await h2.watch.tick();
    expect(h2.sent).toEqual(["Alice's Claude login is back (10:20 UTC)."]);
  });

  it('survives a corrupt state file and drops labels no longer configured', async () => {
    const a = account('Alice');
    write(a, BACK_SEQ('2026-12-01T10:00:00.000Z'));
    const statePath = path.join(root, 'state.json');
    fs.writeFileSync(statePath, '{not json');
    const h = harness([a], { statePath });
    await h.watch.tick();
    fs.writeFileSync(
      statePath,
      JSON.stringify({
        Gone: { status: 'lost', lostAt: '2026-12-01T00:00:00.000Z' },
      }),
    );
    const h2 = harness([a], { statePath });
    await h2.watch.tick();
    const saved = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    expect(Object.keys(saved)).toEqual(['Alice']);
    expect(h2.sent).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')(
    'is silent for a missing log or a non-regular file (POSIX mkfifo)',
    async () => {
      const a = account('Alice');
      const b = account('Bob');
      execFileSync('mkfifo', [logOf(b)]);
      const h = harness([a, b]);
      h.advance(HOUR);
      await h.watch.tick();
      expect(h.sent).toEqual([]);
    },
  );

  it('survives a notify that throws', async () => {
    const a = account('Alice');
    write(a, LOST_SEQ('2026-12-01T10:00:00.000Z'));
    let calls = 0;
    const watch = createLoginWatch({
      accounts: [a],
      statePath: path.join(root, 'state.json'),
      notify: () => {
        calls++;
        throw new Error('boom');
      },
      now: () => T0 + 3 * MIN,
      log: { warn: () => {}, info: () => {} },
    });
    await expect(watch.tick()).resolves.toBeUndefined();
    expect(calls).toBe(1);
  });

  it('skips a tick while the previous one is still running', async () => {
    const a = account('Alice');
    write(a, LOST_SEQ('2026-12-01T10:00:00.000Z'));
    const h = harness([a]);
    h.advance(3 * MIN);
    await Promise.all([h.watch.tick(), h.watch.tick()]);
    expect(h.sent).toHaveLength(1);
  });
  it('sends only the alert (no reminder a minute later) when first seeing a loss older than 3 h', async () => {
    const a = account('Alice');
    write(a, LOST_SEQ('2026-12-01T05:00:00.000Z'));
    const h = harness([a]);
    await h.watch.tick();
    h.advance(MIN);
    await h.watch.tick();
    h.advance(5 * HOUR);
    await h.watch.tick();
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]).toContain('05:00 UTC');
  });

  it('does not repeat a notice when the state file cannot be written', async () => {
    const a = account('Alice');
    write(a, LOST_SEQ('2026-12-01T10:00:00.000Z'));
    const statePath = path.join(root, 'is-a-dir');
    fs.mkdirSync(statePath);
    const h = harness([a], { statePath });
    h.advance(3 * MIN);
    await h.watch.tick();
    h.advance(MIN);
    await h.watch.tick();
    expect(h.sent).toHaveLength(1);
  });

  it('repairs a saved loss with a bad lostAt so it can still recover', async () => {
    const a = account('Alice');
    const statePath = path.join(root, 'state.json');
    fs.writeFileSync(
      statePath,
      JSON.stringify({
        Alice: { status: 'lost', alertedAt: '2026-12-01T09:00:00.000Z' },
      }),
    );
    write(a, BACK_SEQ('2026-12-01T10:00:00.000Z'));
    const h = harness([a], { statePath });
    await h.watch.tick();
    expect(h.sent).toEqual(["Alice's Claude login is back (10:00 UTC)."]);
  });
});

describe('startLoginWatch', () => {
  afterEach(() => {
    vi.useRealTimers();
  });
  it('does nothing when no accounts are configured', () => {
    const spy = vi.spyOn(global, 'setInterval');
    const stop = startLoginWatch({
      accounts: [],
      statePath: path.join(root, 's.json'),
      notify: () => {},
    });
    expect(spy).not.toHaveBeenCalled();
    stop();
    spy.mockRestore();
  });
  it('ticks on an interval until stopped', async () => {
    vi.useFakeTimers();
    const a = account('Alice');
    write(a, LOST_SEQ('2026-12-01T10:00:00.000Z'));
    const sent: string[] = [];
    let now = T0;
    const stop = startLoginWatch({
      accounts: [a],
      statePath: path.join(root, 's.json'),
      notify: (t) => sent.push(t),
      now: () => now,
      intervalMs: 1000,
      log: { warn: () => {}, info: () => {} },
    });
    now = T0 + 3 * MIN;
    await vi.advanceTimersByTimeAsync(1000);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    stop();
    append(a, BACK_SEQ('2026-12-01T10:10:00.000Z'));
    await vi.advanceTimersByTimeAsync(5000);
    expect(sent).toHaveLength(1);
  });
});
