/**
 * lib/check.js 的提交时机单测：发送全失败不提交 seen，第二次成功只提交一次。
 *
 * 用真 createSender + 假网关，把「重试 → 提交」这条链整段跑通；commit 用 spy 替身，
 * 不去碰 python（脚本侧的落盘行为在 test/test_majsoul_watch.py 里单测）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSender } from '../lib/send.js';
import { createChecker } from '../lib/check.js';

const CODE = 'V4J9C7Y2T';
const TOKEN_URL_PART = 'getAppAccessToken';

function resp(status, body) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return { ok: status >= 200 && status < 300, status, text: async () => text, json: async () => JSON.parse(text) };
}

function harness(options = {}) {
  const calls = { token: 0, message: 0 };
  const sent = [];
  const fetchImpl = async (url, init) => {
    if (url.includes(TOKEN_URL_PART)) {
      calls.token += 1;
      return resp(200, { access_token: 'tk', expires_in: 7200 });
    }
    calls.message += 1;
    sent.push(JSON.parse(init.body).content);
    return options.message ? options.message(calls.message) : resp(200, { id: `m${calls.message}` });
  };
  const logs = [];
  const sleeps = [];
  const commits = [];
  const sender = createSender({
    readCreds: () => ({ appId: '10000001', appSecret: 'secret-in-test' }),
    fetchImpl,
    sleep: async (ms) => sleeps.push(ms),
    log: (line) => logs.push(line),
  });
  const checker = createChecker({
    runScan: async () => [{ code: CODE, from: '南郊的许', bvid: 'BV1GPsh6MEef' }],
    send: (target, content, meta) => sender.send(target, content, meta),
    commit: async (codes) => {
      commits.push(codes);
      return { committed: codes.length };
    },
    privateOpenIds: ['U1'],
    groupOpenIds: [],
    formatCodes: (codes) => `🐟 ${codes.map((c) => c.code).join(',')}`,
    log: (line) => logs.push(line),
    alert: options.alert ?? false,
  });
  return { checker, logs, sleeps, commits, calls, sent };
}

test('发送三次全失败：不提交 seen，日志含码值/错误码/尝试次数', async () => {
  const { checker, logs, commits, calls } = harness({
    message: () => resp(401, { code: 11244, message: 'no permission' }),
  });

  const result = await checker.checkNow();

  assert.ok(result.error, '这一拍要报失败');
  assert.match(result.error, new RegExp(CODE));
  assert.equal(commits.length, 0, '没发出去就绝不提交 seen');
  assert.equal(calls.message, 3, '共 3 次尝试');
  const attempts = logs.filter((line) => line.includes('send attempt'));
  assert.equal(attempts.length, 3);
  assert.ok(attempts.every((line) => line.includes(`code=${CODE}`)));
  assert.match(logs.join('\n'), /seen not committed code=V4J9C7Y2T/);
  assert.match(logs.join('\n'), /send give up code=V4J9C7Y2T .*attempts=3/);
  assert.match(logs.join('\n'), /check fail: .*V4J9C7Y2T.*未提交 seen/s);
});

test('第二次尝试成功：只提交一次 seen，提交的就是这个码', async () => {
  const { checker, logs, commits, calls } = harness({
    message: (n) => (n === 1 ? resp(502, 'upstream bad gateway') : resp(200, { id: 'm2' })),
  });

  const result = await checker.checkNow();

  assert.equal(result.sent, 1);
  assert.equal(result.codes, 1);
  assert.equal(commits.length, 1, '一次巡检只提交一次');
  assert.deepEqual(commits[0], [{ code: CODE, from: '南郊的许', bvid: 'BV1GPsh6MEef' }]);
  assert.equal(calls.message, 2);
  assert.match(logs.join('\n'), /seen committed 1\/1 code=V4J9C7Y2T/);
  assert.match(logs.join('\n'), /pushed 1 codes: V4J9C7Y2T sent=1\/1/);
});

test('无新码：不发送也不提交', async () => {
  const { checker, commits, calls, logs } = harness();
  const empty = createChecker({
    runScan: async () => [],
    send: async () => {},
    commit: async () => {
      commits.push('nope');
    },
    privateOpenIds: ['U1'],
    formatCodes: (codes) => String(codes),
    log: (line) => logs.push(line),
    alert: false,
  });
  const result = await empty.checkNow();
  assert.deepEqual(result, { codes: 0, sent: 0 });
  assert.equal(calls.message, 0);
  assert.equal(commits.length, 0);
  assert.match(logs.join('\n'), /no new code/);
  void checker;
});

test('发送全失败且开告警：告警也带码值，送不出去只剩本地日志', async () => {
  const { checker, logs } = harness({
    message: () => resp(401, { code: 100016, message: 'invalid appid or secret' }),
    alert: true,
  });

  const result = await checker.checkNow();

  assert.ok(result.error);
  assert.match(logs.join('\n'), /alert undeliverable code=V4J9C7Y2T/);
  assert.match(logs.join('\n'), /qqcode=100016/);
});
