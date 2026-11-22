/**
 * QQ 机器人发送：取 access_token + 发消息，最多 3 次尝试。
 *
 * 为什么不是一次：token 失效（如 100016 invalid appid or secret 这类网关抖动之外的
 * 临时错误）、网络超时都会让「码已经拿到但没发出去」。一次失败就放弃，码就等着下一轮
 * 由脚本重新吐出来——所以这里重试 1+2 次，间隔 2s / 4s，每次重试前强制重取 token。
 *
 * 依赖可注入（fetchImpl / sleep / readCreds / log），单测不用碰网络。
 * 失败的错误对象带 kind（token|http）、status、qqCode，日志里能直接看出错误码。
 */

const TOKEN_URL = 'https://bots.qq.com/app/getAppAccessToken';
const API_BASE = 'https://api.sgroup.qq.com';

/** 总尝试次数：1 次首发 + 2 次重试。 */
export const SEND_ATTEMPTS = 3;
/** 每次重试前的等待（毫秒），长度 = SEND_ATTEMPTS - 1。 */
export const RETRY_DELAYS_MS = [2000, 4000];

function clip(text, max = 120) {
  return String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

/**
 * 把 QQ 的错误响应折成一条带错误码的 Error。
 * QQ 网关的失败体长这样：{"code":100016,"message":"invalid appid or secret"}。
 */
function qqError(kind, status, body) {
  let qqCode;
  let qqMessage;
  const raw = String(body ?? '');
  try {
    const parsed = JSON.parse(raw);
    qqCode = parsed?.code;
    qqMessage = parsed?.message || parsed?.msg;
  } catch {
    /* 不是 JSON 就只留 HTTP 状态和截断正文 */
  }
  const bits = [];
  if (status) bits.push(`status=${status}`);
  if (qqCode !== undefined && qqCode !== null) bits.push(`qqcode=${qqCode}`);
  if (qqMessage) bits.push(`msg=${clip(qqMessage)}`);
  if (!qqMessage && raw) bits.push(`body=${clip(raw)}`);
  const error = new Error(`${kind} fail ${bits.join(' ') || 'unknown'}`);
  error.kind = kind;
  error.status = status;
  if (qqCode !== undefined) error.qqCode = qqCode;
  if (qqMessage) error.qqMessage = String(qqMessage);
  return error;
}

/**
 * @param {{
 *   fetchImpl?: typeof fetch,
 *   sleep?: (ms: number) => Promise<void>,
 *   log?: (line: string) => void,
 *   readCreds: () => { appId: string, appSecret: string },
 *   timeoutMs?: number,
 * }} options
 */
export function createSender(options = {}) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const log = options.log ?? (() => {});
  const readCreds = options.readCreds;
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 20000;
  if (typeof readCreds !== 'function') throw new Error('createSender 需要 readCreds');
  if (typeof fetchImpl !== 'function') throw new Error('createSender 需要 fetch');

  let token = '';
  let tokenExpireAt = 0;

  async function accessToken(force = false) {
    if (!force && token && Date.now() < tokenExpireAt) return token;
    const { appId, appSecret } = readCreds();
    const res = await fetchImpl(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ appId, clientSecret: appSecret }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = await res.text().catch(() => '');
    let data = {};
    try {
      data = JSON.parse(body);
    } catch {
      /* 非 JSON 响应交给下面的 qqError 报 */
    }
    if (!res.ok) throw qqError('token', res.status, body);
    if (!data.access_token) throw qqError('token', res.status, body);
    token = data.access_token;
    tokenExpireAt = Date.now() + Math.max(60, (data.expires_in ?? 7200) - 120) * 1000;
    return token;
  }

  async function postMessage(target, content, force) {
    const tk = await accessToken(force);
    const { appId } = readCreds();
    const url =
      target.kind === 'group'
        ? `${API_BASE}/v2/groups/${target.id}/messages`
        : `${API_BASE}/v2/users/${target.id}/messages`;
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        Authorization: `QQBot ${tk}`,
        'Content-Type': 'application/json',
        'X-Union-Appid': appId,
      },
      body: JSON.stringify({ content, msg_type: 0 }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw qqError('http', res.status, await res.text().catch(() => ''));
  }

  /**
   * 发一条消息，失败最多试 3 次。返回 { attempt }；三次都失败抛最后一次的错误。
   *
   * @param {{kind: 'c2c'|'group', id: string}} target
   * @param {string} content
   * @param {{code?: string}} [meta] 码值，仅用于日志，便于从日志追到具体哪个码没发出去
   */
  async function send(target, content, meta = {}) {
    const code = meta.code ? `code=${meta.code} ` : '';
    const where = `target=${target.kind}:${target.id}`;
    let lastError;
    for (let attempt = 1; attempt <= SEND_ATTEMPTS; attempt += 1) {
      if (attempt > 1) await sleep(RETRY_DELAYS_MS[attempt - 2]);
      try {
        // 首发用缓存 token；每次重试都强制重取，token 失效/过期都能自愈。
        await postMessage(target, content, attempt > 1);
        if (attempt > 1) log(`send ok ${code}${where} attempt=${attempt}/${SEND_ATTEMPTS}`);
        return { attempt };
      } catch (error) {
        lastError = error;
        log(`send attempt ${attempt}/${SEND_ATTEMPTS} fail ${code}${where} ${error?.message || error}`);
      }
    }
    const error = lastError ?? new Error('send fail unknown');
    error.attempts = SEND_ATTEMPTS;
    throw error;
  }

  return { send, accessToken };
}
