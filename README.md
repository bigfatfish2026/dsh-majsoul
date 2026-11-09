# dsh-majsoul

雀魂（麻将）礼品码巡检：定时去 bilibili 刮官方发的兑换码，新的就推到 QQ 私聊和群。

## 工具

| 工具 | 干什么 |
|---|---|
| `majsoul_check(dryRun?)` | 立刻扫一遍。`dryRun` 只列出码，不发、不记已读 |

## 机制

- 每 `intervalMinutes` 分钟扫一次（启动后先等 `startDelaySeconds`，错开开机那阵的负载）
- 周期优先由 dsh-timer 的规则 `majsoul.watch`（topic `majsoul.watch.tick`）驱动；dsh-timer / events 不在、注册被拒或 tick 断流时退回自己的 `setInterval`，不会静默停扫
- 已推送过的码记在 `seenPath` 的 json 里，重启不重复推
- 发送走 QQ 机器人 API（`bots.qq.com` 取 access_token → v2 消息接口），目标可以是 c2c 私聊或群
- 抓取失败时给私聊发一条失败通知，别让巡检静默死掉

## 配置（cordis.patch.yml）

| 键 | 说明 |
|---|---|
| `enabled` | 总开关 |
| `intervalMinutes` / `startDelaySeconds` | 扫描周期与启动延迟 |
| `privateOpenIds` / `groupOpenIds` | 推送目标（c2c openid / 群 openid） |
| `appId` / `appSecret` | QQ 机器人凭据；留空则从宿主 profile 的 `cordis.yml` 里读，不落仓库 |

## 注意

`privateOpenIds` 里存的是本人的 c2c openid，属于个人标识；仓库保持 private。
