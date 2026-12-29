// ============================================================
// 临时邮箱 Worker —— dodozozo.xyz
// 功能：
//   1. email() 事件：接收 Cloudflare Email Routing catch-all 转入的邮件，
//      轻量解析 MIME 后存入 KV（key = 收件地址，TTL 24 小时）
//   2. fetch() API：
//        GET /api/new                          → 生成随机临时地址
//        GET /api/mails?address=xxx@dodozozo.xyz → 返回该地址的邮件列表
// 部署：整段复制粘贴到 Cloudflare Worker 编辑器即可，无需打包、无外部依赖。
// KV binding 名必须为：MAIL_KV
// eSIM 加密锁还需 send_email binding，名必须为：SEND_EMAIL
//   （目的地址 loqoloqo@icloud.com 需先在 Email Routing 里验证）
// ============================================================

const DOMAIN = "dodozozo.xyz";
const TTL_SECONDS = 24 * 60 * 60; // 邮件保留 24 小时
const MAX_MAILS_PER_ADDRESS = 50;
const MAX_BODY_CHARS = 50000;
// eSIM 加密锁：验证码发到这个邮箱，解锁后 30 分钟内可查看
const ESIM_VERIFY_EMAIL = "loqoloqo@icloud.com";
const ESIM_CODE_TTL = 10 * 60; // 验证码有效期 10 分钟
const ESIM_TOKEN_TTL = 30 * 60; // 解锁 token 有效期 30 分钟
const ESIM_SEND_INTERVAL = 60; // 发码限频：60 秒一次
const ESIM_MAX_ATTEMPTS = 5; // 验证码连续错误 5 次作废

export default {
  // ---------- 收信 ----------
  async email(message, env, ctx) {
    const to = (message.to || "").trim().toLowerCase();
    if (!isValidAddress(to)) {
      // 不是本域名的地址直接拒收，避免 catch-all 误收
      message.setReject("Address not accepted");
      return;
    }

    let rawText = "";
    try {
      const buf = await new Response(message.raw).arrayBuffer();
      rawText = bytesToBinaryString(new Uint8Array(buf));
    } catch (e) {
      rawText = "";
    }

    const parsed = await parseMime(rawText);
    const mail = {
      id: crypto.randomUUID(),
      from: parsed.from || message.from || "",
      to,
      subject: parsed.subject || "(无主题)",
      date: parsed.date || new Date().toISOString(),
      text: (parsed.text || "").slice(0, MAX_BODY_CHARS),
      code: extractCode(parsed.subject, parsed.text),
      links: Array.isArray(parsed.links) ? parsed.links.slice(0, 20) : [],
      esim: parsed.esim || null,
    };

    const key = kvKey(to);
    let list = [];
    try {
      const existing = await env.MAIL_KV.get(key, "json");
      if (Array.isArray(existing)) list = existing;
    } catch (e) {
      list = [];
    }
    list.unshift(mail);
    list = list.slice(0, MAX_MAILS_PER_ADDRESS);
    await env.MAIL_KV.put(key, JSON.stringify(list), {
      expirationTtl: TTL_SECONDS,
    });
  },

  // ---------- HTTP API ----------
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }

    if (url.pathname === "/api/esim/request-code") {
      if (request.method !== "POST")
        return json({ ok: false, error: "Method not allowed" }, 405);
      return handleRequestCode(env);
    }
    if (url.pathname === "/api/esim/verify") {
      if (request.method !== "POST")
        return json({ ok: false, error: "Method not allowed" }, 405);
      return handleVerify(request, env);
    }
    if (request.method !== "GET") {
      return json({ ok: false, error: "Method not allowed" }, 405);
    }

    if (url.pathname === "/api/new") {
      const address = await generateAddress(env);
      return json({ ok: true, address, domain: DOMAIN, ttlHours: 24 });
    }

    if (url.pathname === "/api/mails") {
      const address = (url.searchParams.get("address") || "")
        .trim()
        .toLowerCase();
      if (!isValidAddress(address)) {
        return json(
          { ok: false, error: "Invalid address, must end with @" + DOMAIN },
          400
        );
      }
      let list = [];
      try {
        const data = await env.MAIL_KV.get(kvKey(address), "json");
        if (Array.isArray(data)) list = data;
      } catch (e) {
        list = [];
      }
      const unlocked = await isUnlocked(request, env);
      const mails = unlocked
        ? list.map((m) => ({ ...m, locked: false }))
        : list.map((m) => (isEsimMail(m) ? maskMail(m) : { ...m, locked: false }));
      return json({ ok: true, address, count: mails.length, unlocked, mails });
    }

    if (url.pathname === "/" || url.pathname === "/api/health") {
      return json({
        ok: true,
        service: "temp-mail",
        domain: DOMAIN,
        endpoints: ["/api/new", "/api/mails?address=xxx@" + DOMAIN,
          "POST /api/esim/request-code", "POST /api/esim/verify"],
      });
    }

    return json({ ok: false, error: "Not found" }, 404);
  },
};


// ============================================================
// eSIM 加密锁：主题含「您的eSIM订单已确认」的邮件需邮箱验证码解锁
// ============================================================

function isEsimMail(mail) {
  return !!mail && (mail.subject || "").indexOf(ESIM_SUBJECT) !== -1;
}

// 未解锁时脱敏：只留 id/from/to/subject/date，其余置空
function maskMail(mail) {
  return {
    id: mail.id,
    from: mail.from,
    to: mail.to,
    subject: mail.subject,
    date: mail.date,
    text: "🔒 已加密，验证后查看",
    code: null,
    links: null,
    esim: null,
    locked: true,
  };
}

async function sha256Hex(str) {
  const buf = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(str)
  );
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function timingSafeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length)
    return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function randomDigits(n) {
  const bytes = new Uint8Array(n);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => String(b % 10)).join("");
}

function randomToken() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

// 请求是否带有效解锁 token（Authorization: Bearer <token>）
async function isUnlocked(request, env) {
  const auth = request.headers.get("Authorization") || "";
  const m = auth.match(/^Bearer\s+([A-Za-z0-9_-]+)$/);
  if (!m) return false;
  try {
    const exp = await env.MAIL_KV.get("esim_token:" + m[1]);
    if (!exp) return false;
    return Number(exp) > Date.now();
  } catch (e) {
    return false;
  }
}

// 发验证码到 ESIM_VERIFY_EMAIL（限频 60 秒，验证码存哈希、10 分钟过期）
async function handleRequestCode(env) {
  const now = Date.now();
  try {
    const last = Number(await env.MAIL_KV.get("esim_code_last")) || 0;
    const wait = Math.ceil((last + ESIM_SEND_INTERVAL * 1000 - now) / 1000);
    if (last && wait > 0) {
      return json(
        { ok: false, error: "发送太频繁，请 " + wait + " 秒后再试", retryAfter: wait },
        429
      );
    }
  } catch (e) {}

  const code = randomDigits(6);
  const record = {
    hash: await sha256Hex(code),
    exp: now + ESIM_CODE_TTL * 1000,
    attempts: 0,
  };
  await env.MAIL_KV.put("esim_code", JSON.stringify(record), {
    expirationTtl: ESIM_CODE_TTL,
  });

  try {
    await sendVerifyEmail(env, code);
  } catch (e) {
    // 发送失败：作废验证码且不占限频，方便修好配置后立刻重试
    try { await env.MAIL_KV.delete("esim_code"); } catch (e2) {}
    return json(
      { ok: false, error: "验证码发送失败：" + String((e && e.message) || e) },
      502
    );
  }
  await env.MAIL_KV.put("esim_code_last", String(now), {
    expirationTtl: ESIM_SEND_INTERVAL + 60,
  });
  return json({ ok: true, message: "验证码已发送到 " + ESIM_VERIFY_EMAIL, expiresIn: ESIM_CODE_TTL });
}

// 兼容两种 send_email API：新版对象形式 / 旧版 EmailMessage 原始 MIME
async function sendVerifyEmail(env, code) {
  if (!env.SEND_EMAIL || typeof env.SEND_EMAIL.send !== "function") {
    throw new Error("未配置 SEND_EMAIL binding（send_email）");
  }
  const subject = "临时邮箱 eSIM 查看验证码";
  const text =
    "你的临时邮箱 eSIM 查看验证码是：" + code + "\n" +
    "10 分钟内有效，请勿转发给他人。\n" +
    "如果不是你本人操作，请忽略本邮件。";
  try {
    await env.SEND_EMAIL.send({
      from: "noreply@" + DOMAIN,
      to: ESIM_VERIFY_EMAIL,
      subject,
      text,
    });
    return;
  } catch (e1) {
    if (typeof EmailMessage === "undefined") throw e1;
    const raw =
      "From: noreply@" + DOMAIN + "\r\n" +
      "To: " + ESIM_VERIFY_EMAIL + "\r\n" +
      "Subject: =?UTF-8?B?" + b64Utf8(subject) + "?=\r\n" +
      "MIME-Version: 1.0\r\n" +
      "Content-Type: text/plain; charset=UTF-8\r\n" +
      "Content-Transfer-Encoding: base64\r\n\r\n" +
      b64Utf8(text);
    await env.SEND_EMAIL.send(
      new EmailMessage("noreply@" + DOMAIN, ESIM_VERIFY_EMAIL, raw)
    );
  }
}

function b64Utf8(str) {
  const bytes = new TextEncoder().encode(str);
  return btoa(bytesToBinaryString(bytes));
}

// 校验验证码，正确发 30 分钟解锁 token；连续错误 5 次作废
async function handleVerify(request, env) {
  let body = {};
  try { body = await request.json(); } catch (e) {}
  const code = String((body && body.code) || "").trim();
  if (!/^\d{6}$/.test(code)) {
    return json({ ok: false, error: "请输入 6 位验证码" }, 400);
  }
  let record = null;
  try { record = await env.MAIL_KV.get("esim_code", "json"); } catch (e) {}
  if (!record || !record.hash || Number(record.exp) <= Date.now()) {
    return json({ ok: false, error: "验证码已过期，请重新发送" }, 401);
  }
  if (Number(record.attempts) >= ESIM_MAX_ATTEMPTS) {
    try { await env.MAIL_KV.delete("esim_code"); } catch (e) {}
    return json({ ok: false, error: "错误次数过多，验证码已作废，请重新发送" }, 401);
  }
  const hash = await sha256Hex(code);
  if (!timingSafeEqual(hash, record.hash)) {
    record.attempts = Number(record.attempts || 0) + 1;
    const remain = ESIM_MAX_ATTEMPTS - record.attempts;
    if (remain <= 0) {
      try { await env.MAIL_KV.delete("esim_code"); } catch (e) {}
      return json({ ok: false, error: "错误次数过多，验证码已作废，请重新发送" }, 401);
    }
    const ttl = Math.max(60, Math.ceil((Number(record.exp) - Date.now()) / 1000));
    await env.MAIL_KV.put("esim_code", JSON.stringify(record), { expirationTtl: ttl });
    return json(
      { ok: false, error: "验证码不正确，还可尝试 " + remain + " 次", attemptsLeft: remain },
      401
    );
  }
  try { await env.MAIL_KV.delete("esim_code"); } catch (e) {}
  const token = randomToken();
  const exp = Date.now() + ESIM_TOKEN_TTL * 1000;
  await env.MAIL_KV.put("esim_token:" + token, String(exp), {
    expirationTtl: ESIM_TOKEN_TTL,
  });
  return json({ ok: true, token, expiresIn: ESIM_TOKEN_TTL });
}

// ============================================================
// 工具函数
// ============================================================

function kvKey(address) {
  return "mail:" + address.toLowerCase();
}

function isValidAddress(address) {
  if (!address || address.length > 254) return false;
  const re = new RegExp(
    "^[a-z0-9][a-z0-9._%+-]*@" + DOMAIN.replace(/\./g, "\\.") + "$"
  );
  return re.test(address);
}

async function generateAddress(env) {
  // 12 位小写字母+数字，足够随机；尽量避开已被占用的地址
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  for (let attempt = 0; attempt < 5; attempt++) {
    const bytes = new Uint8Array(12);
    crypto.getRandomValues(bytes);
    let local = "";
    for (const b of bytes) local += chars[b % chars.length];
    const address = local + "@" + DOMAIN;
    try {
      const existing = await env.MAIL_KV.get(kvKey(address));
      if (!existing) return address;
    } catch (e) {
      return address;
    }
  }
  // 极端情况兜底
  return Date.now().toString(36) + "@" + DOMAIN;
}

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Max-Age": "86400",
  };
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...corsHeaders(),
    },
  });
}

// 从主题+正文里提取验证码：优先找「验证码/code/OTP」等关键词附近的 4-8 位数字，
// 其次找独立的 6 位数字。找不到返回 null。
function extractCode(subject, text) {
  const haystack = ((subject || "") + "\n" + (text || "")).slice(0, 20000);
  const keywordRe =
    /(?:验证码|校验码|动态码|确认码|verification\s*code|security\s*code|one[-\s]?time\s*(?:code|password)|otp|code|pin)[^\d]{0,30}?(\d{4,8})/i;
  const m1 = haystack.match(keywordRe);
  if (m1) return m1[1];
  const m2 = haystack.match(/(?<!\d)(\d{6})(?!\d)/);
  if (m2) return m2[1];
  const m3 = haystack.match(/(?<!\d)(\d{4,8})(?!\d)/);
  if (m3) return m3[1];
  return null;
}

// ============================================================
// 轻量 MIME 解析（够验证码邮件用）
// 输入是 binary string（一字节一字符），避免多字节字符被提前破坏。
// ============================================================

function bytesToBinaryString(bytes) {
  let out = "";
  const CHUNK = 8192;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    out += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return out;
}

function binaryStringToBytes(str) {
  const bytes = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) bytes[i] = str.charCodeAt(i) & 0xff;
  return bytes;
}

function decodeBytes(bytes, charset) {
  const cs = normalizeCharset(charset);
  try {
    return new TextDecoder(cs).decode(bytes);
  } catch (e) {
    try {
      return new TextDecoder("utf-8").decode(bytes);
    } catch (e2) {
      return bytesToBinaryString(bytes);
    }
  }
}

function normalizeCharset(charset) {
  if (!charset) return "utf-8";
  let cs = String(charset).trim().toLowerCase().replace(/["']/g, "");
  if (cs === "utf8") cs = "utf-8";
  if (cs === "gb2312" || cs === "gb_2312-80" || cs === "x-gbk") cs = "gbk";
  if (cs === "iso8859-1" || cs === "latin1") cs = "iso-8859-1";
  if (cs === "default" || cs === "unknown-8bit" || cs === "x-unknown")
    cs = "utf-8";
  return cs;
}

// 解码 RFC 2047 encoded-word：=?utf-8?B?...?= / =?gbk?Q?...?=
function decodeEncodedWords(str) {
  if (!str) return "";
  // 相邻 encoded-word 之间的空白按规范忽略
  const joined = str.replace(/(\?=)[ \t\r\n]+(=\?)/g, "$1$2");
  return joined.replace(
    /=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g,
    (match, charset, encoding, data) => {
      try {
        let bytes;
        if (encoding.toLowerCase() === "b") {
          bytes = base64ToBytes(data);
        } else {
          bytes = quotedPrintableToBytes(data.replace(/_/g, " "));
        }
        return decodeBytes(bytes, charset);
      } catch (e) {
        return match;
      }
    }
  );
}

function base64ToBytes(b64) {
  const clean = b64.replace(/[^A-Za-z0-9+/=]/g, "");
  const bin = atob(clean);
  return binaryStringToBytes(bin);
}

function quotedPrintableToBytes(qp) {
  const noSoftBreaks = qp.replace(/=\r?\n/g, "");
  const bytes = [];
  for (let i = 0; i < noSoftBreaks.length; i++) {
    const c = noSoftBreaks[i];
    if (
      c === "=" &&
      i + 2 < noSoftBreaks.length &&
      /^[0-9A-Fa-f]{2}$/.test(noSoftBreaks.substr(i + 1, 2))
    ) {
      bytes.push(parseInt(noSoftBreaks.substr(i + 1, 2), 16));
      i += 2;
    } else {
      bytes.push(noSoftBreaks.charCodeAt(i) & 0xff);
    }
  }
  return new Uint8Array(bytes);
}

// 把一封邮件（或一个 MIME part）拆成 headers 对象 + body 字符串
function splitHeadersBody(raw) {
  let idx = raw.indexOf("\r\n\r\n");
  let sepLen = 4;
  if (idx === -1) {
    idx = raw.indexOf("\n\n");
    sepLen = 2;
  }
  if (idx === -1) return { headers: {}, body: raw };
  const headerBlock = raw.slice(0, idx);
  const body = raw.slice(idx + sepLen);
  // 展开折行（以空白开头的续行）
  const unfolded = headerBlock.replace(/\r?\n[ \t]+/g, " ");
  const headers = {};
  for (const line of unfolded.split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (name && !(name in headers)) headers[name] = value;
  }
  return { headers, body };
}

function parseContentType(value) {
  const result = { type: "text/plain", charset: "utf-8", boundary: null, name: "" };
  if (!value) return result;
  const parts = value.split(";");
  result.type = (parts[0] || "text/plain").trim().toLowerCase();
  for (let i = 1; i < parts.length; i++) {
    const eq = parts[i].indexOf("=");
    if (eq === -1) continue;
    const k = parts[i].slice(0, eq).trim().toLowerCase();
    let v = parts[i].slice(eq + 1).trim();
    if (v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1);
    if (k === "charset") result.charset = v;
    if (k === "boundary") result.boundary = v;
    if (k === "name" || k === "filename") result.name = decodeEncodedWords(v);
  }
  return result;
}

// 解码一个 leaf part 的正文为文本
function decodePartBody(body, headers) {
  const ct = parseContentType(headers["content-type"]);
  const encoding = (headers["content-transfer-encoding"] || "")
    .trim()
    .toLowerCase();
  let text;
  try {
    if (encoding === "base64") {
      text = decodeBytes(base64ToBytes(body), ct.charset);
    } else if (encoding === "quoted-printable") {
      text = decodeBytes(quotedPrintableToBytes(body), ct.charset);
    } else {
      // 7bit / 8bit / binary / 未声明：按声明的 charset 解码原始字节
      text = decodeBytes(binaryStringToBytes(body), ct.charset);
    }
  } catch (e) {
    text = body;
  }
  const html = ct.type === "text/html" ? text : "";
  if (ct.type === "text/html") text = htmlToText(text);
  return { type: ct.type, text, html };
}

function decodeHtmlEntities(str) {
  return String(str || "")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (m, n) => {
      const code = parseInt(n, 10);
      return code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (m, n) => {
      const code = parseInt(n, 16);
      return code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
    });
}

function cleanLink(url) {
  let u = decodeHtmlEntities(String(url || "").trim());
  u = u.replace(/[\s<>"']+$/g, "").replace(/[.,;:!?，。；：！？、]+$/g, "");
  // 去掉末尾不配对的右括号
  while (/[)）\]]$/.test(u)) {
    const opens = (u.match(/[(（\[]/g) || []).length;
    const closes = (u.match(/[)）\]]/g) || []).length;
    if (closes <= opens) break;
    u = u.slice(0, -1).replace(/[.,;:!?，。；：！？、]+$/g, "");
  }
  return u;
}

function isUsableLink(url) {
  return /^https?:\/\/[^\s<>"']+$/i.test(url);
}

function extractLinksFromHtml(html) {
  const links = [];
  const re = /<a\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
  let m;
  while ((m = re.exec(html || "")) !== null) {
    const url = cleanLink(m[1] || m[2] || m[3] || "");
    if (isUsableLink(url)) links.push(url);
  }
  return links;
}

function extractLinksFromText(text) {
  const links = [];
  const re = /https?:\/\/[^\s<>"'）】]+/gi;
  let m;
  while ((m = re.exec(text || "")) !== null) {
    const url = cleanLink(m[0]);
    if (isUsableLink(url)) links.push(url);
  }
  return links;
}

function dedupeLinks(links) {
  const seen = new Set();
  const out = [];
  for (const url of links || []) {
    if (!url || seen.has(url)) continue;
    seen.add(url);
    out.push(url);
  }
  // 验证/确认类链接排前面，方便用户第一眼点到
  const score = (u) =>
    /verify|confirm|activate|validation|auth|token|reset|magic|login/i.test(u)
      ? 0
      : 1;
  return out
    .map((u, i) => [score(u), i, u])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1])
    .slice(0, 20)
    .map((x) => x[2]);
}

function htmlToText(html) {
  return html
    .replace(/<a\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a>/gi,
      (match, dq, sq, uq, inner) => {
        const url = cleanLink(dq || sq || uq || "");
        const label = decodeHtmlEntities(
          String(inner || "").replace(/<[^>]+>/g, " ")
        ).replace(/\s+/g, " ").trim();
        if (!isUsableLink(url)) return label;
        if (!label || label === url) return url;
        return label + " (" + url + ")";
      })
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|li|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#(\d+);/g, (m, n) => {
      const code = parseInt(n, 10);
      return code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
    })
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// 递归提取正文：multipart 优先 text/plain，没有则用 text/html 转文本
// 同时收集所有 part 里的链接（HTML href + 纯文本 URL）和 PDF 附件字节
function extractContent(headers, body, depth) {
  if (depth > 6) return { text: "", links: [], pdfs: [] };
  const ct = parseContentType(headers["content-type"]);

  if (ct.type.startsWith("multipart/") && ct.boundary) {
    const delimiter = "--" + ct.boundary;
    const segments = body.split(delimiter);
    let plain = "";
    let html = "";
    let links = [];
    let pdfs = [];
    // segments[0] 是 preamble，最后一段以 -- 开头是结尾标记，都跳过
    for (let i = 1; i < segments.length; i++) {
      let seg = segments[i];
      if (seg.startsWith("--")) break;
      seg = seg.replace(/^\r?\n/, "").replace(/\r?\n$/, "");
      if (!seg.trim()) continue;
      const part = splitHeadersBody(seg);
      const partCt = parseContentType(part.headers["content-type"]);
      const disposition = (
        part.headers["content-disposition"] || ""
      ).toLowerCase();

      if (partCt.type.startsWith("multipart/")) {
        const nested = extractContent(part.headers, part.body, depth + 1);
        if (nested.text && !plain) plain = nested.text;
        links = links.concat(nested.links);
        pdfs = pdfs.concat(nested.pdfs);
        continue;
      }
      // PDF 附件（eSIM 凭证等）：收集字节待提取，不进正文
      if (isPdfPart(part.headers, partCt)) {
        const bytes = decodePartBytes(part.body, part.headers);
        if (bytes && bytes.length && bytes.length <= 8 * 1024 * 1024 && pdfs.length < 5)
          pdfs.push(bytes);
        continue;
      }
      if (disposition.startsWith("attachment")) continue;
      const decoded = decodePartBody(part.body, part.headers);
      if (decoded.html) links = links.concat(extractLinksFromHtml(decoded.html));
      links = links.concat(extractLinksFromText(decoded.text));
      if (partCt.type === "text/plain" && !plain) {
        plain = decoded.text;
      } else if (partCt.type === "text/html" && !html) {
        html = decoded.text;
      }
    }
    return { text: (plain || html || "").trim(), links: dedupeLinks(links), pdfs };
  }

  if (isPdfPart(headers, ct)) {
    const bytes = decodePartBytes(body, headers);
    return { text: "", links: [], pdfs: bytes && bytes.length ? [bytes] : [] };
  }
  const decoded = decodePartBody(body, headers);
  let links = extractLinksFromText(decoded.text);
  if (decoded.html) links = extractLinksFromHtml(decoded.html).concat(links);
  return { text: decoded.text.trim(), links: dedupeLinks(links), pdfs: [] };
}

function getFilename(headers, ct) {
  const disp = headers["content-disposition"] || "";
  const m =
    disp.match(/filename\*\s*=\s*[^']*'[^']*'([^;]+)/i) ||
    disp.match(/filename\s*=\s*"([^"]*)"/i) ||
    disp.match(/filename\s*=\s*([^;]+)/i);
  let name = m ? m[1].trim() : ct.name || "";
  try { name = decodeURIComponent(name); } catch (e) {}
  return decodeEncodedWords(name);
}

function isPdfPart(headers, ct) {
  if (ct.type === "application/pdf" || ct.type === "application/x-pdf") return true;
  return /\.pdf$/i.test(getFilename(headers, ct));
}

// 把 part 按传输编码解码为原始字节（附件用）
function decodePartBytes(body, headers) {
  const encoding = (headers["content-transfer-encoding"] || "")
    .trim()
    .toLowerCase();
  try {
    if (encoding === "base64") return base64ToBytes(body);
    if (encoding === "quoted-printable") return quotedPrintableToBytes(body);
    return binaryStringToBytes(body);
  } catch (e) {
    return null;
  }
}

// ============================================================
// eSIM 订单凭证提取：从 PDF 附件文本里找 LPA 串和 ICCID
// ============================================================

const ESIM_SUBJECT = "您的eSIM订单已确认";

async function extractEsim(subject, text, pdfs) {
  const subjectMatch = (subject || "").indexOf(ESIM_SUBJECT) !== -1;
  let haystacks = [text || ""];
  for (const pdf of pdfs || []) {
    try {
      haystacks.push(await extractPdfText(pdf));
    } catch (e) {}
  }
  let lpa = null;
  let iccid = null;
  for (const h of haystacks) {
    if (!lpa) lpa = findLpa(h);
    if (!iccid) iccid = findIccid(h);
    if (lpa && iccid) break;
  }
  if (!subjectMatch && !lpa) return null;
  return { lpa: lpa || null, iccid: iccid || null };
}

function findLpa(text) {
  if (!text) return null;
  // PDF 里 LPA 可能被拆成片段，先出现的匹配可能被截断，取最完整的一条
  const matches = text.match(/LPA:1\$[^\s<>"')\]]+/g);
  if (!matches) return null;
  const cleaned = matches.map((m) => m.replace(/[.,;:，。；：]+$/, ""));
  cleaned.sort((a, b) => {
    const segA = (a.match(/\$/g) || []).length;
    const segB = (b.match(/\$/g) || []).length;
    return segB - segA || b.length - a.length;
  });
  return cleaned[0];
}

function findIccid(text) {
  if (!text) return null;
  // 优先取 ICCID 关键词附近的
  const near = text.match(/ICCID[^\d]{0,40}?(89(?:[ -]?\d){17,18})(?!\d)/i);
  if (near) {
    const digits = near[1].replace(/\D/g, "");
    if (digits.length >= 19 && digits.length <= 20) return digits;
  }
  const m = text.match(/\b89\d{17,18}\b/);
  return m ? m[0] : null;
}

// 提取 PDF 文本：解压 FlateDecode stream，抽 Tj/TJ 字符串，
// 再拼上原始字节的 latin1 文本兜底（未压缩 PDF 直接能搜到）
async function extractPdfText(bytes) {
  const raw = bytesToBinaryString(bytes);
  let out = raw + "\n";
  let idx = 0;
  while (true) {
    const sIdx = raw.indexOf("stream", idx);
    if (sIdx === -1) break;
    // 跳过 endstream 里的 stream
    if (sIdx >= 3 && raw.slice(sIdx - 3, sIdx) === "end") { idx = sIdx + 6; continue; }
    let dataStart = sIdx + 6;
    if (raw[dataStart] === "\r" && raw[dataStart + 1] === "\n") dataStart += 2;
    else if (raw[dataStart] === "\n" || raw[dataStart] === "\r") dataStart += 1;
    const eIdx = raw.indexOf("endstream", dataStart);
    if (eIdx === -1) break;
    let dataEnd = eIdx;
    if (dataEnd > dataStart && raw[dataEnd - 1] === "\n") dataEnd--;
    if (dataEnd > dataStart && raw[dataEnd - 1] === "\r") dataEnd--;
    const streamBytes = binaryStringToBytes(raw.slice(dataStart, dataEnd));
    idx = eIdx + 9;
    if (!streamBytes.length || streamBytes.length > 16 * 1024 * 1024) continue;
    let content = bytesToBinaryString(streamBytes);
    const inflated = await tryInflate(streamBytes);
    if (inflated) content = bytesToBinaryString(inflated);
    out += content + "\n" + extractPdfStrings(content) + "\n";
  }
  return out;
}

async function tryInflate(bytes) {
  for (const format of ["deflate", "deflate-raw"]) {
    try {
      const ds = new DecompressionStream(format);
      const buf = await new Response(
        new Blob([bytes]).stream().pipeThrough(ds)
      ).arrayBuffer();
      if (buf.byteLength) return new Uint8Array(buf);
    } catch (e) {}
  }
  return null;
}

// 从 PDF 内容流里抽文本字符串：( ... ) Tj、[ (a) -10 (b) ] TJ、<hex> Tj
function extractPdfStrings(content) {
  const pieces = [];
  // TJ 数组：把数组内所有字符串片段直接拼接（LPA 可能被拆开）
  const tjArrayRe = /\[((?:[^\[\]]|\([^)]*\))*)\]\s*TJ/g;
  let m;
  while ((m = tjArrayRe.exec(content)) !== null) {
    const inner = m[1];
    let joined = "";
    const strRe = /\((?:\\.|[^\\()])*\)|<([0-9A-Fa-f\s]+)>/g;
    let sm;
    while ((sm = strRe.exec(inner)) !== null) {
      joined += sm[1] !== undefined ? decodePdfHexString(sm[1]) : decodePdfLiteral(sm[0].slice(1, -1));
    }
    if (joined) pieces.push(joined);
  }
  const tjRe = /\((?:\\.|[^\\()])*\)\s*(?:Tj|'|")/g;
  while ((m = tjRe.exec(content)) !== null) {
    const lit = m[0].match(/^\(((?:\\.|[^\\()])*)\)/);
    if (lit) pieces.push(decodePdfLiteral(lit[1]));
  }
  const hexRe = /<([0-9A-Fa-f\s]{4,})>\s*(?:Tj|'|")/g;
  while ((m = hexRe.exec(content)) !== null) {
    pieces.push(decodePdfHexString(m[1]));
  }
  return pieces.join("\n");
}

function decodePdfLiteral(s) {
  return s.replace(/\\([nrtbf()\\]|[0-7]{1,3}|\r\n|\n|\r)/g, (match, esc) => {
    if (esc === "n") return "\n";
    if (esc === "r") return "\r";
    if (esc === "t") return "\t";
    if (esc === "b") return "\b";
    if (esc === "f") return "\f";
    if (esc === "(" || esc === ")" || esc === "\\") return esc;
    if (/^[0-7]+$/.test(esc)) return String.fromCharCode(parseInt(esc, 8) & 0xff);
    return ""; // 行尾续行
  });
}

function decodePdfHexString(hex) {
  const clean = hex.replace(/\s+/g, "");
  const bytes = [];
  for (let i = 0; i + 1 < clean.length; i += 2)
    bytes.push(parseInt(clean.substr(i, 2), 16));
  // UTF-16BE（带 BOM 或大量 0x00 高字节）
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return decodeBytes(new Uint8Array(bytes.slice(2)), "utf-16be");
  }
  let zeros = 0;
  for (let i = 0; i < bytes.length; i += 2) if (bytes[i] === 0) zeros++;
  if (bytes.length >= 4 && zeros >= bytes.length / 4) {
    try { return decodeBytes(new Uint8Array(bytes), "utf-16be"); } catch (e) {}
  }
  return bytesToBinaryString(new Uint8Array(bytes));
}

async function parseMime(raw) {
  const { headers, body } = splitHeadersBody(raw || "");
  let date = null;
  if (headers["date"]) {
    const d = new Date(headers["date"]);
    if (!isNaN(d.getTime())) date = d.toISOString();
  }
  const content = extractContent(headers, body, 0);
  const subject = decodeEncodedWords(headers["subject"] || "");
  const esim = await extractEsim(subject, content.text, content.pdfs);
  return {
    from: decodeEncodedWords(headers["from"] || ""),
    subject,
    date,
    text: content.text,
    links: content.links,
    esim,
  };
}
