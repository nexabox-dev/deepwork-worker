import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const workerSrc = path.join(__dirname, "worker.js");
const workerCopy = path.join(__dirname, "_worker_test.mjs");
fs.copyFileSync(workerSrc, workerCopy);
const worker = (await import(pathToFileURL(workerCopy).href + "?t=" + Date.now())).default;

class MockKV {
  constructor() { this.map = new Map(); }
  async get(key) {
    const entry = this.map.get(key);
    if (!entry) return null;
    if (entry.exp && entry.exp < Date.now()) { this.map.delete(key); return null; }
    return entry.value;
  }
  async put(key, value, opts = {}) {
    this.map.set(key, {
      value: String(value),
      exp: opts.expirationTtl ? Date.now() + opts.expirationTtl * 1000 : 0,
    });
  }
  async delete(key) { this.map.delete(key); }
  async list({ prefix = "", cursor, limit = 1000 } = {}) {
    const names = [...this.map.keys()].filter((k) => k.startsWith(prefix)).sort();
    const start = cursor ? Number(cursor) : 0;
    const chunk = names.slice(start, start + limit);
    const done = start + limit >= names.length;
    return {
      keys: chunk.map((name) => ({ name })),
      list_complete: done,
      cursor: done ? undefined : String(start + limit),
    };
  }
}

// 只模拟 worker.js 里真正用到的那几条 SQL：建表、插消息、按会话取最近 500 条。
class MockD1 {
  constructor() { this.rows = new Map(); }
  prepare(sql) { return new MockD1Stmt(this, sql); }
  async batch(stmts) {
    const out = [];
    for (const stmt of stmts) out.push(await stmt.run());
    return out;
  }
}

class MockD1Stmt {
  constructor(db, sql) { this.db = db; this.sql = sql; this.args = []; }
  bind(...args) { this.args = args; return this; }
  async run() {
    const sql = this.sql.trim();
    if (/^CREATE\s+(TABLE|INDEX)/i.test(sql)) return { success: true, meta: {} };
    if (/^INSERT\s+INTO\s+messages/i.test(sql)) {
      const [gid, id, ts, payload] = this.args;
      this.db.rows.set(gid + "\u0000" + id, { gid, id, ts, payload });
      return { success: true, meta: { changes: 1 } };
    }
    throw new Error("MockD1 unsupported SQL (run): " + sql);
  }
  async all() {
    const sql = this.sql.trim();
    if (!/ROW_NUMBER\(\)\s+OVER\s+\(PARTITION BY gid/i.test(sql)) {
      throw new Error("MockD1 unsupported SQL (all): " + sql);
    }
    const byGid = new Map();
    for (const row of this.db.rows.values()) {
      if (!byGid.has(row.gid)) byGid.set(row.gid, []);
      byGid.get(row.gid).push(row);
    }
    const results = [];
    for (const gid of [...byGid.keys()].sort()) {
      const rows = byGid.get(gid)
        .sort((a, b) => b.ts - a.ts || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
      for (const row of rows.slice(0, 500).reverse()) {
        results.push({ gid: row.gid, ts: row.ts, payload: row.payload });
      }
    }
    return { results };
  }
  async first() { const r = await this.all(); return (r.results && r.results[0]) || null; }
}

const env = {
  DEEPWORK_KV: new MockKV(),
  DEEPWORK_DB: new MockD1(),
  ADMIN_EMAIL: "admin@test.local",
  ADMIN_TOKEN: "testadmin",
  BOT_TOKEN: "bottest",
  DEBUG: "true",
};

let failures = 0;
function check(name, cond, detail = "") {
  if (!cond) { failures += 1; console.log("FAIL", name, detail); }
  else console.log("OK  ", name, detail);
}

async function call(path, { method = "GET", body, token } = {}) {
  const headers = {};
  if (token) headers.authorization = "Bearer " + token;
  if (body) headers["content-type"] = "application/json";
  const req = new Request("https://worker.test" + path, {
    method, headers, body: body ? JSON.stringify(body) : undefined,
  });
  const res = await worker.fetch(req, env);
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  return { status: res.status, data };
}

function ticketOf(message) {
  const m = /\/verify\s+([A-Z0-9]+)/.exec(String(message || ""));
  return m ? m[1] : "";
}

// health + init
const optRes = await worker.fetch(new Request("https://worker.test/api/health",
  { method: "OPTIONS" }), env);
check("cors preflight", optRes.status === 204, String(optRes.status));
let r = await call("/api/health");
check("health", r.status === 200 && r.data.ok && r.data.storage === "kv+d1", JSON.stringify(r.data));
check("admin seeded", r.data.users === 1, String(r.data.users));

// register flow: 验证码进 KV + 返回给机器人的 ticket
r = await call("/api/register/request", { method: "POST", body: { email: "alice@test.local" } });
check("register code", r.status === 200 && r.data.dev_code && r.data.sent === true, JSON.stringify(r.data));
const code = r.data.dev_code;
const regTicket = ticketOf(r.data.message);
check("register ticket", regTicket.length > 0, r.data.message);

// bot token guard
r = await call("/api/bot/verify", { method: "POST", token: "wrong", body: { ticket: regTicket, chat_id: "chat-alice" } });
check("bot token required", r.status === 401, JSON.stringify(r.data));

// bot 用 ticket 领取验证码（首次绑定）
r = await call("/api/bot/verify", { method: "POST", token: "bottest", body: { ticket: regTicket, chat_id: "chat-alice" } });
check("bot returns code by ticket", r.status === 200 && r.data.code === code && r.data.purpose === "register", JSON.stringify(r.data));

// 未绑定的会话用邮箱领取应被拒绝
r = await call("/api/bot/verify", { method: "POST", token: "bottest", body: { email: "alice@test.local", chat_id: "chat-other" } });
check("bot email needs binding", r.status === 403, JSON.stringify(r.data));

r = await call("/api/register/submit", { method: "POST", body: { email: "alice@test.local", code, display: "Alice", reason: "测试" } });
check("submit application", r.status === 200 && r.data.ok, JSON.stringify(r.data));
r = await call("/api/bot/verify", { method: "POST", token: "bottest", body: { ticket: regTicket, chat_id: "chat-alice" } });
check("ticket consumed", r.status === 404, JSON.stringify(r.data));

r = await call("/api/login/request", { method: "POST", body: { email: "alice@test.local" } });
check("unapproved cannot login", r.status === 404, JSON.stringify(r.data));

r = await call("/api/admin/applications", { token: "testadmin" });
check("admin sees application", r.status === 200 && r.data.items.length === 1, JSON.stringify(r.data));
const appId = r.data.items[0].id;

r = await call("/api/admin/approve", { method: "POST", token: "testadmin", body: { id: appId, username: "alice" } });
check("approve application", r.status === 200 && r.data.ok, JSON.stringify(r.data));
check("approved uid 100002", r.data.user && r.data.user.uid === 100002, String(r.data.user && r.data.user.uid));

r = await call("/api/login/request", { method: "POST", body: { email: "alice@test.local" } });
const aliceCode = r.data.dev_code;
const loginTicket = ticketOf(r.data.message);
check("login ticket", loginTicket.length > 0, r.data.message);

// 已绑定的会话可以直接用邮箱领取
r = await call("/api/bot/verify", { method: "POST", token: "bottest", body: { email: "alice@test.local", chat_id: "chat-alice" } });
check("bot returns code by bound email", r.status === 200 && r.data.code === aliceCode && r.data.purpose === "login", JSON.stringify(r.data));

r = await call("/api/login", { method: "POST", body: { email: "alice@test.local", code: aliceCode } });
check("member login", r.status === 200 && r.data.token, JSON.stringify(r.data));
const aliceToken = r.data.token;

r = await call("/api/bootstrap", { token: aliceToken });
check("bootstrap", r.status === 200 && r.data.users.length === 2, JSON.stringify(r.data.users && r.data.users.length));
check("bootstrap social shape", r.data && "studios" in r.data && "im" in r.data);

r = await call("/api/personal", { method: "POST", token: aliceToken, body: { data: { tasks: [{ id: "t1", title: "云端任务" }] } } });
check("save personal", r.status === 200 && r.data.ok, JSON.stringify(r.data));
r = await call("/api/state", { token: aliceToken });
check("personal updated", r.data.personal_updated > 0, String(r.data.personal_updated));

r = await call("/api/chat/send", { method: "POST", token: aliceToken, body: { gid: "g-super", text: "大家好，我是 Alice" } });
check("chat send", r.status === 200 && r.data.message.text, JSON.stringify(r.data));
check("message stored in d1", env.DEEPWORK_DB.rows.size === 1, String(env.DEEPWORK_DB.rows.size));
const version = r.data.version;
r = await call(`/api/state?since=0`, { token: aliceToken });
check("state sees chat", r.data.im.messages["g-super"].some((m) => m.text === "大家好，我是 Alice"), JSON.stringify(r.data.im.messages));

// social save must merge, not drop existing messages
const social = {
  users: r.data.users,
  studios: [],
  im: {
    messages: {
      "g-super": [{
        id: "x1", uid: "u-admin", text: "服务端消息", time: "10:00",
        date: "2026-01-01", kind: "text", poll: "", essence: false,
      }],
    },
    mutes: {}, settings: {}, polls: {}, essence: {}, super_admins: [],
  },
};
r = await call("/api/social/save", { method: "POST", token: aliceToken, body: { social } });
check("social save", r.status === 200 && r.data.ok, JSON.stringify(r.data));
r = await call("/api/bootstrap", { token: aliceToken });
const msgs = r.data.im.messages["g-super"];
check("messages merged", msgs.some((m) => m.text === "服务端消息") && msgs.some((m) => m.text === "大家好，我是 Alice"), String(msgs.length));

// privilege escalation must be blocked for non-admin social save
const evil = JSON.parse(JSON.stringify(social));
evil.users = r.data.users.map((u) => u.username === "alice" ? { ...u, role: "admin" } : u);
await call("/api/social/save", { method: "POST", token: aliceToken, body: { social: evil } });
r = await call("/api/bootstrap", { token: aliceToken });
const aliceNow = r.data.users.find((u) => u.username === "alice");
check("member cannot self-promote", aliceNow && aliceNow.role === "member", JSON.stringify(aliceNow && aliceNow.role));

// reject flow
r = await call("/api/register/request", { method: "POST", body: { email: "bob@test.local" } });
const bobCode = r.data.dev_code;
await call("/api/register/submit", { method: "POST", body: { email: "bob@test.local", code: bobCode, display: "Bob" } });
r = await call("/api/admin/applications", { token: "testadmin" });
const bobApp = r.data.items.find((a) => a.email === "bob@test.local");
r = await call("/api/admin/reject", { method: "POST", token: "testadmin", body: { id: bobApp.id } });
check("reject", r.status === 200 && r.data.ok, JSON.stringify(r.data));
r = await call("/api/login/request", { method: "POST", body: { email: "bob@test.local" } });
check("rejected cannot login", r.status === 404, JSON.stringify(r.data));

// wrong code
r = await call("/api/login/request", { method: "POST", body: { email: "alice@test.local" } });
r = await call("/api/login", { method: "POST", body: { email: "alice@test.local", code: "000000" } });
check("wrong code rejected", r.status === 400, JSON.stringify(r.data));

// admin page
const adminRes = await worker.fetch(new Request("https://worker.test/admin"), env);
const html = await adminRes.text();
check("admin html served", adminRes.status === 200 && html.includes("DeepWork 服务器管理"));

console.log("FAILS:", failures);
fs.unlinkSync(workerCopy);
process.exit(failures ? 1 : 0);
