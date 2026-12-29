// 2026-12-29: a recent ping can be a cold rewrite. Only report observed usage.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const count = n => Number.isSafeInteger(n) && n >= 0 ? n : null;
const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });

function history(file, id, row) {
  // Bound the scan even for months-old sessions. Ignore a cut first line.
  const fd = fs.openSync(file, 'r');
  const tail = Buffer.alloc(256 * 1024);
  try {
    const start = Math.max(0, fs.fstatSync(fd).size - tail.length);
    const n = fs.readSync(fd, tail, 0, tail.length, start);
    const lines = tail.toString('utf8', 0, n).trimEnd().split('\n');
    if (start) lines.shift();
    let latest = true;
    for (const line of lines.reverse()) {
      const event = JSON.parse(line);
      if (event?.sessionId !== id || event.isSidechain) continue;
      if (event.subtype === 'compact_boundary') {
        if (latest) row.reason = 'after compaction';
        break;
      }
      if (event.type !== 'assistant') continue;
      // Local placeholders report zero tokens, but no request was made.
      if (event.message?.model === '<synthetic>' && !event.isApiErrorMessage) continue;
      const usage = event.message?.usage;
      if (!usage || event.isApiErrorMessage) break;
      const read = count(usage.cache_read_input_tokens);
      const write = count(usage.cache_creation_input_tokens);
      if (latest) {
        row.read = read;
        row.write = write;
        latest = false;
      }
      const time = typeof event.timestamp === 'string' ? Date.parse(event.timestamp) : NaN;
      if (Number.isFinite(time)) {
        if (read) row.read_at ??= new Date(time).toISOString();
        if (write) row.write_at ??= new Date(time).toISOString();
      }
      if (row.read_at && row.write_at) break;
    }
  } finally { fs.closeSync(fd); }
}

function inspect(root, dirs, pin) {
  const row = { name: pin.slice(11), read: null, write: null, read_at: null, write_at: null,
    expires_at: null, state: 'unknown', reason: null };
  try {
    const id = fs.readFileSync(path.join(root, pin), 'utf8').trim();
    if (!/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) return row;
    const matches = dirs.map(dir => path.join(root, 'projects', dir.name, id + '.jsonl'))
      .filter(file => stat(file)?.isFile());
    if (!matches.length) row.reason = 'no transcript';
    else if (matches.length > 1) row.reason = 'several transcripts';
    else history(matches[0], id, row);

    // The optional status line reports a deadline. Transcript age alone never does.
    const folder = path.join(root, 'cache-status');
    if (!stat(folder)?.isDirectory()) return row;
    const snapshot = path.join(folder, id + '.json');
    const stamp = stat(snapshot);
    if (!stamp?.isFile()) return row;
    if (matches.some(file => stamp.mtimeMs <= (stat(file)?.mtimeMs ?? Infinity))) return row;
    const data = JSON.parse(fs.readFileSync(snapshot, 'utf8'));
    if (data?.session_id !== id) return row;
    const usage = data.context_window?.current_usage;
    row.read = count(usage?.cache_read_input_tokens) ?? row.read;
    row.write = count(usage?.cache_creation_input_tokens) ?? row.write;
    const cache = data.prompt_cache;
    const until = count(cache?.expires_at);
    // A millisecond timestamp read as seconds would look warm for millennia.
    if (until && until < 1e11 && cache.caching_observed !== false && typeof cache.warm === 'boolean' &&
        (count(usage?.cache_read_input_tokens) || count(usage?.cache_creation_input_tokens))) {
      if (until * 1000 <= Date.now()) row.state = 'expired';
      else if (cache.warm) row.state = 'warm';
      if (row.state !== 'unknown') row.expires_at = until;
    }
  } catch (e) {
    if (!(e instanceof SyntaxError) && !['ENOENT','EPERM','EACCES'].includes(e.code)) throw e;
  }
  return row;
}

module.exports = args => {
  const json = args.at(-1) === '--json';
  if (json) args.pop();
  if (args.length > 1 || args[0]?.startsWith('-')) {
    console.error('usage: waterbear cache [DIR] [--json]');
    process.exitCode = 1;
    return;
  }
  const root = args[0] || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  if (!fs.statSync(root, { throwIfNoEntry: false })?.isDirectory()) {
    console.error('waterbear cache: no Claude directory here. Supply the directory containing rc-session-* pins.');
    process.exitCode = 1;
    return;
  }
  const files = fs.readdirSync(root, { withFileTypes: true });
  const projects = path.join(root, 'projects');
  const dirs = stat(projects)?.isDirectory()
    ? fs.readdirSync(projects, { withFileTypes: true }).filter(d => d.isDirectory()) : [];
  const rows = files.filter(f => f.isFile() && /^rc-session-[a-zA-Z0-9_-]+$/.test(f.name))
    .map(f => inspect(root, dirs, f.name)).sort((a,b) => a.name.localeCompare(b.name));
  if (json) console.log(JSON.stringify(rows));
  else console.table(rows);
};
