# dsh-majsoul

雀魂（麻将）礼品码巡检：定时去 bilibili 刮官方发的兑换码，新的就推到 QQ 私聊和群。

## 工具

| 工具 | 干什么 |
|---|---|
| `majsoul_check(dryRun?)` | 立刻扫一遍。`dryRun` 只列出码，不发、不记已读 |

## 机制

- 每 `intervalMinutes` 分钟扫一次（启动后先等 `startDelaySeconds`，错开开机那阵的负载）
- 周期优先由 dsh-timer 的规则 `majsoul.watch`（topic `majsoul.watch.tick`）驱动；dsh-timer / events 不在、注册被拒或 tick 断流时退回自己的 `setInterval`，不会静默停扫
- **seen 提交时机**：`majsoul_watch.py --json` 只输出候选码、**不写 seen**；插件发成功（至少一个收件人收到）之后才调 `majsoul_watch.py --commit` 落盘。发送失败就不提交，下一轮巡检还会把这个码重新吐出来——不会出现「已落盘但没发出去、之后永久跳过」
- 发送走 QQ 机器人 API（`bots.qq.com` 取 access_token → v2 消息接口），目标可以是 c2c 私聊或群；每次发送最多尝试 3 次（间隔 2s、4s），token 获取失败也算可重试，每次重试前重新取 token
- 三次都失败：日志里留三条尝试记录（码值、目标、HTTP 状态、QQ 错误码），seen 不提交
- 抓取失败时给私聊发一条失败通知（带码值）；告警和码推送共用同一个 token，token 挂了告警也只能落到本地日志

## 脚本参数

| 参数 | 说明 |
|---|---|
| `--json` | 只输出 `{"codes":[{code,from,bvid}]}`，不写 seen（插件用这个） |
| `--commit` | 从 stdin 读已发成功的码（`{"codes":[...]}`），原子合并进 seen（临时文件 + rename），已有码跳过 |
| `--seen PATH` | 指定 seen 文件，默认 `~/fatfish/majsoul-seen.json`；测试用 |
| `--dry` | 老参数：不写 seen（`--json` 本来就不写）；不带 `--json` 时表示只扫不推 |

不带 `--json` 手动跑时仍是老行为：扫完自己推 QQ 并写 seen。

## 配置（cordis.patch.yml）

| 键 | 说明 |
|---|---|
| `enabled` | 总开关 |
| `intervalMinutes` / `startDelaySeconds` | 扫描周期与启动延迟 |
| `privateOpenIds` / `groupOpenIds` | 推送目标（c2c openid / 群 openid） |
| `appId` / `appSecret` | QQ 机器人凭据；留空则从宿主 profile 的 `cordis.yml` 里读，不落仓库 |
| `seenPath` | seen 文件路径，留空用脚本默认值 |

## 测试

```sh
npm test          # node 重试/提交单测 + python 脚本落盘单测
npm run test:js   # 只跑 node
npm run test:py   # 只跑 python
```

## 注意

`privateOpenIds` 里存的是本人的 c2c openid，属于个人标识；仓库里留占位值，部署时按自己的 openid 覆盖。
