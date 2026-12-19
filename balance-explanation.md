# Soft Booking：Balance 怎么算

本文只说明有效 Balance 的取值。PR Demand、展示系数和提交时的颜色判定不在本文范围。

实现在 `SoftBookingBalanceServiceImpl`：查询时现算，不落表，不加缓存。

| 日期 | 修订 |
|---|---|
| 2026-11-20 | 改为滚算（`balance-mode = ROLLING`，qa Q34）：WK0 沿用“天玑 `balance` − 修正量”；WK1–WK7 不再读天玑的 `balance`，从 WK0 往后滚算，供给取天玑 Supply，PI 取 MyTrina 全部开放 CREATE。原算法保留为 `TIANJI` 模式（第 7 节），用来回滚 |
| 2026-11-25 | WK0 的底数改为天玑当前周 `value` 合计（`wk0-base = CURRENT_VALUE`，qa Q2 改判）：不再用当前周行的 `balance`。修正量、滚算不变。`wk0-base = BALANCE` 回到旧口径 |
| 2026-11-25 | 窗口改为 WK0–WK8（9 个供货周）。滚算改为 WK1–WK8。超出范围槽位为 WK9 及之后 |
| 2026-11-27 | 天玑没有给出数值时一律按 0（qa Q42、Q43）：没有该产品、WK0 缺行、覆盖范围内缺周、超出天玑覆盖范围、从未有过成功批次，都按 Supply、`balance`、`value` 为 0 照常滚算，WK0–WK8 每周都有有效 Balance。第 2、5 节同步 |
| 2026-11-30 | WK0 当前周 `value` 只取天玑 `regionTotal` / `statusTotal` 合计记录；天玑 Connector 两档（`Non-MC4`、`MC4`）各计入两个规范名（第 2 节） |

## 1. 结论

```text
B[WK0] = 天玑当前周 value 合计 − 修正量[WK0]          // 2026-11-25 起
B[WKk] = B[WKk-1] + Supply[WKk] − 开放 PI[WKk]        k = 1..8
有效 Balance[WK] = B[WK]
```

- **WK0 的底数**（2026-11-25 起）：取天玑当前周记录的 `value`：只取天玑给出的合计记录（`region = regionTotal` 且 `status = statusTotal`，2026-11-30 起；之前是 MyTrina 把各 `region`、TSW05 整托 / TSW06 当周到仓 / TSW07 散托加起来），再减去天玑快照还没反映的 PI 变化（修正量，第 3 节）。`value` 是当前周的实物可用量，天玑已在 TSW05 里扣掉当周和过期 RDD（Approved、Signed 的 PI）。之前取当前周行的 `balance`（`供给 − (signed + unsigne)`），两者口径不同，见 qa Q2、Q40。
- **WK1–WK8** 不读天玑的 `balance`，从上一周往后滚算：
  - `Supply` 取天玑该周的 `planned + factory + shipped + local`；
  - `开放 PI` 取 MyTrina 记录的、交期在该周的全部有效 PI（第 4 节），**不管天玑有没有包含**。天玑的 `signed + unsigne` 不参与计算，只返回给内部排查。
- 这就是天玑自己的业务公式 `Balance[WK] = Balance[WK-1] + Supply[WK] − PI Demand[WK]`，区别只在 WK1–WK8 的 PI 改由 MyTrina 提供。
- 负数照常带入下一周，不截成 0。

为什么这样改：原算法依赖“天玑 `balance` 逐周结转”这个假设，一直没有验证（qa Q1）；而且 WK1–WK8 的 PI 要等天玑每天 22:00 吸收后才准。改为滚算后，WK1–WK8 的 PI 是 MyTrina 实时的数，不用等吸收，也不依赖天玑是否结转。

Supply 是毛供应，Balance 是扣过 PI 之后的结余。各周 B 都已经结转过，不能把 WK0 到 WK8 再加总。

## 2. 底数

按 **产品 + 功率档 + BOM Type + Connector** 取一行账。天玑原始行上的 `terminal` 先按 requirement 5.2a 换成 Connector 规范名（例如 `TS4 PLUS`、`TS4-PLUS` 都算 `TS4~PLUS`）。天玑只分两档（2026-11-30）：`Non-MC4` 一行同时计入 `TS4` 和 `TS4~PLUS`，`MC4` 一行同时计入 `MC4` 和 `MC4 EVO2`，所以同档两个 Connector 看到同一份供应；PI、PR 需求仍各算各的（qa Q47）。再按 Connector 汇总；查询不指定 Connector 时跨 terminal 合计。功率取合同行 `power` 向下取整后的文本，对应天玑 `power_bin`。

窗口是生效批次的当前周起 9 周，记为 WK0–WK8（当前周 + 未来 8 周）。当前周取批次上的 `currentWeek`，不取查询当时的系统时钟；只有从来没有成功批次时按系统时钟（UTC+8）取（2026-11-27）。周历是天玑 ISO 周 `yyyyWeekww`。

读取顺序：

1. 有 `ACTIVE` 批次就用它。
2. 没有则用最近一个 `SUPERSEDED`，响应里 `stale = true`。
3. 从来没有成功批次时，2026-11-27 起不再空返回：当前周按系统时钟，所有键当作“批次中没有该产品”，天玑数值全部按 0 计算。

同一周、同一 Connector 有多行（不同 terminal 写法，或不指定 Connector 时的所有 terminal）时，`balance`、供给分项、`signed`、`unsigne` 分别相加。WK8 之后的快照行不读。当前周 `value` 在写快照时取天玑合计记录（`regionTotal` / `statusTotal`），存在 WK0 行的 `current_value`，查询时再跨 terminal 相加。

| 情况 | 有效 Balance |
|---|---|
| WK0 有快照 | `当前周 value 合计 − 修正量`，原值，可以为负。有 WK0 行但没有当前周 `value` 记录时合计按 0（qa Q40 第 4 条）；只有当前周记录也算有快照 |
| WK1–WK8 有快照 | 按第 1 节滚算 |
| WK0 缺行（天玑在后面的周还有数） | 2026-11-27 起 WK0 底数按 0：`B = 0 − 修正量`，作为起点往后滚算；记 `gap` 并告警（原为整段记缺口、有效 Balance 为空） |
| WK1–WK8 中间缺某一周（覆盖范围内） | 2026-11-27 起该周 Supply 按 0：`B = 上周 B + 0 − 开放 PI`，该周也有有效 Balance、照常判定；记 `gap` 并告警（原为该周为空、提交按数据不可用，qa Q36） |
| 窗口内已超出天玑覆盖范围 | 2026-11-27 起 Supply 按 0 继续滚算（原为空、不再滚算） |
| 该产品 + 功率档 + BOM Type 在批次中没有任何行 | 2026-11-26 起 WK0–WK8 天玑数值全按 0：`B[WK0] = 0 − 修正量`，之后 `B = 上周 B − 开放 PI`（qa Q42） |
| 从来没有成功批次 | 同上一行（2026-11-27，qa Q43） |
| WK9 及之后 | 固定一个超出范围槽位，数值为空，不计算 |

按 0 的是天玑的 Supply、`balance`、`value`，不是有效 Balance：有效 Balance 仍从上周结转。Supply 不为负，所以按 0 只会把各周算小，不会算大。2026-11-27 起 WK0–WK8 不再有“数据不可用”的周，提交时都照常判定。

## 3. WK0 的修正量

修正量是天玑快照还没反映的 PI 变化，只用在 WK0。

```text
delta[w]     = 未吸收 CREATE 的数量之和 − 未吸收 CANCEL 的数量之和
修正量[WK0]  = Σ delta[w]，w = 交期为空，或 w ≤ WK0
```

一条事件要同时满足下面几条才计入：

- `absorbed_batch_id` 为空（还没被某个快照批次吸收）
- `quantity_ctn` 非空
- 类型是 CREATE 或 CANCEL
- `bom_type` 与查询的 BOM Type 相同
- 归集周为空交期，或者不晚于 WK0

`absorbed_batch_id = 0` 表示一对 CREATE 和 CANCEL 已经互相抵消，不计入。交期在 WK1–WK7 的事件不进修正量，它们由第 4 节的开放 PI 直接扣，不论是否已吸收。

数量单位是 CTN：`quantityP / ctnPieces`，保留 6 位小数、向下取。页面上内部用户看 2 位小数、外部用户看整箱，都向下取（12 requirement 7b）。每箱片数取不到、`quantity_ctn` 为空的事件不参与计算，并告警。

交期早于 WK0、或交期为空的 PI 只通过这里进入 WK0，再随滚算带到后面每一周。

## 4. WK1–WK7 的开放 PI

```text
开放 PI[WKk] = Σ quantity_ctn，取同一 BOM Type、week = WKk 的开放 CREATE
开放 CREATE  = 同一 sf_contract_no + sf_contract_item_id 下 event_seq 最大的事件，且类型为 CREATE
```

- 合同状态在集合 M 中（第 5 节）的合同行，最新一条事件就是 CREATE。离开 M、改交期、改数量、出新版本时，旧的 CREATE 会被一条 CANCEL 或新的 CREATE 盖过，不再是开放 CREATE。
- **不看 `absorbed_batch_id`**：已吸收、未吸收、永不吸收（`FAR_FUTURE`）的开放 CREATE 都计入。
- 事件清理只删旧事件，每个合同行 `event_seq` 最大的一条永远保留（db-design 5.4），所以开放 CREATE 不会被清理掉。
- 上线基线已为所有状态在 M 中的存量合同写了 CREATE（detail-design 1.9），开放 CREATE 覆盖 MyTrina 里全部有效 PI。

### 为什么不会重复扣

| 情况 | WK0 | WK1–WK7 |
|---|---|---|
| PI 交期在 WK2，天玑已包含 | 天玑当前周 `value` 只扣当周和过期 RDD，不含 WK2 的需求 | 只由开放 PI 扣一次，天玑 WK2 的 `signed/unsigne` 不用 |
| PI 交期在 WK2，天玑未包含（Draft 等） | 同上 | 开放 PI 扣一次 |
| PI 交期从 WK0 改到 WK2，旧值已被吸收 | 未吸收的 CANCEL(WK0) 把天玑还含着的这笔加回 | 新 CREATE(WK2) 扣一次 |
| PI 交期从 WK2 改到 WK0 | 未吸收的 CREATE(WK0) 进修正量 | 旧 CREATE 已被 CANCEL 盖过，不扣 |
| 下周一 WK1 变成 WK0 | 已吸收的由天玑当前周 `value` 体现（TSW05 扣当周和过期 RDD）；未吸收、永不吸收的由修正量扣 | — |

前提是天玑和 MyTrina 用同一个日期归周（按合同行期望交付日期，qa Q13 已确认）。

### 例子

单位 CTN。天玑快照（requirement 6.1 的数）：

| | W45（WK0） | W46 | W47 | W48 |
|---|---|---|---|---|
| Supply | 100 | 50 | 0 | 0 |
| 天玑 PI Demand | 30 | 0 | 0 | 0 |
| 天玑 `balance` | 70 | 120 | 120 | 120 |
| 当前周 `value` 合计 | 70 | — | — | — |

为了和原来的例子对得上，这里假设 W45 的 `value` 合计正好等于 `balance`。实际两者可能不同，WK0 取 `value`，差额会随滚算带到后面每一周。

快照截止后，运营创建一张 W46 的 PI，150 CTN：

| | W45 | W46 | W47 | W48 |
|---|---|---|---|---|
| 开放 PI | — | 150 | 0 | 0 |
| 有效 Balance | 70 | 70 + 50 − 150 = −30 | −30 | −30 |

结果和原算法“从 W46 起向后修正”一样。下一次 22:00 批次吸收这张 PI 后，天玑 W46 的 `balance` 变成 −30，但滚算不读它，有效 Balance 仍是 −30，不会扣两次。

天玑有一笔 MyTrina 里没有的需求（例如线下订单），W47 40 CTN：天玑 W47 的 `balance` 为 80，滚算得到 120。这部分需求看不到，有效 Balance 偏大，是本方案已接受的风险（qa Q34），UAT 要逐周核对差额。

## 5. 哪些 PI 计入

PI 从创建开始计入，取消、拒绝或终止时数量加回去。

| 集合 | 合同状态 | 含义 |
|---|---|---|
| M：PI 仍有效 | Draft、Approving、Approved、Single Signed、Countersigned、Changing、Change Approving、Change Rejected、Discard Approving、Discard Rejected | 有开放 CREATE |
| 不计入 | Rejected、Contract Changed、Contract Discarded、Cancelled | 写 CANCEL，没有开放 CREATE |
| T：天玑已覆盖，M 的子集 | Approved、Single Signed、Countersigned；变更前已双签的 Changing、Change Approving | 事件可以被吸收。只影响 WK0 的修正量 |

**Prebilling**：天玑在 Prebilling 时把 PI 从 `signed/unsigne` 移出并扣物理库存，MyTrina 不读取 SO 状态，开放 CREATE 仍在。对 WK0 没有影响（WK0 用天玑当前周 `value`，已扣物理库存）。交期在 WK1–WK7、却提前 Prebilling 的 PI，会在 Supply 和开放 PI 两边各扣一次，有效 Balance 偏小（偏保守），见 qa Q35。

归周用合同行的期望交付日期。交期为空时写 `NO_DELIVERY_WEEK`，只进 WK0 的修正量，再随滚算带到后面每一周，直到合同补上交期。

## 6. 一次查询实际做的事

同一次只读事务（`REPEATABLE READ`）里读批次、快照、未吸收事件和开放 CREATE，避免读到旧快照的同时事件已被新批次吸收。

对每个产品 + 功率档 + BOM Type：

1. 取该批次 WK0–WK8 的快照（没有批次时为空），按周汇总 Supply、`signed + unsigne`、`balance`，WK0 另取 `current_value`；另取覆盖终点。
2. 取未吸收事件，周为空交期或 ≤ WK0 的合计成 WK0 的修正量。
3. 取开放 CREATE，周在 WK0–WK8 之间（WK0 只作对账），按周汇总成开放 PI。
4. WK0：`B = current_value − 修正量`（`current_value` 为空按 0；`wk0-base = BALANCE` 时用 `balance`，为空也按 0）。WK0 缺行时底数按 0，记 `gap`（2026-11-27）。
5. WK1 到 WK8：`B = 上周 B + Supply − 开放 PI`，没有快照的周 Supply 按 0（覆盖范围内缺周另记 `gap` 并告警）；2026-11-27 起超出覆盖范围也不停止。
6. 追加一个超出范围槽位，数值留空。

响应里每周仍返回天玑的 `piDemand`、`snapshotBalance` 和新增的 `openPiDemand`，WK0 另返回 `currentValue`；`adjustment = 底数 − effectiveBalance`（WK0 底数为 `currentValue`，其他周为 `snapshotBalance`），内部可以直接对比滚算和天玑相差多少（api-design 第 1 节）。

## 7. 回滚：`TIANJI` 模式

`soft-booking.balance-mode = TIANJI` 时用原算法：

```text
修正量[WK]       = Σ delta[w]，w = 交期为空，或 w ≤ WK      // 未吸收事件，向后累计
有效 Balance[WK] = 天玑 balance[WK] − 修正量[WK]          // WK1–WK7；WK0 的底数仍按 wk0-base
```

只在滚算出问题时切换，例如 UAT 发现 Supply 字段不是周增量（qa Q1），或天玑有大量 MyTrina 之外的需求（qa Q34）。改 Nacos 后下一次查询生效，不用发版、不用回填。
