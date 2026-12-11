import { MAX_UPLOAD_BYTES } from '../depot/receipts.js';
import { isVersion } from '../wire/record.js';
import { encodeWireFrame, sniffWireVersion } from '../wire/framing.js';
import { packManifest, readManifest, MAX_MANIFEST_BYTES } from './manifest.js';
import { readStationManifest, MAX_STATION_MANIFEST_BYTES } from './dual-manifest.js';
import { writeNew, readBounded } from './files.js';
import { verifyTape, TapeVerificationError } from './verify.js';
import { verifyStationProof } from './proof.js';
import { buildCombinedTape, verifyCombinedTape } from './combined.js';

function usage(): string {
  return [
    '用法：',
    '  station pack 清单.json 输出.tape 1|2            旧版单站完整测量制带',
    '  station pack-station 工位清单.json 证明.tape    双工位之一的果号证明（版本 3）',
    '  station combine 秤台证明.tape 糖度台证明.tape 组合带.tape',
    '  station verify 已封签.tape                      自动识别旧带/工位证明/组合带',
    '  station verify-station 工位证明.tape            离线核验单份工位证明',
    '  station verify-combined 组合带.tape             离线核验组合带及两份源证明',
    '  station verify-legacy 旧带.tape                仅按既有旧版接收规则核验',
  ].join('\n');
}

async function main(args: string[]): Promise<void> {
  const [command, ...rest] = args;
  if (command === 'pack' && rest.length === 3) {
    const [input, output, rawVersion] = rest;
    if (rawVersion === '3') {
      // 兼容 `station pack 工位清单.json 证明.tape 3` 的调用方式。
      const manifest = readStationManifest(await readBounded(input!, MAX_STATION_MANIFEST_BYTES));
      const tape = Buffer.concat(
        [manifest.open, ...manifest.rows, manifest.seal].map(record => encodeWireFrame(record, 3)),
      );
      await writeNew(output!, tape);
      console.log(JSON.stringify({
        kind: 'station-proof', version: 3, side: manifest.open.side,
        workstation: manifest.open.workstation, station: manifest.open.station,
        lot: manifest.open.lot, bytes: tape.length, count: manifest.seal.count,
        sealDigest: manifest.seal.digest,
      }));
      return;
    }
    const version = Number(rawVersion);
    if (!isVersion(version) || rawVersion !== String(version)) {
      throw new Error('协议版本应为 1 或 2；双工位证明请使用 pack-station（或 pack 清单 输出 3）');
    }
    const manifest = readManifest(await readBounded(input!, MAX_MANIFEST_BYTES));
    const result = packManifest(manifest, version);
    await writeNew(output!, result.tape);
    console.log(JSON.stringify({
      bytes: result.tape.length,
      count: result.seal.count,
      sealDigest: result.seal.digest,
      version,
    }));
    return;
  }
  if (command === 'pack-station' && rest.length === 2) {
    const [input, output] = rest;
    const manifest = readStationManifest(await readBounded(input!, MAX_STATION_MANIFEST_BYTES));
    const tape = Buffer.concat(
      [manifest.open, ...manifest.rows, manifest.seal].map(record => encodeWireFrame(record, 3)),
    );
    await writeNew(output!, tape);
    console.log(JSON.stringify({
      kind: 'station-proof',
      version: 3,
      side: manifest.open.side,
      workstation: manifest.open.workstation,
      station: manifest.open.station,
      lot: manifest.open.lot,
      bytes: tape.length,
      count: manifest.seal.count,
      sealDigest: manifest.seal.digest,
    }));
    return;
  }
  if (command === 'combine' && rest.length === 3) {
    const [scalePath, sugarPath, output] = rest;
    const scaleBytes = await readBounded(scalePath!, MAX_UPLOAD_BYTES);
    const sugarBytes = await readBounded(sugarPath!, MAX_UPLOAD_BYTES);
    const result = buildCombinedTape(scaleBytes, sugarBytes);
    await writeNew(output!, result.tape);
    console.log(JSON.stringify({
      kind: 'combined',
      version: 4,
      bytes: result.tape.length,
      fruitCount: result.merged.length,
      combinedDigest: result.digest,
      tapeDigest: result.tapeDigest,
      scaleSealDigest: result.scale.seal.digest,
      sugarSealDigest: result.sugar.seal.digest,
    }));
    return;
  }
  if (command === 'verify-station' && rest.length === 1) {
    const tape = await readBounded(rest[0]!, MAX_UPLOAD_BYTES);
    console.log(JSON.stringify(verifyStationProof(tape)));
    return;
  }
  if (command === 'verify-combined' && rest.length === 1) {
    const tape = await readBounded(rest[0]!, MAX_UPLOAD_BYTES);
    console.log(JSON.stringify(verifyCombinedTape(tape)));
    return;
  }
  if (command === 'verify-legacy' && rest.length === 1) {
    const tape = await readBounded(rest[0]!, MAX_UPLOAD_BYTES);
    console.log(JSON.stringify(verifyTape(tape)));
    return;
  }
  if (command === 'verify' && rest.length === 1) {
    const tape = await readBounded(rest[0]!, MAX_UPLOAD_BYTES);
    const version = sniffWireVersion(tape);
    if (version === 3) {
      console.log(JSON.stringify(verifyStationProof(tape)));
    } else if (version === 4) {
      console.log(JSON.stringify(verifyCombinedTape(tape)));
    } else {
      console.log(JSON.stringify(verifyTape(tape)));
    }
    return;
  }
  throw new Error(usage());
}

main(process.argv.slice(2)).catch(error => {
  if (error instanceof TapeVerificationError && error.code === 'legacy-receiver-unsupported') {
    console.error('不可用：该带是版本 3 工位证明或版本 4 组合带，只支持既有旧带（版本 1/2 单站完整测量）的接收端无法校验。');
    console.error('请升级站点工具，并使用 `station verify-station` 或 `station verify-combined`；线上旧版取带接口会返回 dual-station-combined-required 原因。');
  }
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
