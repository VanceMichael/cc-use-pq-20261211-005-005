import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { call, upload } from './http-client.js';

const run = promisify(execFile);

async function start(directory: string): Promise<{ child: ChildProcessWithoutNullStreams; port: number }> {
  const child = spawn(process.execPath, ['dist/service/main.js'], {
    env: { ...process.env, PORT: '0', ORCHARD_DATA_DIR: directory },
  });
  const lines = createInterface({ input: child.stdout });
  const timer = setTimeout(() => child.kill('SIGKILL'), 6000);
  child.stderr.pipe(process.stderr);
  try {
    const result = await lines[Symbol.asyncIterator]().next();
    const match = result.done ? null : /127\.0\.0\.1:([0-9]+)$/.exec(result.value);
    if (!match) {
      throw new Error('分选带服务未能监听');
    }
    return { child, port: Number(match[1]) };
  } catch (error) {
    await stop(child);
    throw error;
  } finally {
    clearTimeout(timer);
    lines.close();
  }
}

async function stop(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  const exited = once(child, 'exit');
  const timer = setTimeout(() => child.kill('SIGKILL'), 6000);
  child.kill('SIGTERM');
  try {
    const [code, signal] = await exited;
    assert.equal(code, 0, `服务退出信号 ${signal ?? '无'}`);
  } finally {
    clearTimeout(timer);
  }
}

function buildLargeManifests(count: number) {
  const fruits = Array.from({ length: count }, (_, i) => `F${String(i + 1).padStart(4, '0')}`);
  const scaleRows = fruits.map((fruit, i) => ({
    fruit,
    massMg: 45_000 + ((i * 7919) % 1_500_000),
  }));
  const permutation = Array.from({ length: count }, (_, i) => (i * 997 + 37) % count);
  const sugarRows = permutation.map(index => ({
    fruit: fruits[index]!,
    sugarMilli: 7_000 + ((index * 104729) % 33_000),
    color: index % 5,
  }));
  const scaleManifest = {
    station: 'LINE-02', lot: 'DUAL-2048', workstation: 'SCALE-1',
    side: 'scale', plan: 'fresh', rows: scaleRows,
  };
  const sugarManifest = {
    station: 'LINE-02', lot: 'DUAL-2048', workstation: 'SUGAR-1',
    side: 'sugar', plan: 'fresh', rows: sugarRows,
  };
  return { scaleManifest, sugarManifest, permutation };
}

async function main(): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'orchard-dual-accept-'));
  let child: ChildProcessWithoutNullStreams | undefined;
  try {
    const depot = join(directory, 'receipts');
    const started = await start(depot);
    child = started.child;
    const port = started.port;
    const base = '/lots/LINE-02/DUAL-2048';
    const count = 2048;

    // 制带：两个工位各自用站点工具生成版本 3 果号证明，糖度台行序故意错位。
    const { scaleManifest, sugarManifest, permutation } = buildLargeManifests(count);
    const scaleManifestPath = join(directory, 'scale-manifest.json');
    const sugarManifestPath = join(directory, 'sugar-manifest.json');
    const scaleTapePath = join(directory, 'scale.tape');
    const sugarTapePath = join(directory, 'sugar.tape');
    await writeFile(scaleManifestPath, JSON.stringify(scaleManifest));
    await writeFile(sugarManifestPath, JSON.stringify(sugarManifest));
    const packedScale = await run(process.execPath,
      ['dist/station/main.js', 'pack-station', scaleManifestPath, scaleTapePath], { timeout: 10_000 });
    const packedSugar = await run(process.execPath,
      ['dist/station/main.js', 'pack-station', sugarManifestPath, sugarTapePath], { timeout: 10_000 });
    const scaleInfo = JSON.parse(packedScale.stdout) as { sealDigest: string; bytes: number };
    const sugarInfo = JSON.parse(packedSugar.stdout) as { sealDigest: string; bytes: number };

    // 收件：两笔独立工位来件，最后一份可用证明（糖度台）收下后状态即齐备。
    const scaleTape = await readFile(scaleTapePath);
    const sugarTape = await readFile(sugarTapePath);
    const upScale = await upload(port, scaleTape);
    assert.equal(upScale.status, 201);
    const upSugar = await upload(port, sugarTape);
    assert.equal(upSugar.status, 201);
    const dualBefore = (await call(port, `${base}/dual`)).json<{
      status: string; canonicalFruits: number[];
    }>();
    assert.equal(dualBefore.status, 'ready');
    assert.equal(dualBefore.canonicalFruits.length, count);
    assert.notDeepEqual(permutation, Array.from({ length: count }, (_, i) => i));

    // 计时窗口：线上出带请求 → 服务成带（含两份源证明复核）→ 站点工具离线验带完成。
    const combinedPath = join(directory, 'combined.tape');
    const startedAt = performance.now();
    const httpStarted = performance.now();
    const combinedResponse = await call(port, `${base}/combined`);
    const httpMs = performance.now() - httpStarted;
    assert.equal(combinedResponse.status, 200);
    assert.equal(combinedResponse.headers['x-band-kind'], 'combined-dual-station');
    await writeFile(combinedPath, combinedResponse.body);

    const verifyStarted = performance.now();
    const verified = await run(process.execPath,
      ['dist/station/main.js', 'verify-combined', combinedPath], { timeout: 10_000 });
    const verifyMs = performance.now() - verifyStarted;
    const report = JSON.parse(verified.stdout) as {
      status: string;
      mergedFruitCount: number;
      grades: Record<string, number>;
      combinedDigest: string;
      proofs: Array<{ side: string; sealDigest: string; count: number; fruits: string[] }>;
    };
    const elapsedMs = performance.now() - startedAt;

    assert.equal(report.status, 'verified');
    assert.equal(report.mergedFruitCount, count);
    assert.equal(report.proofs.length, 2);
    assert.equal(report.proofs[0]?.side, 'scale');
    assert.equal(report.proofs[1]?.side, 'sugar');
    assert.equal(report.proofs[0]?.sealDigest, scaleInfo.sealDigest);
    assert.equal(report.proofs[1]?.sealDigest, sugarInfo.sealDigest);
    assert.equal(report.proofs[0]?.count, count);
    assert.equal(report.proofs[1]?.count, count);
    const gradeTotal = Object.values(report.grades).reduce((a, b) => a + b, 0);
    assert.equal(gradeTotal, count);
    assert.notDeepEqual(report.proofs[0]?.fruits, report.proofs[1]?.fruits);
    assert.ok(elapsedMs <= 2000, `端到端 ${elapsedMs.toFixed(1)}ms 超过 2 秒预算`);
    console.log(JSON.stringify({
      阶段: '2048果号双工位端到端',
      果号: count,
      秤台带字节: scaleInfo.bytes,
      糖度台带字节: sugarInfo.bytes,
      HTTP出带毫秒: Number(httpMs.toFixed(1)),
      离线验带毫秒: Number(verifyMs.toFixed(1)),
      端到端毫秒: Number(elapsedMs.toFixed(1)),
      预算毫秒: 2000,
      分级: report.grades,
      组合摘要: report.combinedDigest,
    }));

    // 接收端用自动识别的 verify 入口也能核验组合带。
    const autoVerify = await run(process.execPath,
      ['dist/station/main.js', 'verify', combinedPath], { timeout: 10_000 });
    assert.equal(JSON.parse(autoVerify.stdout).kind, 'combined');

    // 只支持既有旧带的取带方式在纯双工位批次上得到明确不可用原因。
    const legacyRequest = await call(port, `${base}/tape?version=1`);
    assert.equal(legacyRequest.status, 409);
    const legacyBody = legacyRequest.json<{ error: string; details: { reason: string } }>();
    assert.equal(legacyBody.error, 'legacy-band-unavailable');
    assert.equal(legacyBody.details.reason, 'dual-station-combined-required');

    let legacyCliCode = 0;
    let legacyCliStderr = '';
    try {
      await run(process.execPath, ['dist/station/main.js', 'verify-legacy', combinedPath],
        { timeout: 5000 });
    } catch (error) {
      legacyCliCode = (error as { code?: number }).code ?? 1;
      legacyCliStderr = String((error as { stderr?: Buffer | string }).stderr ?? error);
    }
    assert.notEqual(legacyCliCode, 0);
    assert.match(legacyCliStderr, /legacy-receiver-unsupported/);
    assert.match(legacyCliStderr, /双工位|组合带/);
    console.log(JSON.stringify({
      阶段: '旧接收方不可用原因',
      HTTP: legacyBody.error,
      CLI: 'legacy-receiver-unsupported',
    }));

    await stop(child);
    child = undefined;
  } finally {
    try {
      if (child) {
        await stop(child);
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
}

await main();
