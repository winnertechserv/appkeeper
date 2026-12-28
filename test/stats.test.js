'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { SystemStats, parseVmStat, parseSwap, parseNetstat, parseTherm, parseBattery, parseDisk, topApps, cpuDelta, findIssues } = require('../src/stats');
const { parsePs } = require('../src/procs');
const { tmpPaths } = require('./helpers');

test('memory is split the way Activity Monitor does it', () => {
  const m = parseVmStat(`Mach Virtual Memory Statistics: (page size of 1000 bytes)
Pages free:                                    10.
Pages wired down:                             200.
Pages purgeable:                               20.
File-backed pages:                            100.
Anonymous pages:                              320.
Pages stored in compressor:                   700.
Pages occupied by compressor:                 150.
`, 1000000);
  assert.deepEqual(m, { total: 1000000, used: 650000, app: 300000, wired: 200000, compressed: 150000, cached: 120000, free: 230000 });
  assert.equal(parseVmStat('', 1), null);
  assert.deepEqual(parseSwap('total = 8192.00M  used = 1.50G  free = 685.62M  (encrypted)'), { swapUsed: 1610612736, swapTotal: 8589934592 });
});

test('CPU use comes from the change between two readings', () => {
  const c = (user, idle) => ({ times: { user, nice: 0, sys: 0, idle, irq: 0 } });
  assert.deepEqual(cpuDelta([c(0, 0), c(0, 0)], [c(50, 50), c(0, 100)]), { pct: 25, cores: [50, 0] });
  assert.equal(cpuDelta([c(5, 5)], [c(5, 5)]).pct, 0);
});

test('network, heat and disk output', () => {
  assert.deepEqual(parseNetstat(`Name Mtu Network Address Ipkts Ierrs Ibytes Opkts Oerrs Obytes Coll
lo0 16384 <Link#1> 9 0 999 9 0 999 0
en0 1500 <Link#11> aa:bb:cc:dd:ee:ff 5 0 1000 4 0 300 0
en0 1500 192.168.1 192.168.1.2 5 - 1000 4 - 300 -
en5 1500 <Link#12> 1 0 10 1 0 20 0
`), { down: 1010, up: 320 });
  assert.equal(parseTherm('Note: No thermal warning level has been recorded\nNote: No CPU power status has been recorded\n').hot, false);
  assert.deepEqual(parseTherm('CPU_Scheduler_Limit = 100\nCPU_Speed_Limit = 70\n'), { hot: true, speedLimit: 70 });
  assert.deepEqual(parseDisk('Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/disk3s5 1000 300 600 34% /\n'), { total: 1024000, free: 614400, used: 409600 });
});

test('battery health, and Macs without a battery', () => {
  const json = JSON.stringify({ SPPowerDataType: [
    { _name: 'spbattery_information', sppower_battery_health_info: { sppower_battery_cycle_count: 210, sppower_battery_health: 'Good', sppower_battery_health_maximum_capacity: '91%' } },
    { _name: 'sppower_ac_charger_information', sppower_ac_charger_watts: '70' }] });
  const at = (s) => parseBattery(json, s);
  const b = at("Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1)\t55%; discharging; 3:10 remaining present: true\n");
  assert.deepEqual(b, { percent: 55, ac: false, state: 'On battery', minutesLeft: 190, condition: 'Good', maxCapacity: 91, cycles: 210, chargerWatts: 70 });
  assert.equal(at("Now drawing from 'AC Power'\n x\t80%; AC attached; not charging present: true").state, 'Not charging');
  assert.equal(at("Now drawing from 'AC Power'\n x\t60%; charging; 1:02 remaining present: true").state, 'Charging');
  assert.equal(at("Now drawing from 'AC Power'\n x\t100%; charged; 0:00 remaining present: true").state, 'Charged');
  assert.equal(parseBattery('{"SPPowerDataType":[]}', ''), null);
  assert.equal(parseBattery('', ''), null);
});

test('helpers count toward their app', () => {
  const t = topApps(parsePs(`1 0 10 100 01:00 /Applications/Big App.app/Contents/MacOS/Big App
2 1 30 100 01:00 /Applications/Big App.app/Contents/Frameworks/Big Helper.app/Contents/MacOS/Big Helper
3 1 5 900 01:00 /usr/bin/node
`), 4);
  assert.deepEqual(t.mem[0], { name: 'node', cpu: 1.3, mem: 921600, count: 1 });
  assert.deepEqual(t.cpu[0], { name: 'Big App', cpu: 10, mem: 204800, count: 2 });
});

test('issues appear only when something is wrong', () => {
  const now = { mem: { pressure: 1 } };
  const slow = { battery: { condition: 'Good', maxCapacity: 100, ac: true, percent: 80 }, disk: { total: 1e12, free: 8e11 }, heat: { hot: false }, smart: 'Verified' };
  assert.deepEqual(findIssues({ now, slow, recentCpu: 20 }), []);
  const bad = findIssues({ now: { mem: { pressure: 4 } }, recentCpu: 95, slow: { battery: { condition: 'Service Recommended', ac: false, percent: 9 }, disk: { total: 1e12, free: 5e9 }, heat: { hot: true, speedLimit: 60 }, smart: 'Failing' } });
  assert.equal(bad.length, 7);
});

test('history averages each minute, drops old points and survives a restart', () => {
  const file = path.join(tmpPaths().root, 'mac-history.json');
  const s = new SystemStats({ file });
  const t = Math.floor(Date.now() / 60000) * 60000;
  s.remember(t - 25 * 3600000, 1, 1);
  s.remember(t - 60000, 10, 50);
  s.remember(t - 50000, 20, 60);
  s.remember(t, 30, 70);
  assert.deepEqual(s.points(), [[t - 60000, 15, 55], [t, 30, 70]]);
  s.save();
  assert.deepEqual(new SystemStats({ file }).points(), s.points());
  fs.writeFileSync(file, 'not json');
  assert.deepEqual(new SystemStats({ file }).points(), []);
});
