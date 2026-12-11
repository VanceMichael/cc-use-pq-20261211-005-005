import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { Intake, type LotPage } from '../receiving/intake.js';
import { createTapeServer } from '../service/http.js';
import { verifyCombinedTape } from '../station/combined.js';
import { call, close, listen, upload } from './http-client.js';
import { makeScaleProof, makeSugarProof } from './dual-fixtures.js';

async function setup(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'orchard-dual-http-'));
  const server = createTapeServer(await Intake.open(dir), error => t.diagnostic(String(error)));
  const port = await listen(server);
  t.after(async () => {
    await close(server);
    await rm(dir, { recursive: true, force: true });
  });
  return { port, dir };
}

const id = { station: 'LINE-02', lot: 'DUAL-HTTP' };
const base = `/lots/${id.station}/${id.lot}`;

test('HTTP 双工位评审、证明、果号分页与组合带全链路', async t => {
  const { port } = await setup(t);
  const scale = makeScaleProof({
    lot: id.lot,
    rows: [
      { fruit: 'F1', massMg: 90_000 },
      { fruit: 'F2', massMg: 65_000 },
    ],
  });
  const sugar = makeSugarProof({
    lot: id.lot,
    rows: [
      { fruit: 'F2', sugarMilli: 10_000, color: 2 },
      { fruit: 'F1', sugarMilli: 12_000, color: 3 },
    ],
  });
  const upScale = await upload(port, scale.tape);
  assert.equal(upScale.status, 201);
  const scaleReceipt = upScale.json<{ receipt: { id: string; frames: unknown[] } }>().receipt;
  const upSugar = await upload(port, sugar.tape);
  assert.equal(upSugar.status, 201);

  // 收件帧结果携带 side 与 fruit，坏段追查可直接定位到工位。
  const receipt = await call(port, `/receipts/${scaleReceipt.id}`);
  const frames = receipt.json<{ frames: Array<Record<string, unknown>> }>().frames;
  const sampleFrame = frames.find(f => f.fruit === 'F1');
  assert.equal(sampleFrame?.side, 'scale');
  assert.equal(sampleFrame?.fruit, 'F1');
  assert.equal(sampleFrame?.seq, 1);

  const overview = await call(port, base);
  assert.equal(overview.status, 200);
  const overviewJson = overview.json<{ status: string; dual?: { status: string } }>();
  assert.equal(overviewJson.status, 'verified');
  assert.equal(overviewJson.dual?.status, 'ready');

  const dual = await call(port, `${base}/dual`);
  assert.equal(dual.status, 200);
  const dualJson = dual.json<{ status: string; grades: Record<string, number> }>();
  assert.equal(dualJson.status, 'ready');
  assert.equal(dualJson.grades['fresh-premium'], 1);
  assert.equal(dualJson.grades['fresh-standard'], 1);

  const fruits = await call(port, `${base}/fruits?offset=1&limit=1`);
  assert.equal(fruits.status, 200);
  const fruitsJson = fruits.json<{ items: Array<{ fruit: string; state: string }>; nextOffset: number | null }>();
  assert.equal(fruitsJson.items[0]?.fruit, 'F2');
  assert.equal(fruitsJson.items[0]?.state, 'complete');
  assert.equal(fruitsJson.nextOffset, null);

  const proofs = await call(port, `${base}/proofs`);
  const proofList = proofs.json<{ proofs: Array<{ proofId: string; side: string; sealValid: boolean }> }>();
  assert.equal(proofList.proofs.length, 2);
  assert.deepEqual(proofList.proofs.map(p => p.side).sort(), ['scale', 'sugar']);
  assert.equal(proofList.proofs.every(p => p.sealValid), true);
  const scaleProofId = proofList.proofs.find(p => p.side === 'scale')!.proofId;

  const detail = await call(port, `${base}/proofs/${scaleProofId}`);
  assert.equal(detail.status, 200);
  const detailJson = detail.json<{ rows: Array<{ fruit: string }>; coordinates: unknown[] }>();
  assert.equal(detailJson.rows.length, 2);
  assert.equal(detailJson.coordinates.length, 4); // open + 2 rows + seal

  const recheck = await call(port, `${base}/proofs/${scaleProofId}/verify`);
  assert.equal(recheck.status, 200);
  assert.equal(recheck.json<{ sealValid: boolean }>().sealValid, true);

  const combined = await call(port, `${base}/combined`);
  assert.equal(combined.status, 200);
  assert.equal(combined.headers['x-band-kind'], 'combined-dual-station');
  assert.equal(combined.headers['x-tape-version'], '4');
  assert.equal(combined.headers['x-scale-proof'], scaleProofId);
  const report = verifyCombinedTape(combined.body);
  assert.equal(report.status, 'verified');
  assert.equal(report.combinedDigest, combined.headers['x-combined-digest']);
  assert.equal(combined.headers.etag, `"${report.tapeDigest}"`);

  // 熟悉的旧版取带入口对纯双工位批次给出明确不可用原因；version=4 等价组合带。
  const legacyTape = await call(port, `${base}/tape?version=1`);
  assert.equal(legacyTape.status, 409);
  const legacyError = legacyTape.json<{ error: string; details: { reason: string; combined: string } }>();
  assert.equal(legacyError.error, 'legacy-band-unavailable');
  assert.equal(legacyError.details.reason, 'dual-station-combined-required');
  assert.equal(legacyError.details.combined, `${base}/combined`);

  const tapeV4 = await call(port, `${base}/tape?version=4`);
  assert.equal(tapeV4.status, 200);
  assert.deepEqual(tapeV4.body, combined.body);

  // 双工位批次出现在总批次分页中。
  const page = await call(port, '/lots?limit=50');
  const lotPage = page.json<LotPage>();
  assert.ok(lotPage.items.some(item => item.station === id.station && item.lot === id.lot));
});

test('双工位证据冲突时组合带 409 并返回评审视图，错误参数仍 400', async t => {
  const { port } = await setup(t);
  const lot = 'DUAL-CONFLICT';
  const base = `/lots/LINE-02/${lot}`;
  await upload(port, makeScaleProof({ lot, rows: [{ fruit: 'F1', massMg: 90_000 }] }).tape);
  await upload(port, makeSugarProof({ lot, rows: [{ fruit: 'F1', sugarMilli: 12_000, color: 3 }] }).tape);
  const ok = await call(port, `${base}/combined`);
  assert.equal(ok.status, 200);
  await upload(port, makeScaleProof({ lot, rows: [{ fruit: 'F1', massMg: 92_000 }] }).tape);
  const blocked = await call(port, `${base}/combined`);
  assert.equal(blocked.status, 409);
  const body = blocked.json<{ error: string; details: { status: string; reason: string } }>();
  assert.equal(body.error, 'dual-not-ready');
  assert.equal(body.details.status, 'review');
  assert.equal(body.details.reason, 'value-conflict');
  const dual = await call(port, `${base}/dual`);
  assert.equal(dual.json<{ status: string }>().status, 'review');

  assert.equal((await call(port, `${base}/fruits?limit=0`)).status, 400);
  assert.equal((await call(port, `${base}/proofs/NOPE/verify`)).status, 404);
  assert.equal((await call(port, `/lots/LINE-02/UNKNOWN-DUAL/dual`)).status, 404);
});

test('旧版单站批次的既有 HTTP 行为在新概览接口下保持不变', async t => {
  const { port } = await setup(t);
  const { makeLot, tape } = await import('./fixtures.js');
  const lot = makeLot();
  await upload(port, tape(lot.records, 2));
  const overview = await call(port, '/lots/LINE-02/CITRUS-06');
  assert.equal(overview.status, 200);
  const json = overview.json<{ status: string; digest: string | null; dual?: unknown }>();
  assert.equal(json.status, 'verified');
  assert.equal(json.digest, lot.seal.digest);
  assert.equal(json.dual, undefined);
  const exported = await call(port, '/lots/LINE-02/CITRUS-06/tape?version=1');
  assert.equal(exported.status, 200);
});
