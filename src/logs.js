'use strict';
const fs = require('fs');
const path = require('path');

const MAX_READ = 256 * 1024;
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?]*[ -\/]*[@-~]|\x1b\][^\x07]*\x07/g;
const clean = (s) => s.replace(ANSI, '').replace(/\r(?!\n)/g, '\n');

function readRange(file, start, end) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(end - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    return buf.toString('utf8');
  } finally { fs.closeSync(fd); }
}

// Without offset: the last `lines` lines. With offset: everything new since.
function readLog(file, { offset = null, lines = 500 } = {}) {
  let size;
  try { size = fs.statSync(file).size; } catch { return { text: '', offset: 0, size: 0, reset: offset == null }; }
  if (offset != null && offset <= size) {
    const start = Math.max(offset, size - MAX_READ);
    return { text: clean(readRange(file, start, size)), offset: size, size, reset: false, skipped: start > offset };
  }
  const start = Math.max(0, size - MAX_READ);
  let text = readRange(file, start, size);
  let arr = text.split('\n');
  if (start > 0) arr.shift();
  if (arr.length && arr[arr.length - 1] === '') arr.pop();
  arr = arr.slice(-lines);
  text = arr.length ? arr.join('\n') + '\n' : '';
  return { text: clean(text), offset: size, size, reset: true };
}

// Copy-truncate rotation: launchd opens log files in append mode, so after
// truncating, the app simply keeps writing at the new end of the file.
function rotate(file, { maxBytes = 10 * 1024 * 1024, keep = 5 } = {}) {
  let size;
  try { size = fs.statSync(file).size; } catch { return false; }
  if (size < maxBytes) return false;
  for (let i = keep - 1; i >= 1; i--) {
    try { fs.renameSync(`${file}.${i}`, `${file}.${i + 1}`); } catch { /* missing */ }
  }
  try { fs.unlinkSync(`${file}.${keep + 1}`); } catch { /* missing */ }
  fs.copyFileSync(file, `${file}.1`);
  fs.truncateSync(file, 0);
  return true;
}

function appendMarker(file, text) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `[appkeeper ${new Date().toISOString().replace('T', ' ').slice(0, 19)}] ${text}\n`);
  } catch { /* ignore */ }
}

function dirSize(dir) {
  let total = 0;
  try { for (const f of fs.readdirSync(dir)) { try { total += fs.statSync(path.join(dir, f)).size; } catch { /* race */ } } } catch { /* none */ }
  return total;
}

module.exports = { readLog, rotate, appendMarker, dirSize, clean };
