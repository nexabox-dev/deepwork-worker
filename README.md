# DeepWork 4.1 · Cloudflare Workers 部署指南

这是 DeepWork 服务端的**边缘函数版本**：服务运行在 Cloudflare Workers，
账号 / 会话 / 验证码 / 社交结构存在 Workers KV，聊天消息存在 Cloudflare D1。
**面向客户端的 API 与 4.0 完全一致，桌面客户端不用改代码**，只要把「服务器地址」换成
Worker 的 URL 即可。

验证码不再发邮件，改为**机器人领取**：

```
客户端 ──①请求验证码──▶ Worker ──②验证码写 KV（10 分钟）──▶ 返回 ticket
                                                              │
用户 ──③在机器人会话发送 /verify <ticket>──▶ 机器人后端 ──④POST /api/bot/verify──▶ Worker
                                                              │
用户 ◀──────────────⑤机器人私聊回验证码─────────────── 机器人 ◀── 返回验证码
   │
   └──⑥把验证码填回客户端完成登录 / 注册申请
```

```
桌面客户端 ──HTTPS──▶ Cloudflare Worker（边缘函数）
                        ├─ Workers KV：账号 / 会话 / 验证码 / 社交结构
                        ├─ D1：聊天消息（messages 表）
                        ├─ /api/bot/verify：给机器人后端领验证码
                        └─ /admin 网页管理后台
```

---

## 一、你需要准备

1. **Cloudflare 账号**（免费注册）。
2. 本机安装 **Node.js 18+** 和 **Wrangler**（Cloudflare 官方 CLI）。
3. 一个 **KV Namespace**（存账号/会话/验证码）。
4. 一个 **D1 数据库**（存聊天消息）。
5. 一个**机器人**（Telegram / 飞书 / QQ 等任选），它的后端能发 HTTP 请求即可，
   负责把用户发的 `/verify <ticket>` 转给 Worker，并把验证码回给用户。
6. **管理员邮箱**（首次请求时自动创建 `admin`、UID 100001）。
7. 两个令牌：`ADMIN_TOKEN`（管理后台）、`BOT_TOKEN`（机器人后端调用验证接口）。

> 我无法登录你的 Cloudflare 账号替你部署；下面是你自己电脑上执行的命令。
> 我也在本机用模拟 KV/D1 跑通了完整流程（注册 → 机器人领码 → 审核 → 领码登录 → 聊天同步）。

---

## 二、CLI 部署（推荐）

```bash
# 1. 进入本目录
cd cloudflare

# 2. 安装并登录 wrangler
npm install -g wrangler
wrangler login

# 3. 创建 KV（记下输出的 id）
wrangler kv namespace create DEEPWORK_KV

# 4. 创建 D1（记下输出的 database_id）
wrangler d1 create deepwork

# 5. 把 KV id / D1 database_id 填进 wrangler.toml
#    同时把 ADMIN_EMAIL 改成你的管理员邮箱

# 6. 设置密钥（按提示粘贴）
wrangler secret put ADMIN_TOKEN    # 自己生成的长随机串
wrangler secret put BOT_TOKEN      # 机器人后端调用 /api/bot/verify 用

# 7. 部署
wrangler deploy
```

部署成功后会输出类似：

```
https://deepwork-server.your-name.workers.dev
```

- 管理后台：`https://deepwork-server.your-name.workers.dev/admin`
- 客户端服务器地址：`https://deepwork-server.your-name.workers.dev`
- 机器人后端地址：`https://deepwork-server.your-name.workers.dev/api/bot/verify`

`messages` 表会在 Worker 首次请求时自动创建（`CREATE TABLE IF NOT EXISTS`），
不需要手动执行 SQL。想提前建表也可以：

```bash
wrangler d1 execute deepwork --command "CREATE TABLE IF NOT EXISTS messages (gid TEXT NOT NULL, id TEXT NOT NULL, ts INTEGER NOT NULL, payload TEXT NOT NULL, PRIMARY KEY (gid, id));"
wrangler d1 execute deepwork --command "CREATE INDEX IF NOT EXISTS idx_messages_gid_ts ON messages (gid, ts);"
```

Windows PowerShell 若禁止运行 npm 脚本，用 `npm.cmd install -g wrangler`，
或 `npx wrangler@latest ...`。

### 通过 Cloudflare 控制台部署（不想装 CLI）

1. Dashboard → Workers & Pages → Create Worker，把 `worker.js` 全量粘贴进去。
2. Settings → Variables：
   - `ADMIN_EMAIL` = 你的管理员邮箱
   - `DEBUG` = `false`（本地调试可先 `true`）
   - Secret：`ADMIN_TOKEN`、`BOT_TOKEN`
3. Settings → Bindings：
   - KV Namespace，变量名必须是 **`DEEPWORK_KV`**
   - D1 Database，变量名必须是 **`DEEPWORK_DB`**
4. Deploy。

---

## 三、机器人对接（验证码闭环）

### 3.1 客户端这一侧（不变）

`POST /api/register/request`、`POST /api/login/request` 的请求和返回字段与 4.0 完全一致：

```json
{ "ok": true, "sent": true,
  "message": "验证码已生成，请在机器人会话中发送 /verify A1B2C3D4 领取，10 分钟内有效" }
```

`message` 里带了一次性 `ticket`，用户把它发给机器人即可。`DEBUG=true` 时还会额外返回
`dev_code`（仅本地调试，公网必须关掉）。

### 3.2 机器人后端这一侧（新增接口）

```
POST /api/bot/verify
Authorization: Bearer <BOT_TOKEN>
Content-Type: application/json
```

两种请求方式：

```json
// 首次领取：用客户端 message 里的 ticket（会自动把 chat_id 与邮箱绑定 90 天）
{ "chat_id": "123456789", "ticket": "A1B2C3D4" }

// 已绑定过的会话：可以直接用邮箱领取
{ "chat_id": "123456789", "email": "alice@example.com" }
```

成功返回（直接把 `code` 回给用户）：

```json
{ "ok": true, "email": "alice@example.com", "purpose": "login",
  "code": "123456", "expires_in": 588 }
```

失败返回：

| 状态码 | 含义 |
| --- | --- |
| 400 | 缺少 `chat_id`，或 `ticket` / `email` 都没传 |
| 401 | `BOT_TOKEN` 不对 |
| 403 | 会话未绑定该邮箱（首次必须用 ticket） |
| 404 | 没有待领取的验证码，或验证码 / ticket 已过期 |

要点：

- 验证码只存 KV，**10 分钟有效**；`ticket` 一次性，验证成功后连同验证码一起删除。
- `chat_id` 与邮箱的绑定存 KV，有效期 90 天，每次领取会续期。
- 用邮箱领取前必须先通过 ticket 绑定过，避免「输入别人的邮箱就拿到验证码」。

### 3.3 机器人后端伪代码

```js
// 收到用户消息：“/verify A1B2C3D4”
const m = /^\/verify\s+([A-Za-z0-9]+)$/.exec(text);
if (!m) return reply("请发送：/verify <客户端提示的 ticket>");

const res = await fetch("https://<你的 Worker>/api/bot/verify", {
  method: "POST",
  headers: {
    "content-type": "application/json",
    authorization: "Bearer " + process.env.BOT_TOKEN,
  },
  body: JSON.stringify({ chat_id: String(chat.id), ticket: m[1] }),
});
const data = await res.json();
if (!data.ok) return reply(data.error);
reply(`${data.purpose === "register" ? "注册" : "登录"}验证码：${data.code}\n` +
      `${Math.ceil(data.expires_in / 60)} 分钟内有效，请填回客户端。`);
```

---

## 四、客户端怎么用

1. 打开桌面客户端 →「使用邮箱验证码登录（联网版）」。
2. 服务器地址填 Worker URL（必须是 `https://`）。
3. 「注册新账号」→ 请求验证码 → 客户端提示 `/verify XXXXXXXX`。
4. 打开机器人私聊，发送这条 `/verify XXXXXXXX`，机器人回你 6 位验证码。
5. 把验证码填进客户端，提交注册申请。
6. 管理员打开 `<Worker URL>/admin`，粘贴 `ADMIN_TOKEN`，通过申请。
7. 以后登录：请求验证码后，机器人会话里直接发 `/verify 你的邮箱` 也能领码。
8. 工作室、群聊、任务、积分等同步逻辑与自建服务器版一致；客户端无需升级 API。

---

## 五、权限与安全（Worker 端已加固）

- **普通成员不能提权**：`/api/social/save` 只允许管理员修改账号资料与角色；
  普通成员提交的 `users` 会被忽略，想把自己改成 admin 不会成功。
- **工作室结构**：非管理员只能提交自己担任室长/工作室管理员的那个工作室的变更，
  其他工作室会被服务端原样保留；新增/删除工作室只有平台管理员可以。
- **超级群管理员**只有平台管理员能改。
- `ADMIN_TOKEN`、`BOT_TOKEN` 只放在 Worker Secret，不写进代码，也不下发给客户端。
- `/api/bot/verify` 必须带 `BOT_TOKEN`，且首次领取必须持有客户端返回的 `ticket`。
- `DEBUG=false` 时验证码不会出现在 API 返回或日志里；调试模式请只在测试环境开启。
- 所有请求走 Cloudflare HTTPS；`/admin` 后台需要管理员令牌。
- 注意：聊天/禁言等业务权限仍由客户端 UI + 已审核账号共同约束，
  这套 API 面向「审核过的内部团队」，不适合直接开放给完全匿名的大众。

---

## 六、数据模型（便于排查/备份）

### KV（`DEEPWORK_KV`）

| Key | 内容 |
| --- | --- |
| `user:{id}` | 用户资料（含 UID、角色、头像） |
| `email:{email}` / `uname:{name}` / `uid:{uid}` | 账号索引 |
| `session:{token}` | 登录会话（30 天 TTL） |
| `otp:register:{email}` / `otp:login:{email}` | 验证码（10 分钟 TTL，含 ticket） |
| `otp:ticket:{ticket}` | 用 ticket 反查验证码（10 分钟 TTL） |
| `botbind:{chat_id}` | 机器人会话 ↔ 邮箱绑定（90 天 TTL） |
| `rate:{purpose}:{email}` | 60 秒发送限流 |
| `app:{id}` | 注册申请 |
| `personal:{uid}` | 个人数据（任务/项目/定时/积分等） |
| `social:studios` | 工作室与分组结构 |
| `social:im` | 禁言、群设置、投票、精华、超级群管理员 |
| `social:version` | 同步版本号（客户端轮询用） |

### D1（`DEEPWORK_DB`）

```sql
CREATE TABLE messages (
  gid     TEXT NOT NULL,   -- 会话 / 群 id
  id      TEXT NOT NULL,   -- 消息 id
  ts      INTEGER NOT NULL,-- date + time 换算的时间戳（毫秒）
  payload TEXT NOT NULL,   -- 完整消息 JSON（与客户端格式一致）
  PRIMARY KEY (gid, id)
);
```

每条消息一行、按 `(gid, id)` 幂等写入，多人同时发言不会互相覆盖；读取时每个会话取最近
500 条。排查消息可以直接查 D1：

```bash
wrangler d1 execute deepwork --command "SELECT gid, datetime(ts/1000, 'unixepoch') AS t, payload FROM messages ORDER BY ts DESC LIMIT 20;"
```

---

## 七、Cloudflare 限额（务必看）

- **KV 免费版**：每天 1,000 次写入、100,000 次读取；**同一个 key 每秒最多写 1 次**。
  本版本 KV 只承担账号/会话/验证码等低频写入，聊天消息已移到 D1。
- **D1 免费版**：每天 100,000 次写入、5,000,000 次读取（以官方最新额度为准）。
- **Worker 免费版**每天 100,000 次请求；付费版更高。
- `social:version` 仍在 KV，高频聊天时会受「1 次/秒/key」限制，版本号可能短暂滞后；
  消息本身已写入 D1，下一次成功写入后客户端即可同步。
- **家庭/小团队**建议用 Workers Paid（$5/月起）。
- KV 是**最终一致**：多地读取可能延迟数十秒；没有事务，UID 自增在高并发下可能重复
  （单管理员审核场景没问题）。
- 单 value 最大 25 MiB；`list` 单页 1000 个 key，代码已自动翻页。

---

## 八、迁移与兼容

- **客户端**：4.0 桌面客户端完全兼容，不需要改配置格式，只改服务器地址。
- **从 4.0（KV 消息）升级**：新建 D1 后重新部署即可，旧 `msg:*` KV 键不会自动搬过来；
  在线消息从部署后开始重新累积。需要保留历史消息可以写脚本把 `msg:{gid}:{date}T{time}:{id}`
  转成 `messages` 表的一行（`gid` / `id` / `ts` / `payload`）。
- **从自建 Python 服务端迁到 Worker**：两者数据库不同（SQLite vs KV+D1），
  没有自动迁移；建议新部署直接走「注册→审核」。
- **回退**：删掉 Worker、KV namespace、D1 数据库即可；不影响桌面客户端本地模式。

---

## 九、测试

本目录自带一个不依赖 Cloudflare 的测试脚本（用内存 KV/D1 模拟 Workers 运行时）：

```bash
node test-worker.mjs
```

覆盖：健康检查、管理员初始化、验证码 + ticket、机器人接口鉴权/领码/绑定、
注册提交、未审核拒绝登录、审核通过、验证码登录、bootstrap、个人数据保存、
聊天写入 D1、消息合并、越权拦截、驳回、错误验证码。

---

## 十、上线检查清单

- [ ] `wrangler.toml` 里 KV id 已填写，绑定名是 `DEEPWORK_KV`。
- [ ] D1 `database_id` 已填写，绑定名是 `DEEPWORK_DB`。
- [ ] `ADMIN_TOKEN`、`BOT_TOKEN` 已设置成长随机串，没有写进代码。
- [ ] `DEBUG` 为 `false`。
- [ ] 机器人后端已配置 Worker 地址和 `BOT_TOKEN`，能正常回验证码。
- [ ] 管理员能打开 `/admin` 并审核一个测试账号。
- [ ] 用普通邮箱跑通「请求验证码 → 机器人领码 → 注册 → 审核 → 领码登录 → 发消息」。
- [ ] 了解 Workers 免费额度；正式使用建议升级 Workers Paid。

---

## 十一、常见问题

- **`缺少 D1 绑定 DEEPWORK_DB`**：没建 D1 或 `wrangler.toml` 里的 binding 名字写错。
- **`KV namespace not found`**：KV 绑定名不是 `DEEPWORK_KV` 或 id 没填。
- **请求验证码后 `sent` 为 false**：没设置 `BOT_TOKEN`，此时验证码只写 Worker 日志
  （`wrangler tail` 可见），适合本地调试，公网必须配置机器人。
- **机器人提示 404**：验证码已过期（10 分钟），让用户在客户端重新请求。
- **机器人提示 403**：该 `chat_id` 还没绑定这个邮箱，让用户改用 `/verify <ticket>`。
- **登录提示未审核**：管理员还没在 `/admin` 通过申请。
- **聊天不同步/延迟**：D1 已写入，但 `social:version` 受 KV 1 次/秒限制，等几秒或刷新。
- **`workers.dev` 被墙/访问慢**：绑定自定义域名（Workers Routes）即可。
- **想换管理员邮箱**：改 `ADMIN_EMAIL` 后，已有 `meta:init` 不会重建管理员；
  需要删除 KV 里的 `meta:init` 与旧 `user:u-admin` 后重新部署，或直接在 KV 里改。
