// Mafadala eSIM 自动发货 Worker
// 绑定: KV 命名空间 SHOP_KV; 环境变量 RESEND_API_KEY, ADMIN_TOKEN
// 可选环境变量: MAIL_FROM (默认 noreply@dodozozo.xyz), TRONGRID_API_KEY

const RECEIVE_ADDRESS = "TCw9RqQPPGAZetbXhG7pTbh9jewi6mP2bH";
const USDT_CONTRACT = "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t";
const ORDER_TTL_MS = 30 * 60 * 1000;

// ===== 商品配置 =====
// 人民币基准价 = 对方港币价数字当人民币再加 20%（如 HK$1 -> ¥1.2）
// 下单时按实时汇率折算 USDT / TRX 金额
export const PRODUCTS = [
  { id: "cn-1d-05g",  name: "中国内地 5G eSIM · 1天 0.5GB",  days: 1,  dataGB: 0.5, priceCny: 1.2 },
  { id: "cn-15d-5g",  name: "中国内地 5G eSIM · 15天 5GB",   days: 15, dataGB: 5,   priceCny: 18 },
  { id: "cn-15d-10g", name: "中国内地 5G eSIM · 15天 10GB",  days: 15, dataGB: 10,  priceCny: 27.6 },
  { id: "cn-15d-20g", name: "中国内地 5G eSIM · 15天 20GB",  days: 15, dataGB: 20,  priceCny: 54 },
  { id: "cn-15d-30g", name: "中国内地 5G eSIM · 15天 30GB",  days: 15, dataGB: 30,  priceCny: 76.8 },
];

// ===== 汇率（CoinGecko 实时，失败用 KV 缓存，再失败用兜底值）=====
// 兜底值为 2026-12-29 实测约数，仅在实时与缓存都不可用时使用并标注 source=fallback
export const FALLBACK_RATES = { usdtCny: 6.67, trxCny: 1.91 };
const FX_CACHE_KEY = "fx:rates";
const FX_CACHE_FRESH_MS = 60 * 1000; // 商品页展示用：60 秒内缓存直接用

const validRate = (v, lo, hi) => Number.isFinite(v) && v >= lo && v <= hi;

// 返回 { usdtCny, trxCny, source: "live"|"cache"|"fallback", fetchedAt }
// forceLive=true（下单时）总是先尝试实时拉取
export async function getRates(env, forceLive = false) {
  const cached = await kvGet(env, FX_CACHE_KEY).catch(() => null);
  if (!forceLive && cached && now() - cached.fetchedAt < FX_CACHE_FRESH_MS)
    return { ...cached, source: "cache" };
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 3500);
    const r = await fetch(
      "https://api.coingecko.com/api/v3/simple/price?ids=tether,tron&vs_currencies=cny",
      { signal: ctrl.signal, headers: { Accept: "application/json" } });
    clearTimeout(timer);
    if (!r.ok) throw new Error("CoinGecko " + r.status);
    const d = await r.json();
    const usdtCny = Number(d?.tether?.cny), trxCny = Number(d?.tron?.cny);
    if (!validRate(usdtCny, 3, 15) || !validRate(trxCny, 0.1, 20))
      throw new Error("CoinGecko 汇率异常");
    const rates = { usdtCny, trxCny, fetchedAt: now() };
    await kvPut(env, FX_CACHE_KEY, rates).catch(() => {});
    return { ...rates, source: "live" };
  } catch {
    if (cached && validRate(cached.usdtCny, 3, 15) && validRate(cached.trxCny, 0.1, 20))
      return { ...cached, source: "cache" };
    return { ...FALLBACK_RATES, source: "fallback", fetchedAt: null };
  }
}
// 人民币 -> 币金额：展示约数四舍五入 4 位；下单基准向上取整 4 位（不亏价）
const approxCoin = (priceCny, rate) => Math.round((priceCny / rate) * 10000) / 10000;
const baseCoin = (priceCny, rate) => Math.ceil((priceCny / rate) * 10000) / 10000;

export const PRODUCT_DETAIL = {
  title: "中国内地 5G eSIM（带 +852 香港号码）",
  highlights: [
    "中国移动香港 CMHK 网络，内地走 CMCC 5G 信号",
    "附带 +852 香港号码，可接收短信，可用于注册各类 App",
    "支持 ChatGPT、Claude、X、TikTok 等主流 App 正常使用",
    "总量型套餐，自然日计费，不限每日速率",
    "支持热点分享，可给其他设备开热点",
    "购买后 60 天内激活即可，安装激活后 15 天内有效（以所选套餐为准）",
  ],
  notes: [
    "仅限抵达中国内地后使用；号码在成功激活后生成，可在手机设置中查看。",
    "短信仅可接收、不可发送；支持语音通话（以套餐说明为准）。",
    "IP 会按应用自动切换：内地应用走香港 IP，其他应用走新加坡 IP。",
    "安装前确认手机支持 eSIM（拨号 *#06# 能看到 EID）且为无锁机；一个二维码只能装一台手机，同一台手机最多可重复安装 20 次。",
    "激活步骤：关闭主卡数据 → 启用 eSIM → 打开「数据漫游」；无网时开关飞行模式；仍无网请把 APN 设为 cmhk 后重启手机。",
    "TikTok 兼容性已做优化但不保证所有设备可用，Android 建议用网页版；因设备兼容问题可能无法退款。",
    "App 能否注册成功以各 App 实际要求为准；短时间大流量使用可能触发运营商公平使用限制。",
    "续费需重新购买；已激活的订单不可取消。",
  ],
};

// ===== 工具 =====
function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type,Authorization",
    },
  });
}
const err = (msg, status = 400) => json({ ok: false, error: msg }, status);
const now = () => Date.now();
const isEmail = (s) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(s || ""));
function randId(prefix) {
  const a = new Uint8Array(6); crypto.getRandomValues(a);
  return prefix + [...a].map((b) => b.toString(16).padStart(2, "0")).join("").toUpperCase();
}
// base58 -> hex（波场地址转 hex 用）
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export function tronAddressToHex(addr) {
  let n = 0n;
  for (const c of addr) { const i = B58.indexOf(c); if (i < 0) return null; n = n * 58n + BigInt(i); }
  let hex = n.toString(16); if (hex.length % 2) hex = "0" + hex;
  // 去掉末尾 4 字节校验和
  return hex.slice(0, -8).toLowerCase();
}
const RECEIVE_HEX = tronAddressToHex(RECEIVE_ADDRESS);

async function kvGet(env, key, fallback = null) {
  const v = await env.SHOP_KV.get(key);
  return v ? JSON.parse(v) : fallback;
}
async function kvPut(env, key, val, opts) {
  await env.SHOP_KV.put(key, JSON.stringify(val), opts);
}
async function listOrders(env) {
  const { keys } = await env.SHOP_KV.list({ prefix: "order:" });
  const orders = [];
  for (const k of keys) { const o = await kvGet(env, k.name); if (o) orders.push(o); }
  return orders.sort((a, b) => b.createdAt - a.createdAt);
}
async function getStock(env, productId) {
  return (await kvGet(env, "stock:" + productId, [])) || [];
}
async function stockCounts(env) {
  const out = {};
  for (const p of PRODUCTS) {
    const s = await getStock(env, p.id);
    out[p.id] = {
      available: s.filter((x) => x.status === "available").length,
      sold: s.filter((x) => x.status === "sold").length,
      total: s.length,
    };
  }
  return out;
}
function publicOrder(o, withGoods = false) {
  const r = {
    id: o.id, productId: o.productId, productName: o.productName,
    email: o.email, payMethod: o.payMethod, amount: o.amount,
    priceCny: o.priceCny ?? null, baseAmount: o.baseAmount ?? null,
    fxRate: o.fxRate ?? null, fxSource: o.fxSource ?? null,
    fxFetchedAt: o.fxFetchedAt ?? null,
    receiveAddress: RECEIVE_ADDRESS, status: o.status,
    createdAt: o.createdAt, expiresAt: o.expiresAt, paidAt: o.paidAt || null,
    emailStatus: o.emailStatus || null,
  };
  if (withGoods && o.goods) r.goods = o.goods;
  return r;
}

// ===== 查链 =====
async function trongrid(env, path) {
  const headers = {};
  if (env.TRONGRID_API_KEY) headers["TRON-PRO-API-KEY"] = env.TRONGRID_API_KEY;
  const r = await fetch("https://api.trongrid.io" + path, { headers });
  if (!r.ok) throw new Error("TronGrid " + r.status);
  return r.json();
}
// 返回 {txid, amountUnits, timestamp} 列表，amountUnits 为最小单位整数(BigInt 字符串)
export async function fetchIncoming(env, payMethod) {
  if (payMethod === "USDT") {
    const d = await trongrid(env,
      `/v1/accounts/${RECEIVE_ADDRESS}/transactions/trc20?only_to=true&limit=50&contract_address=${USDT_CONTRACT}`);
    return (d.data || []).map((t) => ({
      txid: t.transaction_id, amountUnits: String(t.value),
      timestamp: t.block_timestamp, to: t.to,
    })).filter((t) => t.to === RECEIVE_ADDRESS);
  }
  const d = await trongrid(env,
    `/v1/accounts/${RECEIVE_ADDRESS}/transactions?only_to=true&limit=50`);
  const out = [];
  for (const t of d.data || []) {
    const c = t.raw_data?.contract?.[0];
    if (!c || c.type !== "TransferContract") continue;
    const v = c.parameter?.value || {};
    if ((v.to_address || "").toLowerCase() !== RECEIVE_HEX) continue;
    out.push({ txid: t.txID, amountUnits: String(v.amount), timestamp: t.block_timestamp });
  }
  return out;
}

// 金额: USDT/TRX 都是 6 位小数最小单位
const toUnits = (amount) => BigInt(Math.round(amount * 1e6));

async function tryConfirmPayment(env, order) {
  if (order.status !== "pending") return order;
  if (now() > order.expiresAt + 24 * 3600 * 1000) {
    order.status = "expired"; await kvPut(env, "order:" + order.id, order); return order;
  }
  const incoming = await fetchIncoming(env, order.payMethod);
  const want = toUnits(order.amount);
  for (const t of incoming) {
    if (BigInt(t.amountUnits) !== want) continue;
    if (t.timestamp < order.createdAt - 5 * 60 * 1000) continue;
    const used = await env.SHOP_KV.get("tx:" + t.txid);
    if (used && used !== order.id) continue;
    // 命中付款
    await env.SHOP_KV.put("tx:" + t.txid, order.id);
    order.txid = t.txid; order.paidAt = now();
    await deliver(env, order);
    await kvPut(env, "order:" + order.id, order);
    return order;
  }
  if (now() > order.expiresAt && order.status === "pending") {
    order.status = "expired"; await kvPut(env, "order:" + order.id, order);
  }
  return order;
}

async function deliver(env, order) {
  const stock = await getStock(env, order.productId);
  const item = stock.find((x) => x.status === "available");
  if (!item) { order.status = "paid_no_stock"; order.emailStatus = "no_stock"; return; }
  item.status = "sold"; item.orderId = order.id; item.soldAt = now();
  await kvPut(env, "stock:" + order.productId, stock);
  order.goods = { lpa: item.lpa, iccid: item.iccid || null };
  order.status = "delivered";
  order.emailStatus = await sendDeliveryEmail(env, order);
}

export async function sendDeliveryEmail(env, order) {
  if (!env.RESEND_API_KEY) return "skipped_no_key";
  const from = env.MAIL_FROM || "Mafadala <noreply@dodozozo.xyz>";
  const text = [
    `感谢购买 ${order.productName}`,
    ``,
    `订单号：${order.id}`,
    order.priceCny != null
      ? `金额：${order.amount} ${order.payMethod}（人民币 ¥${order.priceCny}，汇率 1 ${order.payMethod} ≈ ¥${order.fxRate}）`
      : null,
    `eSIM 激活码（LPA）：${order.goods.lpa}`,
    order.goods.iccid ? `ICCID：${order.goods.iccid}` : null,
    ``,
    `安装方法：手机设置 → 蜂窝网络/移动网络 → 添加 eSIM → 扫码或手动输入上面的 LPA 码。`,
    `抵达内地后启用 eSIM 并打开「数据漫游」；无网时开关飞行模式，或把 APN 设为 cmhk 后重启。`,
    `订单查询：在店铺页面用订单号 + 本邮箱即可查询。`,
    `客服：Telegram @Mafadala_kf`,
  ].filter(Boolean).join("\n");
  try {
    const r = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from, to: [order.email],
        subject: `【Mafadala】eSIM 已发货 · 订单 ${order.id}`,
        text,
      }),
    });
    return r.ok ? "sent" : "failed_" + r.status;
  } catch { return "failed_network"; }
}

// ===== 路由 =====
function isAdmin(req, env) {
  return env.ADMIN_TOKEN &&
    (req.headers.get("Authorization") || "") === `Bearer ${env.ADMIN_TOKEN}`;
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const path = url.pathname;
    if (req.method === "OPTIONS") return json({ ok: true });

    try {
      if (path === "/" || path === "/api/health") return json({ ok: true, service: "esim-shop" });

      if (path === "/api/products" && req.method === "GET") {
        const [counts, rates] = await Promise.all([stockCounts(env), getRates(env)]);
        return json({
          ok: true, detail: PRODUCT_DETAIL, receiveAddress: RECEIVE_ADDRESS,
          rates,
          products: PRODUCTS.map((p) => ({
            ...p, stock: counts[p.id].available,
            approxUsdt: approxCoin(p.priceCny, rates.usdtCny),
            approxTrx: approxCoin(p.priceCny, rates.trxCny),
          })),
        });
      }

      if (path === "/api/orders" && req.method === "POST") {
        const body = await req.json().catch(() => ({}));
        const product = PRODUCTS.find((p) => p.id === body.productId);
        if (!product) return err("套餐不存在");
        if (!isEmail(body.email)) return err("邮箱格式不正确");
        const payMethod = body.payMethod === "TRX" ? "TRX" : "USDT";
        const stock = await getStock(env, product.id);
        if (!stock.some((x) => x.status === "available")) return err("该套餐暂时缺货", 409);
        // 实时汇率折算：人民币基准价 -> USDT/TRX（失败用缓存/兜底并记录来源）
        const rates = await getRates(env, true);
        const fxRate = payMethod === "USDT" ? rates.usdtCny : rates.trxCny;
        const base = baseCoin(product.priceCny, fxRate);
        // 精确金额尾数：与未过期 pending 订单不重复
        // 尾数 0.0001~0.0099（最小套餐折 USDT 仅约 0.18，尾数须够小才不明显加价）
        const pending = (await listOrders(env)).filter(
          (o) => o.status === "pending" && o.payMethod === payMethod && o.expiresAt > now());
        const usedAmounts = new Set(pending.map((o) => toUnits(o.amount).toString()));
        let amount = null;
        for (let i = 0; i < 50; i++) {
          const tail = (Math.floor(Math.random() * 99) + 1) / 10000; // 0.0001~0.0099
          const cand = Math.round((base + tail) * 10000) / 10000;
          if (!usedAmounts.has(toUnits(cand).toString())) { amount = cand; break; }
        }
        if (amount === null) return err("下单繁忙，请稍后再试", 503);
        const order = {
          id: randId("MF"), productId: product.id, productName: product.name,
          email: String(body.email).trim().toLowerCase(), payMethod, amount,
          priceCny: product.priceCny, baseAmount: base,
          fxRate, fxSource: rates.source, fxFetchedAt: rates.fetchedAt,
          status: "pending", createdAt: now(), expiresAt: now() + ORDER_TTL_MS,
        };
        await kvPut(env, "order:" + order.id, order);
        return json({ ok: true, order: publicOrder(order) });
      }

      const checkMatch = path.match(/^\/api\/orders\/([A-Za-z0-9]+)\/check$/);
      if (checkMatch && req.method === "POST") {
        const order = await kvGet(env, "order:" + checkMatch[1].toUpperCase());
        if (!order) return err("订单不存在", 404);
        const updated = await tryConfirmPayment(env, order);
        return json({ ok: true, order: publicOrder(updated, updated.status === "delivered") });
      }

      if (path === "/api/query" && req.method === "POST") {
        const body = await req.json().catch(() => ({}));
        const order = await kvGet(env, "order:" + String(body.orderId || "").trim().toUpperCase());
        if (!order || order.email !== String(body.email || "").trim().toLowerCase())
          return err("订单号或邮箱不正确", 404);
        const updated = order.status === "pending" ? await tryConfirmPayment(env, order) : order;
        return json({ ok: true, order: publicOrder(updated, updated.status === "delivered") });
      }

      // ===== 管理接口 =====
      if (path.startsWith("/api/admin/")) {
        if (!isAdmin(req, env)) return err("无权限", 401);
        if (path === "/api/admin/stock" && req.method === "GET") {
          return json({ ok: true, counts: await stockCounts(env) });
        }
        if (path === "/api/admin/stock/import" && req.method === "POST") {
          const body = await req.json().catch(() => ({}));
          const product = PRODUCTS.find((p) => p.id === body.productId);
          if (!product) return err("套餐不存在");
          const lines = String(body.lines || "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
          const stock = await getStock(env, product.id);
          const existing = new Set(stock.map((x) => x.lpa));
          let added = 0, skipped = 0;
          for (const line of lines) {
            const [lpa, iccid] = line.split(/[,\s]+/).map((s) => s.trim());
            if (!lpa || !lpa.startsWith("LPA:") || existing.has(lpa)) { skipped++; continue; }
            stock.push({ id: randId("S"), lpa, iccid: iccid || null, status: "available", addedAt: now() });
            existing.add(lpa); added++;
          }
          await kvPut(env, "stock:" + product.id, stock);
          return json({ ok: true, added, skipped, counts: await stockCounts(env) });
        }
        if (path === "/api/admin/orders" && req.method === "GET") {
          const orders = await listOrders(env);
          return json({ ok: true, orders: orders.slice(0, 200).map((o) => publicOrder(o, true)) });
        }
        if (path === "/api/admin/orders/redeliver" && req.method === "POST") {
          const body = await req.json().catch(() => ({}));
          const order = await kvGet(env, "order:" + String(body.orderId || "").toUpperCase());
          if (!order) return err("订单不存在", 404);
          if (order.status === "paid_no_stock") await deliver(env, order);
          else if (order.status === "delivered") order.emailStatus = await sendDeliveryEmail(env, order);
          else return err("该订单状态不可补发");
          await kvPut(env, "order:" + order.id, order);
          return json({ ok: true, order: publicOrder(order, true) });
        }
        return err("接口不存在", 404);
      }

      return err("接口不存在", 404);
    } catch (e) {
      return err("服务器错误：" + (e.message || e), 500);
    }
  },
};
