import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { Intake, IntakeError } from '../receiving/intake.js';
import { verifyCombinedTape } from '../station/combined.js';
import { makeLot, tape } from './fixtures.js';
import { makeLargePair, makeScaleProof, makeSugarProof } from './dual-fixtures.js';

async function setup(t: TestContext): Promise<{ dir: string; intake: Intake }> {
  const dir = await mkdtemp(join(tmpdir(), 'orchard-dual-grade-'));
  const intake = await Intake.open(dir);
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, intake };
}

const smallScale = () => makeScaleProof({
  lot: 'DUAL-01',
  rows: [
    { fruit: 'F1', massMg: 90_000 },
    { fruit: 'F2', massMg: 65_000 },
    { fruit: 'F3', massMg: 44_000 },
  ],
});
const shuffledSugar = () => makeSugarProof({
  lot: 'DUAL-01',
  rows: [
    { fruit: 'F3', sugarMilli: 8_000, color: 3 },
    { fruit: 'F1', sugarMilli: 12_000, color: 3 },
    { fruit: 'F2', sugarMilli: 10_000, color: 2 },
  ],
});

test('两工位不同行序按确认果号合成，封签归属与分级可离线复核', async t => {
  const { intake } = await setup(t);
  const id = { station: 'LINE-02', lot: 'DUAL-01' };
  const scale = smallScale();
  const sugar = shuffledSugar();
  const a = await intake.submit(scale.tape);
  const b = await intake.submit(sugar.tape);
  assert.equal(a.receipt.counts.recorded, 5); // 开批 + 3 行 + 封签
  assert.equal(b.receipt.counts.recorded, 5);

  const dual = await intake.dual(id);
  assert.equal(dual.status, 'ready');
  assert.equal(dual.reason, null);
  assert.equal(dual.joined, 3);
  assert.deepEqual(dual.canonicalFruits, ['F1', 'F2', 'F3']);
  assert.deepEqual(dual.missing, { scale: [], sugar: [] });
  assert.deepEqual(dual.grades, {
    'fresh-premium': 1, 'fresh-standard': 1, processing: 0, reject: 1,
  });
  assert.equal(dual.sides.scale.proofs[0]?.sealValid, true);
  assert.equal(dual.sides.sugar.proofs[0]?.ordered, true);
  assert.deepEqual(dual.sides.sugar.proofs[0]?.fruits, ['F3', 'F1', 'F2']);

  const page = await intake.fruits(id, 0, 2);
  assert.equal(page.total, 3);
  assert.equal(page.nextOffset, 2);
  assert.deepEqual(page.items.map(item => item.fruit), ['F1', 'F2']);
  assert.equal(page.items[0]?.state, 'complete');
  assert.equal(page.items[0]?.scale?.massMg, 90_000);
  assert.equal(page.items[0]?.sugar?.color, 3);
  assert.equal(page.items[0]?.sugar?.evidence[0]?.receipt, b.receipt.id);

  const exported = await intake.combined(id);
  const report = verifyCombinedTape(exported.tape);
  assert.equal(report.status, 'verified');
  assert.equal(report.combinedDigest, exported.digest);
  assert.equal(report.mergedFruitCount, 3);
  assert.deepEqual(report.merged.map(row => [row.fruit, row.massMg, row.sugarMilli, row.color]), [
    ['F1', 90_000, 12_000, 3],
    ['F2', 65_000, 10_000, 2],
    ['F3', 44_000, 8_000, 3],
  ]);
  assert.deepEqual(report.proofs.map(p => [p.side, p.workstation, p.fruits]), [
    ['scale', 'SCALE-1', ['F1', 'F2', 'F3']],
    ['sugar', 'SUGAR-1', ['F3', 'F1', 'F2']],
  ]);
  assert.equal(report.proofs[0]?.sealDigest, scale.seal.digest);
  assert.equal(report.proofs[1]?.sealDigest, sugar.seal.digest);

  const summaries = await intake.proofs(id);
  assert.equal(summaries.length, 2);
  const detail = await intake.proof(id, dual.adopted.scale!);
  assert.equal(detail.rows.length, 3);
  assert.equal(detail.coordinates.length, 5);
  const recheck = await intake.verifyProof(id, dual.adopted.sugar!) as { sealValid: boolean };
  assert.equal(recheck.sealValid, true);
});

test('只到一个工位时明确欠哪一方证据，组合带与旧版取带均给出不可用原因', async t => {
  const { intake } = await setup(t);
  const id = { station: 'LINE-02', lot: 'SCALE-ONLY' };
  await intake.submit(makeScaleProof({ lot: 'SCALE-ONLY', rows: [{ fruit: 'F1', massMg: 90_000 }] }).tape);
  const dual = await intake.dual(id);
  assert.equal(dual.status, 'incomplete');
  assert.equal(dual.reason, 'missing-side');
  assert.deepEqual(dual.missing.sugar, ['F1']);
  assert.equal(dual.adopted.sugar, null);
  await assert.rejects(intake.combined(id), (error: unknown) =>
    error instanceof IntakeError && error.code === 'dual-not-ready' && error.status === 409);
  await assert.rejects(intake.outbound(id, 1), (error: unknown) =>
    error instanceof IntakeError && error.code === 'dual-not-ready');
  await assert.rejects(intake.dual({ station: 'LINE-02', lot: 'GHOST' }),
    { code: 'lot-not-found' });
});

test('工位补交不同值证明转复核；旧封签仍按原覆盖范围独立核验', async t => {
  const { intake } = await setup(t);
  const id = { station: 'LINE-02', lot: 'RECHECK' };
  const oldScale = makeScaleProof({ lot: 'RECHECK', rows: [{ fruit: 'F1', massMg: 90_000 }] });
  const sugar = makeSugarProof({ lot: 'RECHECK', rows: [{ fruit: 'F1', sugarMilli: 12_000, color: 3 }] });
  await intake.submit(oldScale.tape);
  await intake.submit(sugar.tape);
  assert.equal((await intake.dual(id)).status, 'ready');

  const revised = makeScaleProof({
    lot: 'RECHECK', workstation: 'SCALE-1',
    rows: [{ fruit: 'F1', massMg: 91_500 }],
  });
  const supplement = await intake.submit(revised.tape);
  assert.equal(supplement.receipt.counts.conflict, 1);

  const dual = await intake.dual(id);
  assert.equal(dual.status, 'review');
  assert.equal(dual.reason, 'value-conflict');
  assert.equal(dual.conflicts.length, 1);
  assert.equal(dual.conflicts[0]?.fruit, 'F1');
  assert.equal(dual.conflicts[0]?.variants, 2);
  assert.equal(dual.conflicts[0]?.evidence.length, 2);
  const fruitPage = await intake.fruits(id, 0, 20);
  assert.equal(fruitPage.items[0]?.state, 'conflict');

  // 旧证明的封签与原始字节覆盖范围仍可核验，不被新证明覆盖。
  const oldSummary = (await intake.proofs(id)).find(p => p.sealDigest === oldScale.seal.digest)!;
  assert.equal(oldSummary.sealValid, true);
  assert.equal(oldSummary.segmentEnd - oldSummary.segmentStart, oldScale.tape.length);
  const recheck = await intake.verifyProof(id, oldSummary.proofId) as {
    sealValid: boolean; code: string | null;
  };
  assert.equal(recheck.sealValid, true);
  assert.equal(recheck.code, null);

  await assert.rejects(intake.combined(id), (error: unknown) =>
    error instanceof IntakeError && error.code === 'dual-not-ready');
  // 同值糖度证明以另一个收件（多一个空分隔符，字节摘要不同）补交：
  // 样本帧判重且不产生冲突，证明仍各自登记。
  const sameSugar = makeSugarProof({
    lot: 'RECHECK', rows: [{ fruit: 'F1', sugarMilli: 12_000, color: 3 }],
  });
  const duplicateSugar = await intake.submit(Buffer.concat([sameSugar.tape, Buffer.from([0])]));
  assert.equal(duplicateSugar.replay, false);
  assert.equal(duplicateSugar.receipt.counts.duplicate, 1);
  assert.equal(duplicateSugar.receipt.counts.conflict, 0);
  assert.equal((await intake.proofs(id)).filter(p => p.side === 'sugar').length, 2);
});

test('旧带齐备但双工位只到秤台时，优先报告糖度台欠证据而非旧带比对', async t => {
  const { intake } = await setup(t);
  const legacy = makeLot('MIX-PARTIAL', 'LINE-02');
  const id = { station: 'LINE-02', lot: 'MIX-PARTIAL' };
  await intake.submit(tape(legacy.records, 2));
  await intake.submit(makeScaleProof({ lot: 'MIX-PARTIAL', rows: [
    { fruit: 'F1', massMg: 90_000 },
    { fruit: 'F2', massMg: 65_000 },
    { fruit: 'F3', massMg: 44_000 }] }).tape);
  const dual = await intake.dual(id);
  assert.equal(dual.status, 'incomplete');
  assert.equal(dual.reason, 'missing-side');
  assert.deepEqual(dual.legacyMismatches, []);
  assert.equal(dual.legacy?.status, 'verified');
  // 旧设备完整带仍可按旧方式取带。
  const legacyExport = await intake.outbound(id, 2);
  assert.equal(legacyExport.sealDigest, legacy.seal.digest);
});

test('旧设备完整读数与双工位不一致时标记复核，旧带自身仍可放行', async t => {
  const { intake } = await setup(t);
  const legacy = makeLot('MIX-1', 'LINE-02');
  const id = { station: 'LINE-02', lot: 'MIX-1' };
  await intake.submit(tape(legacy.records, 2));
  await intake.submit(makeScaleProof({
    lot: 'MIX-1',
    rows: [
      { fruit: 'F1', massMg: 90_000 },
      { fruit: 'F2', massMg: 65_000 },
      { fruit: 'F3', massMg: 44_000 },
    ],
  }).tape);
  await intake.submit(makeSugarProof({
    lot: 'MIX-1',
    rows: [
      { fruit: 'F1', sugarMilli: 12_000, color: 3 },
      { fruit: 'F2', sugarMilli: 10_500, color: 2 },
      { fruit: 'F3', sugarMilli: 8_000, color: 3 },
    ],
  }).tape);
  const dual = await intake.dual(id);
  assert.equal(dual.status, 'review');
  assert.equal(dual.reason, 'legacy-mismatch');
  assert.equal(dual.legacyMismatches.length, 1);
  assert.equal(dual.legacyMismatches[0]?.kind, 'value');
  if (dual.legacyMismatches[0]?.kind === 'value') {
    assert.equal(dual.legacyMismatches[0].fruit, 'F2');
    assert.equal(dual.legacyMismatches[0].dual.sugarMilli, 10_500);
    assert.equal(dual.legacyMismatches[0].precisionOnly, false);
  }
  const legacyExport = await intake.outbound(id, 2);
  assert.equal(legacyExport.sealDigest, legacy.seal.digest);
  await assert.rejects(intake.combined(id), { code: 'dual-not-ready' });
});

test('旧版量化精度差异单独标注 precisionOnly，仍交包装员复核', async t => {
  const { intake } = await setup(t);
  const legacy = makeLot('MIX-P', 'LINE-02');
  const id = { station: 'LINE-02', lot: 'MIX-P' };
  await intake.submit(tape(legacy.records, 1));
  await intake.submit(makeScaleProof({
    lot: 'MIX-P',
    rows: [
      { fruit: 'F1', massMg: 90_007 },
      { fruit: 'F2', massMg: 65_000 },
      { fruit: 'F3', massMg: 44_000 },
    ],
  }).tape);
  await intake.submit(makeSugarProof({
    lot: 'MIX-P',
    rows: [
      { fruit: 'F1', sugarMilli: 12_000, color: 3 },
      { fruit: 'F2', sugarMilli: 10_000, color: 2 },
      { fruit: 'F3', sugarMilli: 8_000, color: 3 },
    ],
  }).tape);
  const dual = await intake.dual(id);
  assert.equal(dual.reason, 'legacy-mismatch');
  const mismatch = dual.legacyMismatches[0];
  assert.equal(mismatch?.kind, 'value');
  if (mismatch?.kind === 'value') {
    assert.equal(mismatch.fruit, 'F1');
    assert.equal(mismatch.precisionOnly, true);
  }
});

test('坏帧坐标可追查，未涉坏段的批次与证明仍独立核验办理', async t => {
  const { intake } = await setup(t);
  const damaged = Buffer.from([255, 33, 0]);
  const badSugar = makeSugarProof({ lot: 'BAD-A', rows: [{ fruit: 'F1', sugarMilli: 12_000, color: 3 }] });
  const receipt = await intake.submit(Buffer.concat([badSugar.tape, damaged]));
  assert.equal(receipt.receipt.counts.invalid, 1);
  const invalidFrame = receipt.receipt.frames.at(-1);
  assert.equal(invalidFrame?.status, 'invalid');
  if (invalidFrame?.status === 'invalid') {
    assert.equal(invalidFrame.code, 'escape');
    assert.equal(invalidFrame.start, badSugar.tape.length);
    assert.deepEqual(
      await intake.evidence(receipt.receipt.id, invalidFrame.start, invalidFrame.end),
      damaged,
    );
  }
  // 坏帧在封签之后，糖度台证明本身仍完整封签。
  const badDual = await intake.dual({ station: 'LINE-02', lot: 'BAD-A' });
  assert.equal(badDual.sides.sugar.proofs[0]?.sealValid, true);
  await intake.submit(makeScaleProof({ lot: 'BAD-A', rows: [{ fruit: 'F1', massMg: 90_000 }] }).tape);
  const readyA = await intake.dual({ station: 'LINE-02', lot: 'BAD-A' });
  assert.equal(readyA.status, 'ready');
  assert.equal(verifyCombinedTape((await intake.combined({ station: 'LINE-02', lot: 'BAD-A' })).tape)
    .status, 'verified');

  // 另一个完全不涉及坏段的批次照常出组合带。
  const clean = {
    scale: makeScaleProof({ lot: 'CLEAN-B', rows: [{ fruit: 'B1', massMg: 90_000 }] }),
    sugar: makeSugarProof({ lot: 'CLEAN-B', rows: [{ fruit: 'B1', sugarMilli: 12_000, color: 3 }] }),
  };
  await intake.submit(clean.scale.tape);
  await intake.submit(clean.sugar.tape);
  const readyB = await intake.dual({ station: 'LINE-02', lot: 'CLEAN-B' });
  assert.equal(readyB.status, 'ready');
});

test('工作库重启后双工位评审、证明与组合带可复算，同字节重放幂等', async t => {
  const { dir, intake } = await setup(t);
  const id = { station: 'LINE-02', lot: 'PERSIST-1' };
  const pair = {
    scale: makeScaleProof({ lot: 'PERSIST-1', rows: [
      { fruit: 'F1', massMg: 90_000 }, { fruit: 'F2', massMg: 65_000 }] }),
    sugar: makeSugarProof({ lot: 'PERSIST-1', rows: [
      { fruit: 'F2', sugarMilli: 10_000, color: 2 },
      { fruit: 'F1', sugarMilli: 12_000, color: 3 }] }),
  };
  await intake.submit(pair.scale.tape);
  await intake.submit(pair.sugar.tape);
  const before = await intake.dual(id);
  const band = (await intake.combined(id)).tape;

  const reopened = await Intake.open(dir);
  const after = await reopened.dual(id);
  assert.deepEqual(after, before);
  const reopenedBand = (await reopened.combined(id)).tape;
  assert.deepEqual(reopenedBand, band);
  const replay = await reopened.submit(pair.scale.tape);
  assert.equal(replay.replay, true);
  assert.equal(replay.receipt.ordinal, 1);
});

test('2048 果号不同次序：最后证明收下后，成带复核与离线核验在 2 秒预算内', async t => {
  const { intake } = await setup(t);
  const id = { station: 'LINE-02', lot: 'DUAL-2048' };
  const pair = makeLargePair(2048);
  await intake.submit(pair.scale.tape);
  await intake.submit(pair.sugar.tape);
  const dual = await intake.dual(id);
  assert.equal(dual.status, 'ready');
  assert.equal(dual.canonicalFruits.length, 2048);
  assert.equal(dual.missing.sugar.length, 0);

  const started = performance.now();
  const exported = await intake.combined(id);
  const report = verifyCombinedTape(exported.tape);
  const elapsedMs = performance.now() - started;
  assert.equal(report.mergedFruitCount, 2048);
  assert.equal(report.proofs[0]?.count, 2048);
  assert.equal(report.proofs[1]?.count, 2048);
  assert.equal(Object.values(report.grades).reduce((a, b) => a + b, 0), 2048);
  assert.notDeepEqual(report.proofs[0]?.fruits, report.proofs[1]?.fruits);
  assert.ok(elapsedMs <= 2000, `端到端复核耗时 ${elapsedMs.toFixed(1)}ms 超过 2 秒`);
  console.log(JSON.stringify({ 测试: '2048-进程内成带+双证明复核+验带', elapsedMs: Number(elapsedMs.toFixed(1)) }));
});
