/**
 * dsh-majsoul — 雀魂礼品码巡检
 *
 * 定时（默认 10 分钟）跑一遍刮码脚本，把新码推到 QQ 私聊，可选推到群。
 *
 * 分工：
 *  - 刮码本体还是 majsoul_watch.py（它要读 Firefox 的 cookies.sqlite，Node 侧没这驱动）；
 *    插件用 `--json` 模式调它，只拿「新码列表」，不再让脚本自己推送。
 *  - 插件负责：定时、去重（交给脚本的 seen 文件）、QQ 发送、群/私聊分发、失败告警。
 *
 * 群聊收件人靠 groupOpenIds 配置；主动消息受平台配额限制，发失败会写日志并降级为只发私聊。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import z from '@deepseek-ai/schemastery';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { attachServiceWatch, createTickDriver } from './tick-driver.js';

export const name = 'dsh-majsoul';
export const inject = ['tools'];

/** 定时只换驱动源：dsh-timer 的 schedule 发这个 topic 的 tick。 */
const TICK_TOPIC = 'majsoul.watch.tick';
const TICK_RULE_ID = 'majsoul.watch';
const TICK_SUBSCRIBER_ID = 'dsh-majsoul.watch';

/**
 * 从 ctx 上摸一个服务：events / schedule 都是惰性探测，不写进 inject。
 * 硬 inject 缺服务会让整个插件不 apply——只为一个 tick 来源不值。
 */
function probed(ctx, name) {
  const getter = ctx.get;
  if (typeof getter !== 'function') return undefined;
  try {
    const found = getter.call(ctx, name);
    return found === undefined || found === null ? undefined : found;
  } catch {
    return undefined;
  }
}

const PROFILE_PATCH = '~/.dsh/profiles/qqbot/cordis.patch.yml';
const TOKEN_URL = 'https://bots.qq.com/app/getAppAccessToken';
const API_BASE = 'https://api.sgroup.qq.com';

export const Config = z.object({
  enabled: z.boolean().default(true),
  intervalMinutes: z.number().step(1).min(1).default(10),
  startDelaySeconds: z.number().step(1).min(0).default(90),
  scriptPath: z.string().default('~/fatfish/majsoul_watch.py'),
  python: z.string().default('/usr/bin/python3'),
  privateOpenIds: z.array(z.string()).default(['64532D871A10E466D163FD001524AD83']),
  groupOpenIds: z.array(z.string()).default([]),
  maxCodes: z.number().step(1).min(1).max(20).default(6),
  appId: z.string().default(''),
  appSecret: z.string().default(''),
  logPath: z.string().default('~/fatfish/logs/majsoul.log'),
});

export function apply(ctx, config) {
  const cfg = { ...config };
  const logger = ctx.logger ?? console;
  let token = '';
  let tokenExpireAt = 0;
  let running = false;
  let lastFailureAt = 0;

  function log(line) {
    try {
      fs.mkdirSync(path.dirname(cfg.logPath), { recursive: true });
      fs.appendFileSync(cfg.logPath, `${new Date().toISOString()} ${line}\n`);
    } catch {
      /* 日志写不进去也不能影响巡检 */
    }
  }

  /**
   * QQ 凭据的唯一来源：config 明文优先，否则从宿主 profile 的 cordis.patch.yml 里正则抠。
   * 抠 profile 这件事只在这一个函数里做，别处别再 exec 这个文件。
   * TODO(宿主接口)：等宿主提供 profile/凭据接口后，这里换成一次读取，正则删掉。
   */
  function readProfileCreds() {
    if (cfg.appId && cfg.appSecret) return { appId: cfg.appId, appSecret: cfg.appSecret };
    const text = fs.readFileSync(PROFILE_PATCH, 'utf8');
    const appId = /appId:\s*'?(\d+)'?/.exec(text)?.[1];
    const appSecret = /appSecret:\s*(\S+)/.exec(text)?.[1];
    if (!appId || !appSecret) throw new Error('QQ 凭据没找到');
    return { appId, appSecret };
  }

  async function accessToken(force = false) {
    if (!force && token && Date.now() < tokenExpireAt) return token;
    const { appId, appSecret } = readProfileCreds();
    const res = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ appId, clientSecret: appSecret }),
      signal: AbortSignal.timeout(20000),
    });
    const data = await res.json();
    if (!data.access_token) throw new Error(`取 token 失败: ${JSON.stringify(data).slice(0, 200)}`);
    token = data.access_token;
    tokenExpireAt = Date.now() + Math.max(60, (data.expires_in ?? 7200) - 120) * 1000;
    return token;
  }

  async function send(target, content) {
    const sendOnce = async (force) => {
      const tk = await accessToken(force);
      const { appId } = readProfileCreds();
      const url =
        target.kind === 'group'
          ? `${API_BASE}/v2/groups/${target.id}/messages`
          : `${API_BASE}/v2/users/${target.id}/messages`;
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `QQBot ${tk}`,
          'Content-Type': 'application/json',
          'X-Union-Appid': appId,
        },
        body: JSON.stringify({ content, msg_type: 0 }),
        signal: AbortSignal.timeout(20000),
      });
      return res;
    };
    let res = await sendOnce(false);
    if (res.status === 401) res = await sendOnce(true);
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`${target.kind} ${target.id} 发送失败 ${res.status}: ${body.slice(0, 200)}`);
    }
  }

  function runScan() {
    return new Promise((resolve, reject) => {
      execFile(
        cfg.python,
        [cfg.scriptPath, '--json'],
        {
          timeout: 120000,
          maxBuffer: 4 * 1024 * 1024,
          env: { ...process.env, MAJSOUL_JSON: '1' },
        },
        (error, stdout, stderr) => {
          if (stderr) log(`scan stderr: ${String(stderr).trim().slice(0, 400)}`);
          if (error) return reject(new Error(`刮码脚本失败: ${error.message}`));
          try {
            const data = JSON.parse(String(stdout).trim() || '{}');
            resolve(Array.isArray(data.codes) ? data.codes : []);
          } catch (err) {
            reject(new Error(`刮码输出不是 JSON: ${String(stdout).slice(0, 200)}`));
          }
        },
      );
    });
  }

  function format(codes) {
    const lines = ['🐟 雀魂礼品码'];
    for (const item of codes.slice(0, cfg.maxCodes)) {
      lines.push(`${item.code}｜${item.from ?? '未知'}`);
      if (item.bvid) lines.push(`https://www.bilibili.com/video/${item.bvid}`);
    }
    return lines.join('\n');
  }

  async function checkNow() {
    if (running) return { skipped: 'busy' };
    running = true;
    try {
      const codes = await runScan();
      if (!codes.length) {
        log('no new code');
        return { codes: 0, sent: 0 };
      }
      const text = format(codes);
      const targets = [
        ...cfg.privateOpenIds.map((id) => ({ kind: 'c2c', id })),
        ...cfg.groupOpenIds.map((id) => ({ kind: 'group', id })),
      ];
      let sent = 0;
      const failed = [];
      for (const target of targets) {
        try {
          await send(target, text);
          sent += 1;
        } catch (error) {
          failed.push(`${target.kind}:${target.id}`);
          log(`send fail ${target.kind} ${target.id}: ${error?.message || error}`);
        }
      }
      log(`pushed ${codes.length} codes: ${codes.map((c) => c.code).join(',')} sent=${sent}/${targets.length}`);
      if (sent === 0) throw new Error(`全部收件人发送失败（${failed.join(',')}）`);
      return { codes: codes.length, sent, failed };
    } catch (error) {
      const message = error?.message || String(error);
      log(`check fail: ${message}`);
      if (Date.now() - lastFailureAt > 3600000) {
        lastFailureAt = Date.now();
        try {
          for (const id of cfg.privateOpenIds) await send({ kind: 'c2c', id }, `🐟 雀魂码巡检失败：${message.slice(0, 160)}`);
        } catch {
          /* 连告警都发不出去就只剩日志了 */
        }
      }
      return { error: message };
    } finally {
      running = false;
    }
  }

  // ── 定时：dsh-timer 的 majsoul.watch.tick 优先，拿不到就自己数分钟 ──
  // 启动延时是技术性的（等 cookies / 网络就位），保留；延时到点先查一次，
  // 再把拍子交给驱动源：schedule 可用就注册 majsoul.watch、停掉自己的 setInterval，
  // 注册/订阅任何一步失败都退回自己的定时器（startNative）。
  const periodMs = Math.max(60, cfg.intervalMinutes * 60) * 1000;
  let nativeTimer;
  let tickClosed = false;

  function startNative() {
    if (tickClosed || nativeTimer !== undefined) return;
    if (driver.mode() === 'tick') return;
    nativeTimer = setInterval(() => void driver.onPoll(), periodMs);
    if (typeof nativeTimer.unref === 'function') nativeTimer.unref();
  }

  function stopNative() {
    if (nativeTimer === undefined) return;
    clearInterval(nativeTimer);
    nativeTimer = undefined;
  }

  const driver = createTickDriver({
    topic: TICK_TOPIC,
    ruleId: TICK_RULE_ID,
    subscriberId: TICK_SUBSCRIBER_ID,
    everyMs: periodMs,
    port: {
      pulse: () => checkNow(),
      drive: (source) => {
        if (source === 'tick') stopNative();
        else startNative();
      },
    },
    events: () => probed(ctx, 'events'),
    schedule: () => probed(ctx, 'schedule'),
    tag: 'majsoul',
    info: log,
    warn: log,
  });

  ctx.effect(() => {
    if (!cfg.enabled) return () => {};
    const first = setTimeout(() => {
      if (tickClosed) return;
      void checkNow();
      startNative();
      driver.reconcile();
    }, Math.max(0, cfg.startDelaySeconds) * 1000);
    if (typeof first.unref === 'function') first.unref();
    return () => {
      tickClosed = true;
      clearTimeout(first);
      stopNative();
      driver.dispose();
    };
  });

  // schedule 服务一就绪就重挂规则，不用等下一拍原生定时器轮询。
  // 监听器内部整只包了 try/catch：events 的 emit 不兜错，冒出去会弄挂 timer 的 apply。
  ctx.effect(() => {
    if (!cfg.enabled) return () => {};
    const off = attachServiceWatch(ctx, driver, { tag: 'majsoul', warn: log });
    return () => off();
  });

  ctx.tools?.register(
    defineTool({
      name: 'majsoul_check',
      description:
        'Run the Majsoul gift-code scan now. With dryRun it reports the codes without sending or marking them seen; otherwise it pushes new codes to the configured QQ targets.',
      parameters: {
        dryRun: { type: 'boolean', description: 'Only scan and list codes; do not send or mark as seen.' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            text: { type: 'string', required: true },
            codes: { type: 'array', items: { type: 'string' } },
          },
        },
        render: (_args, value) => [{ type: 'text', text: value.text }],
      },
      async execute(args) {
        if (args?.dryRun) {
          const codes = await new Promise((resolve) => {
            execFile(
              cfg.python,
              [cfg.scriptPath, '--json', '--dry'],
              { timeout: 120000, maxBuffer: 4 * 1024 * 1024 },
              (error, stdout) => {
                if (error) return resolve(`刮码失败: ${error.message}`);
                try {
                  resolve(JSON.parse(String(stdout).trim() || '{}').codes ?? []);
                } catch {
                  resolve(`刮码输出异常: ${String(stdout).slice(0, 200)}`);
                }
              },
            );
          });
          if (typeof codes === 'string') return { text: codes };
          return codes.length
            ? { text: `新码 ${codes.length} 个：${codes.map((c) => c.code).join(', ')}`, codes: codes.map((c) => c.code) }
            : { text: '没有新码', codes: [] };
        }
        const result = await checkNow();
        if (result.error) return { text: `巡检失败：${result.error}` };
        if (result.skipped) return { text: '上一轮还没跑完，跳过' };
        if (!result.codes) return { text: '没有新码' };
        const failed = result.failed?.length ? `（失败：${result.failed.join(',')}）` : '';
        return {
          text: `推到 ${result.sent} 个会话：${result.codes} 个新码${failed}`,
          codes: [],
        };
      },
    }),
  );

  logger.info?.(`majsoul watcher ready (every ${cfg.intervalMinutes} min, ${cfg.privateOpenIds.length} c2c + ${cfg.groupOpenIds.length} group targets)`);
}
