// 快手无水印解析下载站（Cloudflare Pages 单文件 Worker）
// 根目录放 _worker.js：/api/* 走这里，其余走 env.ASSETS 静态资源
// 解析通道：RedFoxHub /story/api/parseWork/videoDownload/kuaishou（主）
//          + 快手分享页 HTML 提取 srcNoMark（兜底，无需 key）
// 需要环境变量 REDFOX_API_KEY（与其他解析站共用同一个 key）
// 限流必须绑定 PARSE_DB，FEEDBACK_KV 仅用于非关键统计。
// TURNSTILE_SITE_KEY 提供给页面。未配置 TURNSTILE_SECRET_KEY 时拒绝解析，除非显式禁用。

const REDFOX_BASE = 'https://redfox.hk';
const UA_MOBILE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const UA_PC =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

/* ================= 安全辅助：IP 归一 / CORS 白名单 / 跳转逐跳校验 ================= */
// 限流用的 IP 键：IPv4 原样；IPv6 归一到 /64（同一用户通常独占一个 /64，换后 64 位就能拿新配额）
// BEGIN shared/backend/admission.js
function ipLimitKey(ip) { return networkKey(String(ip || '').trim()); }
// ================= 原子频控（D1 rate_counter，和微博站共用同一张表） =================
// 每 IP（IPv6 按 /64）每个北京时间自然日最多成功解析 30 次。
// 调用上游前原子记录 60 秒冷却，拿到结果后再原子增加成功次数。
// D1 出错 / 超过 2 秒：直接拒绝（503「服务繁忙，请稍后再试」），不再退回 KV。
// 缺少 PARSE_DB 同样拒绝；本地测试需提供 D1，预览不再回退 KV。
const RL_COOLDOWN_SECS = 60;
const RL_DAILY_LIMIT = 30;
// Use the Beijing admission day even if settlement crosses midnight.
// SQLite comparisons require a finite bound. Keep counters and cooldowns intact.
function christmasUnlimited(day) {
  return day >= '2026-12-25' && day <= '2027-01-01';
}
function parseLimit(day) {
  return christmasUnlimited(day) ? Number.MAX_SAFE_INTEGER : RL_DAILY_LIMIT;
}

const RL_TIMEOUT_MS = 2000;
function rlDate(now = Date.now()) {
  return new Date(now + 8 * 3600 * 1000).toISOString().slice(0, 10);
}
function withTimeout(p, ms) {
  let t;
  return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error('timeout')), ms); })]).finally(() => clearTimeout(t));
}
const RL_BUSY = { ok: false, status: 503, msg: '服务繁忙，请稍后再试' };
function rlDeny(now, last, used, limit = RL_DAILY_LIMIT, cooldownSecs = RL_COOLDOWN_SECS) {
  const reset = Math.ceil((86400000 - ((now + 8 * 3600000) % 86400000)) / 1000);
  const wait = Math.max(0, Math.ceil((last + cooldownSecs * 1000 - now) / 1000));
  if (used >= limit) return { ok: false, status: 429, retryAfter: Math.max(reset, wait), msg: '今日解析次数已用完（' + limit + ' 次），明天再来吧' };
  if (cooldownSecs > 0 && wait > 0) {
    return { ok: false, status: 429, retryAfter: wait, msg: '解析太频繁，请 ' + wait + ' 秒后再试' };
  }
  return null;
}
async function rateTake(env, site, rawIp, renew = false) {
  const ip = ipLimitKey(rawIp);
  if (!ip) return RL_BUSY;
  const now = Date.now();
  const limit = parseLimit(rlDate(now));
  const prefix = site + ':' + ip + ':';
  const k = prefix + rlDate(now);
  // A verified one-time ticket spends neither a new slot nor the user's cooldown.
  if (renew && env?.PARSE_DB?.prepare) return { ok: true, key: k, admittedAt: now };
  const cutoff = now - RL_COOLDOWN_SECS * 1000;
  const lowerKey = prefix + rlDate(cutoff);
  const upperKey = prefix + '~'; // 日期后缀为 ISO 格式，此主键范围只查同一网络。
  const db = env && env.PARSE_DB;
  if (db && typeof db.prepare === 'function') {
    try {
      const got = await withTimeout(db.prepare(
        'INSERT INTO rate_counter (k, n, last, exp) SELECT ?, 0, ?, ? WHERE NOT EXISTS ' +
        '(SELECT 1 FROM rate_counter WHERE k >= ? AND k < ? AND last > ?) ' +
        'ON CONFLICT(k) DO UPDATE SET last = excluded.last WHERE rate_counter.n < ? RETURNING n'
      ).bind(k, now, now + 2 * 86400000, lowerKey, upperKey, cutoff, limit).first(), RL_TIMEOUT_MS);
      if (got) return { ok: true, key: k, admittedAt: now };
      const cur = await withTimeout(db.prepare(
        'SELECT (SELECT n FROM rate_counter WHERE k = ?) AS n, MAX(last) AS last FROM rate_counter WHERE k >= ? AND k < ?'
      ).bind(k, lowerKey, upperKey).first(), RL_TIMEOUT_MS);
      return rlDeny(now, Number(cur && cur.last) || 0, Number(cur && cur.n) || 0, limit) || { ok: false, status: 429, retryAfter: 1, msg: '解析太频繁，请稍后再试' };
    } catch (e) { return RL_BUSY; } // D1 挂了 / 超时：拒绝，不退回 KV
  }
  return RL_BUSY; // Missing D1 is a configuration failure, including public previews.
}
async function rateConfirm(env, { key, admittedAt }) {
  try {
    const row = await withTimeout(env.PARSE_DB.prepare(
      'UPDATE rate_counter SET n = n + 1 WHERE k = ? AND n < ? RETURNING n'
    ).bind(key, parseLimit(rlDate(admittedAt))).first(), RL_TIMEOUT_MS);
    if (row) return { ok: true };
    const now = Date.now();
    const limit = parseLimit(rlDate(admittedAt));
    const denied = rlDeny(now, 0, limit, limit);
    if (rlDate(now) !== rlDate(admittedAt)) denied.retryAfter = 1;
    return denied;
  } catch { return RL_BUSY; }
}

function parseRateError(rate) {
  const response = json({ ok: false, error: rate.msg }, rate.status);
  if (rate.retryAfter) response.headers.set('Retry-After', String(rate.retryAfter));
  return response;
}
// END shared/backend/admission.js

// BEGIN shared/backend/turnstile.js
// Without a secret, parsing is disabled unless TURNSTILE_DISABLED is explicit.
function turnstileDisabled(env) {
  return /^(1|true|yes|on)$/i.test(String(env?.TURNSTILE_DISABLED || '').trim());
}
async function siteVerify(token, secret, request) {
  const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ secret, response: token, remoteip: request.headers.get('cf-connecting-ip') || '' }),
    signal: AbortSignal.timeout(10000),
    redirect: 'manual',
  });
  return response.ok ? response.json() : null;
}
async function verifyTurnstile(token, secret, request, hostname) {
  if (typeof token !== 'string' || !token || token.length > 2048) return false;
  try {
    const result = await siteVerify(token, secret, request);
    return result?.success === true && result.hostname === hostname;
  } catch { return false; }
}
async function turnstileGate(env, request, url, token = request.headers.get('X-Turnstile-Token')) {
  const secret = (env.TURNSTILE_SECRET_KEY || '').trim();
  if (!secret) return turnstileDisabled(env) ? null : json({ ok: false, error: '人机验证未配置，暂停解析' }, 503);
  if (!token) {
    const error = url.searchParams.has('turnstile') ? '请刷新页面后重新完成人机验证' : '请先完成人机验证';
    return mediaUnconsumed(request, json({ ok: false, error }, 400));
  }
  if (!await verifyTurnstile(token, secret, request, url.hostname)) {
    return mediaUnconsumed(request, json({ ok: false, error: '人机验证未通过，请重试' }, 403));
  }
  return null;
}
// END shared/backend/turnstile.js

// BEGIN shared/backend/parse-request.js
async function readLimitedJson(request, maxBytes) {
  const large = { ok: false, status: 413, error: '请求内容过大' };
  const invalid = { ok: false, status: 400, error: '请求格式错误' };
  if (Number(request.headers.get('content-length')) > maxBytes) return large;
  if (!request.body?.getReader) return invalid;
  const reader = request.body.getReader();
  const bytes = new Uint8Array(maxBytes);
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (length + value.byteLength > maxBytes) {
        reader.cancel().catch(() => {});
        return large;
      }
      bytes.set(value, length);
      length += value.byteLength;
    }
    const data = JSON.parse(new TextDecoder().decode(bytes.subarray(0, length)));
    return data && typeof data === 'object' && !Array.isArray(data) ? { ok: true, data } : invalid;
  } catch { return invalid; }
  finally { reader.releaseLock(); }
}

async function parseRoute(request, env, ctx, url) {
  if (!['GET', 'POST'].includes(request.method)) return json({ ok: false, error: '方法不支持' }, 405);
  let body = {};
  // Bound input before parse-log clones a chunked request. The sanitized
  // request retains request.cf, headers and the input used for ticket binding.
  if (request.method === 'POST' && request.body) {
    const parsed = await readLimitedJson(request, 16384);
    if (!parsed.ok) return json({ ok: false, error: parsed.error }, parsed.status);
    body = parsed.data;
    const fields = [body.url, body.link, body.text, url.searchParams.get('url'), url.searchParams.get('text')];
    const input = fields.find(Boolean) || '';
    if (fields.some(value => value != null && value !== '' && value !== input) || typeof input !== 'string') {
      return json({ ok: false, error: '请求格式错误' }, 400);
    }
    body.url = input;
    const headers = new Headers(request.headers);
    headers.delete('content-length');
    request = new Request(request, { headers, body: JSON.stringify({ url: input }) });
  }
  return pl.wrap(request, env, ctx, () => handleParse(request, env, ctx, url, body));
}
// END shared/backend/parse-request.js

// CORS：只给本站来源回显 Origin（同源、站点 pages.dev 域名及其预览子域、环境变量 ALLOWED_ORIGINS 里的自定义域名）
const SITE_ORIGINS = ["https://kuaishoujiexi.pages.dev"];
// BEGIN shared/backend/http.js
function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

function originAllowed(origin, url, env) {
  if (!origin) return false;
  let o;
  try { o = new URL(origin); } catch { return false; }
  if (o.origin !== origin || !secureUrl(o)) return false;
  if (origin === url.origin) return true;
  const extra = String((env && env.ALLOWED_ORIGINS) || '').split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean);
  if (SITE_ORIGINS.includes(origin) || extra.includes(origin)) return true;
  return SITE_ORIGINS.some((s) => o.hostname.endsWith('.' + new URL(s).hostname));
}
function applyCors(request, env, resp, url) {
  if (!resp || !url.pathname.startsWith('/api/')) return resp;
  const origin = request.headers.get('Origin') || '';
  const r = new Response(resp.body, resp);
  r.headers.delete('Access-Control-Allow-Origin');
  if (originAllowed(origin, url, env)) r.headers.set('Access-Control-Allow-Origin', origin);
  r.headers.append('Vary', 'Origin');
  return r;
}
// END shared/backend/http.js

// BEGIN shared/backend/media-range.js
// A decompressed 206 or an unrelated slice cannot be appended to a local file.
// Accept a shorter prefix of the requested interval (some CDNs cap each part).
function validMediaPart(response, request) {
  const headers = response.headers;
  if ((headers.get('Content-Encoding') || 'identity').toLowerCase() !== 'identity') return false;
  const actual = /^bytes (\d+)-(\d+)\/(\d+|\*)$/i.exec(headers.get('Content-Range') || '');
  const wanted = /^bytes=(\d*)-(\d*)$/i.exec(request.headers.get('Range') || '');
  if (!actual || !wanted || !(wanted[1] || wanted[2])) return false;
  const start = Number(actual[1]), end = Number(actual[2]);
  const total = actual[3] === '*' ? null : Number(actual[3]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end) return false;
  if (total !== null && (!Number.isSafeInteger(total) || end >= total)) return false;
  const length = headers.get('Content-Length');
  if (length !== null && (!/^\d+$/.test(length) || Number(length) !== end - start + 1)) return false;
  if (wanted[1]) return start === Number(wanted[1]) && (!wanted[2] || end <= Number(wanted[2]));
  return total !== null && start === Math.max(0, total - Number(wanted[2])) && end === total - 1;
}
// END shared/backend/media-range.js

// BEGIN shared/backend/media-proxy.js
function secureUrl(url) {
  return url.protocol === 'https:' && !url.port && !url.username && !url.password;
}

// Legacy app shares may start with http://. Upgrade the user input only.
// Media targets and upstream redirects must already be secure.
function shareUrl(raw) {
  try {
    const url = new URL(raw);
    if (url.protocol === 'http:' && !url.port) url.protocol = 'https:';
    return secureUrl(url) ? url : null;
  } catch { return null; }
}

async function fetchAllowedHops(url, init, allows, maxHops = 5) {
  let current;
  try { current = new URL(url); } catch { return null; }
  for (let hop = 0; hop <= maxHops; hop++) {
    if (!secureUrl(current) || !allows(current)) return null;
    const response = await fetch(current.href, { ...init, redirect: 'manual' });
    const next = response.headers.get('location');
    if (response.status < 300 || response.status >= 400 || !next) return response;
    await response.body?.cancel().catch(() => {});
    try { current = new URL(next, current); } catch { return null; }
  }
  return null;
}

function contentDisposition(type, name) {
  const safe = String(name || '').replace(/[\x00-\x1f\x7f"\\/]/g, '');
  const raw = Array.from(safe).slice(0, 80).join('') || 'download';
  const ascii = raw.replace(/[^\x20-\x7e]|[;%]/g, '_');
  const star = encodeURIComponent(raw).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  return type + '; filename="' + ascii + '"; filename*=UTF-8\'\'' + star;
}

// Keep the watchdog and a possible D1 lease through EOF, cancellation or error.
// Read at most one chunk per pull, so a slow client never buffers the file.
function mediaStream(body, signal, maxBytes, release, size) {
  const reader = body.getReader();
  let active = true, total = 0, controller;
  function close() {
    if (!active) return;
    active = false;
    signal.removeEventListener('abort', abort);
    release?.();
  }
  function abort() {
    if (!active) return;
    close();
    reader.cancel(signal.reason).catch(() => {});
    controller.error(signal.reason || new Error('下载超时'));
  }
  const stream = new ReadableStream({
    start(c) {
      controller = c;
      if (signal.aborted) abort();
      else signal.addEventListener('abort', abort, { once: true });
    },
    async pull(c) {
      if (!active) return;
      try {
        const { done, value } = await reader.read();
        if (!active) return;
        if (done) {
          if (size !== null && total !== size) throw new RangeError('文件传输不完整');
          close();
          c.close();
          return;
        }
        total += value.byteLength;
        if (total > maxBytes) throw new RangeError('文件超过下载上限');
        if (size !== null && total > size) throw new RangeError('文件长度不符');
        c.enqueue(value);
      } catch (error) {
        if (!active) return;
        close();
        reader.cancel(error).catch(() => {});
        c.error(error);
      }
    },
    cancel(reason) {
      close();
      return reader.cancel(reason).catch(() => {});
    },
  });
  // Workers ignores a Content-Length supplied with an ordinary custom stream.
  if (typeof FixedLengthStream === 'function' && Number.isSafeInteger(size) && size > 0) {
    const { readable, writable } = new FixedLengthStream(size);
    stream.pipeTo(writable).catch(() => {});
    return readable;
  }
  return stream;
}

async function proxyMedia(request, url, {
  allows, headers, filename, disposition, cache = 'no-store', timeout = 90000,
  grant, maxBytes = Infinity, deniedStatus = 400,
}) {
  if (!['GET', 'HEAD'].includes(request.method)) return json({ ok: false, error: '方法不支持' }, 405);
  let target;
  try { target = new URL(url.searchParams.get('url') || ''); }
  catch { return json({ ok: false, error: '无效的下载地址' }, 400); }
  const denied = () => json({ ok: false, error: '不支持的下载地址' }, deniedStatus);
  if (!secureUrl(target) || !allows(target)) return denied();

  const lease = grant && await grant();
  if (lease instanceof Response) return lease;
  const isHead = request.method === 'HEAD';
  let transferred = false, response;
  try {
    const hard = AbortSignal.timeout(timeout);
    const signal = AbortSignal.any && request.signal ? AbortSignal.any([hard, request.signal]) : hard;
    const upstream = { ...headers, 'Accept-Encoding': 'identity' };
    const range = request.headers.get('Range') || '';
    if (/^bytes=(?:\d+-\d*|-\d+)$/.test(range)) {
      upstream.Range = range;
      const validator = request.headers.get('If-Range');
      if (validator && validator.length <= 512) upstream['If-Range'] = validator;
    }
    response = await fetchAllowedHops(target, { method: request.method, headers: upstream, signal }, allows);
    if (!response) return denied();
    const source = response.headers;
    if (response.status === 416) {
      const h = new Headers({ 'Cache-Control': 'no-store' });
      if (source.has('content-range')) h.set('Content-Range', source.get('content-range'));
      return new Response(null, { status: 416, headers: h });
    }
    if (![200, 206].includes(response.status) || (!isHead && !response.body)) {
      return json({ ok: false, error: '下载失败（HTTP ' + response.status + '）' }, 502);
    }
    if (response.status === 206 && !validMediaPart(response, request)) {
      return json({ ok: false, error: '下载分段无效，请重新下载' }, 502);
    }
    const rawLength = source.get('content-length');
    const length = rawLength === null ? null : Number(rawLength);
    if (length !== null && (!/^\d+$/.test(rawLength) || !Number.isSafeInteger(length))) {
      return json({ ok: false, error: '文件长度无效' }, 502);
    }
    if (length !== null && length > maxBytes) return json({ ok: false, error: '文件超过下载上限' }, 413);
    const type = source.get('content-type') || '';
    const h = new Headers({
      'Content-Type': /^(?:video|audio|image)\/[a-z0-9.+-]+(?:\s*;|$)/i.test(type) && !/svg/i.test(type)
        ? type : 'application/octet-stream',
      'Cache-Control': cache,
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'X-Content-Type-Options': 'nosniff',
    });
    const identity = (source.get('content-encoding') || 'identity').toLowerCase() === 'identity';
    if (identity) {
      for (const key of ['content-length', 'accept-ranges', 'etag', 'last-modified']) {
        if (source.has(key)) h.set(key, source.get(key));
      }
    }
    if (response.status === 206) {
      h.set('Content-Range', source.get('content-range'));
      h.set('Accept-Ranges', 'bytes');
    }
    if (disposition) h.set('Content-Disposition', contentDisposition(disposition, url.searchParams.get('filename') || filename));
    const body = isHead ? null : mediaStream(response.body, signal, maxBytes, lease?.release, identity ? length : null);
    const result = new Response(body, { status: response.status, headers: h });
    transferred = !isHead;
    return result;
  } catch {
    return json({ ok: false, error: '下载失败，请稍后重试' }, 502);
  } finally {
    if (!transferred) {
      lease?.release();
      await response?.body?.cancel().catch(() => {});
    }
  }
}
// END shared/backend/media-proxy.js


// ---------- RedFoxHub ----------
async function redfoxPost(path, { apiKey, guardedFetch }, body) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 25000);
  try {
    const resp = await guardedFetch(REDFOX_BASE + path, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        REDFOX_API_KEY: apiKey,
        'User-Agent': UA_PC,
        Accept: 'application/json',
      },
      body: JSON.stringify({ ...body, source: 'kuaishou-dl-pages' }),
      signal: ctrl.signal,
    });
    let j;
    try {
      j = await resp.json();
    } catch {
      throw new Error('RedFoxHub 返回了非 JSON 数据（HTTP ' + resp.status + '）');
    }
    const code = j.code;
    const msg = String(j.msg || j.message || '');
    if (code && code !== 2000) {
      if (/余额|balance|insufficient|欠费/i.test(msg))
        throw new Error('RedFoxHub 余额不足，请前往 redfox.hk 控制台充值后再试');
      throw new Error('RedFoxHub：' + (msg || 'code=' + code));
    }
    if (!resp.ok) throw new Error('RedFoxHub 请求失败（HTTP ' + resp.status + '）' + (msg ? '：' + msg : ''));
    return j.data !== undefined ? j.data : j;
  } finally {
    clearTimeout(timer);
  }
}

// ---------- 链接处理 ----------
// 没写 https:// 的裸链接（如 v.kuaishou.com/xxx）补上 https://，再走 isKsHost 白名单。
// 链接只收 RFC3986 子集字符，遇到空白、汉字、全角标点就停
const URL_CHARS = "[A-Za-z0-9\\-._~:/?#\\[\\]@!$&'*+,;=%]";
const SHARE_LINK = new RegExp('https?://' + URL_CHARS + '+', 'i');
const BARE_LINK = new RegExp('(?:^|[^\\w.@/=:-])((?:[a-z0-9-]+\\.)+[a-z]{2,})(?![\\w.:-])([/?#]' + URL_CHARS + '*)?', 'i');
function extractKsUrl(text) {
  if (!text) return null;
  const src = String(text);
  const hit = src.match(SHARE_LINK);
  const bare = hit ? null : src.match(BARE_LINK);
  const raw = hit ? hit[0] : (bare ? 'https://' + bare[1] + (bare[2] || '') : null);
  return raw ? raw.replace(/[.,;!?\]]+$/, '') : null;
}

// 页面/短链域名（识别输入、跟随跳转用；下载代理另有 DL_HOSTS，不受影响）。v.kuaishou.cn 是快手的 .cn 短链
function isKsHost(hostname) {
  return /(^|\.)kuaishou\.com$|(^|\.)kuaishou\.cn$|(^|\.)gifshow\.com$|(^|\.)kuaishouapp\.com$|(^|\.)chenzhongtech\.com$/i.test(
    String(hostname || '').replace(/\.$/, '')
  );
}

async function resolveShortLink(url, clock) {
  const deadline = mediaDeadline(Math.min(clock.left, 10000));
  let cur = url;
  for (let i = 0; i < 5; i++) {
    // 已到达作品页，无需再下载整页 HTML；只匹配真实主机与路径。
    const page = new URL(cur);
    if (['www.kuaishou.com', 'kuaishou.com'].includes(page.hostname) &&
        /^\/short-video\/[A-Za-z0-9_-]+\/?$/i.test(page.pathname)) return cur;
    if (!deadline.left) break;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), deadline.limit(6000));
    try {
      const resp = await fetch(cur, {
        method: 'GET',
        redirect: 'manual',
        headers: { 'User-Agent': UA_MOBILE },
        signal: ctrl.signal,
      });
      const loc = resp.headers.get('location');
      resp.body?.cancel().catch(() => {});
      if (resp.status >= 300 && resp.status < 400 && loc) {
        const next = new URL(loc, cur);
        if (!secureUrl(next) || !isKsHost(next.hostname)) return cur;
        cur = next.href;
        continue;
      }
      return cur;
    } catch {
      return cur;
    } finally {
      clearTimeout(timer);
    }
  }
  return cur;
}

function canonicalKsUrl(finalUrl) {
  const url = new URL(finalUrl);
  if (!/(^|\.)kuaishou\.com$/i.test(url.hostname)) return null;
  const m = url.pathname.match(/^\/short-video\/([A-Za-z0-9_-]+)(?:\/|$)/i);
  return m ? 'https://www.kuaishou.com/short-video/' + m[1] : null;
}

// ---------- 结果提取 ----------
function ensureHttps(u) {
  if (typeof u !== 'string') return u;
  if (u.startsWith('//')) return 'https:' + u;
  return u.replace(/^http:\/\//i, 'https://');
}
function pickUrl(item) {
  if (typeof item === 'string') return item;
  if (!item || typeof item !== 'object') return null;
  return item.url || item.downloadUrl || item.download_url || item.playUrl || item.play_url || item.src || null;
}
function isVideoUrl(u) {
  return typeof u === 'string' && (/\.mp4(\?|$)/i.test(u) || /yximgs|kwaicdn|video/i.test(u));
}

// 从 RedFoxHub 返回里宽容地提取（字段名多路兜底）
function extractKsMedia(data) {
  const videos = [];
  const images = [];
  const seen = new Set();
  const pushV = (u) => {
    const h = ensureHttps(pickUrl(u) || u);
    if (typeof h === 'string' && /^https:\/\//i.test(h) && !seen.has(h)) {
      seen.add(h);
      videos.push(h);
    }
  };
  const pushI = (u) => {
    const h = ensureHttps(pickUrl(u) || u);
    if (typeof h === 'string' && /^https:\/\//i.test(h) && !seen.has(h)) {
      seen.add(h);
      images.push(h);
    }
  };
  if (!data || typeof data !== 'object') return { videos, images };
  // 快手特有字段优先
  if (data.srcNoMark) pushV(data.srcNoMark);
  if (data.noWatermarkUrl) pushV(data.noWatermarkUrl);
  if (Array.isArray(data.mainMvUrls)) for (const it of data.mainMvUrls) pushV(it);
  // 通用资源数组
  const resources = data.resources || data.resource || data.medias || [];
  if (Array.isArray(resources)) {
    for (const r of resources) {
      const t = String((r && r.type) || '').toLowerCase();
      if (t === 'video') pushV(r);
      else if (t === 'image' || t === 'pic' || t === 'photo') pushI(r);
      else if (pickUrl(r)) {
        if (isVideoUrl(pickUrl(r))) pushV(r);
        else pushI(r);
      }
    }
  }
  for (const k of ['videoUrl', 'video_url', 'downloadUrl', 'download_url', 'playUrl', 'play_url'])
    if (data[k]) pushV(data[k]);
  if (Array.isArray(data.images)) for (const it of data.images) pushI(it);
  if (Array.isArray(data.imageList)) for (const it of data.imageList) pushI(it);
  if (Array.isArray(data.photos)) for (const it of data.photos) pushI(it);
  return { videos, images };
}

function ksMeta(data) {
  const d = data || {};
  const author =
    (d.author && (d.author.name || d.author.nickname)) ||
    d.userName ||
    d.authorName ||
    d.nickname ||
    d.user_name ||
    '';
  return {
    title: String(d.title || d.caption || d.desc || d.content || '').slice(0, 200),
    cover: ensureHttps(d.cover || d.coverUrl || d.cover_url || d.poster || d.thumbnail || ''),
    author: String(author).slice(0, 60),
  };
}

async function parseViaRedFox(rawUrl, finalUrl, apiKey) {
  const canonical = canonicalKsUrl(finalUrl);
  const routes = [];
  if (canonical) routes.push(canonical);
  if (finalUrl && finalUrl !== canonical) routes.push(finalUrl);
  if (!routes.includes(rawUrl)) routes.push(rawUrl);

  let lastErr = null;
  for (const url of routes) {
    try {
      const data = await redfoxPost('/story/api/parseWork/videoDownload/kuaishou', apiKey, { url });
      const { videos, images } = extractKsMedia(data || {});
      if (videos.length || images.length) {
        return { ...ksMeta(data), videos, images, type: images.length && !videos.length ? 'image' : 'video', source: 'redfox' };
      }
      lastErr = new Error('解析到了内容，但没找到可下载的地址');
    } catch (e) {
      if (e.protectedStatus) throw e;
      lastErr = e;
    }
  }
  throw lastErr || new Error('解析失败，请稍后重试');
}

// ---------- 兜底：分享页 HTML 提取 srcNoMark ----------
// Parse only keys belonging to the work. Never use the first unrelated
// "name" property on the page as the author.
function pageFields(html) {
  const fields = Object.create(null);
  const pairs = /"(srcNoMark|caption|coverUrl|userName)"\s*:\s*("(?:[^"\\]|\\.)*")/g;
  for (const [, key, raw] of html.matchAll(pairs)) {
    if (fields[key]) continue;
    try { fields[key] = JSON.parse(raw); } catch { continue; }
  }
  return fields;
}

async function readSharePage(response) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('快手页面为空');
  const decoder = new TextDecoder();
  const chunks = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > 4 * 1024 * 1024) {
        reader.cancel().catch(() => {});
        throw new Error('快手页面过大');
      }
      chunks.push(decoder.decode(value, { stream: true }));
    }
    chunks.push(decoder.decode());
    return chunks.join('');
  } finally { reader.releaseLock(); }
}
// 在 key 出现的位置往后一小段里找第一个 "url":"..."（应对 mainMvUrls/coverUrls 这类数组对象）
function firstUrlIn(html, key) {
  const i = html.indexOf('"' + key + '"');
  if (i < 0) return '';
  const seg = html.slice(i, i + 6000);
  const m = seg.match(/"url"\s*:\s*"(https?:\/\/[^"]+)"/);
  return m ? m[1].replace(/&amp;/g, '&') : '';
}

async function parseViaScrape(finalUrl, clock) {
  if (!clock.left) throw new Error("解析超时");
  const pageUrl = ensureHttps(canonicalKsUrl(finalUrl) || finalUrl);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), clock.limit(20000));
  try {
    // 手动跟随跳转，每一跳都只允许 https + 快手域名（以前自动跟随，可能被带去任意地址）
    const resp = await fetchAllowedHops(pageUrl, {
      headers: { 'User-Agent': UA_MOBILE, Referer: 'https://www.kuaishou.com/', Accept: 'text/html' },
      signal: ctrl.signal,
    }, target => isKsHost(target.hostname));
    if (!resp) throw new Error('快手页面跳转到了不支持的地址');
    if (!resp.ok) {
      await resp.body?.cancel().catch(() => {});
      throw new Error('快手页面打开失败（HTTP ' + resp.status + '）');
    }
    const html = await readSharePage(resp);
    const plain = pageFields(html);
    const un = html.includes('\\"') ? html.replace(/\\(["/])/g, '$1') : html;
    const fields = html === un ? plain : { ...pageFields(un), ...plain };
    let video = fields.srcNoMark;
    if (!video) video = firstUrlIn(un, 'mainMvUrls') || firstUrlIn(html, 'mainMvUrls');
    if (!video) {
      const m = un.match(/https?:\/\/[a-z0-9.-]*(?:kwaicdn|kwimgs|yximgs)\.com\/[^"\s]+\.mp4[^"\s]*/i);
      if (m) video = m[0].replace(/&amp;/g, '&');
    }
    if (!video) throw new Error('页面里没找到无水印地址（可能需要登录或链接已失效）');
    const ogTitle = (html.match(/<meta[^>]+property="og:title"[^>]+content="([^"]*)"/i) || [])[1] || '';
    const ogCover = (html.match(/<meta[^>]+property="og:image"[^>]+content="([^"]*)"/i) || [])[1] || '';
    return {
      title: String(fields.caption || ogTitle || '').slice(0, 200),
      cover: ensureHttps(
        fields.coverUrl || firstUrlIn(un, 'coverUrls') || firstUrlIn(html, 'coverUrls') || ogCover || ''
      ),
      author: String(fields.userName || '').slice(0, 60),
      videos: [ensureHttps(video)],
      images: [],
      type: 'video',
      source: 'scrape',
    };
  } finally {
    clearTimeout(timer);
  }
}

function clientIp(request) {
  return request.headers.get('cf-connecting-ip') || '';
}
// BEGIN shared/backend/stats.js
// Worker KV is eventually consistent. Use one atomic SQL statement for the
// lifetime and country totals. Keep the existing KV keys for legacy readers.
// No personal data is written into these aggregate counters.
const STATS_KEY = 'jx_stats:';
function statNumber(raw) {
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}
async function statKv(kv, key) {
  try { return await kv?.get(key); } catch { return null; }
}
async function recordParseStats(env, site, cf, ip, deviceId) {
  const kv = env.FEEDBACK_KV;
  if (!kv) return;
  const cc = /^[A-Z]{2}$/.test(cf.country) ? cf.country : 'XX';
  async function totals() {
    const keys = ['stats_parse_' + site, 'geoparse_' + site + '_' + cc];
    const base = await Promise.all(keys.map(async key => statNumber(await statKv(kv, key)) + 1));
    const values = new Map(keys.map((key, i) => [key, base[i]]));
    try {
      const rows = await budgetDeadline(env.PARSE_DB.prepare(
        'INSERT INTO rate_counter(k,n,last,exp) VALUES(?,?,0,253402300799999),(?,?,0,253402300799999) ' +
        'ON CONFLICT(k) DO UPDATE SET n=MAX(rate_counter.n+1,excluded.n) RETURNING k,n'
      ).bind(STATS_KEY + keys[0], base[0], STATS_KEY + keys[1], base[1]).all());
      for (const { k, n } of rows.results) values.set(k.slice(STATS_KEY.length), n);
    } catch { /* Statistics only. Legacy KV updates remain available during D1 outages. */ }
    await Promise.allSettled(keys.map(key => kv.put(key, String(values.get(key)))));
  }
  async function history() {
    const key = 'parsehist_' + site;
    let entries;
    try { entries = JSON.parse(await kv.get(key) || '[]'); } catch { return; }
    const item = { t: Date.now(), ip, dev: deviceId, cc, region: cf.region || '', city: cf.city || '' };
    await kv.put(key, JSON.stringify([item, ...(Array.isArray(entries) ? entries.slice(0, 19) : [])]));
  }
  await Promise.allSettled([totals(), history()]);
}
// END shared/backend/stats.js

// ---------- 下载域名 / 大小探测 / Content-Disposition ----------
const DL_HOSTS = ['yximgs.com', 'kwimgs.com', 'kwaicdn.com', 'kuaishou.com', 'gifshow.com', 'chenzhongtech.com', 'kuaishouapp.com'];
function isDownloadUrl(url) {
  return DL_HOSTS.some(domain => url.hostname === domain || url.hostname.endsWith('.' + domain));
}
const DL_HEADERS = { 'User-Agent': UA_MOBILE, Referer: 'https://www.kuaishou.com/', Accept: '*/*' };

// BEGIN shared/backend/media-probe.js
// 探测每个候选视频地址的大小（Range: bytes=0-0，从 Content-Range 读总长；不支持 Range 时退回 Content-Length）
const MAX_SANE_VIDEO_BYTES = 500 * 1024 * 1024;
// 探测结果仅供排序、展示和选路，下载端仍须验证实际响应。
const PROBE_TIMEOUT_MS = 1800;
async function probeSize(url, signal) {
  try {
    const resp = await fetchAllowedHops(url, {
      method: 'GET',
      headers: { ...DL_HEADERS, Range: 'bytes=0-0', 'Accept-Encoding': 'identity' },
      signal,
    }, isDownloadUrl);
    if (!resp) return null;
    await resp.body?.cancel().catch(()=>{});
    if (/html|json/i.test(resp.headers.get('content-type') || '') ||
        (resp.headers.get('content-encoding') || 'identity') !== 'identity') return null;
    const cr = /^bytes 0-0\/(\d+)$/.exec(resp.headers.get('content-range') || '');
    const size = resp.status === 206 && cr ? Number(cr[1]) :
      resp.status === 200 ? Number(resp.headers.get('content-length')) : 0;
    if (!Number.isSafeInteger(size) || size <= 0) return null;
    return { size, etag: resp.status === 206 ? resp.headers.get('etag') : null };
  } catch {
    return null;
  }
}

// 按原顺序选首个正常大小的地址。确定首选后不等慢备用源，未测完的仍可在下载时尝试。
async function rankVideosBySize(videos, clock) {
  if (!Array.isArray(videos) || !videos.length) return { videos: videos || [], sizes: [], oversize: false };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), clock ? clock.limit(PROBE_TIMEOUT_MS) : PROBE_TIMEOUT_MS);
  const sizes = videos.map(() => null);
  try {
    for (let start = 0; start < videos.length && !ctrl.signal.aborted; start += 3) {
      const probes = videos.slice(start, start + 3).map(url => probeSize(url, ctrl.signal));
      for (const [offset, probe] of probes.entries()) {
        const info = await probe;
        if (!info) continue;
        const i = start + offset;
        sizes[i] = info.size;
        if (info.size < MAX_SANE_VIDEO_BYTES) {
          const order = [i, ...videos.map((_, j) => j).filter(j => j !== i)];
          return { videos: order.map(j => videos[j]), sizes: order.map(j => sizes[j]),
            etag: info.etag, oversize: false };
        }
      }
    }
    return { videos, sizes, oversize: sizes[0] >= MAX_SANE_VIDEO_BYTES };
  } finally {
    clearTimeout(timer);
    ctrl.abort();
  }
}
// END shared/backend/media-probe.js

// ---------- 解析接口 ----------

async function handleParse(request, env, ctx, reqUrl, body) {
  const shareText = body.url || body.text || body.link || reqUrl.searchParams.get('url') || '';
  const device = plDevice(request);
  const tsToken = request.headers.get('X-Turnstile-Token') || body.tsToken || body.turnstile || body['cf-turnstile-response'] || '';
  if (!shareText.trim()) return json({ ok: false, error: '请先粘贴快手分享链接' }, 400);
  // 先在本地判断链接，明显不对的直接 400，不去碰上游
  const rawUrl = extractKsUrl(shareText);
  if (!rawUrl) return json({ ok: false, error: '没找到有效的链接，请粘贴快手分享链接' }, 400);
  const target = shareUrl(rawUrl);
  if (!target || !isKsHost(target.hostname)) return json({ ok: false, error: '这不是快手链接，请检查后重试' }, 400);

  const denial = await turnstileGate(env, request, reqUrl, tsToken);
  if (denial) return denial;
  const ip = clientIp(request);

  const task = await mediaTask(request,env,ctx,'kuaishou',shareText);
  if (task.error) return task.error;
  const clock=mediaDeadline(45000);
  const rl = await rateTake(env, 'kuaishou', ip, task.renew);
  if (!rl.ok) return parseRateError(rl);
  return await withSuccessSlot(env.PARSE_DB, rl.key, parseLimit(rl.key.slice(-10)), async () => {
    plPass(request); // 人机验证 + 频控都过了：这次解析才记进 D1 parse_log

    const apiKey = (env.REDFOX_API_KEY || '').trim();
    let result = null;
    let budgetError;
    // 两条通道共用本次请求已校验的短链展开结果。
    const finalUrl = await resolveShortLink(target.href, clock);
    if (apiKey) {
      try {
        result = await parseViaRedFox(target.href, finalUrl, { apiKey, guardedFetch: redfoxClient(request, env, 'kuaishou', shareText, ctx, clock) });
      } catch (e) {
        if (e.protectedStatus === 429 || e.protectedStatus === 503) budgetError = e;
        else if (e.protectedStatus && e.protectedStatus !== 502) throw e;
      }
    }
    if (!result) {
      try {
        result = await parseViaScrape(finalUrl, clock);
      } catch {
        if (budgetError) throw budgetError;
        return json({ ok: false, error: '解析失败，请检查分享链接或稍后重试' }, 502);
      }
    }
    const completed = task.renew ? {ok:true} : await rateConfirm(env, rl);
    if (!completed.ok) return parseRateError(completed);
    // 仅后台更新展示统计，不影响已确认的额度。
    const stats = task.renew ? Promise.resolve() : recordParseStats(env, 'kuaishou', request.cf || {}, ip, device);
    if (ctx?.waitUntil) ctx.waitUntil(stats);
    else await stats;
    // 探测各视频地址大小，大小正常的排前面；探测失败保持原顺序
    if (Array.isArray(result.videos) && result.videos.length) {
      try {
        const ranked = await rankVideosBySize(result.videos, clock);
        result.videos = ranked.videos;
        result.sizes = ranked.sizes;
        result.videoETag = ranked.etag || null;
        result.oversize = ranked.oversize;
      } catch {}
    }
    // 预览卡片（allfeedback「解析记录」）：封面 / 标题 / 类型。图集没有封面时用第一张图
    const ksImgs = Array.isArray(result.images) ? result.images : [];
    const ksImg0 = typeof ksImgs[0] === 'string' ? ksImgs[0] : (ksImgs[0] && ksImgs[0].url) || '';
    plMeta(request, {
      cover: result.cover || ksImg0,
      title: result.title,
      media: result.type === 'image' && ksImgs.length > 1 ? 'images' : result.type,
    });
    return task.finish(json({ ok: true, ...result }));
  }, task.renew ? 0 : rl.admittedAt + RL_COOLDOWN_SECS * 1000, task.renew);
}

// ---------- 配额查询 ----------
// BEGIN shared/backend/quota.js
async function rateUsed(env, site, rawIp, day = rlDate()) {
  const ip = ipLimitKey(rawIp);
  if (!ip) return null;
  const db = env && env.PARSE_DB;
  if (db && typeof db.prepare === 'function') {
    try {
      const cur = await withTimeout(db.prepare('SELECT n FROM rate_counter WHERE k = ?').bind(site + ':' + ip + ':' + day).first(), RL_TIMEOUT_MS);
      return Number(cur && cur.n) || 0;
    } catch {}
  }
  return null; // Unknown quota must not look like a fresh allowance.
}

async function handleParseQuota(request, env, site) {
  const ip = request.headers.get('cf-connecting-ip') || '';
  let day = rlDate();
  let used = await rateUsed(env, site, ip, day);
  // A D1 read can straddle Beijing midnight. Do not pair yesterday's count
  // with today's allowance, especially when the holiday ends.
  const current = rlDate();
  if (used !== null && day !== current) {
    day = current;
    used = await rateUsed(env, site, ip, day);
  }
  if (used === null) return json({ ok: false, error: RL_BUSY.msg }, 503);
  const unlimited = christmasUnlimited(day);
  const flags = site === 'kuaishou' ? { limited: !unlimited } : {};
  return json(unlimited
    ? { ok: true, ...flags, unlimited: true, limit: null, used, remaining: null }
    : { ok: true, ...flags, limit: RL_DAILY_LIMIT, used, remaining: Math.max(0, RL_DAILY_LIMIT - used) });
}
// END shared/backend/quota.js

// ---------- 媒体下载代理 ----------
function handleDl(request, url) {
  return proxyMedia(request, url, {
    allows: isDownloadUrl, headers: DL_HEADERS,
    filename: 'kuaishou_media', disposition: 'attachment',
  });
}


// ---------- 主路由 ----------
// ==== parse-log v3 BEGIN ====
// 解析记录、拉黑与预览信息。内嵌版由 allfeedback/shared/embedded/sync.mjs 同步。
// 存储：D1 数据库 parse_log（绑定名 PARSE_DB），表 parse_log / blocklist，建表语句见 allfeedback/shared/parse_log.sql。
// - 每次解析记一行：时间、站点、链接（去掉令牌类参数）、成功与否、状态码、失败原因（里面的链接也去令牌）、IP、归属地（request.cf）、
//   设备 ID、设备指纹、UA。失败行（ok=0）同时就是 allfeedback「解析失败」的数据来源，所以接了本模块的站不再需要 pf-recorder。
// - 只在「人机验证 + 频控都通过之后」才记：站点在 handleParse 里过了这两关时调用 plPass(request)，没调用的请求一律不记
//   （没过人机验证的刷接口请求不会写 D1，不会把每天的免费写入额度刷光）。
// - 只记「有效链接」：站点传入的 valid(input) 返回 false（空输入 / 不是本站链接 / 链接格式不对）就不记。
// - 设备 ID：前端首次访问在 localStorage 生成的随机 UUID，放在请求头 X-Device-Id；格式不对就当没有。
// - 设备指纹：前端用 canvas 渲染、屏幕尺寸/色深、时区、语言、CPU 核数、平台、UA 算 SHA-256 取前 32 位十六进制，
//   放在请求头 X-Device-Fp；尽力而为，格式不对就当没有。同型号同浏览器的设备常常算出同一个指纹。
// - 拉黑：最先查 blocklist（IP / IPv6 /64 / 设备 ID / 指纹）；命中返回 403「访问受限」，不调上游。
//   名单在每个 isolate 里缓存 60 秒；过期后先用旧名单放行/拦截，同时在后台（waitUntil）刷新，不让用户干等。
//   只有刚启动、手里还没有名单时才等一次（最多 1.5 秒）。D1 没绑定 / 查询出错 / 超时一律放行（fail open）。
//   被拉黑的请求按命中的名单项每分钟最多记一行（换设备头也不会多写）。
// - 下载 / 媒体代理用 pl.guard(...) 包一层：只查黑名单，不记。
// - 写入全部在 waitUntil 里、最多等 10 秒、出错吞掉，不影响解析响应。保留 30 天：由微博 Worker 的每日定时任务分批删除。
// - 预览卡片（v3）：解析成功处调用 plMeta(request, { cover, title, media })，成功行一起存 cover / title / media 三列：
//   cover 只收 https 图片链接（// 开头补 https:，http: 升成 https:），超过 500 字丢弃；title 去控制字符、合并空白、≤120 字；
//   media 只收 video / image / images / mix / audio / live。三列由 shared/migrations/2026-11-19-preview.sql 加上；
//   迁移前写入会报「没有这一列」，此时退回旧列再写一次（本 isolate 10 分钟内直接写旧列），记录不会丢。
// - 开关：PARSE_LOG_OFF=1 时不写记录（黑名单照常检查）。
// - 预览部署（<分支或哈希>.<项目>.pages.dev）不提供解析：直接 403。确实要测，给预览环境加 PARSE_ON_PREVIEW=1。
const PL_BLOCK_TTL_MS = 60000;
const PL_BLOCK_RETRY_MS = 10000;
const PL_BLOCK_TIMEOUT_MS = 1500;
const PL_WRITE_TIMEOUT_MS = 10000;
const PL_BLOCK_MSG = '访问受限';
const PL_FP_RE = /^[0-9a-f]{32}$/;
const PL_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const PL_KEEP_PARAMS = new Set(['v', 'p', 'id', 'vid', 'bvid', 'aid', 'aweme_id', 'modal_id', 'item_id', 'photoid', 'list', 'index']);
const PL_URL_RE = /https?:\/\/[^\s"'<>\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]+/gi;
const PL_PASSED = new WeakSet();
const PL_META = new WeakMap();
const PL_MEDIA = new Set(['video', 'image', 'images', 'mix', 'audio', 'live']);
const PL_NOCOL_RETRY_MS = 600000;
const PL_COLS = 'ts, site, url, ok, status, reason, ip, country, region, city, device_id, fp, ua';

// 站点在人机验证 + 频控都通过后调用：之后这次解析才会被记录
function plPass(request) {
  try { if (request && typeof request === 'object') PL_PASSED.add(request); } catch {}
}
// 去掉控制字符、零宽 / 方向控制符，合并空白
function plText(v) {
  return String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g, ' ').replace(/\s+/g, ' ').trim();
}
// 预览信息白名单：{ cover, title, media }，不合格的字段给空串
function plCleanMeta(meta) {
  const m = meta && typeof meta === 'object' ? meta : {};
  let cover = typeof m.cover === 'string' ? plText(m.cover) : '';
  if (/^\/\//.test(cover)) cover = 'https:' + cover;
  else if (/^http:\/\//i.test(cover)) cover = 'https://' + cover.slice(7);
  if (cover) {
    try {
      const u = new URL(cover);
      cover = u.protocol === 'https:' && !u.username && !u.password && u.hostname ? u.toString() : '';
    } catch { cover = ''; }
  }
  if (cover.length > 500) cover = '';
  const title = Array.from(typeof m.title === 'string' || typeof m.title === 'number' ? plText(m.title) : '').slice(0, 120).join('');
  const media = String(m.media == null ? '' : m.media).trim().toLowerCase();
  return { cover, title, media: PL_MEDIA.has(media) ? media : '' };
}
// 站点在解析成功、拿到结果后调用：这次成功记录会带上封面 / 标题 / 类型。出错一律吞掉，不影响解析
function plMeta(request, meta) {
  try {
    if (!request || typeof request !== 'object') return;
    const m = plCleanMeta(meta);
    if (m.cover || m.title || m.media) PL_META.set(request, m);
  } catch {}
}
function plDevice(request) {
  const v = String(request.headers.get('x-device-id') || '').trim().toLowerCase();
  return PL_UUID_RE.test(v) ? v : '';
}
function plFp(request) {
  const v = String(request.headers.get('x-device-fp') || '').trim().toLowerCase();
  return PL_FP_RE.test(v) ? v : '';
}
function plIp(request) {
  return String(request.headers.get('cf-connecting-ip') || '').trim().toLowerCase().slice(0, 64);
}
// IPv6 按 /64 归一（同一用户的 IPv6 后半段经常变）；IPv4 原样
function plIp64(ip) { return ipLimitKey(ip); }
function plCleanOne(raw) {
  raw = String(raw || '').replace(/[),.;!?\]}>»」』】，。；：？！）、]+$/, '');
  let u;
  try { u = new URL(raw); } catch { return ''; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
  u.username = '';
  u.password = '';
  u.hash = '';
  const keep = new URLSearchParams();
  for (const [k, v] of u.searchParams) if (PL_KEEP_PARAMS.has(k.toLowerCase()) && v.length <= 64) keep.append(k, v);
  const qs = keep.toString();
  u.search = qs ? '?' + qs : '';
  return u.toString().slice(0, 300);
}
function plCleanUrl(text) {
  const m = String(text || '').match(/https?:\/\/[^\s"'<>]+/i);
  return m ? plCleanOne(m[0]) : '';
}
// 失败原因里出现的链接也去掉令牌（上游报错经常把请求地址连同令牌一起带出来）
function plScrub(text) {
  const s = String(text == null ? '' : text).replace(PL_URL_RE, (m) => {
    const tail = (m.match(/[),.;!?\]}>»」』】，。；：？！）、]+$/) || [''])[0];
    return (plCleanOne(m) || '[链接]') + tail;
  });
  return s.replace(/\s+/g, ' ').trim().slice(0, 160);
}
async function plInput(request) {
  const u = new URL(request.url);
  let s = u.searchParams.get('url') || u.searchParams.get('text') || '';
  if (!s && request.method === 'POST' && Number(request.headers.get('content-length') || 0) <= 65536) {
    try {
      const b = await request.clone().json();
      if (b && typeof b === 'object') s = String(b.url || b.link || b.text || '');
    } catch {}
  }
  return String(s).slice(0, 2000);
}
function plFlag(v) {
  return /^(1|true|yes|on)$/i.test(String(v == null ? '' : v).trim());
}
function plIsPreview(request, env) {
  if (env && plFlag(env.PARSE_ON_PREVIEW)) return false;
  let h;
  try { h = new URL(request.url).hostname.toLowerCase(); } catch { return false; }
  return /\.pages\.dev$/.test(h) && h.split('.').length > 3;
}
function plJson(obj, status) {
  return new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
}
function plPreviewResponse() {
  const msg = '预览环境不提供解析，请到正式站使用';
  return plJson({ ok: false, code: -1, error: msg, msg }, 403);
}
function createParseLog(site, opts) {
  opts = opts || {};
  const now = opts.now || (() => Date.now());
  const valid = typeof opts.valid === 'function' ? opts.valid : null;
  const cache = { set: null, at: 0, pending: null };
  let noMetaAt = -Infinity; // 上次发现 parse_log 还没有 cover/title/media 列的时间（迁移前）
  const blockLogged = new Map(); // 命中的名单项 → 上次记录时间（每分钟最多记一行）

  function refresh(db) {
    if (cache.pending) return cache.pending;
    cache.pending = (async () => {
      try {
        const r = await withTimeout(db.prepare('SELECT type, value FROM blocklist LIMIT 5000').all(), PL_BLOCK_TIMEOUT_MS);
        const set = new Set();
        for (const x of (r && r.results) || []) set.add(String(x.type) + ':' + String(x.value));
        cache.set = set;
        cache.at = now();
      } catch {
        // 读失败：放行，10 秒后再试；有旧名单就继续用旧的
        if (!cache.set) cache.set = new Set();
        cache.at = now() - PL_BLOCK_TTL_MS + PL_BLOCK_RETRY_MS;
      }
    })().finally(() => { cache.pending = null; });
    return cache.pending;
  }
  // 命中返回名单项（如 'ip:1.2.3.4'），没命中返回 ''
  async function blockedBy(env, ctx, ip, device, fp) {
    const db = env && env.PARSE_DB;
    if (!db || typeof db.prepare !== 'function') return '';
    if (!cache.set) await refresh(db); // 刚启动：等一次（最多 1.5 秒）
    else if (now() - cache.at >= PL_BLOCK_TTL_MS && !cache.pending) {
      const job = refresh(db); // 过期：先用旧名单，后台刷新
      if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(job);
    }
    const s = cache.set;
    if (!s || !s.size) return '';
    if (ip && s.has('ip:' + ip)) return 'ip:' + ip;
    if (ip && ip.includes(':') && s.has('ip:' + plIp64(ip))) return 'ip:' + plIp64(ip);
    if (device && s.has('device:' + device)) return 'device:' + device;
    if (fp && s.has('fp:' + fp)) return 'fp:' + fp;
    return '';
  }
  async function isBlocked(env, ip, device, fp, ctx) {
    try { return !!(await blockedBy(env, ctx, ip, device, fp)); } catch { return false; }
  }
  function write(env, ctx, row) {
    const db = env && env.PARSE_DB;
    if (!db || typeof db.prepare !== 'function' || plFlag(env.PARSE_LOG_OFF)) return null;
    const job = (async () => {
      try {
        const vals = [row.ts, site, row.url, row.ok ? 1 : 0, row.status, row.reason, row.ip, row.country, row.region, row.city, row.device, row.fp, row.ua];
        const meta = row.meta;
        const legacy = () => withTimeout(
          db.prepare('INSERT INTO parse_log (' + PL_COLS + ') VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(...vals).run(), PL_WRITE_TIMEOUT_MS);
        if (!meta || !(meta.cover || meta.title || meta.media) || now() - noMetaAt < PL_NOCOL_RETRY_MS) { await legacy(); return; }
        try {
          await withTimeout(
            db.prepare('INSERT INTO parse_log (' + PL_COLS + ', cover, title, media) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
              .bind(...vals, meta.cover, meta.title, meta.media).run(),
            PL_WRITE_TIMEOUT_MS);
        } catch (e) {
          // 迁移前没有这三列：退回旧列再写一次（只在明确是「缺列」时重试，超时等别的错误不重试，避免重复写）
          if (!/no column named|no such column|has no column/i.test(String((e && e.message) || e))) throw e;
          noMetaAt = now();
          await legacy();
        }
      } catch {}
    })();
    if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(job);
    return job;
  }
  function baseRow(request, input) {
    const cf = request.cf || {};
    const s = (v, n) => String(v == null ? '' : v).slice(0, n);
    return {
      ts: now(), url: plCleanUrl(input), ip: plIp(request), device: plDevice(request), fp: plFp(request),
      country: s(cf.country, 8).toUpperCase().replace(/[^A-Z]/g, ''), region: s(cf.region, 60), city: s(cf.city, 60),
      ua: s(request.headers.get('user-agent'), 200),
    };
  }
  const blockedResponse = () => plJson({ ok: false, code: -1, error: PL_BLOCK_MSG, msg: PL_BLOCK_MSG }, 403);
  async function check(request, env, ctx) {
    let hit;
    try { hit = await blockedBy(env, ctx, plIp(request), plDevice(request), plFp(request)); } catch { hit = ''; }
    return hit;
  }
  // 下载 / 媒体代理：只查黑名单，不记
  async function guard(request, env, ctx, run) {
    if (await check(request, env, ctx)) return blockedResponse();
    return run();
  }
  // 用法：return pl.wrap(request, env, ctx, () => handleParse(request, env, ctx));  handleParse 里过了人机验证和频控后调 plPass(request)，
  // 解析成功拿到结果后调 plMeta(request, { cover, title, media })
  async function wrap(request, env, ctx, run) {
    if ((opts.isPreview || plIsPreview)(request, env)) return plPreviewResponse();
    let input = '';
    try { input = await plInput(request); } catch {}
    const hit = await check(request, env, ctx);
    if (hit) {
      try {
        const t = now();
        if (!(t - (blockLogged.get(hit) || 0) < 60000)) {
          if (blockLogged.size > 500) blockLogged.clear();
          blockLogged.set(hit, t);
          write(env, ctx, { ...baseRow(request, input), ok: false, status: 403, reason: '已拉黑，拒绝解析' });
        }
      } catch {}
      return blockedResponse();
    }
    // 无效链接（空 / 不是本站 / 格式不对）：照常交给站点处理（它会 400），但不记
    let record = !!(env && env.PARSE_DB) && !plFlag(env && env.PARSE_LOG_OFF);
    if (record && valid) { try { record = !!valid(input); } catch { record = false; } }
    if (!record) return run();
    let resp;
    try {
      resp = await run();
    } catch (e) {
      try { if (PL_PASSED.has(request)) write(env, ctx, { ...baseRow(request, input), ok: false, status: 500, reason: plScrub((e && e.message) || e) }); } catch {}
      throw e;
    }
    try {
      if (resp && PL_PASSED.has(request)) {
        const row = baseRow(request, input);
        const status = resp.status;
        const isJson = (resp.headers.get('content-type') || '').toLowerCase().includes('json');
        const clone = isJson ? resp.clone() : null;
        const job = (async () => {
          let body = null;
          if (clone) { try { body = await clone.json(); } catch {} }
          // 失败：非 2xx，或 ok:false，或 code 不是 0 / 200（TikTok 成功 code=0，微博成功 code=200）；
          // 微博 code=200 但 msg='empty'（没有图片 / 视频）也算失败（v3 起并入原件，以前只在微博站的副本里）
          const empty = !!(body && body.code === 200 && body.msg === 'empty');
          const failed = empty || status >= 300 || !!(body && (body.ok === false || (typeof body.code === 'number' && body.code !== 0 && body.code !== 200)));
          const msg = empty ? '没有解析到图片或视频' : failed ? plScrub(opts.trace?.get(request) || (body && (body.error || body.msg || body.message)) || ('HTTP ' + status)) : '';
          const meta = failed ? null : PL_META.get(request) || null;
          await write(env, ctx, { ...row, ok: !failed, status, reason: msg, meta });
        })().catch(() => {});
        if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(job);
      }
    } catch {}
    return resp;
  }
  return { wrap, guard, isBlocked };
}
// ==== parse-log v3 END ====
// 只记有效链接：和 handleParse 开头的本地校验同一套判断（空 / 不是本站链接 → 站点自己 400，不记）
const pl = createParseLog('kuaishou', { valid: text => {
  const target = shareUrl(extractKsUrl(text));
  return !!target && isKsHost(target.hostname);
} });

// ==== live-chat v1 BEGIN ====
// BEGIN shared chat range
// Keep in sync with alljiexi/lib/chat-range.js. Resolve a single range
// against metadata before get(), including suffixes larger than the file.
function resolveRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header);
  if (!match || !size || !(match[1] || match[2])) return null;
  const offset = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  return offset <= end ? { offset, length: end - offset + 1 } : null;
}

// Keep Content-Length available to R2 and HTTP without buffering the payload.
function exactLength(body, length) {
  if (typeof FixedLengthStream !== 'undefined') return body.pipeThrough(new FixedLengthStream(length));
  let remaining = length;
  return body.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      remaining -= chunk.byteLength;
      if (remaining < 0) throw new RangeError('Oversized body');
      controller.enqueue(chunk);
    },
    flush() { if (remaining) throw new RangeError('Incomplete body'); },
  }));
}

async function readChatFile(bucket, key, header) {
  let obj;
  try {
    let range, size;
    if (header !== null) {
      const meta = await bucket.head(key);
      if (!meta) return new Response('文件不存在', { status: 404 });
      size = meta.size;
      if (!Number.isSafeInteger(size) || size < 0) throw new Error('Invalid size');
      range = resolveRange(header, size);
      if (!range) return new Response(null, { status: 416, headers: {
        'Content-Range': 'bytes */' + size, 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, no-store',
      } });
    }
    obj = await bucket.get(key, range ? { range } : undefined);
    if (!obj) return new Response('文件不存在', { status: 404 });
    if (!obj.body || !Number.isSafeInteger(obj.size) || obj.size < 0) throw new Error('Invalid object');
    // R2 can populate obj.range on an ordinary full GET. Only a client Range
    // request should select the partial-response path in fileResponse().
    if (!range) return { body: obj.body, size: obj.size, httpMetadata: obj.httpMetadata };
    if (size !== obj.size || obj.range?.offset !== range.offset || obj.range?.length !== range.length ||
        range.length > 20 * 1024 * 1024) throw new Error('Unexpected range');
    // Reject bad in-memory objects up front. Stream R2/gateway bodies with
    // backpressure, enforcing the range length without a second 20 MiB copy.
    let body = obj.body;
    if (typeof body.pipeTo === 'function') {
      body = exactLength(body, range.length);
    } else if ((body.byteLength ?? body.size) !== range.length) throw new Error('Incomplete range');
    return { body, range, size, httpMetadata: obj.httpMetadata };
  } catch {
    if (obj?.body?.cancel && !obj.body.locked) obj.body.cancel().catch(() => {});
    return new Response('附件读取失败', { status: 503, headers: { 'Cache-Control': 'no-store' } });
  }
}

function fileResponse(obj, headers) {
  const { range, size } = obj;
  if (range) {
    const { offset, length } = range;
    headers.set('Content-Range', 'bytes ' + offset + '-' + (offset + length - 1) + '/' + size);
  }
  headers.set('Content-Length', String(range ? range.length : size));
  return new Response(obj.body, { status: range ? 206 : 200, headers });
}
// END shared chat range

function createLiveChat(site, opts = {}) {
  const SAFE_SITE = /^[a-z0-9_-]{1,32}$/.test(String(site || '')) ? String(site) : 'other';
  const TYPE_TO_EXT = {
    'image/png': 'png', 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/pjpeg': 'jpg',
    'image/gif': 'gif', 'image/webp': 'webp', 'image/heic': 'heic', 'image/heif': 'heif',
    'image/avif': 'avif', 'image/bmp': 'bmp',
    'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm', 'video/ogg': 'ogv',
    'video/x-matroska': 'mkv', 'video/x-m4v': 'm4v', 'video/3gpp': '3gp', 'video/3gpp2': '3g2',
  };
  const PET_FILES = new Set(['idle.webp', 'interact.webp', 'happy.webp']);
  const SID_RE = /^ch_[a-z0-9_]{6,64}$/;
  const TOKEN_RE = /^[a-f0-9]{32,96}$/;
  const CHAT_COOKIE = 'cl_chat_auth';
  const FILE_MAX = 20 * 1024 * 1024;
  const JSON_BODY_MAX = 16 * 1024;
  const FORM_BODY_MAX = FILE_MAX + 512 * 1024;
  const BODY_MAX = 2000;
  const ONLINE_WINDOW_MS = 35000;
  const DAILY_MSG_LIMIT = 120;
  const DAILY_SESSION_LIMIT = 10;
  const DAILY_UPLOAD_LIMIT = 20;
  const MSG_COOLDOWN_MS = 1200;
  const HUMAN_PASS_TTL_MS = 15 * 60 * 1000;
  const now = opts.now || (() => Date.now());

  const lcJson = (data, status = 200, extraHeaders) => {
    const h = new Headers({
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    });
    if (extraHeaders) {
      for (const [k, v] of Object.entries(extraHeaders)) h.append(k, v);
    }
    return new Response(JSON.stringify(data), { status, headers: h });
  };

  const lcStr = (v, n) => String(v == null ? '' : v).slice(0, n);
  const lcCleanPreview = (v) =>
    Array.from(String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g, ' ').replace(/\s+/g, ' ').trim())
      .slice(0, 120)
      .join('');

  const lcCleanName = (v, fallback) => {
    let s = String(v == null ? '' : v).split(/[\/\\]/).pop() || '';
    s = s.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff"<>|:*?]/g, '').replace(/\s+/g, ' ').trim();
    return (s || fallback || 'file').slice(0, 120);
  };

  const lcFlag = (v) => /^(1|true|yes|on)$/i.test(String(v == null ? '' : v).trim());
  const lcNormType = (t) => String(t || '').toLowerCase().split(';')[0].trim();
  const lcSafeType = (t) => Object.prototype.hasOwnProperty.call(TYPE_TO_EXT, lcNormType(t));

  function lcMatchMagic(type, bytes) {
    if (!bytes || bytes.length < 4) return false;
    const t = lcNormType(type);
    const hasFtyp = () => bytes.length >= 8 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70;
    if (t === 'image/png') return bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47 && bytes[4] === 0x0D && bytes[5] === 0x0A && bytes[6] === 0x1A && bytes[7] === 0x0A;
    if (t === 'image/jpeg' || t === 'image/jpg' || t === 'image/pjpeg') return bytes[0] === 0xFF && bytes[1] === 0xD8 && bytes[2] === 0xFF;
    if (t === 'image/gif') return bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38;
    if (t === 'image/webp') return bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50;
    if (t === 'image/bmp') return bytes[0] === 0x42 && bytes[1] === 0x4D;
    if (t === 'image/heic' || t === 'image/heif' || t === 'image/avif') return hasFtyp();
    if (t === 'video/mp4' || t === 'video/quicktime' || t === 'video/x-m4v' || t === 'video/3gpp' || t === 'video/3gpp2') return hasFtyp();
    if (t === 'video/webm' || t === 'video/x-matroska') return bytes[0] === 0x1A && bytes[1] === 0x45 && bytes[2] === 0xDF && bytes[3] === 0xA3;
    if (t === 'video/ogg') return bytes[0] === 0x4F && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53;
    return false;
  }

  function lcSafePage(p, ownOrigin) {
    p = lcStr(p, 300).trim();
    try {
      const u = new URL(p);
      if ((u.protocol === 'https:' || u.protocol === 'http:') && u.origin === ownOrigin) {
        return (u.origin + u.pathname).slice(0, 300);
      }
    } catch {}
    return (ownOrigin + '/').slice(0, 300);
  }

  function lcIpKey(ip) { return ipLimitKey(ip); }

  function lcSafeEqual(a, b) {
    a = String(a || '');
    b = String(b || '');
    if (a.length !== b.length) return false;
    let x = 0;
    for (let i = 0; i < a.length; i++) x |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return x === 0;
  }

  function lcRandHex(bytes) {
    const buf = new Uint8Array(bytes);
    crypto.getRandomValues(buf);
    let out = '';
    for (const b of buf) out += b.toString(16).padStart(2, '0');
    return out;
  }

  async function lcSha256(str) {
    const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(str)));
    let out = '';
    for (const b of new Uint8Array(d)) out += b.toString(16).padStart(2, '0');
    return out;
  }

  function lcSameOrigin(request, requireProof) {
    const sfs = request.headers.get('Sec-Fetch-Site');
    if (sfs && sfs !== 'same-origin') return false;
    const o = request.headers.get('Origin');
    const own = new URL(request.url).origin;
    if (o && o !== own) return false;
    if (requireProof && !o && sfs !== 'same-origin') return false;
    return true;
  }

  function lcReadAuthCookie(request) {
    const raw = request.headers.get('Cookie') || '';
    for (const part of raw.split(';')) {
      const idx = part.indexOf('=');
      if (idx > 0 && part.slice(0, idx).trim() === CHAT_COOKIE) {
        const val = part.slice(idx + 1).trim();
        const dot = val.indexOf('.');
        if (dot > 0) return { sid: val.slice(0, dot), token: val.slice(dot + 1) };
      }
    }
    return { sid: '', token: '' };
  }

  function lcMakeAuthCookie(sid, token) {
    return CHAT_COOKIE + '=' + sid + '.' + token + '; Path=/api/chat; Max-Age=2592000; HttpOnly; Secure; SameSite=Strict';
  }

  function lcTokenFor(request, sid) {
    const hdr = request.headers.get('X-Chat-Token') || '';
    if (hdr) return hdr;
    const ck = lcReadAuthCookie(request);
    if (ck.sid && ck.token && (!sid || ck.sid === sid)) return ck.token;
    return '';
  }

  async function getAdminPresence(db) {
    try {
      const r = await db.prepare("SELECT last_seen FROM chat_presence WHERE k = 'admin'").first();
      // A negative timestamp preserves the last heartbeat after explicit logout.
      const ts = Number(r && r.last_seen);
      if (Number.isFinite(ts) && ts !== 0) {
        const age = Math.max(0, now() - Math.abs(ts));
        return {
          adminOnline: ts > 0 && age < ONLINE_WINDOW_MS,
          adminLastSeenMinutesAgo: Math.floor(age / 60000),
        };
      }
    } catch {}
    return { adminOnline: false, adminLastSeenMinutesAgo: null };
  }

  async function authSession(db, sid, token) {
    if (!SID_RE.test(sid) || !TOKEN_RE.test(token)) return { ok: false, exists: false, row: null };
    const row = await db.prepare('SELECT id, token_hash, status, unread_user FROM chat_sessions WHERE id = ? AND site = ?').bind(sid, SAFE_SITE).first();
    if (!row) return { ok: true, exists: false, row: null };
    const hash = await lcSha256(token);
    if (!lcSafeEqual(hash, row.token_hash)) return { ok: false, exists: true, row: null };
    return { ok: true, exists: true, row };
  }

  // Cache only completed lookups, scoped to the binding. Never share request
  // promises between Workers events or cache a failed database read.
  const blockCaches = new WeakMap();
  async function isBlocked(db, rawIp, deviceId, fp, sending = false, ctx) {
    const ip = String(rawIp || '').trim().toLowerCase();
    const dev = String(deviceId || '').trim().toLowerCase();
    const f = String(fp || '').trim().toLowerCase();
    if (!sending && opts.isBlocked) return opts.isBlocked({PARSE_DB:db}, ip, dev, f, ctx);
    const conditions = [], values = [];
    for (const value of new Set([ip, lcIpKey(ip)])) {
      if (value) { conditions.push("(type = 'ip' AND value = ?)"); values.push(value); }
    }
    if (dev) { conditions.push("(type = 'device' AND value = ?)"); values.push(dev); }
    if (/^[0-9a-f]{32}$/.test(f)) { conditions.push("(type = 'fp' AND value = ?)"); values.push(f); }
    if (!conditions.length) return false;
    let cache = blockCaches.get(db);
    if (!cache) blockCaches.set(db, cache = new Map());
    const key = JSON.stringify([ip,dev,f]);
    // Sends always query D1. Keep only the last known decision for read failures.
    const lastKnown = cache.get(key);
    let timer;
    try {
      const query = db.prepare('SELECT 1 AS hit FROM blocklist WHERE ' + conditions.join(' OR ') + ' LIMIT 1').bind(...values).first();
      const row = await Promise.race([query, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('blocklist timeout')), 1500);
      })]);
      const blocked = !!row?.hit;
      if (cache.size >= 1024) cache.delete(cache.keys().next().value);
      cache.set(key, blocked);
      return blocked;
    } catch {
      return lastKnown ?? false;
    } finally { clearTimeout(timer); }
  }

  function lcTurnstileRequired(env) {
    return !(env && lcFlag(env.TURNSTILE_DISABLED));
  }

  async function hasHumanPass(db, sid, rawIp) {
    const ip = lcIpKey(rawIp);
    if (!sid || !ip) return false;
    try {
      const r = await db.prepare('SELECT exp FROM rate_counter WHERE k = ?').bind('chat_hp:' + sid + ':' + ip).first();
      return !!(r && Number(r.exp) > now());
    } catch {
      return false;
    }
  }

  async function grantHumanPass(db, sid, rawIp) {
    const ip = lcIpKey(rawIp);
    if (!sid || !ip) return;
    const t = now();
    try {
      await db.prepare(
        'INSERT INTO rate_counter (k, n, last, exp) VALUES (?, 1, ?, ?) ' +
        'ON CONFLICT(k) DO UPDATE SET n = n + 1, last = excluded.last, exp = excluded.exp'
      ).bind('chat_hp:' + sid + ':' + ip, t, t + HUMAN_PASS_TTL_MS).run();
    } catch {}
  }

  async function verifyTurnstile(token, env, request) {
    const secret = String((env && env.TURNSTILE_SECRET_KEY) || '').trim();
    if (!secret) return { ok: false, status: 503, code: 'HUMAN_UNAVAILABLE', error: '人机验证未就绪，请稍后再试' };
    token = String(token || '').trim();
    if (!token || token.length > 2048) return { ok: false, status: 400, code: 'HUMAN_REQUIRED', error: '请先完成人机验证后再发送' };
    try {
      const fd = new URLSearchParams();
      fd.set('secret', secret);
      fd.set('response', token);
      const ip = request.headers.get('cf-connecting-ip') || '';
      if (ip) fd.set('remoteip', ip);
      const r = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
        method: 'POST', redirect: 'manual',
        body: fd,
        signal: AbortSignal.timeout(10000),
      });
      if (!r.ok) return { ok: false, status: 503, code: 'HUMAN_UNAVAILABLE', error: '人机验证服务繁忙，请稍后重试' };
      const j = await r.json().catch(() => null);
      if (!j || j.success !== true) return { ok: false, status: 403, code: 'HUMAN_FAILED', error: '人机验证未通过，请重新验证后再发送' };
      const reqHost = new URL(request.url).hostname.toLowerCase();
      if (String(j.hostname || '').toLowerCase() !== reqHost) {
        return { ok: false, status: 403, code: 'HUMAN_FAILED', error: '人机验证域名不匹配，请刷新页面重试' };
      }
      return { ok: true };
    } catch {
      return { ok: false, status: 503, code: 'HUMAN_UNAVAILABLE', error: '人机验证服务繁忙，请稍后重试' };
    }
  }

  async function takeDailyCounter(db, key, limit, cooldownMs, limitMsg, coolMsg) {
    const t = now();
    const cutoff = cooldownMs > 0 ? t - cooldownMs : t + 1;
    try {
      const got = await db.prepare(
        'INSERT INTO rate_counter (k, n, last, exp) VALUES (?, 1, ?, ?) ' +
        'ON CONFLICT(k) DO UPDATE SET n = n + 1, last = excluded.last ' +
        'WHERE rate_counter.n < ? AND rate_counter.last <= ? RETURNING n'
      ).bind(key, t, t + 2 * 86400000, limit, cutoff).first();
      if (got) return { ok: true };
      const cur = await db.prepare('SELECT n, last FROM rate_counter WHERE k = ?').bind(key).first();
      if (cur && Number(cur.n) >= limit) return { ok: false, status: 429, error: limitMsg };
      return { ok: false, status: 429, error: coolMsg };
    } catch {
      return { ok: false, status: 503, error: '服务繁忙，请稍后重试' };
    }
  }

  async function takeMsgQuota(db, rawIp) {
    const ip = lcIpKey(rawIp);
    if (!ip) return { ok: false, status: 503, error: '无法识别客户端，请稍后重试' };
    const day = new Date(now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
    return takeDailyCounter(db, 'chat:' + ip + ':' + day, DAILY_MSG_LIMIT, MSG_COOLDOWN_MS, '今日发送消息过多，请明天再试', '发送太快了，请稍等一下');
  }

  async function takeSessionQuota(db, rawIp) {
    const ip = lcIpKey(rawIp);
    if (!ip) return { ok: false, status: 503, error: '无法识别客户端，请稍后重试' };
    const day = new Date(now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
    return takeDailyCounter(db, 'chat_sess:' + ip + ':' + day, DAILY_SESSION_LIMIT, 0, '今日新建对话过多，请明天再试', '操作太频繁，请稍后重试');
  }

  async function takeUploadQuota(db, rawIp) {
    const ip = lcIpKey(rawIp);
    if (!ip) return { ok: false, status: 503, error: '无法识别客户端，请稍后重试' };
    const day = new Date(now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
    return takeDailyCounter(db, 'chat_up:' + ip + ':' + day, DAILY_UPLOAD_LIMIT, 0, '今日发送图片/视频次数已达上限，请明天再试', '上传太快了，请稍后重试');
  }

  async function handlePetAsset(file, env) {
    if (!PET_FILES.has(file)) return new Response('Not Found', { status: 404 });
    if (!env || !env.FEEDBACK_BUCKET) return new Response('未绑定存储', { status: 500 });
    const obj = await env.FEEDBACK_BUCKET.get('pet/' + file);
    if (!obj) return new Response('素材未上传', { status: 404 });
    const h = new Headers({
      'Content-Type': 'image/webp',
      'Cache-Control': 'public, max-age=604800',
      'X-Content-Type-Options': 'nosniff',
      'Cross-Origin-Resource-Policy': 'same-origin',
    });
    if (obj.size) h.set('Content-Length', String(obj.size));
    return new Response(obj.body, { status: 200, headers: h });
  }

  async function handleStatus(request, env) {
    const db = env && env.PARSE_DB;
    if (!db || typeof db.prepare !== 'function') return lcJson({ ok: false, error: '对话服务暂不可用' }, 503);
    const sp = new URL(request.url).searchParams;
    const sid = sp.get('sessionId') || '';
    const token = lcTokenFor(request, sid);
    const presence = getAdminPresence(db);
    const humanRequired = lcTurnstileRequired(env);
    let unreadUser = 0, sessionStatus = '', exists = false, humanVerified = !humanRequired;
    if (sid && token) {
      const auth = await authSession(db, sid, token);
      if (auth.ok && auth.exists && auth.row) {
        exists = true;
        unreadUser = Number(auth.row.unread_user) || 0;
        sessionStatus = auth.row.status || 'open';
        if (humanRequired) {
          humanVerified = await hasHumanPass(db, sid, request.headers.get('cf-connecting-ip') || '');
        }
      }
    }
    return lcJson({ ok: true, ...await presence, unreadUser, sessionStatus, exists, humanRequired, humanVerified });
  }

  async function handleMessages(request, env, ctx) {
    const db = env && env.PARSE_DB;
    if (!db || typeof db.prepare !== 'function') return lcJson({ ok: false, error: '对话服务暂不可用' }, 503);
    const clientIp = request.headers.get('cf-connecting-ip') || '';
    const fp = request.headers.get('X-Device-Fp') || '';
    if (await isBlocked(db, clientIp, '', fp, false, ctx)) return lcJson({ ok: false, error: '访问受限' }, 403);
    const sp = new URL(request.url).searchParams;
    const sid = sp.get('sessionId') || '';
    const token = lcTokenFor(request, sid);
    const afterId = Math.max(0, parseInt(sp.get('afterId') || '0', 10) || 0);
    const [adminPresence, auth] = await Promise.all([getAdminPresence(db), authSession(db, sid, token)]);
    if (!auth.ok) return lcJson({ ok: false, error: '会话校验失败' }, 403);
    if (!auth.exists) return lcJson({ ok: true, exists: false, ...adminPresence, status: '', messages: [] });
    const rows = await db.prepare(
      'SELECT id, sender, body, att_key, att_type, att_name, att_size, created_at FROM chat_messages WHERE session_id = ? AND id > ? ORDER BY id ASC LIMIT 100'
    ).bind(sid, afterId).all();
    const list = ((rows && rows.results) || []).map((m) => ({
      id: Number(m.id),
      sender: m.sender,
      body: m.body || '',
      attKey: m.att_key || '',
      attType: m.att_type || '',
      attName: m.att_name || '',
      attSize: Number(m.att_size) || 0,
      createdAt: Number(m.created_at) || 0,
    }));
    if (Number(auth.row.unread_user) > 0) {
      try {
        await db.prepare(`UPDATE chat_sessions SET unread_user=MIN(unread_user,
          (SELECT count(*) FROM chat_messages WHERE session_id=? AND sender='admin' AND id>?))
          WHERE id=? AND site=?`).bind(sid, list.at(-1)?.id ?? afterId, sid, SAFE_SITE).run();
      } catch {}
    }
    return lcJson(
      { ok: true, exists: true, status: auth.row.status || 'open', ...adminPresence, messages: list },
      200,
      { 'Set-Cookie': lcMakeAuthCookie(sid, token) }
    );
  }

  async function handleSend(request, env) {
    if (request.method !== 'POST') return lcJson({ ok: false, error: '方法不支持' }, 405);
    if (!lcSameOrigin(request, true)) return lcJson({ ok: false, error: '禁止跨站请求' }, 403);
    const db = env && env.PARSE_DB;
    if (!db || typeof db.prepare !== 'function') return lcJson({ ok: false, error: '对话服务暂不可用' }, 503);

    const ct = (request.headers.get('content-type') || '').toLowerCase();
    const isMultipart = ct.includes('multipart/form-data');
    const isJsonReq = ct.includes('application/json');
    if (!isMultipart && !isJsonReq) return lcJson({ ok: false, error: '请求格式错误' }, 415);

    const declaredLen = Number(request.headers.get('content-length') || 0);
    if (Number.isFinite(declaredLen) && declaredLen > (isMultipart ? FORM_BODY_MAX : JSON_BODY_MAX)) {
      return lcJson({ ok: false, error: '请求内容过大' }, 413);
    }

    const ownOrigin = new URL(request.url).origin;
    let sid, token = request.headers.get('X-Chat-Token') || '', body, page, deviceId, file = null;
    let tsToken = request.headers.get('X-Turnstile-Token') || '';
    if (isMultipart) {
      let form;
      try { form = await request.formData(); } catch { return lcJson({ ok: false, error: '请求格式错误' }, 400); }
      sid = lcStr(form.get('sessionId'), 80).trim();
      if (!token) token = lcStr(form.get('token'), 120).trim();
      body = lcStr(form.get('body'), BODY_MAX + 1).trim();
      page = lcSafePage(form.get('page'), ownOrigin);
      deviceId = lcStr(form.get('deviceId'), 64).trim();
      if (!tsToken) tsToken = lcStr(form.get('cf-turnstile-response') || form.get('turnstile'), 2048).trim();
      const f = form.get('image');
      if (f && typeof f !== 'string' && f.size > 0) file = f;
    } else {
      let jsonBody;
      try { jsonBody = await request.json(); } catch { return lcJson({ ok: false, error: '请求格式错误' }, 400); }
      if (!jsonBody || typeof jsonBody !== 'object') return lcJson({ ok: false, error: '请求格式错误' }, 400);
      sid = lcStr(jsonBody.sessionId, 80).trim();
      if (!token) token = lcStr(jsonBody.token, 120).trim();
      body = lcStr(jsonBody.body, BODY_MAX + 1).trim();
      page = lcSafePage(jsonBody.page, ownOrigin);
      deviceId = lcStr(jsonBody.deviceId, 64).trim();
      if (!tsToken) tsToken = lcStr(jsonBody.turnstile || jsonBody['cf-turnstile-response'], 2048).trim();
    }
    if (!token && sid) token = lcTokenFor(request, sid);

    if (!body && !file) return lcJson({ ok: false, error: '请先输入消息或选择图片/视频' }, 400);
    if (body.length > BODY_MAX) return lcJson({ ok: false, error: '消息太长，请精简到 2000 字以内' }, 400);

    let attType = '';
    if (file) {
      attType = lcNormType(file.type);
      if (!lcSafeType(attType)) return lcJson({ ok: false, error: '目前只支持发送常见格式的图片和视频' }, 400);
      if (file.size > FILE_MAX) return lcJson({ ok: false, error: '单个文件不能超过 20MB' }, 400);
      if (!env.FEEDBACK_BUCKET) return lcJson({ ok: false, error: '附件功能暂未启用' }, 500);
      let headBytes;
      try { headBytes = new Uint8Array(await file.slice(0, 16).arrayBuffer()); } catch { headBytes = null; }
      if (!lcMatchMagic(attType, headBytes)) {
        return lcJson({ ok: false, error: '文件内容与所选图片/视频格式不符，已拒绝上传' }, 400);
      }
    }

    const clientIp = request.headers.get('cf-connecting-ip') || '';
    const fp = request.headers.get('X-Device-Fp') || '';
    const [blocked, session, pass] = await Promise.all([
      isBlocked(db, clientIp, deviceId, fp, true),
      sid ? authSession(db, sid, token) : null,
      sid && lcTurnstileRequired(env) ? hasHumanPass(db, sid, clientIp) : false,
    ]);
    if (blocked) return lcJson({ ok: false, error: '访问受限' }, 403);

    let activeSid = '';
    if (sid && token) {
      const auth = session;
      if (!auth.ok) return lcJson({ ok: false, error: '会话校验失败，请刷新页面重试' }, 403);
      if (auth.exists) activeSid = sid;
    }

    // 发信息前人机验证：新会话必验；已有会话若 15 分钟内同 IP 已通过则免重复点，否则必须重新验证
    let verifiedNow = false;
    if (lcTurnstileRequired(env)) {
      const hasPass = activeSid && pass;
      if (!hasPass) {
        const vr = await verifyTurnstile(tsToken, env, request);
        if (!vr.ok) return lcJson({ ok: false, code: vr.code, error: vr.error }, vr.status);
        verifiedNow = true;
      }
    }

    const quota = await takeMsgQuota(db, clientIp);
    if (!quota.ok) return lcJson({ ok: false, error: quota.error }, quota.status || 429);

    if (!activeSid) {
      const sq = await takeSessionQuota(db, clientIp);
      if (!sq.ok) return lcJson({ ok: false, error: sq.error }, sq.status || 429);
    }
    if (file) {
      const uq = await takeUploadQuota(db, clientIp);
      if (!uq.ok) return lcJson({ ok: false, error: uq.error }, uq.status || 429);
    }

    // BEGIN shared chat write
    const t = now();
    let newToken = '';
    // 与首条消息一起提交。上传附件期间不会出现空会话。
    let createSession, tokenHash;
    if (!activeSid) {
      activeSid = 'ch_' + t.toString(36) + '_' + lcRandHex(8);
      newToken = lcRandHex(24);
      tokenHash = await lcSha256(newToken);
      const cf = request.cf || {};
      const country = lcStr(cf.country, 8).toUpperCase().replace(/[^A-Z]/g, '');
      const region = lcStr(cf.region, 60);
      const city = lcStr(cf.city, 60);
      const ua = lcStr(request.headers.get('user-agent'), 200);
      createSession = db.prepare(
        'INSERT INTO chat_sessions (id, token_hash, site, page, ip, country, region, city, device_id, ua, status, unread_admin, unread_user, last_msg, last_sender, last_msg_at, created_at, updated_at) ' +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', 0, 0, '', '', 0, ?, ?)"
      ).bind(activeSid, tokenHash, SAFE_SITE, page, lcStr(clientIp, 64), country, region, city, deviceId, ua, t, t);
    }

    let attKey = '', attName = '', attSize = 0;
    if (file) {
      const ext = TYPE_TO_EXT[attType] || 'bin';
      attKey = 'chat/' + activeSid + '/' + t + '_' + lcRandHex(4) + '.' + ext;
      attName = lcCleanName(file.name, 'file.' + ext);
      attSize = Number(file.size) || 0;
      try {
        await env.FEEDBACK_BUCKET.put(attKey, file.stream(), { httpMetadata: { contentType: attType } });
      } catch {
        return lcJson({ ok: false, error: '附件上传失败，请稍后重试' }, 500);
      }
    }

    let msgId;
    try {
      const insert = db.prepare(
        "INSERT INTO chat_messages (session_id, sender, body, att_key, att_type, att_name, att_size, created_at) VALUES (?, 'user', ?, ?, ?, ?, ?, ?) RETURNING id"
      ).bind(activeSid, body, attKey, attType, attName, attSize, t);
      const preview = lcCleanPreview(body || (attKey ? (attType.startsWith('video/') ? '[视频]' : '[图片]') : ''));
      const update = db.prepare(
        "UPDATE chat_sessions SET status = 'open', unread_admin = unread_admin + 1, last_msg = ?, last_sender = 'user', last_msg_at = ?, updated_at = ? WHERE id = ? AND site = ?"
      ).bind(preview, t, t, activeSid, SAFE_SITE);
      if (typeof db.batch === 'function') {
        const results = await db.batch(createSession ? [createSession, insert, update] : [insert, update]);
        if (results.some(r => r.success === false)) throw new Error('chat batch failed');
        msgId = Number(results[createSession ? 1 : 0].results[0].id);
      } else {
        if (createSession) await createSession.run();
        msgId = Number((await insert.first()).id);
        await update.run();
      }
      if (!msgId) throw new Error('missing message id');
    } catch {
      // 兼容非事务写入与提交成功后丢失回执。只清理本次新建且仍为空的会话。
      if (createSession) {
        try {
          await db.prepare(
            'DELETE FROM chat_sessions WHERE id = ? AND site = ? AND token_hash = ? ' +
            'AND NOT EXISTS (SELECT 1 FROM chat_messages WHERE session_id = ?)'
          ).bind(activeSid, SAFE_SITE, tokenHash, activeSid).run();
        } catch {}
      }
      if (attKey) {
        try {
          const used = await db.prepare(
            'SELECT 1 FROM chat_messages WHERE session_id = ? AND att_key = ? LIMIT 1'
          ).bind(activeSid, attKey).first();
          if (!used) await env.FEEDBACK_BUCKET.delete(attKey);
        } catch {}
      }
      return lcJson({ ok: false, error: '消息保存失败，请稍后重试' }, 500);
    }

    if (verifiedNow) await grantHumanPass(db, activeSid, clientIp);
    // END shared chat write
    const adminPresence = await getAdminPresence(db);
    const cookieToken = newToken || token;
    return lcJson(
      {
        ok: true,
        sessionId: activeSid,
        ...(newToken ? { token: newToken } : {}),
        ...adminPresence,
        humanVerified: true,
        message: { id: msgId, sender: 'user', body, attKey, attType, attName, attSize, createdAt: t },
      },
      200,
      cookieToken ? { 'Set-Cookie': lcMakeAuthCookie(activeSid, cookieToken) } : undefined
    );
  }

  async function handleFile(request, env, ctx) {
    if (request.method !== 'GET') return new Response('方法不支持', { status: 405 });
    const db = env && env.PARSE_DB;
    if (!db || !env.FEEDBACK_BUCKET) return new Response('未绑定存储', { status: 500 });
    const clientIp = request.headers.get('cf-connecting-ip') || '';
    if (await isBlocked(db, clientIp, '', request.headers.get('X-Device-Fp') || '', false, ctx)) {
      return new Response('访问受限', { status: 403 });
    }
    const sp = new URL(request.url).searchParams;
    const key = sp.get('key') || '';
    const sid = sp.get('sid') || '';
    const token = lcTokenFor(request, sid);
    const m = key.match(/^chat\/(ch_[a-z0-9_]{6,64})\/[A-Za-z0-9._-]{1,120}$/);
    if (!m || m[1] !== sid || key.includes('..')) return new Response('参数错误', { status: 400 });
    const auth = await authSession(db, sid, token);
    if (!auth.ok || !auth.exists) return new Response('无权访问', { status: 403 });
    const obj = await readChatFile(env.FEEDBACK_BUCKET, key, request.headers.get('Range'));
    if (obj instanceof Response) return obj;
    const type = lcNormType(obj.httpMetadata && obj.httpMetadata.contentType);
    const h = new Headers({
      'Accept-Ranges': 'bytes',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Referrer-Policy': 'no-referrer',
      'Cache-Control': 'private, max-age=300',
    });
    if (lcSafeType(type)) {
      h.set('Content-Type', type);
    } else {
      h.set('Content-Type', 'application/octet-stream');
      h.set('Content-Disposition', 'attachment; filename="file.bin"');
    }
    return fileResponse(obj, h);
  }

  async function handle(request, env, ctx) {
    const url = new URL(request.url);
    const p = url.pathname;
    if (p.startsWith('/api/pet/')) return handlePetAsset(p.slice('/api/pet/'.length), env);
    if (p === '/api/chat/status' && request.method === 'GET') return handleStatus(request, env);
    if (p === '/api/chat/messages' && request.method === 'GET') return handleMessages(request, env, ctx);
    if (p === '/api/chat/send') return handleSend(request, env);
    if (p === '/api/chat/file') return handleFile(request, env, ctx);
    return null;
  }

  return { handle };
}
// ==== live-chat v1 END ====
const liveChat = createLiveChat('kuaishou', {isBlocked:pl.isBlocked});

const app = {
  async fetch(request, env, ctx, url) {
    const chatResp = await liveChat.handle(request, env, ctx);
    if (chatResp) return chatResp;
    if (url.pathname === '/api/parse') return parseRoute(request, env, ctx, url);
    if (url.pathname === '/api/quota' && request.method === 'GET') return handleParseQuota(request, env, 'kuaishou');
    if (url.pathname === '/api/dl' && (request.method === 'GET' || request.method === 'HEAD')) return pl.guard(request, env, ctx, () => handleDl(request, url));
    // 公钥用于页面渲染，服务端仍按 turnstileGate 校验。
    if (url.pathname === '/api/turnstile-key')
      return json({ ok: true, siteKey: (env.TURNSTILE_SITE_KEY || '').trim(), required: !!(env.TURNSTILE_SECRET_KEY || '').trim() });
    if (url.pathname === '/api/health') return json({ ok: true });
    if (url.pathname.startsWith('/api/')) return json({ ok: false, error: '接口不存在' }, 404);
    return env.ASSETS.fetch(request);
  },
};

// CORS 不再是 *：/api/* 只给本站来源（同源、kuaishoujiexi.pages.dev 及预览子域、ALLOWED_ORIGINS 里的自定义域名）回显 Origin，并带 Vary: Origin
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    return applyCors(request, env, await app.fetch(request, env, ctx, url), url);
  },
};

// Shared by all six independently published Pages projects.
function remainingSeconds(deadline) {
  return Math.max(1, Math.ceil((deadline - Date.now()) / 1000));
}

function protection(status = 503, retryAt) {
  const text = status === 429 ? '共享上游额度已达保护上限，请稍后重试'
    : status === 409 ? '这次解析已受理，请勿重复提交'
    : '共享上游保护暂不可用，请稍后重试';
  const error = Object.assign(new Error(text), { protectedStatus: status });
  // Only daily denials use Beijing midnight. Storage failures have a short backoff.
  if (status === 503) retryAt = Date.now() + 60000;
  if (retryAt === undefined) return Object.assign(error, { retry: 60 });
  error.retryAt = retryAt;
  // Keep the existing seconds accessor for callers inspecting a caught error.
  return Object.defineProperty(error, 'retry', { get: () => remainingSeconds(retryAt) });
}

function protectionResponse(error, cooldownUntil = 0) {
  const retry = error.protectedStatus === 429 && error.retryAt !== undefined
    ? remainingSeconds(Math.max(error.retryAt, cooldownUntil)) : error.retry;
  return Response.json({ ok: false, error: error.message }, { status: error.protectedStatus,
    headers: { 'Retry-After': String(retry), 'Cache-Control': 'no-store' } });
}

// One canonical IPv4 or IPv6 /64 key for admission, daily limits and the ledger.
function networkKey(ip) {
  if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(ip) && ip.split('.').every(x => String(+x) === x && +x < 256)) return ip;
  if (!ip.includes(':') || !/^[a-f\d:.]{2,45}$/i.test(ip)) return '';
  let canonical;
  try { canonical = new URL('http://[' + ip + ']').hostname.slice(1,-1); }
  catch { return ''; }
  const [left,right] = canonical.split('::');
  const head = left ? left.split(':') : [], tail = right ? right.split(':') : [];
  const words = [...head, ...Array(8-head.length-tail.length).fill('0'), ...tail];
  if (words.slice(0,6).join(':') === '0:0:0:0:0:ffff') {
    const a = parseInt(words[6],16), b = parseInt(words[7],16);
    return [a >> 8,a & 255,b >> 8,b & 255].join('.');
  }
  return words.slice(0,4).join(':') + '::/64';
}

function trustedNetwork(request) {
  const ip = networkKey(request.headers.get('cf-connecting-ip') || '');
  if (!ip) throw protection();
  return ip;
}

async function budgetDeadline(operation) {
  let timer;
  try {
    return await Promise.race([operation, new Promise((_, reject) => {
      timer = setTimeout(() => reject(protection()), 2000);
    })]);
  } finally { clearTimeout(timer); }
}

// Convert the original JSON number token before binary floating-point rounding.
// A fractional smallest unit is charged as one whole unit. Bound parsing work;
// unrepresentable or malformed receipts require reconciliation with the fuse off.
function receiptUnits(source, scale) {
  if (!source || source.length > 256 || !Number.isSafeInteger(scale) || scale <= 0) return null;
  const match = /^(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(source);
  if (!match) return null;
  const [, integer, fraction = '', exponent = '0'] = match;
  const coefficient = BigInt(integer + fraction) * BigInt(scale);
  if (coefficient === 0n) return 0;
  const digits = coefficient.toString();
  const decimalPoint = digits.length + Number(exponent) - fraction.length;
  if (decimalPoint <= 0) return 1;
  if (decimalPoint > 16) return null;
  const whole = digits.slice(0,decimalPoint).padEnd(decimalPoint,'0');
  const units = Number(whole) + Number(/[1-9]/.test(digits.slice(decimalPoint)));
  return Number.isSafeInteger(units) ? units : null;
}

// JSON.parse has validated the document but discarded duplicate members and
// rounded numbers. Walk the original text for exactly one top-level billing key.
// Skip entire strings (including escaped quotes) at every depth.
function readCharge(body, payload, field, scale) {
  if (!payload || Array.isArray(payload) || !Object.hasOwn(payload, field) ||
      typeof payload[field] !== 'number') return null;
  let depth = 0, source;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === '{' || ch === '[') depth++;
    else if (ch === '}' || ch === ']') depth--;
    else if (ch === '"') {
      const start = i;
      while (++i < body.length && body[i] !== '"') {
        if (body[i] === '\\') i++;
      }
      if (depth !== 1) continue;
      let j = i + 1;
      while (/\s/.test(body[j])) j++;
      if (body[j] !== ':' || JSON.parse(body.slice(start, i + 1)) !== field) continue;
      if (source !== undefined) return null;
      j++;
      while (/\s/.test(body[j])) j++;
      const begin = j;
      while (j < body.length && /[0-9.eE+-]/.test(body[j])) j++;
      source = body.slice(begin, j);
    }
  }
  return receiptUnits(source, scale);
}

async function stopOnUncertainty(db) {
  try {
    const row = await budgetDeadline(db.prepare(
      'UPDATE rf_control SET enabled=0 WHERE id=1 RETURNING enabled'
    ).first());
    if (row?.enabled !== 0) throw protection();
  } catch {
    console.error('RedFox: shared fuse write unconfirmed, reconcile outstanding permits');
    throw protection();
  }
}

// BEGIN shared media reliability
function mediaSample(env, ctx, site, route, success, started, micros = null) {
  const time = Date.now();
  if (!env.PARSE_DB?.prepare) return;
  const ms = Math.max(0,Math.min(time-started,3600000));
  try {
    const priced = Number.isSafeInteger(micros) && micros>=0 && micros<=1000000000000;
    const job = env.PARSE_DB.prepare('INSERT INTO media_window(slot,site,route,n,ok,ms,slow,priced,micros) VALUES(?,?,?,1,?,?,?,?,?) '+
      'ON CONFLICT(slot,site,route) DO UPDATE SET n=n+1,ok=ok+excluded.ok,ms=ms+excluded.ms,slow=slow+excluded.slow,priced=priced+excluded.priced,micros=micros+excluded.micros')
      .bind(Math.floor(time/300000),site,route,+!!success,ms,+(ms>8000),+priced,priced?micros:0).run().catch(()=>{});
    ctx?.waitUntil?.(job);
  } catch { /* No retries or changes to quota on metric failure. */ }
}

// Only call on a verification rejection BEFORE mediaTask. Never infer this
// from the HTTP status of an admission, storage or upstream failure.
function mediaUnconsumed(request, response) {
  if (request.headers.has('X-Jx-Renew')) {
    response.headers.set('X-Jx-Renew-State','unconsumed');
    response.headers.set('Cache-Control','private, no-store');
  }
  return response;
}

// Single-use recovery after a successful, fully authenticated parse. Only opaque
// digests are stored. No renewal creates a successor ticket or retries on its own.
async function mediaTask(request,env,ctx,site,input) {
  const start=Date.now(), db=env.PARSE_DB;
  const raw=request.headers.get('X-Jx-Renew');
  const renew=raw!==null;
  const ip=request.headers.get('CF-Connecting-IP');
  const enabled=db?.prepare && networkKey(ip || '') && request.headers.get('X-Jx-Task')==='1';
  const bad=()=>Response.json({ok:false,code:-1,msg:'刷新凭据已失效，请重新解析',error:'刷新凭据已失效，请重新解析'},
    {status:409,headers:{'Cache-Control':'no-store'}});
  const day=Math.floor((start+28800000)/86400000);
  async function digest(token) {
    const msg=JSON.stringify(['renew-v1',day,site,ip,new URL(request.url).origin,input,token]);
    const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(msg));
    return 'renew:'+btoa(String.fromCharCode(...new Uint8Array(bytes)));
  }
  if(renew) {
    if(!enabled || !/^[a-f0-9-]{36}$/.test(raw))return {error:bad()};
    try {
      const used=await budgetDeadline(db.prepare('DELETE FROM media_guard WHERE k=? AND exp>? RETURNING k').bind(await digest(raw),Date.now()).first());
      if(!used?.k) return {error:bad()};
    } catch {return {error:bad()};}
  }
  return {renew, async finish(response) {
    mediaSample(env,ctx,site,renew?'refreshed':'parsed',true,start);
    if (renew) {
      response.headers.set('X-Jx-Refreshed','1');
      response.headers.set('X-Jx-Server-Time',String(Date.now()));
    }
    if(!enabled || renew || !response.ok) return response;
    try {
      const id=crypto.randomUUID();
      const expiration=Math.min(Date.now()+60*60000,(day+1)*86400000-28800000);
      const key=await digest(id);
      const ticket=await budgetDeadline(db.prepare('INSERT INTO media_guard(k,exp) VALUES(?,?) RETURNING k').bind(key,expiration).first());
      const now=Date.now();
      if(ticket?.k===key && now<expiration) {
        response.headers.set('X-Jx-Server-Time',String(now));
        response.headers.set('X-Jx-Renew',id);
        response.headers.set('X-Jx-Valid-For',String(expiration-now));
        response.headers.set('Cache-Control','private, no-store');
      }
    } catch { /* Keep the completed result even if optional renewal is unavailable. */ }
    return response;
  }};
}

function mediaDeadline(ms) {
  const until=Date.now()+ms;
  return {
    get left(){return Math.max(0,until-Date.now());},
    limit(max){return Math.max(1,Math.min(max,this.left));},
    signal(prior) {
      if(!this.left)throw new DOMException('解析已超时','TimeoutError');
      const hard=AbortSignal.timeout(this.limit(30000));
      if(!prior)return hard;
      if(AbortSignal.any)return AbortSignal.any([prior,hard]);
      const control=new AbortController();
      const done=()=>{
        prior.removeEventListener('abort',done);
        hard.removeEventListener('abort',done);
        control.abort(prior.aborted?prior.reason:hard.reason);
      };
      if(prior.aborted || hard.aborted)done();
      else for(const input of [prior,hard])input.addEventListener('abort',done,{once:true});
      return control.signal;
    }
  };
}
// END shared media reliability

// Auxiliary route cooldown and telemetry run before/after every RedFox call.
// No URLs, tokens, network addresses or account keys are stored in D1.
function mediaDispatch(request, env, site, ctx) {
  const db = env.PARSE_DB;
  const secret = env.REDFOX_NETWORK_SECRET || env.REDFOX_API_KEY;
  async function count(kind) {
    try {
      const task = db.prepare('INSERT INTO media_quality(day,site,kind,n,ms) VALUES(?,?,?,1,0) ' +
        'ON CONFLICT(day,site,kind) DO UPDATE SET n=n+1')
        .bind(Math.floor((Date.now()+28800000)/86400000),site,kind).run().catch(() => {});
      if (ctx?.waitUntil) ctx.waitUntil(task);
      else await budgetDeadline(task);
    } catch { /* An observability failure must not replay an upstream call. */ }
  }
  async function lease(route, candidate) {
    const now = Date.now();
    let key = '';
    if (secret && env.REDFOX_SHARED_BUDGET !== '1') {
      const enc = new TextEncoder();
      const hmac = await crypto.subtle.importKey('raw',enc.encode(secret),{name:'HMAC',hash:'SHA-256'},false,['sign']);
      const input = ['media-v1','redfox',route,request.headers.get('cf-connecting-ip'),candidate,request.headers.get('X-Jx-Renew') || ''];
      const digest = await crypto.subtle.sign('HMAC',hmac,enc.encode(JSON.stringify(input)));
      key = 'op:' + btoa(String.fromCharCode(...new Uint8Array(digest)));
      const row = await db.prepare('INSERT INTO media_guard(k,exp) SELECT ?,? WHERE NOT EXISTS ' +
        '(SELECT 1 FROM media_guard WHERE k=? AND exp>?) ON CONFLICT(k) DO UPDATE SET exp=excluded.exp ' +
        'WHERE media_guard.exp<=? RETURNING k').bind(key,now+30000,route,now,now).first();
      if (row?.k === key) return;
    }
    const cool = await db.prepare('SELECT exp FROM media_guard WHERE k=? AND exp>?').bind(route,now).first();
    if (cool) return { protectedStatus:429, retryAt:cool.exp, reason:'backoff' };
    if (key) return { protectedStatus:409, retryAt:now+30000, reason:'duplicate' };
  }
  return async function prepareDispatch(url, init) {
    const endpoint = new URL(url);
    const path = endpoint.pathname;
    const route = 'cool:' + site + ':redfox:' + path;
    const guarded = db?.prepare && path !== '/story/web/points/api-key/balance';
    if (guarded) {
      let body = init.body || endpoint.search;
      // Ignore deployment metadata, never signatures or distinct fallback inputs.
      if (typeof body === 'string') {
        try { const item = JSON.parse(body); delete item.source; body = JSON.stringify(item); } catch {}
      }
      let blocked;
      try { blocked = await budgetDeadline(lease(route, body)); }
      catch { await count('guard_error'); } // Auxiliary table may predate deployment.
      if (blocked) {
        await count(blocked.reason);
        const duplicate = blocked.protectedStatus === 409;
        throw Object.assign(new Error(duplicate ? '这次解析已受理，请勿重复提交' : '上游暂时限流，请稍后重试'),
          blocked, { retry: remainingSeconds(blocked.retryAt) });
      }
    }
    // Every rejection above occurs before reserving a paid permit. After
    // reservation, transport/stream failures are ambiguous and never refunded.
    return async function send(inspect, onUncertain) {
      const began = Date.now();
      const metric = path.endsWith('/queryWorkDetail') ? 'rf_detail' : 'rf_media';
      let response, body, receivedAt, payload, cost = null, ok = false, pause = false;
      try {
        try {
          response = await fetch(url, init);
          receivedAt = Date.now();
          pause = [401,402,403,429].includes(response.status);
          body = await response.text();
        } catch {
          if (onUncertain) await onUncertain();
          throw protection(502);
        }
        try { payload = JSON.parse(body); } catch { /* Preserve the wire text for receipt auditing. */ }
        const field = env.REDFOX_RECEIPT_FIELD;
        if (typeof field === 'string' && field && payload) {
          try { cost = readCharge(body, payload, field, 1000000); } catch {}
        }
        const code = Number(payload?.code ?? 0);
        pause ||= [401,402,403,429,4001,3106,3107].includes(code);
        await inspect(response.status, payload, receivedAt, body);
        ok = response.ok && !!payload && [0,200,2000].includes(code);
        // Internal callers use only these response fields. Share the decoded
        // value with them instead of teeing the upstream stream or parsing twice.
        return {
          ok: response.ok, status: response.status, headers: response.headers,
          text: async () => body,
          json: async () => {
            if (payload === undefined) throw new SyntaxError('Invalid RedFox JSON');
            return payload;
          },
        };
      } catch (error) {
        pause ||= ['auth','balance','rate_limit'].includes(error.reason);
        throw error;
      } finally {
        if (guarded) {
          mediaSample(env, ctx, site, metric, ok, began, cost);
          const counted = count('redfox');
          if (pause) {
            const seconds = Math.min(300, Math.max(60, Number(response?.headers.get('retry-after')) || 0));
            try {
              await budgetDeadline(db.prepare('INSERT INTO media_guard(k,exp) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET exp=max(exp,excluded.exp)')
                .bind(route, Date.now() + seconds * 1000).run());
            } catch { await count('guard_error'); }
          }
          await counted;
        }
      }
    };
  };
}

function redfoxClient(request, env, site, input, ctx, clock = mediaDeadline(32000)) {
  const prepareDispatch = mediaDispatch(request, env, site, ctx);
  const owner = crypto.randomUUID();
  const seen = new Set();
  let ordinal = 0;
  let stopped;
  return async function guardedFetch(url, init) {
    if (stopped) throw stopped;
    try {
      return await attemptFetch(url, init);
    } catch (e) {
      if (e.protectedStatus) stopped = e;
      throw e;
    }
  };

  function checkUpstream(http, payload, receivedAt) {
    if (http >= 300 && http < 400) throw protection(502);
    const code = /^\d{1,6}$/.test(String(payload?.code)) ? Number(payload.code) : null;
    const message = String(payload?.msg || payload?.message || '');
    let reason;
    if (http === 429 || code === 429 || /限流|too many requests/i.test(message)) reason = 'rate_limit';
    else if ([401,403].includes(http) || [401,403,4001,3106,3107].includes(code)) reason = 'auth';
    else if (http === 402 || code === 402 || /余额不足|欠费|insufficient|balance/i.test(message)) reason = 'balance';
    if (reason) {
      const error = reason === 'rate_limit' ? protection(429, receivedAt + 60000) : protection(502);
      error.message = {rate_limit:'上游解析服务暂时限流，请稍后重试',auth:'上游凭证验证失败，请联系站长',balance:'上游账户暂不可用，请联系站长'}[reason];
      throw Object.assign(error, { reason, http, code });
    }
  }

  async function attemptFetch(url, init = {}) {
    const endpoint = new URL(url);
    if (endpoint.origin !== 'https://redfox.hk' || endpoint.username || endpoint.password) throw protection();
    const path = endpoint.pathname;
    const candidate = path + '\n' + (init.body || '');
    if (seen.has(candidate)) throw new Error('重复候选链接');
    seen.add(candidate);
    let send;
    try {
      init = { ...init, signal: clock.signal(init.signal), redirect: 'manual' };
      init.signal.throwIfAborted?.();
      send = await prepareDispatch(url, init);
      if (init.signal.aborted) throw protection(502);
      if (env.REDFOX_SHARED_BUDGET !== '1') return await send(checkUpstream);
    } catch (error) {
      if (error.protectedStatus) throw error;
      throw Object.assign(protection(502), { message: '上游解析服务暂不可用，请稍后重试' });
    }
    let day, requestId, attempt, receipt;
    const db = env.REDFOX_BUDGET_DB;
    try {
      const secret = env.REDFOX_NETWORK_SECRET;
      if (!secret || !db) throw protection();
      const enc = new TextEncoder();
      const key = await crypto.subtle.importKey('raw', enc.encode(secret), {name:'HMAC',hash:'SHA-256'}, false, ['sign']);
      async function digest(value) {
        const bytes = await crypto.subtle.sign('HMAC',key,enc.encode(value));
        return Array.from(new Uint8Array(bytes), x => x.toString(16).padStart(2,'0')).join('');
      }
      const network = await digest(trustedNetwork(request));
      // Legacy callers without an explicit identity share one operation per input/day.
      const identity = request.headers.get('Idempotency-Key') ||
        'legacy:' + new Date(Date.now()+28800000).toISOString().slice(0,10) + ':' + input;
      requestId = await digest(JSON.stringify([site,network,identity]));
      const candidateHash = await digest(candidate);
      const now = Date.now(), local = now + 28800000;
      day = new Date(local).toISOString().slice(0,10);
      const resetAt = now + 86400000 - (local % 86400000);
      // One SQLite write arbitrates both caps, request ownership and candidate uniqueness.
      const row = await budgetDeadline(db.prepare(`
        INSERT INTO rf_attempt(request_id,owner,ordinal,candidate,day,network,site,path,estimated)
        SELECT ?,?,?,?,?,?,?,p.path,p.points FROM rf_day d JOIN rf_price p ON p.path=?
        WHERE d.day=? AND d.enabled=1 AND EXISTS (SELECT 1 FROM rf_control WHERE id=1 AND enabled=1)
          AND (p.points > 0 OR p.path='/story/web/points/api-key/balance')
          AND (p.receipt_field IS NULL OR (length(trim(p.receipt_field)) > 0
               AND p.receipt_scale <= 9007199254740991))
          AND (SELECT COUNT(*) FROM rf_attempt WHERE day=d.day AND network=?) < d.network_limit
          AND (SELECT COALESCE(SUM(MAX(estimated,COALESCE(actual,0))),0) FROM rf_attempt WHERE day=d.day)
              + p.points <= MIN(d.daily_points,d.opening_points-d.reserve)
          AND (?=0 OR EXISTS(SELECT 1 FROM rf_attempt WHERE request_id=? AND owner=? AND ordinal=0))
        ON CONFLICT DO NOTHING RETURNING ordinal,
          (SELECT receipt_field FROM rf_price WHERE path=rf_attempt.path) AS field,
          (SELECT receipt_scale FROM rf_price WHERE path=rf_attempt.path) AS scale
      `).bind(requestId,owner,ordinal,candidateHash,day,network,site,path,day,network,ordinal,requestId,owner).first());
      if (!row) {
        const previous = await budgetDeadline(db.prepare('SELECT owner FROM rf_attempt WHERE request_id=? AND ordinal=0').bind(requestId).first());
        if (previous && previous.owner !== owner) throw protection(409);
        // The production partial unique index rejects overlapping permits at
        // INSERT. This read only selects Retry-After and never authorizes a send.
        const busy = await budgetDeadline(db.prepare(
          'SELECT 1 AS pending FROM rf_attempt WHERE upstream_http IS NULL AND actual IS NULL LIMIT 1'
        ).first());
        throw protection(429, busy ? Date.now() + 60000 : resetAt);
      }
      receipt = row;
      attempt = ordinal++;
      const expired = new Date(Date.now()+28800000).toISOString().slice(0,10) !== day;
      if (expired || init.signal?.aborted) {
        // This owner knows fetch never started. Preserve legacy estimate-only
        // accounting across midnight, without leaving a pending dispatch lock.
        const cancel = expired && receipt.field == null
          ? 'UPDATE rf_attempt SET actual=0'
          : 'DELETE FROM rf_attempt';
        await budgetDeadline(db.prepare(
          cancel + ' WHERE request_id=? AND ordinal=? AND owner=? ' +
          'AND upstream_http IS NULL AND actual IS NULL RETURNING ordinal'
        ).bind(requestId,attempt,owner).first());
        throw expired ? protection(429, resetAt) : protection(502);
      }
    } catch (error) {
      if (error.protectedStatus) throw error;
      throw protection();
    }
    const required = receipt.field != null;
    async function settle(http, payload, receivedAt, body) {
      let actual = null;
      try {
        if (required) actual = readCharge(body, payload, receipt.field, receipt.scale);
      } catch { /* A malformed or ambiguous receipt remains unknown. */ }
      try {
        const confirmation = db.prepare(
          'UPDATE rf_attempt SET upstream_http=?, actual=? WHERE request_id=? AND ordinal=? AND owner=? ' +
          'AND upstream_http IS NULL AND actual IS NULL RETURNING ordinal'
        ).bind(http,actual,requestId,attempt,owner);
        if (required && actual === null) {
          const [recorded, stopped] = await budgetDeadline(db.batch([
            confirmation, db.prepare('UPDATE rf_control SET enabled=0 WHERE id=1 RETURNING enabled')
          ]));
          if (!recorded.results?.length || stopped.results?.[0]?.enabled !== 0) throw protection();
        } else if (!await budgetDeadline(confirmation.first())) {
          throw protection();
        }
      } catch {
        // Confirmation may have committed. Never replay it or refund the permit.
        if (required) await stopOnUncertainty(db);
        throw protection();
      }
      checkUpstream(http, payload, receivedAt);
    }
    return send(settle, required ? () => stopOnUncertainty(db) : null);
  }
}

// Use a separate daily counter for outstanding local success slots. A crashed
// invocation conservatively occupies a slot for this quota day only.
async function holdSuccess(db, key, limit) {
  const hold = 'rf_hold:' + key;
  try {
    const row = await budgetDeadline(db.prepare(`
      INSERT INTO rate_counter(k,n,last,exp)
      SELECT ?,1,0,exp FROM rate_counter WHERE k=? AND n < ?
      ON CONFLICT(k) DO UPDATE SET n=n+1
      WHERE n+(SELECT n FROM rate_counter WHERE k=?) < ? RETURNING n
    `).bind(hold,key,limit,key,limit).first());
    if (!row) return protectionResponse(Object.assign(protection(429), {message:'本站今日成功次数已用完或已预留，请稍后重试'}));
    return null;
  } catch { return protectionResponse(Object.assign(protection(), {message:'本站次数查询暂不可用，请稍后重试'})); }
}

async function releaseSuccess(db,key) {
  try {
    await budgetDeadline(db.prepare('UPDATE rate_counter SET n=n-1 WHERE k=? AND n>0 RETURNING n')
      .bind('rf_hold:' + key).first());
  } catch { /* Keep the slot on uncertain completion. */ }
}

async function withSuccessSlot(db,key,limit,parse,cooldownUntil = 0,renew = false) {
  // A single-use renewal already consumed its slot. Only mediaTask may set
  // renew after checking the request binding and deleting its unexpired token.
  const denied = renew ? null : await holdSuccess(db,key,limit);
  if (denied) return denied;
  let failure;
  let uncertain = false;
  try {
    const result = await parse();
    uncertain = result instanceof Response && result.status === 503;
    return result;
  } catch (error) {
    if (!error.protectedStatus) throw error;
    failure = error;
  } finally {
    if (!renew && !uncertain) await releaseSuccess(db,key);
  }
  // The release itself can take time. Only form Retry-After once it has settled.
  return protectionResponse(failure, cooldownUntil);
}
