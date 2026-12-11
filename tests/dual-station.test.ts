import assert from 'node:assert/strict';
import test from 'node:test';
import { readStationManifest } from '../station/dual-manifest.js';
import { verifyStationProof } from '../station/proof.js';
import { buildCombinedTape, verifyCombinedTape, CombinedBandError } from '../station/combined.js';
import { verifyTape, TapeVerificationError } from '../station/verify.js';
import { encodeWireFrame, scanFrames } from '../wire/framing.js';
import { makeScaleProof, makeSugarProof } from './dual-fixtures.js';

function read(value: unknown) {
  return readStationManifest(Buffer.from(JSON.stringify(value)));
}

const scaleManifest = {
  station: 'LINE-02',
  lot: 'PACK-09',
  workstation: 'SCALE-1',
  side: 'scale',
  plan: 'fresh',
  rows: [
    { fruit: 'F0001', massMg: 90_000 },
    { fruit: 'F0002', massMg: 65_000 },
  ],
};

const sugarManifest = {
  station: 'LINE-02',
  lot: 'PACK-09',
  workstation: 'SUGAR-1',
  side: 'sugar',
  plan: 'fresh',
  rows: [
    { fruit: 'F0002', sugarMilli: 10_000, color: 2 },
    { fruit: 'F0001', sugarMilli: 12_000, color: 3 },
  ],
};

test('工位清单制带并可离线核验封签覆盖的果号与行序', () => {
  const scale = read(scaleManifest);
  const sugar = read(sugarManifest);
  const scaleTape = Buffer.concat([scale.open, ...scale.rows, scale.seal]
    .map(record => encodeWireFrame(record, 3)));
  const sugarTape = Buffer.concat([sugar.open, ...sugar.rows, sugar.seal]
    .map(record => encodeWireFrame(record, 3)));
  const scaleReport = verifyStationProof(scaleTape);
  assert.equal(scaleReport.kind, 'station-proof');
  assert.equal(scaleReport.side, 'scale');
  assert.equal(scaleReport.workstation, 'SCALE-1');
  assert.equal(scaleReport.count, 2);
  assert.deepEqual(scaleReport.coverage.fruits, ['F0001', 'F0002']);
  const sugarReport = verifyStationProof(sugarTape);
  assert.deepEqual(sugarReport.coverage.fruits, ['F0002', 'F0001']);
  assert.equal(sugarReport.sealDigest, sugar.seal.digest);

  const combined = buildCombinedTape(scaleTape, sugarTape);
  const report = verifyCombinedTape(combined.tape);
  assert.equal(report.status, 'verified');
  assert.deepEqual(report.grades, {
    'fresh-premium': 1, 'fresh-standard': 1, processing: 0, reject: 0,
  });
  assert.deepEqual(report.merged.map(r => r.fruit), ['F0001', 'F0002']);
  assert.equal(report.proofs[0]?.sourceTapeDigest, scaleReport.tapeDigest);
  assert.equal(report.proofs[1]?.sourceTapeDigest, sugarReport.tapeDigest);
});

test('组合带被篡改组合封签时给出字节坐标，旧版核验入口给出明确不可用码', () => {
  const pair = {
    scale: makeScaleProof({ lot: 'TAMPER', rows: [{ fruit: 'F1', massMg: 90_000 }] }),
    sugar: makeSugarProof({ lot: 'TAMPER', rows: [{ fruit: 'F1', sugarMilli: 12_000, color: 3 }] }),
  };
  const built = buildCombinedTape(pair.scale.tape, pair.sugar.tape);
  assert.doesNotThrow(() => verifyCombinedTape(built.tape));

  // 用错误摘要重编码组合封签帧并替换末尾帧，应在封签坐标处判定组合摘要不符。
  const outcomes = scanFrames(built.tape, 8192, { dual: true });
  const lastFrame = outcomes.at(-1)!;
  assert.equal(lastFrame.status, 'valid');
  const head = built.tape.subarray(0, lastFrame.start);
  const wrongSealFrame = encodeWireFrame({ ...built.seal, digest: '0'.repeat(64) }, 4);
  const tampered = Buffer.concat([head, wrongSealFrame]);
  assert.throws(() => verifyCombinedTape(tampered), (error: unknown) =>
    error instanceof TapeVerificationError && error.code === 'combined-seal-check' &&
    error.position === lastFrame.start);

  assert.throws(() => verifyTape(built.tape), { code: 'legacy-receiver-unsupported', position: 0 });
  assert.throws(() => verifyTape(pair.scale.tape), { code: 'legacy-receiver-unsupported', position: 0 });
});

test('两方果号集合或批次不一致时拒绝合成组合带', () => {
  const a = makeScaleProof({ lot: 'M', rows: [
    { fruit: 'F1', massMg: 90_000 }, { fruit: 'F2', massMg: 65_000 }] });
  const b = makeSugarProof({ lot: 'M', rows: [
    { fruit: 'F1', sugarMilli: 12_000, color: 3 },
    { fruit: 'F3', sugarMilli: 10_000, color: 2 }] });
  assert.throws(() => buildCombinedTape(a.tape, b.tape),
    (error: unknown) => error instanceof CombinedBandError && error.code === 'fruit-set-mismatch');

  const countMismatch = makeSugarProof({ lot: 'M', rows: [{ fruit: 'F1', sugarMilli: 12_000, color: 3 }] });
  assert.throws(() => buildCombinedTape(a.tape, countMismatch.tape),
    (error: unknown) => error instanceof CombinedBandError && error.code === 'plan-mismatch');

  const otherBatchScale = makeScaleProof({ station: 'LINE-09', lot: 'M',
    rows: [{ fruit: 'F1', massMg: 90_000 }] });
  const sugar = makeSugarProof({ lot: 'M', rows: [{ fruit: 'F1', sugarMilli: 12_000, color: 3 }] });
  assert.throws(() => buildCombinedTape(otherBatchScale.tape, sugar.tape),
    (error: unknown) => error instanceof CombinedBandError && error.code === 'batch-mismatch');

  const mScale = makeScaleProof({ lot: 'M', rows: [{ fruit: 'F1', massMg: 90_000 }] });
  const mSugar = makeSugarProof({ lot: 'M', rows: [{ fruit: 'F1', sugarMilli: 12_000, color: 3 }] });
  const matched = buildCombinedTape(mScale.tape, mSugar.tape);
  const reversedBytes = Buffer.concat([
    encodeWireFrame(matched.open, 4),
    mSugar.tape,
    mScale.tape,
    encodeWireFrame(matched.seal, 4),
  ]);
  // 直接把糖度台证明放在前面会被组合带核验的结构校验拒绝。
  assert.throws(() => verifyCombinedTape(reversedBytes), { code: 'side-order' });
});

test('工位清单的结构、字段与范围错误保留可定位字段', () => {
  for (const [value, field] of [
    [{ ...scaleManifest, side: 'weigh' }, 'side'],
    [{ ...scaleManifest, workstation: 'bad name' }, 'workstation'],
    [{ ...scaleManifest, plan: 'pending' }, 'plan'],
    [{ ...scaleManifest, rows: [] }, 'rows'],
    [{ ...scaleManifest, rows: [{ fruit: 'F1', massMg: 0 }] }, 'rows[0].massMg'],
    [{ ...scaleManifest, rows: [{ fruit: 'F1', massMg: 90_000 },
      { fruit: 'F1', massMg: 65_000 }] }, 'rows[1].fruit'],
    [{ ...sugarManifest, rows: [{ fruit: 'F1', sugarMilli: 12_000, color: 9 }] },
      'rows[0].color'],
    [{ ...sugarManifest, rows: [{ fruit: 'F1', sugarMilli: 40_001, color: 3 }] },
      'rows[0].sugarMilli'],
    [{ ...scaleManifest, extra: 1 }, 'manifest'],
  ] as const) {
    assert.throws(() => read(value), { field });
  }
  assert.throws(() => readStationManifest(Buffer.from([255])), { field: 'manifest' });
});

test('封签不匹配的工位证明在离线核验中报 seal-check 坐标', () => {
  const good = makeScaleProof({ lot: 'SEAL-BAD', rows: [{ fruit: 'F1', massMg: 90_000 }] });
  const records = [good.open, ...good.rows, { ...good.seal, digest: 'f'.repeat(64) }];
  const badTape = Buffer.concat(records.map(record => encodeWireFrame(record, 3)));
  assert.throws(() => verifyStationProof(badTape), (error: unknown) =>
    error instanceof TapeVerificationError && error.code === 'seal-check');
});
