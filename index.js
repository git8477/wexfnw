'use strict';

/**
 * 猫爪源引导壳（CommonJS）。
 *
 * 客户端照旧 require 本文件并调用 exports.start(config) / exports.stop()。
 * 每次 start() 会读取远程配置，按配置里的 url / md5 下载真正的 index.js（并行 Range 下载），
 * 校验 md5 后 require，并把 start/stop 转发给真身。
 *
 * 远程配置支持两种形式（同目录的 config.example.json 有示例）：
 *  1) 直接就是配置：{ "url": "...", "md5": "...", "size": 6847011, "threads": 8 }
 *  2) 挂在现有配置对象下面：{ "catpaw": { ...同上... } }
 * 其中 url / md5 必填；size（字节）和 threads（1~16，默认 8）可选。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');

// 读取远程配置的固定地址。配置地址变化时只需要改这个常量，不需要改逻辑。
const CONFIG_URL = 'http://upload.baicanuc.cn/ossfiles/1768320816/nodejs.txt';

// 远程配置不可用，或者里面还没有 catpaw 字段时，用这个内置版本兜底。
const FALLBACK = {
  url: 'https://oss4liview.moji.com/thd_file/2026/12/16/d21e1e45b1d403d511cb5212d821c2b0.jpg',
  md5: 'cc4b77c11395a37ce222e363ecb7cfd1',
  size: 6847011,
  threads: 8
};

let cacheDir = '';
const DEFAULT_THREADS = 8;
const MAX_THREADS = 16;
const MIN_PARALLEL_SIZE = 512 * 1024;
const MIN_PART_SIZE = 256 * 1024;

const CONFIG_TIMEOUT = 5000;
const HEAD_TIMEOUT = 8000;
const RANGE_TIMEOUT = 20000;
const SINGLE_TIMEOUT = 25000;
const UA = 'catpaw-shell/1.0';

// 兼容直接 node index.js 运行；客户端里一般由引擎调用 start/stop。
const IS_AUTOSTART =
  process.env.CATVOD_DISABLE_AUTOSTART !== '1' &&
  typeof globalThis.catServerFactory !== 'function' &&
  /(?:^|[\\/])index\.js$/i.test(process.argv[1] || '');

// 壳自己负责启动，避免真身 bundle 在 require 时又自动启动一次。
if (IS_AUTOSTART) process.env.CATVOD_DISABLE_AUTOSTART = '1';

let realModule = null;
let loadedFile = '';

function discard(res) {
  res.on('error', () => {});
  res.resume();
}

function abortResponse(res) {
  res.on('error', () => {});
  res.destroy();
}

function request(url, options = {}, redirects = 4) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(url);
    } catch (_) {
      return reject(new Error(`catpaw-shell: 非法 URL: ${url}`));
    }

    const lib = parsed.protocol === 'https:' ? https : parsed.protocol === 'http:' ? http : null;
    if (!lib) return reject(new Error(`catpaw-shell: 不支持的协议: ${parsed.protocol}`));

    const requestOptions = {
      method: options.method || 'GET',
      headers: Object.assign(
        { 'User-Agent': UA, 'Accept-Encoding': 'identity' },
        options.headers || {}
      ),
      timeout: options.timeout || 30000
    };
    if (options.signal) requestOptions.signal = options.signal;

    const req = lib.request(parsed, requestOptions, (res) => {
      const code = res.statusCode || 0;
      if (code >= 300 && code < 400 && res.headers.location && redirects > 0) {
        res.resume();
        const next = new URL(res.headers.location, parsed).toString();
        request(next, options, redirects - 1).then(resolve, reject);
        return;
      }
      resolve({ res, req, url: parsed.toString() });
    });
    req.on('timeout', () => req.destroy(new Error('catpaw-shell: 请求超时')));
    req.on('error', reject);
    req.end();
  });
}

function readAll(res) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    res.on('data', (chunk) => chunks.push(chunk));
    res.on('end', () => resolve(Buffer.concat(chunks)));
    res.on('error', reject);
    res.on('aborted', () => reject(new Error('catpaw-shell: 响应中断')));
  });
}

function md5Of(data) {
  return crypto.createHash('md5').update(data).digest('hex');
}

function normalizeConfig(value) {
  if (!value || typeof value !== 'object') throw new Error('配置不是 JSON 对象');

  let parsedUrl;
  try {
    parsedUrl = new URL(String(value.url || ''));
  } catch (_) {
    throw new Error('配置缺少合法 url');
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new Error('配置 url 只支持 http/https');
  }

  const md5 = String(value.md5 || '').trim().toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(md5)) throw new Error('配置 md5 必须是 32 位十六进制');

  let size = Number(value.size);
  if (!Number.isSafeInteger(size) || size <= 0) size = 0;

  let threads = Number(value.threads);
  if (!Number.isInteger(threads) || threads < 1) threads = DEFAULT_THREADS;
  threads = Math.min(threads, MAX_THREADS);

  return { url: parsedUrl.toString(), md5, size, threads };
}

async function fetchRemoteConfig() {
  const separator = CONFIG_URL.includes('?') ? '&' : '?';
  const url = `${CONFIG_URL}${separator}_=${Date.now()}`;
  const { res } = await request(url, { timeout: CONFIG_TIMEOUT });

  if (res.statusCode !== 200) {
    abortResponse(res);
    throw new Error(`配置 HTTP ${res.statusCode}`);
  }

  const text = (await readAll(res)).toString('utf8').replace(/^\uFEFF/, '');
  const parsed = JSON.parse(text);
  const value = parsed && parsed.catpaw && typeof parsed.catpaw === 'object' ? parsed.catpaw : parsed;
  return normalizeConfig(value);
}

async function probeSize(url) {
  const { res, url: finalUrl } = await request(url, { method: 'HEAD', timeout: HEAD_TIMEOUT });
  try {
    if (res.statusCode !== 200) throw new Error(`HEAD HTTP ${res.statusCode}`);
    const size = Number(res.headers['content-length']);
    if (!Number.isSafeInteger(size) || size <= 0) throw new Error('HEAD 没有有效 Content-Length');
    return { size, url: finalUrl };
  } finally {
    discard(res);
  }
}

function callOrEmpty(fn) {
  try {
    return fn();
  } catch (_) {
    return '';
  }
}

function getCacheDir() {
  if (cacheDir) return cacheDir;

  const bases = [
    process.env.CATPAW_CACHE_DIR,
    process.env.NODE_PATH,
    typeof __dirname === 'string' ? __dirname : '',
    callOrEmpty(() => process.cwd()),
    process.env.TMPDIR,
    process.env.TEMP,
    process.env.TMP,
    callOrEmpty(() => os.tmpdir()),
    process.env.HOME,
    callOrEmpty(() => os.homedir())
  ];
  const tried = [];

  for (const base of bases) {
    if (!base) continue;
    const dir = path.join(base, '.catpaw-real');
    if (tried.includes(dir)) continue;
    tried.push(dir);
    try {
      fs.mkdirSync(dir, { recursive: true });
      const probe = path.join(
        dir,
        `.probe-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`
      );
      fs.writeFileSync(probe, '');
      try {
        fs.rmSync(probe, { force: true });
      } catch (_) {
        // 探测文件删除失败不影响目录可用
      }
      cacheDir = dir;
      return dir;
    } catch (_) {
      // 当前目录不可写，继续试下一个
    }
  }

  throw new Error(`catpaw-shell: 没有可写的缓存目录（尝试过: ${tried.join(', ')}）`);
}

function tempFile() {
  return path.join(
    getCacheDir(),
    `.download-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.tmp`
  );
}

function cleanOld(keep) {
  try {
    const dir = getCacheDir();
    for (const name of fs.readdirSync(dir)) {
      if (!/^real-[0-9a-f]{32}\.cjs$/.test(name)) continue;
      const file = path.join(dir, name);
      if (file !== keep) fs.rmSync(file, { force: true });
    }
  } catch (_) {
    // 清理失败不影响使用
  }
}

function finalizeFile(tmp, md5) {
  const file = path.join(getCacheDir(), `real-${md5}.cjs`);
  if (fs.existsSync(file)) {
    fs.rmSync(tmp, { force: true });
  } else {
    try {
      fs.renameSync(tmp, file);
    } catch (error) {
      if (!fs.existsSync(file)) throw error;
      fs.rmSync(tmp, { force: true });
    }
  }
  cleanOld(file);
  return file;
}

function saveResponse(res, tmp) {
  return new Promise((resolve, reject) => {
    const out = fs.createWriteStream(tmp);
    const hash = crypto.createHash('md5');
    let settled = false;

    const fail = (error) => {
      if (settled) return;
      settled = true;
      res.destroy();
      out.destroy();
      fs.rm(tmp, { force: true }, () => {});
      reject(error);
    };

    res.on('data', (chunk) => hash.update(chunk));
    res.on('error', fail);
    res.on('aborted', () => fail(new Error('catpaw-shell: 下载中断')));
    res.on('close', () => {
      if (!res.complete) fail(new Error('catpaw-shell: 下载不完整'));
    });
    out.on('error', fail);
    res.on('end', () => {
      if (settled) return;
      const md5 = hash.digest('hex');
      out.end(() => {
        if (settled) return;
        settled = true;
        resolve(md5);
      });
    });
    res.pipe(out);
  });
}

function storeBuffer(data, expectedMd5) {
  const md5 = md5Of(data);
  if (md5 !== expectedMd5) {
    throw new Error(`真身 md5 不匹配（配置 ${expectedMd5}，实际 ${md5}）`);
  }
  const tmp = tempFile();
  try {
    fs.writeFileSync(tmp, data);
    return finalizeFile(tmp, md5);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
}

async function downloadSingle(url, expectedMd5) {
  const { res } = await request(url, { timeout: SINGLE_TIMEOUT });
  if (res.statusCode !== 200) {
    abortResponse(res);
    throw new Error(`下载真身 HTTP ${res.statusCode}`);
  }
  const tmp = tempFile();
  const md5 = await saveResponse(res, tmp);
  if (md5 !== expectedMd5) {
    fs.rmSync(tmp, { force: true });
    throw new Error(`真身 md5 不匹配（配置 ${expectedMd5}，实际 ${md5}）`);
  }
  return finalizeFile(tmp, md5);
}

async function fetchRange(url, start, end, signal) {
  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (signal && signal.aborted) throw new Error('并行下载已取消');
    try {
      const { res } = await request(url, {
        timeout: RANGE_TIMEOUT,
        signal,
        headers: { Range: `bytes=${start}-${end}` }
      });

      if (res.statusCode !== 206) {
        abortResponse(res);
        const error = new Error(`Range HTTP ${res.statusCode}`);
        error.noRetry = true;
        throw error;
      }

      const contentRange = String(res.headers['content-range'] || '');
      const match = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(contentRange);
      if (match && (Number(match[1]) !== start || Number(match[2]) !== end)) {
        abortResponse(res);
        const error = new Error('Content-Range 不匹配');
        error.noRetry = true;
        throw error;
      }

      const buffer = await readAll(res);
      if (buffer.length !== end - start + 1) {
        const error = new Error('Range 数据长度不符');
        error.noRetry = true;
        throw error;
      }
      return buffer;
    } catch (error) {
      lastError = error;
      if (error.noRetry || (signal && signal.aborted)) throw error;
    }
  }
  throw lastError || new Error('Range 下载失败');
}

async function downloadRanges(url, size, threads) {
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const signal = controller ? controller.signal : undefined;
  const tasks = [];

  for (let i = 0; i < threads; i++) {
    const start = Math.floor((size * i) / threads);
    const end = Math.floor((size * (i + 1)) / threads) - 1;
    tasks.push(fetchRange(url, start, end, signal));
  }

  try {
    const parts = await Promise.all(tasks);
    const data = Buffer.concat(parts);
    if (data.length !== size) throw new Error('并行下载总长度不符');
    return data;
  } catch (error) {
    if (controller) controller.abort();
    throw error;
  }
}

async function ensureRealFile(config) {
  const dir = getCacheDir();
  const file = path.join(dir, `real-${config.md5}.cjs`);
  if (fs.existsSync(file)) return file;

  let url = config.url;
  let size = config.size;
  if (!size) {
    try {
      const probed = await probeSize(url);
      url = probed.url;
      size = probed.size;
    } catch (_) {
      // 探测不到大小就走单连接
    }
  }

  if (size && config.threads > 1 && size > MIN_PARALLEL_SIZE) {
    const parts = Math.min(config.threads, Math.max(1, Math.ceil(size / MIN_PART_SIZE)));
    if (parts > 1) {
      try {
        const data = await downloadRanges(url, size, parts);
        return storeBuffer(data, config.md5);
      } catch (error) {
        console.warn(`[catpaw-shell] 并行下载失败，改用单连接: ${error.message}`);
      }
    }
  }

  return downloadSingle(url, config.md5);
}

async function getRealModule() {
  let config;
  try {
    config = await fetchRemoteConfig();
  } catch (error) {
    console.warn(`[catpaw-shell] 读取远程配置失败，使用内置版本: ${error.message}`);
    if (realModule) return realModule;
    config = normalizeConfig(FALLBACK);
  }

  const file = await ensureRealFile(config);
  if (realModule && loadedFile === file) return realModule;

  const mod = require(file);
  if (!mod || typeof mod.start !== 'function') {
    throw new Error('catpaw-shell: 真身 index.js 没有导出 start()');
  }
  realModule = mod;
  loadedFile = file;
  return mod;
}

async function start(clientConfig) {
  const mod = await getRealModule();
  return mod.start(clientConfig);
}

async function stop() {
  if (realModule && typeof realModule.stop === 'function') return realModule.stop();
}

module.exports = { start, stop };

if (IS_AUTOSTART) {
  start().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
