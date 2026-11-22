/**
 * lib/creds.js 的凭据来源单测（node --test，桩掉 fetch，不碰网络）。
 *
 * 盯四条：
 * 1. 带引号的占位符 `'__FROM_ENV__'` 与裸占位符、空值一样，都算「没配」；
 * 2. 命中占位符时回退 process.env.QQBOT_APPID / QQBOT_SECRET；
 * 3. env 缺值时报错文案点名缺的变量（不出现配置值本身）；
 * 4. 回退出来的凭据能直接喂给 send.js——取 token 的 body 里 appId 与 env 一致。
 *
 * 测试里的 secret 全是编的假值，不读 .env.secrets，也不打印真值。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { APPID_ENV, SECRET_ENV, resolveEnv, readCreds } from '../lib/creds.js';
import { createSender } from '../lib/send.js';

const FAKE_APPID = '10000001';
const FAKE_SECRET = 'fake-secret-for-test';

/** 与线上 qqbot patch 同构：appId 明文带引号，appSecret 是带引号占位符 + 行尾注释。 */
const PATCH_TEXT = [
  '# QQ 机器人凭据（测试夹具）',
  '- id: im-qqbot',
  '  config:',
  "    appId: '1905918172'",
  "    appSecret: '__FROM_ENV__' # 真值在环境变量里",
  '',
].join('\n');

function patchFile(text = PATCH_TEXT) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'majsoul-creds-'));
  const file = path.join(dir, 'cordis.patch.yml');
  fs.writeFileSync(file, text, 'utf8');
  return file;
}

function resp(status, body) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return { ok: status >= 200 && status < 300, status, text: async () => text };
}

test('带引号的占位符 / 裸占位符 / 空值 都回退到环境变量', () => {
  const env = { [SECRET_ENV]: FAKE_SECRET, [APPID_ENV]: FAKE_APPID };
  assert.equal(resolveEnv("'__FROM_ENV__'", SECRET_ENV, env), FAKE_SECRET);
  assert.equal(resolveEnv('"__FROM_ENV__"', SECRET_ENV, env), FAKE_SECRET);
  assert.equal(resolveEnv('__FROM_ENV__', SECRET_ENV, env), FAKE_SECRET);
  assert.equal(resolveEnv('', SECRET_ENV, env), FAKE_SECRET);
  assert.equal(resolveEnv(undefined, SECRET_ENV, env), FAKE_SECRET);
});

test('明文原样使用，process.env 模板当占位符', () => {
  const env = { [SECRET_ENV]: FAKE_SECRET };
  assert.equal(resolveEnv('plain-secret', SECRET_ENV, env), 'plain-secret');
  assert.equal(resolveEnv("'plain-secret'", SECRET_ENV, env), 'plain-secret');
  assert.equal(resolveEnv('process.env.OTHER', SECRET_ENV, env), FAKE_SECRET);
});

test('配置是占位符：appId 取 profile 明文，secret 回退 env', () => {
  const file = patchFile();
  const creds = readCreds({
    appId: '',
    appSecret: '__FROM_ENV__',
    patchPath: file,
    env: { [APPID_ENV]: FAKE_APPID, [SECRET_ENV]: FAKE_SECRET },
  });
  assert.equal(creds.appId, '1905918172', 'profile 里的明文 appId 优先于 env');
  assert.equal(creds.appSecret, FAKE_SECRET, '占位符 secret 回退到 env');
});

test('配置全空、profile 里 appId 明文 + secret 占位：appId 用文件，secret 用 env', () => {
  const creds = readCreds({
    appId: '',
    appSecret: '',
    patchPath: patchFile(),
    env: { [SECRET_ENV]: FAKE_SECRET },
  });
  assert.equal(creds.appId, '1905918172');
  assert.equal(creds.appSecret, FAKE_SECRET);
});

test('配置两处都是明文：不读 profile 文件', () => {
  const creds = readCreds({
    appId: '12345678',
    appSecret: 'plain-secret',
    patchPath: '/nonexistent/cordis.patch.yml',
    readFile: () => {
      throw new Error('不该读文件');
    },
    env: {},
  });
  assert.equal(creds.appId, '12345678');
  assert.equal(creds.appSecret, 'plain-secret');
});

test('env 缺 secret：报错点名 QQBOT_SECRET，且不带配置值', () => {
  assert.throws(
    () =>
      readCreds({
        appSecret: '__FROM_ENV__',
        patchPath: patchFile(),
        env: { [APPID_ENV]: FAKE_APPID },
      }),
    (error) => {
      assert.match(error.message, /QQBOT_SECRET/);
      assert.doesNotMatch(error.message, /1905918172/, '报错不能带出值');
      assert.doesNotMatch(error.message, new RegExp(FAKE_SECRET));
      return true;
    },
  );
});

test('env 缺 appId：报错点名 QQBOT_APPID', () => {
  assert.throws(
    () => readCreds({ patchPath: patchFile(PATCH_TEXT.replace("appId: '1905918172'", 'appId: __FROM_ENV__')), env: { [SECRET_ENV]: FAKE_SECRET } }),
    /QQBOT_APPID/,
  );
});

test('profile 文件读不到：只靠 env 也能拿到凭据', () => {
  const creds = readCreds({
    patchPath: '/nonexistent/cordis.patch.yml',
    env: { [APPID_ENV]: FAKE_APPID, [SECRET_ENV]: FAKE_SECRET },
  });
  assert.equal(creds.appId, FAKE_APPID);
  assert.equal(creds.appSecret, FAKE_SECRET);
});

test('回退出的凭据喂给 send.js：取 token 的 body 里 appId 与 env 一致', async () => {
  const env = { [APPID_ENV]: FAKE_APPID, [SECRET_ENV]: FAKE_SECRET };
  // 配置与 profile 两处都写占位符：唯一来源就是 env。
  const placeholderPatch = patchFile(
    PATCH_TEXT.replace("appId: '1905918172'", "appId: '__FROM_ENV__'"),
  );
  let tokenBody;
  const sender = createSender({
    readCreds: () => readCreds({ appSecret: '__FROM_ENV__', patchPath: placeholderPatch, env }),
    fetchImpl: async (url, init) => {
      if (!url.includes('getAppAccessToken')) throw new Error(`unexpected url ${url}`);
      tokenBody = JSON.parse(init.body);
      return resp(200, { access_token: 'tk', expires_in: 7200 });
    },
    sleep: async () => {},
  });
  await sender.accessToken();
  assert.equal(tokenBody.appId, FAKE_APPID);
  assert.equal(tokenBody.clientSecret, FAKE_SECRET);
  assert.equal(tokenBody.clientSecret, env[SECRET_ENV], 'clientSecret 就是 env 里的那个');
});
