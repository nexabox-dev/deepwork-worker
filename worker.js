/**
 * DeepWork Server 4.1 · Cloudflare Workers edition
 *
 * 与 4.0 客户端保持同一套 HTTP API（客户端无需改动）。
 *  - 账号 / 会话 / 验证码 / 社交结构：Workers KV（binding: DEEPWORK_KV）
 *  - 聊天消息：Cloudflare D1（binding: DEEPWORK_DB）
 *  - 验证码不再发邮件，改为「机器人领取」闭环：
 *      前端请求验证码 → 验证码写入 KV 并返回 ticket
 *      → 用户给机器人发送 /verify <ticket>
 *      → 机器人后端调用 POST /api/bot/verify 取回验证码
 *      → 用户把验证码填回前端完成登录 / 注册
 */

const VERSION = "4.1.0-cf";
const SESSION_TTL = 60 * 60 * 24 * 30;
const OTP_TTL = 600;
const BOT_BIND_TTL = 60 * 60 * 24 * 90;

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "access-control-allow-origin": "*",
      "access-control-allow-headers": "Authorization, Content-Type",
      "access-control-allow-methods": "GET, POST, OPTIONS",
      "cache-control": "no-store",
      ...extra,
    },
  });
}

function randHex(bytes = 24) {
  const buf = crypto.getRandomValues(new Uint8Array(bytes));
  return Array.from(buf, (b) => b.toString(16).padStart(2, "0")).join("");
}

function code6() {
  return String(Math.floor(100000 + Math.random() * 900000));
}

async function readJSON(request) {
  try {
    return await request.json();
  } catch {
    return {};
  }
}

async function getJSON(env, key) {
  const raw = await env.DEEPWORK_KV.get(key);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function putJSON(env, key, value, opts = {}) {
  await env.DEEPWORK_KV.put(key, JSON.stringify(value), opts);
}

// ---------------------------------------------------------------------- d1
// 聊天消息按「一条一行」存 D1：写入只影响自己的行，不存在 KV 的单 key 写入限制。
const D1_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS messages (
     gid TEXT NOT NULL,
     id TEXT NOT NULL,
     ts INTEGER NOT NULL,
     payload TEXT NOT NULL,
     PRIMARY KEY (gid, id)
   )`,
  `CREATE INDEX IF NOT EXISTS idx_messages_gid_ts ON messages (gid, ts)`,
];

let schemaReady = false;

async function ensureSchema(env) {
  if (schemaReady) return;
  if (!env.DEEPWORK_DB) throw new Error("缺少 D1 绑定 DEEPWORK_DB");
  for (const sql of D1_SCHEMA) await env.DEEPWORK_DB.prepare(sql).run();
  schemaReady = true;
}

function msgTs(msg) {
  const date = msg.date || new Date().toISOString().slice(0, 10);
  const time = msg.time || new Date().toISOString().slice(11, 16);
  const ts = Date.parse(`${date}T${time}:00Z`);
  return Number.isFinite(ts) ? ts : Date.now();
}

function messageStmt(env, gid, msg) {
  return env.DEEPWORK_DB.prepare(
    "INSERT INTO messages (gid, id, ts, payload) VALUES (?, ?, ?, ?) " +
    "ON CONFLICT(gid, id) DO UPDATE SET ts = excluded.ts, payload = excluded.payload",
  ).bind(gid, String(msg.id), msgTs(msg), JSON.stringify(msg));
}

async function putMessage(env, gid, msg) {
  if (!gid || !msg || !msg.id) return;
  await messageStmt(env, gid, msg).run();
}

async function loadMessages(env) {
  // 每个会话保留最近 500 条（与原 KV 版一致），按时间正序返回。
  const res = await env.DEEPWORK_DB.prepare(
    "SELECT gid, ts, payload FROM (" +
    "  SELECT gid, ts, payload," +
    "    ROW_NUMBER() OVER (PARTITION BY gid ORDER BY ts DESC, id DESC) AS rn" +
    "  FROM messages" +
    ") WHERE rn <= 500 ORDER BY gid ASC, ts ASC",
  ).all();
  const messages = {};
  for (const row of res.results || []) {
    try {
      (messages[row.gid] ||= []).push(JSON.parse(row.payload));
    } catch {
      /* ignore */
    }
  }
  return messages;
}

function normEmail(value) {
  return String(value || "").trim().toLowerCase();
}

function validEmail(email) {
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email);
}

// ---------------------------------------------------------------- bootstrap
let initCache = false;

async function ensureInit(env) {
  if (initCache) return;
  if (await env.DEEPWORK_KV.get("meta:init")) {
    initCache = true;
    return;
  }
  const email = normEmail(env.ADMIN_EMAIL || "admin@example.com");
  const existing = await env.DEEPWORK_KV.get("email:" + email);
  if (!existing) {
    const admin = {
      id: "u-admin", uid: 100001, email, username: "admin", display: "管理员",
      role: "admin", created: new Date().toISOString().slice(0, 16).replace("T", " "),
      active: true, last_login: "",
      avatar: { emoji: "🛡️", color: "#8b6afa", image: "" },
      signature: "DeepWork 平台管理员", studio: "", teams: [],
    };
    await putJSON(env, "user:u-admin", admin);
    await env.DEEPWORK_KV.put("email:" + email, "u-admin");
    await env.DEEPWORK_KV.put("uname:admin", "u-admin");
    await env.DEEPWORK_KV.put("uid:100001", "u-admin");
    await env.DEEPWORK_KV.put("meta:nextuid", "100002");
  }
  await env.DEEPWORK_KV.put("social:version", String(Date.now()));
  await env.DEEPWORK_KV.put("meta:init", "1");
  initCache = true;
}

async function listKeys(env, prefix, maxPages = 10) {
  const keys = [];
  let cursor;
  for (let page = 0; page < maxPages; page++) {
    const res = await env.DEEPWORK_KV.list({ prefix, cursor, limit: 1000 });
    keys.push(...res.keys.map((k) => k.name));
    if (res.list_complete || !res.cursor) break;
    cursor = res.cursor;
  }
  return keys;
}

async function allUsers(env) {
  const users = [];
  for (const key of await listKeys(env, "user:")) {
    const user = await getJSON(env, key);
    if (user) users.push(user);
  }
  users.sort((a, b) => (a.uid || 0) - (b.uid || 0));
  return users;
}

async function getUser(env, id) {
  return await getJSON(env, "user:" + id);
}

async function userByEmail(env, email) {
  const id = await env.DEEPWORK_KV.get("email:" + normEmail(email));
  return id ? await getUser(env, id) : null;
}

async function sessionUser(env, token) {
  if (!token) return null;
  const uid = await env.DEEPWORK_KV.get("session:" + token);
  if (!uid) return null;
  return await getUser(env, uid);
}

async function requireAdmin(env, token) {
  if (token && env.ADMIN_TOKEN && token === env.ADMIN_TOKEN) return true;
  const user = await sessionUser(env, token);
  return !!(user && user.role === "admin");
}

async function bumpVersion(env) {
  let current = parseInt((await env.DEEPWORK_KV.get("social:version")) || "0", 10) || 0;
  const next = Math.max(Date.now(), current + 1);
  try {
    await env.DEEPWORK_KV.put("social:version", String(next));
  } catch {
    /* KV 1 write/s per key on free plan; keep old version, next write catches up */
  }
  return next;
}

async function socialVersion(env) {
  return parseInt((await env.DEEPWORK_KV.get("social:version")) || "0", 10) || 0;
}

// ------------------------------------------------------------------- social
async function loadSocial(env) {
  const studios = (await getJSON(env, "social:studios")) || [];
  const imMeta = (await getJSON(env, "social:im")) || {};
  const im = {
    messages: await loadMessages(env),
    mutes: imMeta.mutes || {},
    settings: imMeta.settings || {},
    polls: imMeta.polls || {},
    essence: imMeta.essence || {},
    super_admins: imMeta.super_admins || [],
  };
  return { users: await allUsers(env), studios, im };
}

async function saveSocial(env, social, actor) {
  const isAdmin = actor && actor.role === "admin";
  let studios = Array.isArray(social.studios) ? social.studios : [];
  if (!isAdmin) {
    // 非管理员只能修改自己担任室长/管理员的工作室，不能新增/删除其他工作室
    const stored = (await getJSON(env, "social:studios")) || [];
    const allowed = new Set(stored.filter((s) =>
      s.leader === actor.id || (Array.isArray(s.admins) && s.admins.includes(actor.id)))
      .map((s) => s.id));
    const byId = Object.fromEntries(stored.map((s) => [s.id, s]));
    studios = studios.filter((s) => allowed.has(s.id))
      .map((s) => (byId[s.id] ? s : null)).filter(Boolean);
    // 把未授权工作室原样保留
    for (const s of stored) {
      if (!allowed.has(s.id) && !studios.some((x) => x.id === s.id)) studios.push(s);
    }
  }
  await putJSON(env, "social:studios", studios);
  const im = social.im || {};
  await putJSON(env, "social:im", {
    mutes: im.mutes || {},
    settings: im.settings || {},
    polls: im.polls || {},
    essence: im.essence || {},
    super_admins: isAdmin ? (im.super_admins || []) :
      ((await getJSON(env, "social:im"))?.super_admins || []),
  });
  // 只有管理员可以改账号资料/角色，防止普通成员通过 API 提权
  if (isAdmin && Array.isArray(social.users)) {
    for (const user of social.users) {
      if (!user || !user.id) continue;
      await putJSON(env, "user:" + user.id, user);
      if (user.email) await env.DEEPWORK_KV.put("email:" + normEmail(user.email), user.id);
      if (user.username) {
        await env.DEEPWORK_KV.put("uname:" + user.username.toLowerCase(), user.id);
      }
      if (user.uid) await env.DEEPWORK_KV.put("uid:" + user.uid, user.id);
    }
  }
  const stmts = [];
  for (const [gid, msgs] of Object.entries(im.messages || {})) {
    if (!Array.isArray(msgs)) continue;
    for (const msg of msgs) {
      if (msg && msg.id) stmts.push(messageStmt(env, gid, msg));
    }
  }
  for (let i = 0; i < stmts.length; i += 50) {
    await env.DEEPWORK_DB.batch(stmts.slice(i, i + 50));
  }
  return await bumpVersion(env);
}

async function personalOf(env, uid) {
  const row = await getJSON(env, "personal:" + uid);
  return row || { data: {}, updated: 0 };
}

// ------------------------------------------------------ 验证码 / 机器人领取
// 验证码只存 KV（10 分钟 TTL）。ticket 是「领取凭证」，用户在机器人会话里发它，
// 机器人后端再调 /api/bot/verify 换回验证码，从而不再依赖邮件。
function ticket8() {
  return randHex(4).toUpperCase();
}

async function issueCode(env, email, purpose) {
  const code = code6();
  const ticket = ticket8();
  const record = { code, ticket, email, purpose, exp: Date.now() + OTP_TTL * 1000 };
  await putJSON(env, `otp:${purpose}:${email}`, record, { expirationTtl: OTP_TTL });
  await putJSON(env, `otp:ticket:${ticket}`, record, { expirationTtl: OTP_TTL });
  if (String(env.DEBUG) === "true") {
    console.log(`[OTP] ${purpose} ${email} code=${code} ticket=${ticket}`);
  }
  return { code, ticket, relay: Boolean(env.BOT_TOKEN) };
}

function codeMessage(ticket, relay) {
  if (!relay) {
    return "未配置机器人（BOT_TOKEN），验证码已写入 Worker 日志（调试模式）";
  }
  return `验证码已生成，请在机器人会话中发送 /verify ${ticket} 领取，10 分钟内有效`;
}

// 校验并消费验证码（成功后连同 ticket 一起删除，避免重复使用）
async function takeCode(env, email, code, purpose) {
  const record = await getJSON(env, `otp:${purpose}:${email}`);
  if (!record || record.exp < Date.now()) return null;
  if (String(record.code) !== String(code || "").trim()) return null;
  await env.DEEPWORK_KV.delete(`otp:${purpose}:${email}`);
  if (record.ticket) await env.DEEPWORK_KV.delete(`otp:ticket:${record.ticket}`);
  return record;
}

// ------------------------------------------------------------ 机器人端接口
async function botAuthorized(env, request) {
  const expected = String(env.BOT_TOKEN || "");
  if (!expected) return false;
  const auth = request.headers.get("authorization") || "";
  const token = auth.toLowerCase().startsWith("bearer ")
    ? auth.slice(7).trim()
    : (request.headers.get("x-bot-token") || "").trim();
  return token === expected;
}

// 机器人后端调用：用 ticket（首次领取）或 email（已绑定的会话）换取验证码。
// 返回体的 code 只发给机器人，由机器人私聊回给用户，前端接口字段不受影响。
async function botVerify(env, body) {
  const ticket = String(body.ticket || "").trim().toUpperCase();
  const email = normEmail(body.email);
  const chatId = String(body.chat_id || "").trim();
  if (!chatId) return { status: 400, body: { error: "缺少 chat_id" } };
  if (!ticket && !email) return { status: 400, body: { error: "请提供 ticket 或 email" } };

  let record = null;
  if (ticket) {
    record = await getJSON(env, `otp:ticket:${ticket}`);
    if (record && record.exp < Date.now()) record = null;
    if (!record) {
      return { status: 404, body: { error: "验证码不存在或已过期，请回客户端重新获取" } };
    }
  } else {
    // 只允许「本会话已绑定过该邮箱」时用邮箱领取，避免随便输入别人的邮箱就能拿到验证码
    const boundEmail = await env.DEEPWORK_KV.get("botbind:" + chatId);
    if (!boundEmail || boundEmail !== email) {
      return { status: 403, body: { error: "该会话尚未绑定此邮箱，首次请发送 /verify <ticket>" } };
    }
    const [reg, login] = await Promise.all([
      getJSON(env, `otp:register:${email}`),
      getJSON(env, `otp:login:${email}`),
    ]);
    record = [reg, login]
      .filter((r) => r && r.exp > Date.now())
      .sort((a, b) => b.exp - a.exp)[0] || null;
    if (!record) {
      return { status: 404, body: { error: "没有待领取的验证码，请回客户端重新获取" } };
    }
  }

  // 绑定 chat_id ↔ email，后续可直接用邮箱领取
  await env.DEEPWORK_KV.put("botbind:" + chatId, record.email,
    { expirationTtl: BOT_BIND_TTL });

  return {
    status: 200,
    body: {
      ok: true,
      email: record.email,
      purpose: record.purpose,
      code: record.code,
      expires_in: Math.max(0, Math.floor((record.exp - Date.now()) / 1000)),
    },
  };
}

async function rateLimited(env, email, purpose) {
  return Boolean(await env.DEEPWORK_KV.get(`rate:${purpose}:${email}`));
}

async function markRate(env, email, purpose) {
  await env.DEEPWORK_KV.put(`rate:${purpose}:${email}`, "1", { expirationTtl: 60 });
}

// -------------------------------------------------------------------- admin
async function listApplications(env) {
  const items = [];
  for (const key of await listKeys(env, "app:")) {
    const app = await getJSON(env, key);
    if (app) items.push(app);
  }
  items.sort((a, b) => {
    if (a.status === "pending" && b.status !== "pending") return -1;
    if (b.status === "pending" && a.status !== "pending") return 1;
    return String(b.created).localeCompare(String(a.created));
  });
  return items;
}

async function uniqueUsername(env, base) {
  const clean = String(base || "user").replace(/[^A-Za-z0-9._-]/g, "").slice(0, 20) || "user";
  let name = clean;
  let n = 1;
  while (await env.DEEPWORK_KV.get("uname:" + name.toLowerCase())) {
    n += 1;
    name = clean + n;
  }
  return name;
}

async function nextUid(env) {
  let next = parseInt((await env.DEEPWORK_KV.get("meta:nextuid")) || "100002", 10);
  await env.DEEPWORK_KV.put("meta:nextuid", String(next + 1));
  return next;
}

async function approveApplication(env, appId, wantedUsername) {
  const app = await getJSON(env, "app:" + appId);
  if (!app) return { status: 404, body: { error: "申请不存在" } };
  if (app.status !== "pending") return { status: 409, body: { error: "该申请已处理" } };
  if (await userByEmail(env, app.email)) {
    return { status: 400, body: { error: "该邮箱已存在账号" } };
  }
  const username = wantedUsername && wantedUsername.trim()
    ? await uniqueUsername(env, wantedUsername.trim())
    : await uniqueUsername(env, app.email.split("@")[0]);
  const uid = await nextUid(env);
  const palette = ["#8b6afa", "#3884ff", "#34d399", "#f97316", "#ec4899", "#14b8a6"];
  const user = {
    id: "u" + randHex(4), uid, email: app.email, username,
    display: app.display || username, role: "member",
    created: new Date().toISOString().slice(0, 16).replace("T", " "),
    active: true, last_login: "",
    avatar: { emoji: String(app.display || username).slice(0, 1).toUpperCase(),
      color: palette[uid % palette.length], image: "" },
    signature: "", studio: "", teams: [],
  };
  await putJSON(env, "user:" + user.id, user);
  await env.DEEPWORK_KV.put("email:" + normEmail(user.email), user.id);
  await env.DEEPWORK_KV.put("uname:" + username.toLowerCase(), user.id);
  await env.DEEPWORK_KV.put("uid:" + uid, user.id);
  app.status = "approved";
  await putJSON(env, "app:" + appId, app);
  await bumpVersion(env);
  return { status: 200, body: { ok: true, message: "已通过并创建账号", user } };
}

// --------------------------------------------------------------------- html
const ADMIN_HTML = String.raw`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>DeepWork 服务器管理</title><style>
body{background:#111216;color:#e8e8ee;font-family:'Microsoft YaHei UI',sans-serif;margin:0}
.wrap{max-width:980px;margin:40px auto;padding:0 20px}h1{font-size:22px}
.card{background:#18191e;border:1px solid #26272e;border-radius:12px;padding:18px;margin:16px 0}
input,button{font-size:13px;padding:8px 10px;border-radius:8px;border:1px solid #2f3038;background:#232430;color:#eee}
button{background:#8b6afa;border:none;cursor:pointer}button.ghost{background:#2a2b36}
table{width:100%;border-collapse:collapse;margin-top:10px}td,th{padding:8px;border-bottom:1px solid #26272e;text-align:left;font-size:12px}
.muted{color:#8b8b98;font-size:12px}.warn{color:#f97316}
</style></head><body><div class="wrap"><h1>DeepWork 服务器管理</h1>
<p class="muted">__VERSION__ · 审核注册、查看账号。管理员令牌为 Worker 的 ADMIN_TOKEN secret。</p>
<div class="card"><input id="token" placeholder="管理员令牌" style="width:320px">
<button onclick="saveToken()">保存令牌</button><button class="ghost" onclick="loadAll()">刷新</button>
<span id="msg" class="muted"></span></div>
<div class="card"><h2 style="font-size:15px">待审核申请</h2><div id="apps"></div></div>
<div class="card"><h2 style="font-size:15px">账号列表</h2><div id="users"></div></div>
<script>
function saveToken(){localStorage.setItem('dw_token',document.getElementById('token').value);loadAll();}
function tk(){return localStorage.getItem('dw_token')||'';}
async function api(path,opts){opts=opts||{};opts.headers={'Authorization':'Bearer '+tk(),'Content-Type':'application/json'};const r=await fetch(path,opts);return await r.json();}
async function loadAll(){document.getElementById('token').value=tk();loadApps();loadUsers();}
async function loadApps(){const box=document.getElementById('apps');const d=await api('/api/admin/applications');if(d.error){box.innerHTML='<p class="warn">'+d.error+'</p>';return;}
if(!d.items.length){box.innerHTML='<p class="muted">暂无申请</p>';return;}
let html='<table><tr><th>邮箱</th><th>名称</th><th>理由</th><th>时间</th><th>状态</th><th>操作</th></tr>';
for(const a of d.items){html+='<tr><td>'+a.email+'</td><td>'+a.display+'</td><td>'+(a.reason||'')+'</td><td>'+a.created+'</td><td>'+a.status+'</td><td>';
if(a.status==='pending'){html+='<button onclick="approve(\''+a.id+'\')">通过</button> <button class="ghost" onclick="reject(\''+a.id+'\')">驳回</button>';}
html+='</td></tr>';}box.innerHTML=html+'</table>';}
async function approve(id){const u=prompt('可自定义用户名（留空自动生成）','')||'';const d=await api('/api/admin/approve',{method:'POST',body:JSON.stringify({id,username:u})});document.getElementById('msg').textContent=d.message||d.error;loadApps();loadUsers();}
async function reject(id){const d=await api('/api/admin/reject',{method:'POST',body:JSON.stringify({id})});document.getElementById('msg').textContent=d.message||d.error;loadApps();}
async function loadUsers(){const box=document.getElementById('users');const d=await api('/api/admin/users');if(d.error){box.innerHTML='<p class="warn">'+d.error+'</p>';return;}
let html='<table><tr><th>UID</th><th>用户名</th><th>邮箱</th><th>角色</th><th>创建</th></tr>';
for(const u of (d.users||[])){html+='<tr><td>'+u.uid+'</td><td>'+u.username+'</td><td>'+(u.email||'')+'</td><td>'+u.role+'</td><td>'+(u.created||'')+'</td></tr>';}
box.innerHTML=html+'</table>';}
loadAll();
</script></div></body></html>`.replace("__VERSION__", VERSION);

// -------------------------------------------------------------------- fetch
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method.toUpperCase();

    if (method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "access-control-allow-origin": "*",
          "access-control-allow-headers": "Authorization, Content-Type",
          "access-control-allow-methods": "GET, POST, OPTIONS",
          "access-control-max-age": "86400",
        },
      });
    }

    try {
      await ensureInit(env);
      await ensureSchema(env);
    } catch (err) {
      return json({ error: "存储初始化失败：" + err.message }, 500);
    }

    const auth = request.headers.get("authorization") || "";
    const token = auth.toLowerCase().startsWith("bearer ")
      ? auth.slice(7).trim()
      : (request.headers.get("x-admin-token") || "").trim();

    try {
      if (method === "GET" && (path === "/" || path === "/admin")) {
        return new Response(ADMIN_HTML, {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      if (path === "/api/health") {
        return json({ ok: true, version: VERSION, users: (await allUsers(env)).length,
          time: new Date().toISOString(), backend: "cloudflare-workers-kv",
          storage: "kv+d1" });
      }
      if (path === "/api/bootstrap" && method === "GET") {
        const user = await sessionUser(env, token);
        if (!user) return json({ error: "未登录" }, 401);
        const social = await loadSocial(env);
        const personal = await personalOf(env, user.id);
        return json({ user, version: await socialVersion(env), users: social.users,
          studios: social.studios, im: social.im, personal: personal.data,
          personal_updated: personal.updated });
      }
      if (path === "/api/state" && method === "GET") {
        const user = await sessionUser(env, token);
        if (!user) return json({ error: "未登录或会话已过期" }, 401);
        const version = await socialVersion(env);
        const since = parseInt(url.searchParams.get("since") || "-1", 10);
        const personal = await personalOf(env, user.id);
        const payload = { version, personal_updated: personal.updated, user };
        if (version !== since) {
          const social = await loadSocial(env);
          payload.users = social.users;
          payload.studios = social.studios;
          payload.im = social.im;
        }
        return json(payload);
      }
      if (path === "/api/register/request" && method === "POST") {
        const body = await readJSON(request);
        const email = normEmail(body.email);
        if (!validEmail(email)) return json({ error: "邮箱格式不正确" }, 400);
        if (await userByEmail(env, email)) {
          return json({ error: "该邮箱已注册，请直接登录" }, 409);
        }
        if (await rateLimited(env, email, "register")) {
          return json({ error: "验证码发送过于频繁，请 1 分钟后再试" }, 429);
        }
        await markRate(env, email, "register");
        const { code, ticket, relay } = await issueCode(env, email, "register");
        const body2 = { ok: true, sent: relay, message: codeMessage(ticket, relay) };
        if (String(env.DEBUG) === "true") body2.dev_code = code;
        return json(body2);
      }
      if (path === "/api/register/submit" && method === "POST") {
        const body = await readJSON(request);
        const email = normEmail(body.email);
        const display = String(body.display || "").trim().slice(0, 20);
        const reason = String(body.reason || "").trim().slice(0, 200);
        const code = String(body.code || "").trim();
        if (!validEmail(email)) return json({ error: "邮箱格式不正确" }, 400);
        if (!display) return json({ error: "请填写显示名称" }, 400);
        const apps = await listApplications(env);
        if (apps.some((a) => a.email === email && a.status === "pending")) {
          return json({ error: "该邮箱已有待审核申请，请等待管理员处理" }, 409);
        }
        if (!(await takeCode(env, email, code, "register"))) {
          return json({ error: "验证码错误或已过期" }, 400);
        }
        const app = {
          id: "a" + randHex(5), email, display, reason, status: "pending",
          created: new Date().toISOString().slice(0, 16).replace("T", " "),
        };
        await putJSON(env, "app:" + app.id, app);
        console.log(`注册申请 ${email} / ${display}`);
        return json({ ok: true, application: app.id, message: "申请已提交，等待管理员审核" });
      }
      if (path === "/api/login/request" && method === "POST") {
        const body = await readJSON(request);
        const email = normEmail(body.email);
        const user = await userByEmail(env, email);
        if (!user) return json({ error: "该邮箱尚未通过审核，请先注册申请" }, 404);
        if (user.active === false) return json({ error: "账号已被禁用" }, 403);
        if (await rateLimited(env, email, "login")) {
          return json({ error: "验证码发送过于频繁，请 1 分钟后再试" }, 429);
        }
        await markRate(env, email, "login");
        const { code, ticket, relay } = await issueCode(env, email, "login");
        const body2 = { ok: true, sent: relay, message: codeMessage(ticket, relay) };
        if (String(env.DEBUG) === "true") body2.dev_code = code;
        return json(body2);
      }
      if (path === "/api/login" && method === "POST") {
        const body = await readJSON(request);
        const email = normEmail(body.email);
        const code = String(body.code || "").trim();
        const user = await userByEmail(env, email);
        if (!user) return json({ error: "账号不存在" }, 404);
        if (!(await takeCode(env, email, code, "login"))) {
          return json({ error: "验证码错误或已过期" }, 400);
        }
        const session = randHex(32);
        await env.DEEPWORK_KV.put("session:" + session, user.id,
          { expirationTtl: SESSION_TTL });
        user.last_login = new Date().toISOString().slice(0, 16).replace("T", " ");
        await putJSON(env, "user:" + user.id, user);
        const personal = await personalOf(env, user.id);
        return json({ ok: true, token: session, user,
          version: await socialVersion(env), personal_updated: personal.updated });
      }
      if (path === "/api/personal" && method === "POST") {
        const user = await sessionUser(env, token);
        if (!user) return json({ error: "未登录" }, 401);
        const body = await readJSON(request);
        const data = body.data || {};
        if (typeof data !== "object") return json({ error: "数据格式错误" }, 400);
        const updated = Date.now();
        await putJSON(env, "personal:" + user.id, { data, updated });
        return json({ ok: true, updated });
      }
      if (path === "/api/social/save" && method === "POST") {
        const user = await sessionUser(env, token);
        if (!user) return json({ error: "未登录" }, 401);
        const body = await readJSON(request);
        const social = body.social || {};
        if (typeof social !== "object") return json({ error: "数据格式错误" }, 400);
        const version = await saveSocial(env, social, user);
        return json({ ok: true, version });
      }
      if (path === "/api/chat/send" && method === "POST") {
        const user = await sessionUser(env, token);
        if (!user) return json({ error: "未登录" }, 401);
        const body = await readJSON(request);
        const gid = String(body.gid || "");
        const text = String(body.text || "").trim().slice(0, 2000);
        if (!gid || !text) return json({ error: "参数不完整" }, 400);
        const now = new Date();
        const msg = {
          id: "m" + randHex(5), uid: user.id, text,
          time: now.toISOString().slice(11, 16),
          date: now.toISOString().slice(0, 10),
          kind: "text", poll: "", essence: false,
        };
        await putMessage(env, gid, msg);
        return json({ ok: true, message: msg, version: await bumpVersion(env) });
      }
      // 机器人后端专用：用 ticket / email 领取验证码（BOT_TOKEN 鉴权）
      if (path === "/api/bot/verify" && method === "POST") {
        if (!(await botAuthorized(env, request))) {
          return json({ error: "机器人令牌无效" }, 401);
        }
        const result = await botVerify(env, await readJSON(request));
        return json(result.body, result.status);
      }
      if (path === "/api/admin/applications" && method === "GET") {
        if (!(await requireAdmin(env, token))) return json({ error: "需要管理员权限" }, 403);
        return json({ items: await listApplications(env) });
      }
      if (path === "/api/admin/users" && method === "GET") {
        if (!(await requireAdmin(env, token))) return json({ error: "需要管理员权限" }, 403);
        return json({ users: await allUsers(env) });
      }
      if (path === "/api/admin/approve" && method === "POST") {
        if (!(await requireAdmin(env, token))) return json({ error: "需要管理员权限" }, 403);
        const body = await readJSON(request);
        const result = await approveApplication(env, String(body.id || ""),
          String(body.username || ""));
        return json(result.body, result.status);
      }
      if (path === "/api/admin/reject" && method === "POST") {
        if (!(await requireAdmin(env, token))) return json({ error: "需要管理员权限" }, 403);
        const body = await readJSON(request);
        const app = await getJSON(env, "app:" + String(body.id || ""));
        if (!app) return json({ error: "申请不存在" }, 404);
        app.status = "rejected";
        await putJSON(env, "app:" + app.id, app);
        return json({ ok: true, message: "已驳回" });
      }
      return json({ error: "not found" }, 404);
    } catch (err) {
      console.error("worker error", err);
      return json({ error: String(err && err.message ? err.message : err) }, 500);
    }
  },
};
