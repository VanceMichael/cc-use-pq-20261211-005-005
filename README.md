# 果线分选带核验

包装站接收分选机的离线字节带，以站点和批次作为归属。来件可能乱序、混用两代格式或包含损坏记录。服务保留原字节和证据坐标，查询批次缺口，按封签和分选计划核对已收内容，并为包装线生成按序的单版本分选带。用站点工具可以制作新批次的分选带，或离线核验已收到的完整分选带。

除既有单站完整测量（协议版本 1/2）外，本项目支持新分选线的**双工位果号带**：秤台登记果号与重量（版本 3 秤台证明），糖度台按同一果号记录糖度与色级（版本 3 糖度台证明），两方行号次序可以不同；包装站把两份证明按确认果号合成**组合带**（版本 4），收货端断网独立核验。同一包装批也可以混用旧设备的一次性完整测量，系统会比对旧带读数与双工位合成值并标出是否需要复核。

## 运行

运行环境是 Linux、Node.js 22.12 至 22.x、npm 和锁定的 TypeScript 5.8.3。开发依赖由 package-lock.json 固定。编译后服务只使用 Node.js 内置模块。

```sh
npm run build
npm test
npm run acceptance
npm run dual-acceptance
ORCHARD_DATA_DIR=./orchard-data PORT=8080 npm start
```

服务监听 IPv4 回环地址。工作库目录需允许创建普通文件、硬链接及同步目录项。用专用本地文件系统目录保存收件，使用者应限制该目录的写权限。损坏收件会阻止进程重新打开工作库，操作中的外部改写也可能使取证失败。应先停止服务，再从可信备份恢复整个工作库。临时文件名以 `.pending-` 开头，停机后可清理。当前库的保留策略是长期保留至容量上限，满库后可以查询或重试已收件，新的工作班次使用单独库。

## 站点工具：旧版单站带

```sh
npm run station -- pack manifest.json lot.tape 2
npm run station -- verify lot.tape
curl -sS -H 'Content-Type: application/octet-stream' --data-binary @lot.tape http://127.0.0.1:8080/receipts
curl -sS http://127.0.0.1:8080/lots/LINE-02/CITRUS-06
```

分选清单如下。数组次序决定测量序号。重量单位为毫克，糖度单位为千分之一度 Brix，色级为 0 至 4。数值阈值与数据是合成分选场景的约定。

```json
{
  "station": "LINE-02",
  "lot": "CITRUS-06",
  "plan": "fresh",
  "samples": [
    {"massMg": 90000, "sugarMilli": 12000, "color": 3},
    {"massMg": 65000, "sugarMilli": 10000, "color": 2}
  ]
}
```

`pack` 拒绝覆盖已有文件，旧版遇到不能精确表达的记录会拒绝生成。 `verify` 接受单站单批、单一版本且从开批至封签依次排列的完整分选带。它报告版本、物理摘要、封签摘要和分级统计，错误给出第一处可判定问题的字节坐标。`verify` 会自动识别版本 3/4 并转交对应的双工位核验；`verify-legacy` 严格只按既有旧版规则核验，遇到双工位/组合带返回 `legacy-receiver-unsupported` 与中文不可用说明。

## 站点工具：双工位制带、合带与验带

秤台清单只含重量，数组次序就是秤台机器行号；糖度台清单只含糖度色级，行序可以与秤台不同，连接键是每行的 `fruit` 果号。

```json
{
  "station": "LINE-02",
  "lot": "CITRUS-06",
  "workstation": "SCALE-1",
  "side": "scale",
  "plan": "fresh",
  "rows": [
    {"fruit": "F0001", "massMg": 90000},
    {"fruit": "F0002", "massMg": 65000}
  ]
}
```

```json
{
  "station": "LINE-02",
  "lot": "CITRUS-06",
  "workstation": "SUGAR-1",
  "side": "sugar",
  "plan": "fresh",
  "rows": [
    {"fruit": "F0002", "sugarMilli": 10000, "color": 2},
    {"fruit": "F0001", "sugarMilli": 12000, "color": 3}
  ]
}
```

```sh
# 两个工位各自在班次封签后制带（协议版本 3）
npm run station -- pack-station scale-manifest.json scale.tape
npm run station -- pack-station sugar-manifest.json sugar.tape

# 工位来件分别投递到收件口（与旧带同一个 POST /receipts）
curl -sS -H 'Content-Type: application/octet-stream' --data-binary @scale.tape  http://127.0.0.1:8080/receipts
curl -sS -H 'Content-Type: application/octet-stream' --data-binary @sugar.tape http://127.0.0.1:8080/receipts

# 包装站在线出组合带（服务端按确认果号合成并内嵌两份原始源证明）
curl -sS -D combined.headers -o combined.tape http://127.0.0.1:8080/lots/LINE-02/CITRUS-06/combined

# 或在站点工具本地由两份证明合带
npm run station -- combine scale.tape sugar.tape combined.tape

# 收货端断网独立核验：两份源证明复核 + 果号连接 + 组合封签 + 最终分级
npm run station -- verify-combined combined.tape
npm run station -- verify-station scale.tape
```

`verify-combined` 的 JSON 报告包含组合摘要、分级计数，以及 `proofs` 中两方证明的归属（`side`、`workstation`）、封签摘要、源带物理摘要、行数与各自覆盖的果号序列；两份证明的果号次序不同也会被正确连接。`dual-acceptance` 用 2,048 个果号且两工位次序错位的批次实测：最后一份证明收下后，HTTP 出带加站点工具离线核验的端到端时间约 0.13 秒（预算 2 秒，窗口已计入成带后两份源证明的复核）。

## HTTP 接口

| 操作 | 输入与结果 |
| --- | --- |
| `POST /receipts` | 原始 `application/octet-stream`。返回 201 与收件，完全同字节重试返回 200 和原收件。版本 3 帧结果带 `side` 与 `fruit`。 |
| `GET /receipts/{id}` | 读取收件编号、按出现顺序的帧结果、各状态计数及受影响批次。 |
| `GET /receipts/{id}/evidence?start=0&end=32` | 按起点含、终点不含的字节区间下载原样证据。每次最多 4,096 字节。 |
| `GET /lots?station=LINE-02&limit=20` | 站点可省略。按 ASCII 字典顺序分页（含双工位批次），使用返回的 `next` 作为下一页的 `after`。 |
| `GET /lots/{station}/{lot}` | 统一批次概览：旧版槽位视图；若存在双工位证据则附加 `dual` 评审。 |
| `GET /lots/{station}/{lot}/dual` | 双工位评审：`ready`/`incomplete`/`review`/`inconsistent`、各方证明与覆盖果号、欠证据果号、值冲突、旧设备读数比对、采纳的两份证明与分级。 |
| `GET /lots/{station}/{lot}/fruits?offset=0&limit=20` | 逐果号视图：`complete`/`scale-only`/`sugar-only`/`conflict`、两方数值与证据坐标。 |
| `GET /lots/{station}/{lot}/proofs` | 全部工位封签证明摘要：归属方、工位名、封签摘要、覆盖果号、字节坐标、`sealValid`。补交的新证明与旧证明并存。 |
| `GET /lots/{station}/{lot}/proofs/{proofId}` | 单份证明详情：按行号排序的果号行、每帧字节坐标与封签。 |
| `GET /lots/{station}/{lot}/proofs/{proofId}/verify` | 从工作库保留的原始收件字节按原覆盖范围重新核验该证明封签。 |
| `GET /lots/{station}/{lot}/slots/{seq}?offset=0&limit=20` | 旧版槽位的不同记录数、证据总数及逐页的版本、收件和字节坐标。 |
| `GET /lots/{station}/{lot}/tape?version=1` | 按指定旧版版本出带。响应以 `X-Seal-Digest` 标明规范化摘要，以 `ETag` 标明当前字节摘要。纯双工位批次请求 1/2 返回 409 `legacy-band-unavailable`，`details.reason` 为 `dual-station-combined-required` 并给出 `/combined` 地址。 |
| `GET /lots/{station}/{lot}/tape?version=4` | 等价于 `/combined`，返回版本 4 组合带。 |
| `GET /lots/{station}/{lot}/combined` | 返回组合带（200），头 `X-Combined-Digest`、`X-Band-Kind: combined-dual-station`、`X-Scale-Proof`、`X-Sugar-Proof`、`ETag`。证据未齐备或存在复核冲突时返回 409 `dual-not-ready` 与完整评审。 |

HTTP 分页上限为 50。上传上限为 512 KiB，每笔最多 4,096 个有效或无效帧结果。空分隔符不计入结果，末尾未结束帧计入结果。超预算的上传整笔拒收。单库最多接受 64 笔不同收件及 8 MiB 原始数据。CRC 和封签用于核对完整性，接收来源由本地操作者管控。

同槽位的规范化记录一致时只计一次样本，每份上传证据仍可追溯。同槽位有不同记录时批次转为 `conflict`，包括此前已通过封签核验的批次。发现错误槽位或封签摘要不符时标为 `inconsistent`。缺开批记为 `awaiting-open`，有开批而有缺口记为 `incomplete`。这些状态下旧版出带返回 409。可核验批次遇旧机精度不足时，旧版请求返回 422 及无法表示的槽位，新版仍可导出。工作库只追加收件，收件顺序与证据坐标重启后可复算。

## 双工位评审与放行规则

- 每份工位来件先核验其帧内包装批归属（帧头站点/批次）、工位归属方与工位名，再按该工位封签复核其**原来覆盖的行号与果号范围**；坏帧只产生字节区间与原因，不影响同收件中可切出的完整证明，也不影响其他包装批。
- 只有当秤台与糖度台各有封签有效、果号集合完全相同且同一果号在所有保留证明中取值一致时，批次才为 `ready`，才能合成组合带。某果号只在一方出现时记为 `scale-only`/`sugar-only` 并列入 `missing`，不生成可放行测量。
- 一个工位补交另一份证明且同果号值不同时，评审转 `review`（`value-conflict`），列出冲突值与各证据收件/坐标，组合带暂不出；旧证明仍可通过 `/proofs/{id}/verify` 或 `station verify-station` 按其原覆盖范围核验。
- 同一包装批存在已核验旧设备完整带时，系统按旧带槽位次序与秤台登记果号次序对齐比对；数值不一致转 `review`（`legacy-mismatch`，并标注是否仅为旧版量化精度差异 `precisionOnly`）。旧带自身的封签与取带不受双工位冲突影响。
- 包装员依据 `/dual`、`/fruits` 与证明列表判断是否需要等待复核；复核解决后新的一致证明使批次重新 `ready`。

字节协议见 [分选带格式](WIRE.md)。`wire/` 负责边界解码与编码（版本 1/2 与 3/4 分离的解码开关），`grading/` 维护旧版批次、双工位账本与分级，`depot/` 保管原始收件，`receiving/` 连接收件与出库，`service/` 提供 HTTP，`station/` 提供离线站点工具（含工位清单、证明核验与组合带）。
