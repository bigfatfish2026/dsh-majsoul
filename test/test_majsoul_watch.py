#!/usr/bin/env python3
"""majsoul_watch.py 的 seen 落盘行为单测（python3 -m unittest）。

盯三条：
1. `--json` 只输出候选码，**不写 seen**（连跑两次，文件 md5 与条数都不变）；
2. `--commit` 原子合并：新码追加、已有码跳过、老记录（含 src/title 字段的老格式）原样保留；
3. `--commit` 幂等：重复提交同一批码，committed=0 且文件一个字节都不动。
"""
import hashlib
import importlib.util
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stdout, redirect_stderr

SCRIPT = os.path.expanduser("~/fatfish/majsoul_watch.py")
PYTHON = sys.executable
NEW_CODE = "Z8Q2M6T4W"

# 与线上 seen 同构：7 条，第一条是老脚本写的 src/title 格式，其余是 ts/from/bvid。
SEEN_FIXTURE = {
    "C7N4Q9H3V": {
        "ts": 1792773110,
        "src": "BV1BZn86qEXk",
        "title": "【雀魂】10月23号最新礼包兑换码随手拿~！",
    },
    "H3V9X2K7M": {"ts": 1792843610, "from": "雀魂麻将majsoul（官方）", "bvid": "BV1hGHA67Ent"},
    "J6M2W4R9P": {"ts": 1792933668, "from": "雀魂麻将majsoul（官方）", "bvid": "BV1V1HG62EB3"},
    "R9P4D2X7H": {"ts": 1794573001, "from": "南郊的许", "bvid": "BV1tcWz6EE7E"},
    "X2K7H6Q3N": {"ts": 1794659405, "from": "雀魂麻将majsoul（官方）", "bvid": "BV1cvsG6NEsH"},
    "W3Q6N4J9C": {"ts": 1794746402, "from": "南郊的许", "bvid": "BV1EisH6sEdk"},
    "V4J9C7Y2T": {"ts": 1795090803, "from": "南郊的许", "bvid": "BV1GPsh6MEef"},
}


def dump_fixture(path):
    with open(path, "w", encoding="utf-8") as f:
        json.dump(SEEN_FIXTURE, f, ensure_ascii=False, indent=1)


def read_json(path):
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def read_text(path):
    with open(path, encoding="utf-8") as f:
        return f.read()


def md5(path):
    with open(path, "rb") as f:
        return hashlib.md5(f.read()).hexdigest()


def load_module():
    spec = importlib.util.spec_from_file_location("majsoul_watch_under_test", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def fake_get(url, ck, ref="https://www.bilibili.com/"):
    """只回一条带新码的动态，别碰网络；评论区/搜索走空结果。"""
    if "feed/space" in url:
        return {
            "data": {
                "items": [
                    {
                        "modules": {
                            "module_author": {"pub_ts": int(__import__("time").time())},
                            "module_dynamic": {"desc": {"text": f"新码 {NEW_CODE} 手快"}},
                        }
                    }
                ]
            }
        }
    if "search/type" in url:
        return {"data": {"result": []}}
    return {"data": {}}


class JsonModeNoWrite(unittest.TestCase):
    def test_json_mode_does_not_touch_seen(self):
        module = load_module()
        module.cookie = lambda: ""
        module.get = fake_get
        with tempfile.TemporaryDirectory() as tmp:
            seen = os.path.join(tmp, "seen.json")
            dump_fixture(seen)
            before_md5 = md5(seen)
            before = module.load_seen(seen)

            outputs = []
            errors = []
            old_argv = sys.argv
            try:
                for _ in range(2):
                    sys.argv = ["majsoul_watch.py", "--json", "--seen", seen]
                    buf, err = io.StringIO(), io.StringIO()
                    with redirect_stdout(buf), redirect_stderr(err):
                        module.main()
                    outputs.append(buf.getvalue().strip())
                    errors.append(err.getvalue())
            finally:
                sys.argv = old_argv

            self.assertEqual(md5(seen), before_md5, "seen 的 md5 不能变")
            self.assertEqual(module.load_seen(seen), before, "seen 内容不能变")
            self.assertEqual(len(module.load_seen(seen)), 7, "条数仍是 7")
            self.assertEqual(outputs[0], outputs[1], "两次输出一致")
            self.assertEqual(json.loads(outputs[0])["codes"][0]["code"], NEW_CODE)
            self.assertEqual([p for p in os.listdir(tmp) if p.startswith(".majsoul-seen.")], [],
                             "不落盘就不该留临时文件")

    def test_dry_flag_still_accepted(self):
        module = load_module()
        module.cookie = lambda: ""
        module.get = fake_get
        with tempfile.TemporaryDirectory() as tmp:
            seen = os.path.join(tmp, "seen.json")
            dump_fixture(seen)
            old_argv = sys.argv
            try:
                sys.argv = ["majsoul_watch.py", "--json", "--dry", "--seen", seen, "--bogus-flag"]
                buf = io.StringIO()
                with redirect_stdout(buf), redirect_stderr(io.StringIO()):
                    module.main()
            finally:
                sys.argv = old_argv
            self.assertEqual(len(json.loads(buf.getvalue().strip())["codes"]), 1)
            self.assertEqual(len(read_json(seen)), 7)


class CommitMode(unittest.TestCase):
    def run_commit(self, seen, payload):
        return subprocess.run(
            [PYTHON, SCRIPT, "--commit", "--seen", seen],
            input=json.dumps(payload, ensure_ascii=False),
            text=True,
            capture_output=True,
            timeout=30,
        )

    def test_commit_appends_and_keeps_old_format(self):
        with tempfile.TemporaryDirectory() as tmp:
            seen = os.path.join(tmp, "seen.json")
            dump_fixture(seen)
            result = self.run_commit(
                seen,
                {"codes": [
                    {"code": NEW_CODE, "from": "南郊的许", "bvid": "BV1GPsh6MEef"},
                    {"code": "V4J9C7Y2T", "from": "南郊的许", "bvid": "BV1GPsh6MEef"},
                ]},
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            out = json.loads(result.stdout.strip())
            self.assertEqual(out["committed"], 1)
            self.assertEqual(out["added"], [NEW_CODE])
            self.assertEqual(out["skipped"], ["V4J9C7Y2T"])
            self.assertEqual(out["count"], 8)

            data = read_json(seen)
            self.assertEqual(len(data), 8)
            for code, meta in SEEN_FIXTURE.items():
                self.assertEqual(data[code], meta, f"{code} 的老记录不能被改")
            self.assertEqual(data[NEW_CODE]["from"], "南郊的许")
            self.assertEqual(data[NEW_CODE]["bvid"], "BV1GPsh6MEef")
            self.assertIsInstance(data[NEW_CODE]["ts"], int)

            raw = read_text(seen)
            self.assertEqual(raw, json.dumps(data, ensure_ascii=False, indent=1),
                             "格式必须与 json.dump(indent=1, ensure_ascii=False) 一致")
            self.assertIn("南郊的许", raw, "中文不转义")
            self.assertFalse(raw.endswith("\n"), "保持老文件结尾无换行")
            self.assertEqual([p for p in os.listdir(tmp) if p.startswith(".majsoul-seen.")], [],
                             "临时文件必须被 rename 掉，不能残留")

    def test_commit_is_idempotent(self):
        with tempfile.TemporaryDirectory() as tmp:
            seen = os.path.join(tmp, "seen.json")
            dump_fixture(seen)
            payload = {"codes": [{"code": NEW_CODE, "from": "南郊的许", "bvid": ""}]}
            first = self.run_commit(seen, payload)
            self.assertEqual(first.returncode, 0, first.stderr)
            after_first = md5(seen)
            second = self.run_commit(seen, payload)
            self.assertEqual(second.returncode, 0, second.stderr)
            out = json.loads(second.stdout.strip())
            self.assertEqual(out["committed"], 0)
            self.assertEqual(out["skipped"], [NEW_CODE])
            self.assertEqual(md5(seen), after_first, "重复提交不能改文件")
            self.assertEqual(len(read_json(seen)), 8)

    def test_commit_rejects_garbage(self):
        with tempfile.TemporaryDirectory() as tmp:
            seen = os.path.join(tmp, "seen.json")
            dump_fixture(seen)
            before = md5(seen)
            result = subprocess.run(
                [PYTHON, SCRIPT, "--commit", "--seen", seen],
                input="not json",
                text=True,
                capture_output=True,
                timeout=30,
            )
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("不是合法 JSON", result.stderr)
            self.assertEqual(md5(seen), before, "坏输入不能动 seen")


class ArgCompat(unittest.TestCase):
    def test_parse_args(self):
        module = load_module()
        default = module.parse_args([])
        self.assertEqual(default, {"json": False, "dry": False, "commit": False, "seen": module.SEEN})
        mixed = module.parse_args(["--json", "--dry", "--seen", "/tmp/x.json"])
        self.assertTrue(mixed["json"])
        self.assertTrue(mixed["dry"])
        self.assertEqual(mixed["seen"], "/tmp/x.json")
        self.assertEqual(module.parse_args(["--seen=/tmp/y.json"])["seen"], "/tmp/y.json")
        self.assertTrue(module.parse_args(["--commit"])["commit"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
