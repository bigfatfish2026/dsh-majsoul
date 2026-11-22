/**
 * lib/send.js 的重试单测：桩掉 fetch 与 sleep，不碰网络。
 *
 * 盯三条：
 * 1. 发送连续失败 → 恰好 3 次尝试，间隔 2000/4000，日志每条都带码值和 QQ 错误码；
 * 2. 第二次成功 → 只重试一次，等待只有 2000ms；
 * 3. token 获取失败（invalid appid or secret 那种）也算可重试，且重试前重新取 token。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSender, SEND_ATTEMPTS, RETRY_DELAYS_MS } from '../lib/send.js';

const TOKEN_URL_PART = 'getAppAccessToken';
const CODE = 'V4J9C7Y2T';

function resp(status, body) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => text,
    json: async () => JSON.parse(text),
  };
}

/** 可控的假网关：token 与消息分别计数，按剧本返回。 */
function fakeGateway(script) {
  const calls = { token: 0, message: 0 };
  const fetchImpl = async (url) => {
    if (url.includes(TOKEN_URL_PART)) {
      calls.token += 1;
      return script.token(calls.token);
    }
    calls.message += 1;
    return script.message(calls.message);
  };
  return { calls, fetchImpl };
}

function setup(script) {
  const gateway = fakeGateway(script);
  const logs = [];
  const sleeps = [];
  const sender = createSender({
    readCreds: () => ({ appId: '10000001', appSecret: 'secret-in-test' }),
    fetchImpl: gateway.fetchImpl,
    sleep: async (ms) => sleeps.push(ms),
    log: (line) => logs.push(line),
  });
  return { sender, logs, sleeps, calls: gateway.calls };
}

test('发送连续失败：3 次尝试、间隔 2s/4s、日志带码值与错误码', async () => {
  const { sender, logs, sleeps, calls } = setup({
    token: () => resp(200, { access_token: 'tk', expires_in: 7200 }),
    message: () => resp(401, { code: 11244, message: 'no permission' }),
  });

  await assert.rejects(
    sender.send({ kind: 'c2c', id: 'U1' }, 'hi', { code: CODE }),
    /http fail/,
  );

  assert.equal(SEND_ATTEMPTS, 3);
  assert.deepEqual(sleeps, RETRY_DELAYS_MS);
  assert.deepEqual(sleeps, [2000, 4000]);
  assert.equal(calls.message, 3, '消息接口恰好试 3 次');
  assert.equal(calls.token, 3, '每次重试前重新取 token');

  const attempts = logs.filter((line) => line.includes('send attempt'));
  assert.equal(attempts.length, 3, '日志里留三条尝试记录');
  assert.match(attempts[0], /send attempt 1\/3 fail/);
  assert.match(attempts[0], new RegExp(`code=${CODE}`));
  assert.match(attempts[0], /target=c2c:U1/);
  assert.match(attempts[0], /status=401/);
  assert.match(attempts[0], /qqcode=11244/);
  assert.match(attempts[2], /send attempt 3\/3 fail/);
});

test('发送第二次成功：只重试一次、只等 2s', async () => {
  const { sender, logs, sleeps, calls } = setup({
    token: () => resp(200, { access_token: 'tk', expires_in: 7200 }),
    message: (n) =>
      n === 1 ? resp(502, { code: 500, message: 'bad gateway' }) : resp(200, { id: 'm1' }),
  });

  const result = await sender.send({ kind: 'group', id: 'G1' }, 'hi', { code: CODE });

  assert.equal(result.attempt, 2);
  assert.deepEqual(sleeps, [2000]);
  assert.equal(calls.message, 2);
  assert.equal(calls.token, 2);
  assert.equal(logs.filter((line) => line.includes('send attempt')).length, 1);
  assert.match(logs.join('\n'), /send ok code=V4J9C7Y2T target=group:G1 attempt=2\/3/);
});

test('token 获取失败可重试：重试前重新取 token，第二次成功', async () => {
  const { sender, logs, sleeps, calls } = setup({
    token: (n) =>
      n === 1
        ? resp(200, { code: 100016, message: 'invalid appid or secret' })
        : resp(200, { access_token: 'tk', expires_in: 7200 }),
    message: () => resp(200, { id: 'm2' }),
  });

  const result = await sender.send({ kind: 'c2c', id: 'U1' }, 'hi', { code: CODE });

  assert.equal(result.attempt, 2);
  assert.deepEqual(sleeps, [2000]);
  assert.equal(calls.token, 2, 'token 失败后必须重取，不能用缓存');
  assert.equal(calls.message, 1);
  assert.match(logs[0], /send attempt 1\/3 fail/);
  assert.match(logs[0], /token fail/);
  assert.match(logs[0], /qqcode=100016/);
  assert.match(logs[0], /invalid appid or secret/);
});

test('HTTP 200 但缺 access_token：当 token 失败处理，不静默往下发', async () => {
  const { sender, logs, calls } = setup({
    token: () => resp(200, { code: 100016, message: 'invalid appid or secret' }),
    message: () => resp(200, { id: 'never' }),
  });

  await assert.rejects(sender.send({ kind: 'c2c', id: 'U1' }, 'hi'), /token fail/);
  assert.equal(calls.token, 3);
  assert.equal(calls.message, 0, '没拿到 token 就不该打消息接口');
  assert.equal(logs.filter((line) => line.includes('send attempt')).length, 3);
});
