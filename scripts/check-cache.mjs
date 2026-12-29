import fs from 'node:fs';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cache-check-'));
const run = (...args) => execFileSync(process.execPath, ['bin/waterbear.js', ...args],
  { encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: root } });
const now = Math.floor(Date.now() / 1000);
const put = (file, data) => fs.writeFileSync(path.join(root, file), data);
const usage = (read, write) => ({cache_read_input_tokens: read, cache_creation_input_tokens: write});
const first = '2026-01-01T12:00:00.000Z';
const next = '2026-01-01T12:01:00.000Z';

try {
  for (const dir of ['cache-status', 'projects/demo', 'projects/other']) {
    fs.mkdirSync(path.join(root, dir), {recursive: true});
  }
  const cases = ['warm', 'expired', 'stale', 'wrong', 'missing', 'partial', 'compact',
    'zero', 'tokens', 'duplicate', 'invalid', 'error', 'millis', 'absent', 'synthetic',
    'moved', 'older', 'equal'];
  for (const name of cases) {
    const id = randomUUID();
    put('rc-session-' + name, name === 'invalid' ? id + '\n' + id : id);
    if (name === 'missing') continue;
    if (['warm', 'expired', 'stale', 'wrong', 'zero', 'millis'].includes(name)) {
      const file = 'cache-status/' + id + '.json';
      put(file, JSON.stringify({
        session_id: name === 'wrong' ? randomUUID() : id,
        prompt_cache: {warm: true, expires_at: name === 'millis' ? Date.now() : now + (name === 'expired' ? -20 : 200)},
        context_window: {current_usage: name === 'zero' ? usage(0, 0) : usage(8952, 58)}
      }));
      if (name !== 'stale') continue;
      fs.utimesSync(path.join(root, file), now - 10, now - 10);
    }
    const event = (timestamp, counts, extra) => JSON.stringify({sessionId: id, type: 'assistant',
      timestamp, message: {content: 'private example', usage: counts}, ...extra});
    const lines = [event(first, usage(42, 0)), event(next, usage(name === 'absent' ? undefined : 0, 58)),
      event(next, usage(999, 999), {isSidechain: true})];
    if (name === 'synthetic') lines.push(event(next, usage(500000, 0)),
      event(next, null, {isApiErrorMessage: false, message: {model: '<synthetic>',
        content: 'No response requested.', usage: usage(0, 0)}}));
    if (name === 'compact') lines.push(JSON.stringify({sessionId: id, type: 'system', subtype: 'compact_boundary'}));
    if (name === 'error') lines.push(event(next, usage(0, 0), {isApiErrorMessage: true}));
    if (name === 'partial') lines.push('{');
    put('projects/demo/' + id + '.jsonl', lines.join('\n'));
    if (['duplicate', 'moved', 'older', 'equal'].includes(name)) {
      put('projects/other/' + id + '.jsonl', lines[0]);
      if (name === 'duplicate') continue;
      const file = 'cache-status/' + id + '.json';
      put(file, JSON.stringify({session_id: id, prompt_cache: {warm: true, expires_at: now + 200},
        context_window: {current_usage: usage(123, 4)}}));
      fs.utimesSync(path.join(root, file), now, now);
      fs.utimesSync(path.join(root, 'projects/demo', id + '.jsonl'), now, now - 2);
      const other = now + {moved: -1, older: 1, equal: 0}[name];
      fs.utimesSync(path.join(root, 'projects/other', id + '.jsonl'), now, other);
    }
  }
  put('rc-session-warm.declined', 'ignored');
  const text = run('cache', root, '--json');
  assert.equal(run('cache', '--json'), text);
  assert.match(run('--help'), /waterbear cache/);
  const missing = spawnSync(process.execPath, ['bin/waterbear.js', 'cache', path.join(root, 'absent')]);
  assert.equal(missing.status, 1);
  assert.match(String(missing.stderr), /no Claude directory/);
  assert.doesNotMatch(text + run('cache', root), /private example/);
  const rows = Object.fromEntries(JSON.parse(text).map(r => [r.name, r]));
  assert.equal(Object.keys(rows).length, cases.length);
  assert.equal(rows.warm.read, 8952);
  assert.equal(rows.warm.expires_at, now + 200);
  assert.deepEqual([rows.synthetic.read, rows.duplicate.reason, rows.moved.read],
    [500000, 'several transcripts', 123]);
  assert.equal(rows.synthetic.read_at, next);
  assert.equal(rows.missing.reason, 'no transcript');
  assert.equal(rows.compact.reason, 'after compaction');
  assert.match(run('cache', root), /several transcripts/);
  for (const name of ['duplicate', 'moved', 'older', 'equal']) {
    assert.equal(rows[name].reason, 'several transcripts');
    assert.equal(rows[name].read_at, null);
    assert.equal(rows[name].write_at, null);
    if (name !== 'moved') assert.equal(rows[name].read, null);
  }
  assert.equal(rows.moved.expires_at, now + 200);
  for (const name of cases) {
    const row = rows[name];
    const expected = {warm: 'warm', moved: 'warm', expired: 'expired'};
    assert.equal(row.state, expected[name] || 'unknown', name);
    if (row.state === 'unknown') assert.equal(row.expires_at, null, name);
  }
  for (const name of ['wrong', 'missing', 'compact', 'partial', 'duplicate', 'invalid', 'error', 'absent']) {
    assert.equal(rows[name].read, null, name);
  }
  for (const name of ['stale', 'tokens', 'zero']) assert.equal(rows[name].read, 0, name);
  assert.equal(rows.tokens.write, 58);
  assert.equal(rows.tokens.read_at, first);
  assert.equal(rows.tokens.write_at, next);
  console.log('ok: cache usage and deadlines across ' + cases.length + ' synthetic sessions');
} finally { fs.rmSync(root, {recursive: true}); }
