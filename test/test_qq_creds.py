#!/usr/bin/env python3
"""majsoul_watch.py 的 QQ 凭据解析单测（python3 -m unittest）。

盯四条：
1. 带引号占位符 `'__FROM_ENV__'`、裸占位符、空值、`process.env*` 模板都算「没配」；
2. 命中占位符时回退 os.environ 的 QQBOT_APPID / QQBOT_SECRET；
3. 缺值时报错点名缺的变量，文案里不出现任何配置值；
4. push() 用回退出的凭据拼请求：取 token 的 body 里 appId 与 env 一致（urlopen 桩掉，不碰网络）。

夹具里的 secret 全是编的假值，不读 .env.secrets，也不打印真值。
"""
import importlib.util
import json
import os
import sys
import tempfile
import unittest
from unittest.mock import patch

SCRIPT = os.path.expanduser("~/fatfish/majsoul_watch.py")

FAKE_APPID = "10000001"
FAKE_SECRET = "fake-secret-for-test"

# 与线上 qqbot patch 同构：appId 明文带引号，appSecret 是带引号占位符 + 行尾注释。
PATCH_TEXT = """# QQ 机器人凭据（测试夹具）
- id: im-qqbot
  config:
    appId: '1905918172'
    appSecret: '__FROM_ENV__' # 真值在环境变量里
"""

PLACEHOLDER_PATCH = PATCH_TEXT.replace("appId: '1905918172'", "appId: '__FROM_ENV__'")


def load_module():
    spec = importlib.util.spec_from_file_location("majsoul_watch_creds_under_test", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def write_patch(text):
    """写到临时文件，返回路径；调用方负责临时目录生命周期。"""
    fd, path = tempfile.mkstemp(prefix="qqbot-patch-", suffix=".yml")
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(text)
    return path


class ResolveEnvSemantics(unittest.TestCase):
    def setUp(self):
        self.module = load_module()
        self.env = {"QQBOT_APPID": FAKE_APPID, "QQBOT_SECRET": FAKE_SECRET}

    def test_placeholder_variants_fall_back_to_env(self):
        with patch.dict(os.environ, self.env, clear=True):
            for raw in ("'__FROM_ENV__'", '"__FROM_ENV__"', "__FROM_ENV__", "", None):
                self.assertEqual(
                    self.module.resolve_env(raw, "QQBOT_SECRET"), FAKE_SECRET, f"raw={raw!r}"
                )

    def test_plaintext_wins(self):
        with patch.dict(os.environ, self.env, clear=True):
            self.assertEqual(self.module.resolve_env("plain-secret", "QQBOT_SECRET"), "plain-secret")
            self.assertEqual(self.module.resolve_env("'plain-secret'", "QQBOT_SECRET"), "plain-secret")

    def test_process_env_template_is_placeholder(self):
        with patch.dict(os.environ, self.env, clear=True):
            self.assertEqual(self.module.resolve_env("process.env.OTHER", "QQBOT_SECRET"), FAKE_SECRET)

    def test_missing_env_yields_empty(self):
        with patch.dict(os.environ, {}, clear=True):
            self.assertEqual(self.module.resolve_env("__FROM_ENV__", "QQBOT_SECRET"), "")


class QQCreds(unittest.TestCase):
    def setUp(self):
        self.module = load_module()
        self.env = {"QQBOT_APPID": FAKE_APPID, "QQBOT_SECRET": FAKE_SECRET}

    def test_placeholder_secret_falls_back_to_env(self):
        path = write_patch(PATCH_TEXT)
        try:
            with patch.dict(os.environ, self.env, clear=True):
                appid, secret = self.module.qq_creds(path)
            self.assertEqual(appid, "1905918172", "profile 里的明文 appId 优先")
            self.assertEqual(secret, FAKE_SECRET, "占位符 secret 回退到 env")
        finally:
            os.remove(path)

    def test_both_fields_from_env_when_patch_is_placeholder(self):
        path = write_patch(PLACEHOLDER_PATCH)
        try:
            with patch.dict(os.environ, self.env, clear=True):
                appid, secret = self.module.qq_creds(path)
            self.assertEqual(appid, FAKE_APPID)
            self.assertEqual(secret, FAKE_SECRET)
        finally:
            os.remove(path)

    def test_missing_secret_names_env_var(self):
        path = write_patch(PATCH_TEXT)
        try:
            with patch.dict(os.environ, {"QQBOT_APPID": FAKE_APPID}, clear=True):
                with self.assertRaises(SystemExit) as ctx:
                    self.module.qq_creds(path)
            message = str(ctx.exception)
            self.assertIn("QQBOT_SECRET", message)
            self.assertNotIn("1905918172", message, "报错不能带出值")
            self.assertNotIn(FAKE_SECRET, message)
        finally:
            os.remove(path)

    def test_missing_patch_and_env_reports_both_vars(self):
        with patch.dict(os.environ, {}, clear=True):
            with self.assertRaises(SystemExit) as ctx:
                self.module.qq_creds("/nonexistent/cordis.patch.yml")
        message = str(ctx.exception)
        self.assertIn("QQBOT_APPID", message)
        self.assertIn("QQBOT_SECRET", message)


class PushUsesResolvedCreds(unittest.TestCase):
    def test_push_body_appid_matches_env(self):
        module = load_module()
        real_qq_creds = module.qq_creds
        path = write_patch(PLACEHOLDER_PATCH)
        calls = []

        class FakeResponse:
            def __init__(self, payload):
                self._payload = payload

            def read(self):
                return json.dumps(self._payload).encode()

        def fake_urlopen(req, timeout=20):
            calls.append(req)
            if "getAppAccessToken" in req.full_url:
                return FakeResponse({"access_token": "tk", "expires_in": 7200})
            return FakeResponse({})

        try:
            with patch.dict(os.environ, {"QQBOT_APPID": FAKE_APPID, "QQBOT_SECRET": FAKE_SECRET}, clear=True):
                with patch.object(module.urllib.request, "urlopen", fake_urlopen):
                    with patch.object(module, "qq_creds", lambda: real_qq_creds(path)):
                        module.push("hi")
        finally:
            os.remove(path)

        token_req = calls[0]
        token_body = json.loads(token_req.data.decode())
        self.assertEqual(token_body["appId"], FAKE_APPID, "取 token 的 appId 与 env 一致")
        self.assertEqual(token_body["clientSecret"], FAKE_SECRET)
        sent_headers = {k.lower(): v for k, v in calls[1].headers.items()}
        self.assertEqual(sent_headers["x-union-appid"], FAKE_APPID)


if __name__ == "__main__":
    unittest.main()
