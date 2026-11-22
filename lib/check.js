/**
 * 一拍巡检的编排：扫码 → 逐个收件人发送（重试在 lib/send.js）→ 有成功才提交 seen。
 *
 * 关键约定：**只有至少一个收件人真的收到了，才把码提交进 seen**。
 * 三次尝试全失败就只写日志，码留在候选状态，下一轮巡检脚本还会把它吐出来。
 * 旧实现是脚本先落盘再发送，发送失败码就永久消失（2026-11-19 V4J9C7Y2T 就是这么丢的）。
 *
 * 依赖全注入（runScan / send / commit / log / formatCodes / now），单测不用碰网络和宿主。
 */

/**
 * @param {{
 *   runScan: () => Promise<Array<{code: string, from?: string, bvid?: string}>>,
 *   send: (target: {kind: 'c2c'|'group', id: string}, content: string, meta?: {code?: string}) => Promise<unknown>,
 *   commit: (codes: Array<{code: string, from?: string, bvid?: string}>) => Promise<any>,
 *   privateOpenIds?: string[],
 *   groupOpenIds?: string[],
 *   formatCodes: (codes: Array<{code: string, from?: string, bvid?: string}>) => string,
 *   log?: (line: string) => void,
 *   now?: () => number,
 *   alert?: boolean,
 *   alertCooldownMs?: number,
 * }} options
 */
export function createChecker(options) {
  const {
    runScan,
    send,
    commit,
    privateOpenIds = [],
    groupOpenIds = [],
    formatCodes,
    log = () => {},
    now = () => Date.now(),
    alert = true,
    alertCooldownMs = 3600000,
  } = options;
  if (typeof runScan !== 'function') throw new Error('createChecker 需要 runScan');
  if (typeof send !== 'function') throw new Error('createChecker 需要 send');
  if (typeof commit !== 'function') throw new Error('createChecker 需要 commit');
  if (typeof formatCodes !== 'function') throw new Error('createChecker 需要 formatCodes');

  let running = false;
  let lastFailureAt = 0;

  function targets() {
    return [
      ...privateOpenIds.map((id) => ({ kind: 'c2c', id })),
      ...groupOpenIds.map((id) => ({ kind: 'group', id })),
    ];
  }

  async function checkNow() {
    if (running) return { skipped: 'busy' };
    running = true;
    let codeList = '';
    try {
      const codes = await runScan();
      if (!codes.length) {
        log('no new code');
        return { codes: 0, sent: 0 };
      }
      codeList = codes.map((c) => c.code).join(',');
      const text = formatCodes(codes);
      const list = targets();
      let sent = 0;
      const failed = [];
      for (const target of list) {
        try {
          await send(target, text, { code: codeList });
          sent += 1;
        } catch (error) {
          failed.push(`${target.kind}:${target.id}`);
          log(
            `send give up code=${codeList} target=${target.kind}:${target.id} attempts=${
              error?.attempts ?? '?'
            } err=${error?.message || error}`,
          );
        }
      }

      let committed;
      let commitError;
      if (sent > 0) {
        try {
          const result = await commit(codes.map((c) => ({ code: c.code, from: c.from, bvid: c.bvid })));
          committed = result?.committed;
          log(`seen committed ${committed ?? '?'}/${codes.length} code=${codeList}`);
        } catch (error) {
          // 码已经发出去了，下一轮会重复推一次——比「永久丢码」轻，但要留痕。
          commitError = error?.message || String(error);
          log(`seen commit fail code=${codeList}: ${commitError}`);
        }
      } else {
        log(`seen not committed code=${codeList} sent=0/${list.length}，等下一轮重扫`);
      }

      log(`pushed ${codes.length} codes: ${codeList} sent=${sent}/${list.length}`);
      if (sent === 0) {
        const error = new Error(
          `全部收件人发送失败（${failed.join(',')}）；码 ${codeList} 未提交 seen`,
        );
        error.code = 'ALL_TARGETS_FAILED';
        throw error;
      }
      return { codes: codes.length, sent, failed, committed, commitError };
    } catch (error) {
      const message = error?.message || String(error);
      log(`check fail: ${message}`);
      if (alert && now() - lastFailureAt > alertCooldownMs) {
        lastFailureAt = now();
        const alertText = `🐟 雀魂码巡检失败${codeList ? `（码 ${codeList}）` : ''}：${message.slice(0, 160)}`;
        try {
          for (const id of privateOpenIds) {
            await send({ kind: 'c2c', id }, alertText, { code: codeList || 'alert' });
          }
          log(`alert sent code=${codeList || '-'}`);
        } catch (alertError) {
          // 告警和码推送共用同一个 token，token 挂了就只剩本地日志。
          log(
            `alert undeliverable code=${codeList || '-'} err=${
              alertError?.message || alertError
            }（与码推送同一 token）`,
          );
        }
      }
      return { error: message, codes: 0, sent: 0 };
    } finally {
      running = false;
    }
  }

  return { checkNow };
}
