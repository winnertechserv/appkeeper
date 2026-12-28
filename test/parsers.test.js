'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { parseEtime, parsePs, treeStats } = require('../src/procs');
const { parseBatt, parsePmsetCustom, parseDf } = require('../src/mac');
const { readLog, rotate } = require('../src/logs');
const { tmpPaths } = require('./helpers');

test('ps parsing and process-tree totals', () => {
  assert.equal(parseEtime('05:03'), 303);
  assert.equal(parseEtime('02:05:03'), 7503);
  assert.equal(parseEtime('3-02:05:03'), 266703);
  const procs = parsePs(`  100     1  1.5  10240   01:00 /usr/bin/npm
  101   100  2.5  20480   00:59 node
  102   101  0.5   1024   00:58 esbuild --service
  200     1  9.9  99999   00:10 other
`);
  const t = treeStats(procs, 100);
  assert.equal(t.cpu, 4.5);
  assert.equal(t.memMb, 31);
  assert.equal(t.uptime, 60);
  assert.deepEqual(t.pids.sort(), [100, 101, 102]);
  assert.equal(procs.get(102).comm, 'esbuild --service');
  assert.equal(treeStats(procs, 999), null);
});

test('macOS pmset and df output', () => {
  assert.deepEqual(parseBatt("Now drawing from 'AC Power'\n -InternalBattery-0 (id=123)\t80%; charged; 0:00 remaining present: true\n"), { ac: true, source: 'AC Power', percent: 80 });
  assert.equal(parseBatt("Now drawing from 'Battery Power'\n -InternalBattery-0\t55%; discharging;").ac, false);
  const pm = parsePmsetCustom('Battery Power:\n lidwake              1\n sleep                1\n displaysleep         2\nAC Power:\n lidwake              1\n sleep                0\n displaysleep         10\n disksleep            10\n');
  assert.equal(pm['AC Power'].sleep, 0);
  assert.equal(pm['AC Power'].displaysleep, 10);
  assert.equal(pm['Battery Power'].sleep, 1);
  assert.equal(parseDf('Filesystem 1024-blocks Used Available Capacity iused ifree %iused Mounted on\n/dev/disk3s5 971350180 700000000 222298220 76% 1 2 0% /System/Volumes/Data\n'), 228);
});

test('log tail, follow and copy-truncate rotation', () => {
  const p = tmpPaths();
  const file = path.join(p.root, 'a.log');
  fs.writeFileSync(file, Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\n') + '\n\x1b[32mgreen\x1b[0m\n');
  const first = readLog(file, { lines: 3 });
  assert.equal(first.text, 'line 18\nline 19\ngreen\n');
  fs.appendFileSync(file, 'new line\n');
  const next = readLog(file, { offset: first.offset });
  assert.equal(next.text, 'new line\n');
  assert.equal(next.reset, false);
  assert.equal(rotate(file, { maxBytes: 10, keep: 2 }), true);
  assert.equal(fs.statSync(file).size, 0);
  assert.ok(fs.existsSync(`${file}.1`));
  const after = readLog(file, { offset: next.offset });
  assert.equal(after.reset, true, 'a rotated file restarts the view');
  assert.equal(readLog(path.join(p.root, 'missing.log')).text, '');
});
