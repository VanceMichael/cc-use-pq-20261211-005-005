import assert from 'node:assert/strict';
import test from 'node:test';
import {
  decodeSegment,
  encodeWireFrame,
  scanFrames,
  TapeDecoder,
  MAX_SEGMENT,
} from '../wire/framing.js';
import {
  isFruitId,
  type CombinedOpenRecord,
  type CombinedSealRecord,
  type ScaleSampleRecord,
  type SugarSampleRecord,
  type StationOpenRecord,
  type StationSealRecord,
} from '../wire/record.js';
import { makeSugarProof } from './dual-fixtures.js';

const scaleOpen: StationOpenRecord = {
  station: 'LINE-02', lot: 'DUAL-01', kind: 'station-open', seq: 0,
  side: 'scale', workstation: 'SCALE-1', plan: 'fresh', expected: 2,
};
const scaleRow: ScaleSampleRecord = {
  station: 'LINE-02', lot: 'DUAL-01', kind: 'station-sample', side: 'scale',
  seq: 1, fruit: 'F0001', massMg: 90_000,
};
const sugarRow: SugarSampleRecord = {
  station: 'LINE-02', lot: 'DUAL-01', kind: 'station-sample', side: 'sugar',
  seq: 7, fruit: 'F-7.2026_01', sugarMilli: 12_000, color: 3,
};

test('版本 3 工位帧（秤台/糖度台）逐字段往返并保持行号与果号', () => {
  for (const [record, version] of [
    [scaleOpen, 3] as const,
    [scaleRow, 3] as const,
    [sugarRow, 3] as const,
  ]) {
    const frame = encodeWireFrame(record, version);
    const decoded = decodeSegment(frame.subarray(0, -1), { dual: true });
    assert.equal(decoded.version, 3);
    assert.deepEqual(decoded.record, record);
  }
  const seal: StationSealRecord = {
    station: 'LINE-02', lot: 'DUAL-01', kind: 'station-seal', seq: 3,
    side: 'sugar', workstation: 'SUGAR-1', count: 2,
    digest: 'ab'.repeat(32),
  };
  const frame = encodeWireFrame(seal, 3);
  assert.deepEqual(decodeSegment(frame.subarray(0, -1), { dual: true }).record, seal);
});

test('默认解码器保持旧契约：版本 3 帧报 version，双工位需显式开启', () => {
  const frame = encodeWireFrame(scaleOpen, 3);
  assert.throws(() => decodeSegment(frame.subarray(0, -1)), { code: 'version' });
  const outcomes = scanFrames(frame);
  assert.equal(outcomes[0]?.status, 'invalid');
  assert.equal((outcomes[0] as { code?: string }).code, 'version');
  const dualOutcomes = scanFrames(frame, 8192, { dual: true });
  assert.equal(dualOutcomes[0]?.status, 'valid');
});

test('版本 4 组合带头/封签帧往返', () => {
  const open: CombinedOpenRecord = {
    station: 'LINE-02', lot: 'DUAL-01', kind: 'combined-open', seq: 0,
    plan: 'processing', expected: 2,
    scaleDigest: '11'.repeat(32), sugarDigest: '22'.repeat(32),
  };
  const seal: CombinedSealRecord = {
    station: 'LINE-02', lot: 'DUAL-01', kind: 'combined-seal', seq: 1,
    count: 2, digest: '33'.repeat(32),
  };
  for (const record of [open, seal]) {
    const frame = encodeWireFrame(record, 4);
    const decoded = decodeSegment(frame.subarray(0, -1), { dual: true });
    assert.equal(decoded.version, 4);
    assert.deepEqual(decoded.record, record);
  }
  assert.throws(() => encodeWireFrame(scaleOpen, 4), { code: 'version-kind' });
  assert.throws(() => encodeWireFrame(open, 3), { code: 'version-kind' });
});

test('果号语法接受数字前导零与常见分隔符，拒绝空白和超长', () => {
  for (const fruit of ['1', '2048', '0001', 'F0001', 'FRUIT-01', 'G.2026_1']) {
    assert.equal(isFruitId(fruit), true, fruit);
  }
  for (const fruit of ['', ' F1', 'F 1', 'F\n1', 'a/b', 'F'.repeat(25), '-F1', '.F1']) {
    assert.equal(isFruitId(fruit), false, fruit);
  }
});

test('完整工位证明在任意切块下等价扫描，且最大工位名封签不超帧上限', () => {
  const pair = makeSugarProof({
    workstation: 'W'.repeat(24),
    rows: [{ fruit: 'F1', sugarMilli: 40_000, color: 4 }],
  });
  const outcomes = scanFrames(pair.tape, 1, { dual: true });
  assert.equal(outcomes.length, 3);
  assert.ok(pair.tape.length <= MAX_SEGMENT * 2 + 16);
  for (const size of [1, 2, 3, 7, pair.tape.length]) {
    const scanner = new TapeDecoder({ dual: true });
    const events = [];
    for (let start = 0; start < pair.tape.length; start += size) {
      events.push(...scanner.write(pair.tape.subarray(start, start + size)));
    }
    const tail = scanner.finish();
    if (tail) events.push(tail);
    assert.equal(events.length, 3);
    assert.equal(events.every(e => e.status === 'valid'), true);
  }
});

test('坏帧隔离规则对版本 3 字节流同样成立且坐标保留', () => {
  const openFrame = encodeWireFrame(scaleOpen, 3);
  const damaged = Buffer.from(openFrame);
  damaged[2] = 9; // 改成未知记录种类，CRC 必然先失败
  const illegalEscape = Buffer.from([255, 7, 0]);
  const goodFrame = encodeWireFrame(scaleRow, 3);
  const input = Buffer.concat([damaged, illegalEscape, goodFrame]);
  const events = scanFrames(input, 5, { dual: true });
  assert.equal(events.length, 3);
  assert.equal(events[0]?.status, 'invalid');
  assert.equal((events[0] as { code: string }).code, 'checksum');
  assert.deepEqual(events[0]?.start === 0 && events[0]?.end === damaged.length, true);
  assert.equal(events[1]?.status, 'invalid');
  assert.equal((events[1] as { code: string }).code, 'escape');
  assert.equal(events[1]?.start, damaged.length);
  assert.equal(events[1]?.end, damaged.length + illegalEscape.length);
  assert.equal(events[2]?.status, 'valid');
  assert.equal(events[2]?.start, damaged.length + illegalEscape.length);
});
