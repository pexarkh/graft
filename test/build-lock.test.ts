import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, mkdirSync, readdirSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquireLockIn, releaseLockIn, LOCK_STALE_MS, writeJsonAtomic } from '../src/util/state.js';

function fresh(): string { return mkdtempSync(join(tmpdir(), 'graft-state-')); }
const cacheDir = (d: string): string => join(d, 'graft', '.cache');

test('lock is exclusive then releasable', () => {
  const d = fresh();
  assert.equal(acquireLockIn(cacheDir(d)), true);
  assert.equal(acquireLockIn(cacheDir(d)), false, 'second acquire blocked while held');
  assert.ok(existsSync(join(cacheDir(d), '.sync.lock')));
  releaseLockIn(cacheDir(d));
  assert.equal(acquireLockIn(cacheDir(d)), true, 'reacquire after release');
});

test('acquireLock reclaims a stale lock', () => {
  const d = fresh();
  assert.equal(acquireLockIn(cacheDir(d)), true);
  const p = join(cacheDir(d), '.sync.lock');
  const old = (Date.now() - LOCK_STALE_MS - 1000) / 1000;
  utimesSync(p, old, old);
  assert.equal(acquireLockIn(cacheDir(d)), true, 'stale lock reclaimed');
});

test('writeJsonAtomic leaves no scratch file behind when the write fails', () => {
  const d = fresh();
  const dir = join(d, 'locked');
  mkdirSync(dir, { recursive: true });

  // The failure is injected by putting a *directory* where the file belongs, so the
  // rename fails. This replaces a read-only parent dir (`chmod 0o500`), which was
  // both non-portable — Windows ignores it, and so does root, hence the skip this
  // test used to carry — and weaker: the tmp file was never created there, so there
  // was never anything that could have been left behind. Here it definitely is.
  const target = join(dir, 'out.json');
  mkdirSync(target);

  // Every CLI invocation is a new pid, so a repeatedly failing write would leave one
  // full-size `<path>.<pid>.tmp` per attempt, and nothing in graft ever lists these
  // directories to clean them up — on a nearly-full disk that accelerates the ENOSPC
  // that caused it.
  assert.throws(() => writeJsonAtomic(target, { pad: 'x'.repeat(1024) }));
  assert.deepEqual(
    readdirSync(dir).filter((f) => f.endsWith('.tmp')),
    [],
    'no .tmp residue',
  );
});
