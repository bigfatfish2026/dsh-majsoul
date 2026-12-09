/**
 * dsh-majsoul — 雀魂礼品码巡检
 *
 * 定时（默认 10 分钟）跑一遍刮码脚本，把新码推到 QQ 私聊，可选推到群。
 *
 * 分工：
 *  - 刮码本体还是 majsoul_watch.py（它要读 Firefox 的 cookies.sqlite，Node 侧没这驱动）；
 *    插件用 `--json` 模式调它，只拿「新码列表」，不再让脚本自己推送。
 *  - 插件负责：定时、QQ 发送（最多 3 次尝试）、群/私聊分发、失败告警、发成功后提交 seen。
 *  - seen 的提交时机很关键：脚本 `--json` 只吐候选码、不落盘，插件在至少一个收件人
 *    发送成功后调 `--commit` 才写 seen。发送失败三次就只写日志，码留给下一轮重扫。
 *
 * 群聊收件人靠 groupOpenIds 配置；主动消息受平台配额限制，发失败会写日志并降级为只发私聊。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import z from '@deepseek-ai/schemastery';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { attachServiceWatch, createTickDriver } from './tick-driver.js';
import { createSender } from './send.js';
import { commitSeen } from './commit.js';
import { createChecker } from './check.js';
import { readCreds } from './creds.js';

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

const PROFILE_PATCH = path.join(os.homedir(), '.dsh/profiles/qqbot/cordis.patch.yml');

export const Config = z.object({
  enabled: z.boolean().default(true),
  intervalMinutes: z.number().step(1).min(1).default(10),
  startDelaySeconds: z.number().step(1).min(0).default(90),
  scriptPath: z.string().default(path.join(os.homedir(), 'fatfish/majsoul_watch.py')),
  python: z.string().default('/usr/bin/python3'),
  privateOpenIds: z.array(z.string()).default(['0123456789ABCDEF0123456789ABCDEF']),
  groupOpenIds: z.array(z.string()).default([]),
  maxCodes: z.number().step(1).min(1).max(20).default(6),
  appId: z.string().default(''),
  appSecret: z.string().default(''),
  /** seen 文件路径；留空 = 用脚本自己的默认值 ~/fatfish/majsoul-seen.json。 */
  seenPath: z.string().default(''),
  logPath: z.string().default(path.join(os.homedir(), 'fatfish/logs/majsoul.log')),
});

export function apply(ctx, config) {
  const cfg = { ...config };
  const logger = ctx.logger ?? console;

  function log(line) {
    try {
      fs.mkdirSync(path.dirname(cfg.logPath), { recursive: true });
      fs.appendFileSync(cfg.logPath, `${new Date().toISOString()} ${line}\n`);
    } catch {
      /* 日志写不进去也不能影响巡检 */
    }
  }

  /**
   * QQ 凭据的唯一来源：config 明文优先；空 / __FROM_ENV__ 回退 process.env.QQBOT_APPID /
   * QQBOT_SECRET，和 dsh-qqbot 的 resolveEnv 同一口径（dsh-qqbot/src/shared/utils.ts:158-163）。
   * profile 的 cordis.patch.yml 只用来补「配置里没写的字面量」——那份文件里 appSecret 是
   * '__FROM_ENV__'，以前直接当密钥发出去就是 100016。抠文件只在这一个函数里做。
   * TODO(宿主接口)：等宿主提供 profile/凭据接口后，这里换成一次读取，正则删掉。
   */
  function readProfileCreds() {
    return readCreds({
      appId: cfg.appId,
      appSecret: cfg.appSecret,
      patchPath: PROFILE_PATCH,
    });
  }

  // 发送（取 token + 3 次尝试）全在 lib/send.js：重试间隔 2s/4s，每次重试重取 token。
  const sender = createSender({ readCreds: readProfileCreds, log });

  /** 脚本参数：--seen 只在配置了 seenPath 时才传，默认路径仍归脚本自己管。 */
  function scriptArgs(...extra) {
    const args = [cfg.scriptPath, ...extra];
    if (cfg.seenPath) args.push('--seen', cfg.seenPath);
    return args;
  }

  function runScan() {
    return new Promise((resolve, reject) => {
      execFile(
        cfg.python,
        scriptArgs('--json'),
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

  // 一拍巡检：扫 → 发（带重试）→ 至少一个收件人成功才提交 seen，全失败只留日志。
  const checker = createChecker({
    runScan,
    send: (target, content, meta) => sender.send(target, content, meta),
    commit: (codes) =>
      commitSeen({
        python: cfg.python,
        scriptPath: cfg.scriptPath,
        seenPath: cfg.seenPath || undefined,
        codes,
        env: { ...process.env },
      }),
    privateOpenIds: cfg.privateOpenIds,
    groupOpenIds: cfg.groupOpenIds,
    formatCodes: format,
    log,
  });

  const checkNow = () => checker.checkNow();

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
              scriptArgs('--json', '--dry'),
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
        const commitNote = result.commitError ? `（seen 提交失败：${result.commitError}，下一轮会重复推一次）` : '';
        return {
          text: `推到 ${result.sent} 个会话：${result.codes} 个新码${failed}${commitNote}`,
          codes: [],
        };
      },
    }),
  );

  logger.info?.(`majsoul watcher ready (every ${cfg.intervalMinutes} min, ${cfg.privateOpenIds.length} c2c + ${cfg.groupOpenIds.length} group targets)`);
}
