/**
 * QQ 凭据解析：与 dsh-qqbot 的 resolveEnv 同源。
 *
 * 为什么单独一个文件：dsh-majsoul 以前直接拿 profile 里 cordis.patch.yml 的
 * 字面量当密钥，而那份文件写的是 `appSecret: '__FROM_ENV__'`——把占位符发给
 * QQ 网关必然 100016 invalid appid or secret。dsh-qqbot 走的是
 * src/shared/utils.ts:158-163 的 resolveEnv：值非空、不等于 __FROM_ENV__、
 * 不以 process.env 开头才算明文，否则取 process.env[envKey] ?? ''。
 * 这里把同一套语义抄过来，作为本插件唯一的凭据解析实现（index.js 只调用）。
 *
 * 与 qqbot 的一处差别：它读的是 YAML 解析后的值，我们读的是正则抠出来的原文，
 * 所以先剥掉成对引号，`'__FROM_ENV__'` 和 `__FROM_ENV__` 才算同一个占位符。
 *
 * 边界：不读 .env.secrets，不做任何写操作，不在错误里带值。
 */
import fs from 'node:fs';

/** 配置里的占位符：真值在宿主进程环境变量里。 */
export const ENV_PLACEHOLDER = '__FROM_ENV__';
/** 与 dsh-qqbot 同一个环境变量名（src/index.ts:28-29）。 */
export const APPID_ENV = 'QQBOT_APPID';
export const SECRET_ENV = 'QQBOT_SECRET';

/** 剥掉成对的单/双引号（YAML 原文里的 'value'），并去掉首尾空白。 */
function stripQuotes(raw) {
  const text = String(raw ?? '').trim();
  const quoted = /^(['"])([\s\S]*)\1$/.exec(text);
  return quoted ? quoted[2].trim() : text;
}

/**
 * 解析一个配置值：明文原样返回，占位符/空/process.env 模板取环境变量。
 *
 * @param {string|undefined|null} configValue 配置里的原始值（可能带引号）
 * @param {string} envKey 回退用的环境变量名
 * @param {Record<string, string|undefined>} [env] 环境变量来源，默认 process.env
 * @returns {string} 明文或环境变量值；都没有时为空串
 */
export function resolveEnv(configValue, envKey, env = process.env) {
  const value = stripQuotes(configValue);
  if (value && value !== ENV_PLACEHOLDER && !value.startsWith('process.env')) return value;
  return env?.[envKey] ?? '';
}

/** 配置值是否本身就是明文（非空、非占位符、非 process.env 模板）。 */
function isExplicit(value) {
  const text = stripQuotes(value);
  return Boolean(text) && text !== ENV_PLACEHOLDER && !text.startsWith('process.env');
}

/** 从 profile 的 cordis.patch.yml 原文里抠 appId（纯数字）与 appSecret（首个 token）。 */
function grabAppId(text) {
  return /^[ \t]*appId:[ \t]*['"]?(\d+)['"]?/m.exec(text)?.[1] ?? '';
}

function grabAppSecret(text) {
  return /^[ \t]*appSecret:[ \t]*([^\s#]+)/m.exec(text)?.[1] ?? '';
}

/**
 * 读出一份可用的 QQ 凭据。
 *
 * 来源优先级（逐个字段）：显式配置的明文 > profile 文件里的字面量 > 环境变量。
 * 配置或文件里是空 / __FROM_ENV__ 时回退 process.env.QQBOT_APPID / QQBOT_SECRET。
 * 取不到就抛错，错误文案点名缺哪个变量，不带任何值。
 *
 * @param {{
 *   appId?: string,
 *   appSecret?: string,
 *   patchPath?: string,
 *   env?: Record<string, string|undefined>,
 *   readFile?: (path: string) => string,
 * }} [options]
 * @returns {{ appId: string, appSecret: string }}
 */
export function readCreds(options = {}) {
  const env = options.env ?? process.env;
  const readFile = options.readFile ?? ((path) => fs.readFileSync(path, 'utf8'));

  let rawAppId = options.appId;
  let rawSecret = options.appSecret;

  // 只有缺字段时才去碰 profile 文件：两个都配了明文就不做 IO。
  const needAppId = !isExplicit(rawAppId);
  const needSecret = !isExplicit(rawSecret);
  if ((needAppId || needSecret) && options.patchPath) {
    let text = '';
    try {
      text = readFile(options.patchPath);
    } catch {
      // 文件读不到不是致命错误：环境变量里可能本来就有值，交给下面的缺项检查报。
    }
    if (needAppId) rawAppId = grabAppId(text) || rawAppId;
    if (needSecret) rawSecret = grabAppSecret(text) || rawSecret;
  }

  const appId = resolveEnv(rawAppId, APPID_ENV, env);
  const appSecret = resolveEnv(rawSecret, SECRET_ENV, env);

  const missing = [];
  if (!appId) missing.push(APPID_ENV);
  if (!appSecret) missing.push(SECRET_ENV);
  if (missing.length) {
    throw new Error(
      `QQ 凭据缺失：${missing.join('、')}` +
        `（配置值为空或 '${ENV_PLACEHOLDER}'，对应环境变量未设置）`,
    );
  }
  return { appId, appSecret };
}
