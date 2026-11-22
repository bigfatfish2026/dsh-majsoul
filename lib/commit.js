/**
 * 把「已经发成功」的码提交给 majsoul_watch.py 落盘。
 *
 * 为什么绕回 python：seen 文件的读写、格式、原子替换都在脚本侧实现（--commit），
 * Node 这层只负责把码传过去，避免两处各写一套 JSON 格式互相打架。
 */
import { execFile } from 'node:child_process';

const DEFAULT_TIMEOUT_MS = 30000;

/**
 * @param {{
 *   python: string,
 *   scriptPath: string,
 *   seenPath?: string,
 *   codes: Array<{ code: string, from?: string, bvid?: string }>,
 *   timeoutMs?: number,
 *   env?: NodeJS.ProcessEnv,
 *   execFileImpl?: typeof execFile,
 * }} options
 * @returns {Promise<{ committed?: number, added?: string[], skipped?: string[], count?: number }>}
 */
export function commitSeen(options) {
  const {
    python,
    scriptPath,
    seenPath,
    codes,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    env,
    execFileImpl = execFile,
  } = options;
  const args = [scriptPath, '--commit'];
  if (seenPath) args.push('--seen', seenPath);
  return new Promise((resolve, reject) => {
    const child = execFileImpl(
      python,
      args,
      { timeout: timeoutMs, maxBuffer: 1024 * 1024, env },
      (error, stdout, stderr) => {
        if (error) {
          const tail = String(stderr || '').trim().slice(0, 200);
          reject(new Error(`提交 seen 失败: ${error.message}${tail ? ` stderr=${tail}` : ''}`));
          return;
        }
        try {
          resolve(JSON.parse(String(stdout).trim() || '{}'));
        } catch {
          resolve({ raw: String(stdout).trim() });
        }
      },
    );
    // --commit 从 stdin 读码表，别把码塞进 argv（会撞长度/转义）。
    child.stdin?.end(JSON.stringify({ codes }));
  });
}
