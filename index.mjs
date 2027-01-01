// WPS 灵犀 (Lingxi) Provider Plugin for Magpie / OpenCode
// 桌面端 agent-runtime 为主通路；明示 PermissionDenied 时纯文本可回退到 cowork_web。
// 同时提供每日签到、智点额度与客户端模型目录；不再使用旧 AIGC 对话端点。

import { createServer } from "node:http"
import { createDecipheriv, createHash } from "node:crypto"
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { homedir, tmpdir, userInfo } from "node:os"
import { exec, execFileSync, spawn } from "node:child_process"
import WebSocket from "ws"

const PROVIDER = "wps-lingxi"
// 主通路对齐桌面端（灵犀 1.3.31 安装包）：
//   建会话 POST /api/aioffice/v1/cowork/sessions
//   领 run POST /api/public/v1/credits/runs
//   对话   POST /api/public/v1/agent-runtime/chat/completions   (SSE，原生 messages/tools)
// origin 默认 lingxi.wps.cn（客户端默认域）；kdocs 账号登录后由 probeBase 切到 lingxi.kdocs.cn。
const BASE = "https://lingxi.wps.cn"
const KDOCS_BASE = "https://lingxi.kdocs.cn"
const AGENT_SESSIONS_PATH = "/api/aioffice/v1/cowork/sessions"
const AGENT_RUNS_PATH = "/api/public/v1/credits/runs"
const AGENT_CHAT_PATH = "/api/public/v1/agent-runtime/chat/completions"
const COWORK_WS_PATH = "/api/aioffice/v1/cowork/sessions"
const CLIENT_TYPE = "lingxi_claw"
const CLIENT_LANG = "zh-CN"
const RUN_TTL_MS = 60 * 60 * 1000
const CHAT_HEADER_TIMEOUT_MS = Math.max(5000, Number(process.env.MAGPIE_LINGXI_CHAT_HEADER_TIMEOUT_MS ?? 180000) || 180000)
const CHAT_IDLE_TIMEOUT_MS = Math.max(5000, Number(process.env.MAGPIE_LINGXI_CHAT_IDLE_TIMEOUT_MS ?? 180000) || 180000)
const COOKIE_VALIDATION_LEASE_MS = 360 * 24 * 60 * 60 * 1000

// 320KB 只作为未知模型的保守回退。已知模型按实际上下文和输出预留单独计算，
// 避免 1M 模型被旧版统一阈值误砍到约 1/10 可用上下文。
const MAX_PROMPT_KB = Math.max(32, Number(process.env.MAGPIE_LINGXI_MAX_PROMPT_KB || 320))
const MAX_PROMPT_BYTES = MAX_PROMPT_KB * 1024
// v37：原始请求体只用于本地内存/JSON 解析保护，不再冒充模型上下文上限。
// 普通长对话先进入 fitAgentBody 压缩；只有真正无法解析或压缩后仍超限才返回 413。
const MAX_REQUEST_BYTES = Math.max(1024 * 1024, Number(process.env.MAGPIE_LINGXI_MAX_REQUEST_BYTES || 16 * 1024 * 1024))
// v38：默认不对用户输入/图片做本地硬限制或内容裁剪，原样交给上游。
// 仅在显式设置 MAGPIE_LINGXI_BODY_LIMIT=1 时启用旧的本地 413/压缩保护。
const LOCAL_BODY_LIMITS = process.env.MAGPIE_LINGXI_BODY_LIMIT === "1"
// 单条消息超限时掐头去尾，而不是把整条丢掉：一次 533KB 的粘贴会让「整条丢」直接跳空，
// 把其余历史一起牺牲掉。
const MAX_MESSAGE_KB = Math.max(4, Number(process.env.MAGPIE_LINGXI_MAX_MESSAGE_KB || 48))
const MAX_MESSAGE_BYTES = MAX_MESSAGE_KB * 1024
// 客户端 main 进程会给所有 *.wps.cn 请求的 Cookie 追加 x-kso-* 设备头
// （x-kso-app-name=win-lingxi-desktop 等）。服务端判断"是不是桌面客户端"很可能看它，
// 我们照拼（不带需要 plussvr RSA 的 signature，先验证是否必需）。
const DEVICE_ID = createHash("sha256").update("magpie-lingxi-device").digest("hex")
// v4：按账号（wps_sid）派生设备指纹，同一账号跨重启稳定；无凭据回落常量。
// MAGPIE_LINGXI_SHARED_DEVICE=1 可退回旧的共用指纹行为。
const deviceLedgerFile = () => join(STATE_DIR, "lingxi-devices.json")
function deviceIdFor(cookie) {
  if (process.env.MAGPIE_LINGXI_SHARED_DEVICE === "1") return DEVICE_ID
  // local patch: stable per-account device identity ledger (anti device-clustering, persists across re-login)
  try {
    const key = cookie ? identityOf(cookie) : ""
    if (key) {
      let ledger = {}
      try { ledger = JSON.parse(readFileSync(deviceLedgerFile(), "utf8")) || {} } catch {}
      if (typeof ledger[key] !== "string" || !/^[0-9a-f]{64}$/.test(ledger[key])) {
        ledger[key] = createHash("sha256").update(`lingxi-dev-v4:${key}:${Math.random()}:${Date.now()}`).digest("hex")
        try {
          const tmp = `${deviceLedgerFile()}.${process.pid}.tmp`
          writeFileSync(tmp, JSON.stringify(ledger, null, 2), "utf8")
          renameSync(tmp, deviceLedgerFile())
        } catch {}
      }
      return ledger[key]
    }
  } catch {}
  const sid = extractSid(cookie || "")
  return sid ? createHash("sha256").update(`lingxi-device:${sid}`).digest("hex") : DEVICE_ID
}
function ksoCookieParts(cookie) {
  return [
    "x-kso-app-name=win-lingxi-desktop",
    "x-kso-app-version=1.3.31",
    `x-kso-device-id=${deviceIdFor(cookie)}`,
  ]
}
function clientCookie(cookie) {
  // local patch: 默认纯直连、不拼 x-kso-* 设备指纹 Cookie；确需恢复可设 MAGPIE_LINGXI_KSO=1
  if (process.env.MAGPIE_LINGXI_KSO !== "1") return cookie || ""
  if (process.env.MAGPIE_LINGXI_NO_KSO === "1") return cookie || ""
  const parts = ksoCookieParts(cookie).join("; ")
  return cookie ? `${cookie}; ${parts}` : parts
}
// 15 天内到期 = 临时积分（与 jet 插件同一判据）；可用 MAGPIE_LINGXI_TEMP_DAYS 调整。
const TEMP_CREDIT_WINDOW_MS =
  (Number(process.env.MAGPIE_LINGXI_TEMP_DAYS) > 0 ? Number(process.env.MAGPIE_LINGXI_TEMP_DAYS) : 15) * 24 * 60 * 60 * 1000
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"
const LINGXI_ICON = "data:image/png;base64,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"
const NPM = "@ai-sdk/openai-compatible"

// 客户端真实模型的兜底快照；auto 与 plan_* 不是 credits/runs 模型。
// 离线兜底目录。正常路径是 fetchModelPlans() 实时拉 /api/aioffice/v1/sessions/plans，
// 这里只在未登录或目录不可达时使用，所以必须跟上游同步，否则会推荐已下线的 id。
// v12：按 2026-12-10 实测的 data.models 快照刷新（14 个）。
// 删掉已下线的 minimax_m3（上游回 400 InvalidArgument）、qwen3.8_max、deepseek-v4-flash-0731；
// 补上 qwen4_max / GLM-5.4 / minimax_m4 / kimi-k3.1-pro / hy4 / hy4-flash。
function estTokens(text) {
  const s = String(text ?? "")
  let n = 0
  for (const ch of s) n += ch.codePointAt(0) >= 0x2e80 ? 1 : 0.25
  return Math.max(1, Math.ceil(n))
}

function messageCharsText(content) {
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content.map((p) => {
      if (typeof p === "string") return p
      if (p && typeof p.text === "string") return p.text
      return p ? JSON.stringify(p) : ""
    }).filter(Boolean).join("\n")
  }
  return content == null ? "" : (typeof content === "object" ? JSON.stringify(content) : String(content))
}

function estimatePromptTokens(payloadOrMessages) {
  const messages = Array.isArray(payloadOrMessages)
    ? payloadOrMessages
    : Array.isArray(payloadOrMessages?.messages) ? payloadOrMessages.messages : []
  const parts = []
  for (const m of messages) {
    if (!m || typeof m !== "object") continue
    parts.push(messageCharsText(m.content))
    if (m.tool_calls) parts.push(JSON.stringify(m.tool_calls))
  }
  if (!Array.isArray(payloadOrMessages) && payloadOrMessages?.tools) parts.push(JSON.stringify(payloadOrMessages.tools))
  return Math.max(1, estTokens(parts.filter(Boolean).join("\n")))
}

function realContextForModel(idOrModel, explicit) {
  const n = Number(explicit ?? idOrModel?.max_context_tokens ?? idOrModel?.context)
  if (Number.isFinite(n) && n > 0) return n
  const rawId = String(typeof idOrModel === "string" ? idOrModel : (idOrModel?.id || idOrModel?.key || "")).toLowerCase()
  if (rawId.includes("glm-5")) return 1048576
  return 262144
}

const DEFAULT_MODELS = [
  { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", context: 1048576, max_new_tokens: 393216, multiplier: "0.12x", reasoning: true, vision: true },
  { id: "deepseek-v4.1-flash-1214", name: "DeepSeek V4.1 Flash 1214", context: 1048576, max_new_tokens: 393216, multiplier: "0.12x", reasoning: true, vision: true },
  { id: "deepseek-v4-pro-0813", name: "DeepSeek V4 Pro", context: 1048576, max_new_tokens: 393216, multiplier: "0.40x", reasoning: true, vision: false },
  { id: "qwen3.8_flash", name: "Qwen3.8-Flash", context: 1048576, max_new_tokens: 131072, multiplier: "0.08x", reasoning: true, vision: true },
  { id: "qwen4_max", name: "Qwen4-Max", context: 1000000, max_new_tokens: 262144, multiplier: "0.65x", reasoning: true, vision: true },
  { id: "mimo-v2.6-pro", name: "Xiaomi MiMo-V2.6 Pro", context: 1048576, max_new_tokens: 131072, multiplier: "0.10x", reasoning: false, vision: true },
  { id: "GLM-5.4", name: "GLM-5.4", context: 1048576, max_new_tokens: 131072, multiplier: "0.75x", reasoning: true, vision: true },
  { id: "GLM-5.3-Flash", name: "GLM-5.3-Flash", context: 1048576, max_new_tokens: 131072, multiplier: "0.11x", reasoning: true, vision: true },
  { id: "GLM-5.3", name: "GLM-5.3", context: 1048576, max_new_tokens: 131072, multiplier: "0.75x", reasoning: true, vision: false },
  { id: "minimax_m4", name: "MiniMax-M4", context: 1000000, max_new_tokens: 262144, multiplier: "0.32x", reasoning: true, vision: true },
  { id: "doubao_seed_2_1_pro_260628", name: "Doubao-Seed-2.1 Pro", context: 1048576, max_new_tokens: 131072, multiplier: "0.50x", reasoning: true, vision: true },
  { id: "kimi-k3", name: "Kimi-K3", context: 1048576, max_new_tokens: 1048576, multiplier: "1.60x", reasoning: true, vision: true },
  { id: "kimi-k3.1-pro", name: "Kimi-K3.1 Pro", context: 1048576, max_new_tokens: 1048576, multiplier: "1.10x", reasoning: true, vision: true },
  { id: "kimi-k3.2-flash", name: "Kimi-K3.2 Flash", context: 1048576, max_new_tokens: 1048576, multiplier: "0.30x", reasoning: true, vision: true },
  { id: "hy4", name: "Hy4", context: 1048576, max_new_tokens: 65536, multiplier: "0.40x", reasoning: false, vision: true },
  { id: "hy4-flash", name: "Hy4-Flash", context: 1048576, max_new_tokens: 65536, multiplier: "0.04x", reasoning: false, vision: true },
]

// 已知非模型 ID：目录、旧配置和聊天路由共用同一边界。
function isChatModelId(id) {
  return typeof id === "string" && id.trim().length > 0 &&
    !["auto", "plan_pro", "plan_max"].includes(id.trim())
}

// variantsOf is a model's variants as OpenCode and magpie read them: an object
// with one key per level, not an array. magpie's plugin host takes
// Object.keys(variants), and an array's keys are its indexes — which is how
// ["low","high","max"] came to be read as the levels "0", "1", "2".
function variantsOf(reasoningOrEfforts) {
  if (Array.isArray(reasoningOrEfforts)) {
    const levels = [...new Set(reasoningOrEfforts
      .map((level) => String(level ?? "").trim().toLowerCase())
      .filter((level) => ["low", "medium", "high", "max"].includes(level)))]
    if (levels.length) return Object.fromEntries(levels.map((level) => [level, {}]))
  }
  return reasoningOrEfforts ? { low: {}, high: {}, max: {} } : {}
}

// magpie 的倍率是独立字段 rate（数字），不要拼进 name：
// 拼进去会让筛选框把倍率当模型名匹配，胶囊样式也不对。
function rateOf(multiplier) {
  const text = String(multiplier ?? "").replace(/[~≈～〜∼]/g, "").replace(/\s+/g, "").toLowerCase()
  const match = /^x?([0-9]*\.?[0-9]+)x?$/.exec(text)
  const value = match ? Number(match[1]) : NaN
  return Number.isFinite(value) && value > 0 ? value : undefined
}

function configModels() {
  return Object.fromEntries(
    DEFAULT_MODELS.map((m) => [
      m.id,
      {
        name: m.name,
        ...(rateOf(m.multiplier) ? { rate: rateOf(m.multiplier) } : {}),
        limit: { context: m.context, output: m.max_new_tokens || 131072 },
        tool_call: true,
        ...(m.reasoning ? { reasoning: true, variants: variantsOf(m.reasoning_efforts) } : {}),
      },
    ])
  )
}

function modelOf(provider, m) {
  const isReasoning = !!(m.reasoning || (m.reasoning_efforts && m.reasoning_efforts.length > 0))
  const rate = rateOf(m.multiplier)
  return {
    id: m.id || m.key,
    providerID: provider.id,
    name: m.name,
    ...(rate ? { rate } : {}),
    api: { id: m.id || m.key, url: `${BASE}/api`, npm: NPM },
    status: "active",
    headers: {},
    options: {},
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: { context: realContextForModel(m, m.max_context_tokens || m.context), output: m.max_new_tokens || 131072 },
    capabilities: {
      temperature: true,
      reasoning: isReasoning,
      attachment: !!(m.support_multimodal ?? m.vision),
      toolcall: true,
      input: { text: true, image: !!(m.support_multimodal ?? m.vision), audio: false, video: false, pdf: false },
      output: { text: true, image: false, audio: false, video: false, pdf: false },
      interleaved: false,
    },
    release_date: "",
    variants: variantsOf(m.reasoning_efforts ?? isReasoning),
  }
}

// 上游时间是 "YYYY-MM-DD HH:mm:ss"（北京时区）；magpie 只认严格 ISO。
function toIso(value) {
  const text = String(value ?? "").trim()
  if (!text) return ""
  if (/^\d{4}-\d{2}-\d{2}T/.test(text)) return text
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)$/.exec(text)
  return m ? `${m[1]}T${m[2]}${m[2].length === 5 ? ":00" : ""}+08:00` : text
}

// 汇总「临时积分」：只算未过期、且在窗口内的赠送批次。
// 纯函数，便于对边界（正好 15 天、已过期、坏时间）做单测。
function summarizeExpiring(items, nowMs = Date.now(), windowMs = TEMP_CREDIT_WINDOW_MS) {
  const groups = new Map()
  for (const item of Array.isArray(items) ? items : []) {
    const expireMs = Date.parse(item?.expire_time ?? "")
    if (!Number.isFinite(expireMs) || expireMs <= nowMs) continue
    if (windowMs > 0 && expireMs - nowMs > windowMs) continue
    const balance = Number(item.balance ?? 0)
    const value = Number(item.value ?? 0)
    const consumed = Number(item.consumed ?? Math.max(0, value - balance))
    if (![balance, value, consumed].every(Number.isFinite) || balance <= 0 || value < 0 || consumed < 0) continue
    let group = groups.get(expireMs)
    if (!group) {
      group = { balance: 0, value: 0, consumed: 0, earliest: String(item.expire_time), expireMs }
      groups.set(expireMs, group)
    }
    group.balance += balance
    group.value += value
    group.consumed += consumed
  }
  const batches = [...groups.values()].sort((a, b) => a.expireMs - b.expireMs)
  const out = { balance: 0, value: 0, consumed: 0, earliest: batches[0]?.earliest || "", batches }
  for (const batch of batches) {
    out.balance += batch.balance
    out.value += batch.value
    out.consumed += batch.consumed
  }
  return out
}

// "2026-11-30T07:06:59+08:00" -> "11-30"
function creditDateLabel(value) {
  const text = String(value ?? "")
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(text)
  return match ? `${match[2]}-${match[3]}` : text
}

// 上游签到档位按北京时区发（check_in_days[].date）；用 UTC+8 计算，
// 避免本机时区不是 +08 时领错日期（v6）。
function getTodayString() {
  const d = new Date(Date.now() + 8 * 60 * 60 * 1000)
  const year = d.getUTCFullYear()
  const month = String(d.getUTCMonth() + 1).padStart(2, "0")
  const day = String(d.getUTCDate()).padStart(2, "0")
  return `${year}-${month}-${day}`
}

// 登录凭据解析：用户粘贴的可能是裸 wps_sid、`wps_sid=…`、整段
// `Cookie: wps_sid=…; uid=…`，或 DevTools 里复制的一整行。统一归一成
// `wps_sid=…; uid=…`，并按 uid（没有就按 sid 尾部）区分账号 —— 固定
// accountId 会让第二个账号覆盖第一个。
function parseCookieInput(raw) {
  let text = String(raw ?? "").trim()
  if (!text) return null
  text = text.replace(/^cookie:\s*/i, "").replace(/^["']|["']$/g, "").trim()

  const pairs = new Map()
  for (const part of text.split(";")) {
    const eq = part.indexOf("=")
    if (eq <= 0) continue
    const name = part.slice(0, eq).trim()
    const value = part.slice(eq + 1).trim()
    if (name) pairs.set(name, value)
  }

  let sid = pairs.get("wps_sid") || ""
  // 裸值（没有 `=`）就是 wps_sid 本身
  if (!sid && !text.includes("=")) sid = text
  if (!sid) return null

  const uid = pairs.get("uid") || ""
  // 灰度 region：客户端从 cookie copilot_server_branch 读，随请求发 X-Cc-Region。
  const region = pairs.get("copilot_server_branch") || ""
  const cookie = `wps_sid=${sid}${uid ? `; uid=${uid}` : ""}${region ? `; copilot_server_branch=${region}` : ""}`
  const accountId = uid ? `wps-${uid}` : `wps-${sid.slice(-8)}`
  return { sid, uid, region, cookie, accountId }
}


// 客户端两条平面都只认 `Cookie: wps_sid=…`；下面两个辅助从任意粘贴文本里
// 取出 wps_sid / uid，供 agent 平面和账号标识使用。
function extractSid(value) {
  const text = String(value ?? "").trim()
  if (!text) return ""
  if (text.includes("=") || text.includes(";")) {
    for (const part of text.split(";")) {
      const item = part.trim()
      if (!item.toLowerCase().startsWith("wps_sid=")) continue
      const sid = item.slice(8).trim().replace(/^"|"$/g, "")
      if (sid) return sid
    }
    return ""
  }
  // 裸值：长度像会话 Cookie 才收（太短的多半是误粘的别的令牌）
  return text.length >= 16 ? text : ""
}

function extractUid(value) {
  for (const part of String(value ?? "").split(";")) {
    const item = part.trim()
    if (item.startsWith("uid=")) return item.slice(4).trim().replace(/^"|"$/g, "")
  }
  return ""
}

// v28：本地风控/冷却必须跟随真实账号，而不是随 sid 轮换改变。
// 有 uid 时以 uid 派生稳定 identity；无 uid 才退回旧版「整段凭据 hash」。
// legacyIdentityOf 仅用于接管旧版浏览器 profile，避免升级后被迫重新登录。
function legacyIdentityOf(text) {
  return createHash("sha256").update(String(text)).digest("hex").slice(0, 16)
}
function identityOf(text) {
  const raw = String(text ?? "")
  const uid = extractUid(raw)
  return createHash("sha256").update(uid ? `wps-uid:${uid}` : raw).digest("hex").slice(0, 16)
}

const cookieTail = (sid) => String(sid).slice(-4)

// 账号的会话凭据统一从 parseCookieInput 归一：保留 wps_sid 与 uid（多账号靠 uid 区分），
// 其余键（kso_sid / rtk / lang…）不需要，也不该发给上游。
function resolveCookie(auth) {
  if (!auth) return ""
  const cred = parseCookieInput(
    auth.metadata?.cookie || auth.cookie || auth.key || auth.access || auth.metadata?.sid || ""
  )
  return cred ? cred.cookie : ""
}

function normalizeCredential(raw) {
  const cred = parseCookieInput(raw)
  if (!cred) return { error: "没有在输入里找到 wps_sid（可粘贴整段 Cookie 或 wps_sid 的值）" }
  if (cred.sid.length < 16) return { error: "wps_sid 太短，像是不完整的粘贴" }
  return {
    sid: cred.sid,
    uid: cred.uid,
    region: cred.region || "",
    identity: identityOf(cred.cookie),
    cookie: cred.cookie,
    accountId: cred.accountId,
    tail: cookieTail(cred.sid),
  }
}

// ── 上游信封与请求头 ──────────────────────────────────────────────────

function textOfPayload(payload) {
  const value = payload?.hint ?? payload?.msg ?? payload?.message ?? payload?.error?.message ?? payload?.error
  return typeof value === "string" ? value.trim() : ""
}

function envelopeError(payload) {
  if (!payload || typeof payload !== "object") return ""
  if (typeof payload.result === "string" && payload.result.toLowerCase() !== "ok") {
    return textOfPayload(payload) || `result=${payload.result}`
  }
  if (typeof payload.code === "string" && payload.code.toLowerCase() !== "success") {
    return textOfPayload(payload) || `code=${payload.code}`
  }
  return ""
}

// local patch: lingxi full closure & anti-link pack v5 — per-account proxy binding & network isolation
const accountProxyFile = () => join(STATE_DIR, "lingxi-proxies.json")
let __accProxyCache = { at: 0, data: null }
function proxyForAccount(cookie) {
  try {
    if (process.env.MAGPIE_LINGXI_PROXY === "direct") return ""
    const forced = String(process.env.MAGPIE_LINGXI_PROXY || "").trim()
    if (forced && forced !== "auto" && forced !== "env") return forced
    const now = Date.now()
    if (!__accProxyCache.data || now - __accProxyCache.at > 30000) {
      let data = {}
      try { data = JSON.parse(readFileSync(accountProxyFile(), "utf8")) || {} } catch {}
      __accProxyCache = { at: now, data }
    }
    const d = __accProxyCache.data || {}
    const id = identityOf(cookie || "")
    if (typeof d[id] === "string" && d[id].trim()) return d[id].trim()
    if (d.assigned && typeof d.assigned === "object" && typeof d.assigned[id] === "string") return d.assigned[id].trim()
  } catch {}
  return ""
}
async function lxAccountFetch(cookie, url, init = {}) {
  const useProxy = proxyForAccount(cookie)
  const prevNP = process.env.NO_PROXY
  try {
    process.env.NO_PROXY = useProxy ? "" : "*"
    return await fetch(url, { ...init, proxy: useProxy || "" })
  } finally {
    if (prevNP === undefined) delete process.env.NO_PROXY
    else process.env.NO_PROXY = prevNP
  }
}

function uaForAccount(cookie) {
  const seed = createHash("sha256").update("ua-persona:" + identityOf(cookie || "")).digest()
  const chromeMajor = 130 + (seed[0] % 8)
  const build = 6000 + (seed.readUInt16BE(1) % 3000)
  const patch = seed[3] % 250
  const brands = [
    `Chrome/${chromeMajor}.0.${build}.${patch} Safari/537.36`,
    `Chrome/${chromeMajor}.0.${build}.${patch} Safari/537.36 Edg/${chromeMajor}.0.${build}.${patch}`,
  ]
  const tail = brands[seed[4] % brands.length]
  return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ${tail}`
}
function basicHeaders(cookie, base = BASE) {
  return { Cookie: cookie, "User-Agent": uaForAccount(cookie), Referer: `${base}/`, Accept: "application/json" }
}

function resolveBase(auth) {
  const host = typeof auth?.metadata?.host === "string" ? auth.metadata.host.trim().replace(/\/+$/, "") : ""
  // v31：只向本插件探测过的两个官方域发送凭据；被污染的 host 一律回落 BASE。
  if (!host || host === BASE || host === KDOCS_BASE) return host || BASE
  console.warn(`[magpie-wps-lingxi] 忽略非官方灵犀 host：${host.slice(0, 200)}`)
  return BASE
}

// 手填 Cookie 登录的校验：profile 接口能读出账号信息才算这把 Cookie 真的可用。
// 只认 200 + 不是 UserUnauthorized；两个域名并发试（同一把 Cookie 在两套站上都可能有效），
// 都认才取 wps.cn。并发的好处：总耗时不超过 timeoutMs，也不会因为一个域名挂住
// 就把另一个域名上的有效 Cookie 判死。
async function verifyHost(cookie, base, timeoutMs = 20000) {
  try {
    const response = await fetch(`${base}/api/public/v1/account/profile`, {
      headers: basicHeaders(cookie, base),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok) return { base, ok: false, note: `HTTP ${response.status}` }
    const json = await response.json().catch(() => ({}))
    // v27：HTTP 200 不等于登录有效。上游会用 200 包裹 UserUnauthorized / PermissionDenied /
    // result!=ok 等业务拒绝；旧版只判 response.ok + UserUnauthorized，会把被风控的号当「校验通过」。
    const bizCode = String(json?.code ?? json?.result ?? "")
    if (/^(UserUnauthorized|Unauthorized|PermissionDenied)$/i.test(bizCode) || envelopeError(json)) {
      return { base, ok: false, note: `HTTP 200 ${bizCode || envelopeError(json)}` }
    }
    const profileId = String(json?.data?.id ?? "").trim()
    const expectedUid = extractUid(cookie)
    if (profileId && expectedUid && profileId !== expectedUid) {
      return { base, ok: false, note: `UID_MISMATCH:${expectedUid}!=${profileId}` }
    }
    return { base, ok: true, note: `HTTP ${response.status}`, name: String(json?.data?.name ?? "").trim() }
  } catch (error) {
    return { base, ok: false, note: String(error?.message || error).slice(0, 60) }
  }
}

async function verifyCookie(cookie, { timeoutMs = 20000 } = {}) {
  const results = await Promise.all([BASE, KDOCS_BASE].map((base) => verifyHost(cookie, base, timeoutMs)))
  const winner = results.find((item) => item.ok)
  if (winner) return { ok: true, host: winner.base, name: winner.name }
  return { ok: false, tried: results.map((item) => `${item.base} → ${item.note}`) }
}

// 登录后探测哪个域名接受这把 Cookie —— 就是 verifyCookie 的 host 部分，
// 别为同一件事留第二套判据（旧版只认 response.ok，会把 200+UserUnauthorized 当成功）。
async function probeBase(cookie) {
  const result = await verifyCookie(cookie)
  return result.host || BASE
}

// ── 浏览器自动登录（Chrome/Edge CDP 抓 wps_sid）────────────────────────
// 打开一个独立的浏览器配置目录，让用户在正常网页里登录，登录后从
// DevTools 协议读 Cookie —— 不需要手动复制；找不到浏览器时回落到粘贴。

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function which(name) {
  for (const dir of String(process.env.PATH || "").split(process.platform === "win32" ? ";" : ":")) { // v31：Windows PATH 分号
    if (!dir) continue
    const file = join(dir, name)
    if (existsSync(file)) return file
  }
  return ""
}

// 任意 Chromium 内核浏览器都能用（CDP 读 Cookie），不止 Chrome/Edge。
// 国内常见的 360/QQ/搜狗 也走这条路；360 安全浏览器可能吞掉调试参数，失败时给明确提示。
// Windows 的浏览器候选顺序照搬 magicrew 插件的实测结论：
// Chrome / Chromium 优先 → 国产 Chromium 系 → Edge 最后（策略最多、最容易被拦）。
// ⚠ 两个真实文件名很容易写错：
//   · 360 安全浏览器是 360se.exe（不是 360se6.exe）；
//   · 360 极速浏览器 X 是 360ChromeX.exe（不在 360Chrome 目录下）。
const WIN_REGISTRY_BROWSERS = [
  "chrome.exe",
  "360ChromeX.exe",
  "360chrome.exe",
  "360se.exe",
  "QQBrowser.exe",
  "brave.exe",
  "vivaldi.exe",
  "opera.exe",
  "SogouExplorer.exe",
  "2345Explorer.exe",
  "liebao.exe",
  "Maxthon.exe",
  "UCBrowser.exe",
  "Quark.exe",
  "msedge.exe",
]

function winBrowserPaths(env) {
  const local = env.LOCALAPPDATA || ""
  const roaming = env.APPDATA || ""
  const home = env.USERPROFILE || env.HOME || ""
  const pf = env.PROGRAMFILES || "C:" + String.fromCharCode(92) + "Program Files"
  const pf86 = env["PROGRAMFILES(X86)"] || env["ProgramFiles(x86)"] || "C:" + String.fromCharCode(92) + "Program Files (x86)"
  const under = (root, parts) => (root ? join(root, ...parts) : "")
  return [
    under(pf, ["Google", "Chrome", "Application", "chrome.exe"]),
    under(pf86, ["Google", "Chrome", "Application", "chrome.exe"]),
    under(local, ["Google", "Chrome", "Application", "chrome.exe"]),
    under(home, ["scoop", "apps", "chromium", "current", "chrome.exe"]),
    under(local, ["Chromium", "Application", "chrome.exe"]),
    under(pf, ["Chromium", "Application", "chrome.exe"]),
    under(pf86, ["Chromium", "Application", "chrome.exe"]),
    under(home, ["Chromium", "chrome.exe"]),
    under(pf, ["BraveSoftware", "Brave-Browser", "Application", "brave.exe"]),
    under(pf86, ["BraveSoftware", "Brave-Browser", "Application", "brave.exe"]),
    under(local, ["BraveSoftware", "Brave-Browser", "Application", "brave.exe"]),
    under(local, ["Vivaldi", "Application", "vivaldi.exe"]),
    under(pf, ["Vivaldi", "Application", "vivaldi.exe"]),
    under(local, ["Programs", "Opera", "opera.exe"]),
    under(roaming, ["Opera Software", "Opera Stable", "opera.exe"]),
    under(local, ["360ChromeX", "Chrome", "Application", "360ChromeX.exe"]),
    under(local, ["360Chrome", "Chrome", "Application", "360chrome.exe"]),
    under(local, ["360Chrome", "Chrome", "Application", "360Chrome.exe"]),
    under(pf, ["360Chrome", "Chrome", "Application", "360chrome.exe"]),
    under(pf86, ["360Chrome", "Chrome", "Application", "360chrome.exe"]),
    under(roaming, ["secoresdk", "360se6", "Application", "360se.exe"]),
    under(local, ["360se", "Application", "360se.exe"]),
    under(local, ["Tencent", "QQBrowser", "Application", "QQBrowser.exe"]),
    under(pf, ["Tencent", "QQBrowser", "QQBrowser.exe"]),
    under(local, ["SogouExplorer", "SogouExplorer.exe"]),
    under(pf, ["SogouExplorer", "SogouExplorer.exe"]),
    under(local, ["2345Explorer", "2345Explorer.exe"]),
    under(local, ["liebao", "liebao.exe"]),
    under(roaming, ["Maxthon3", "Bin", "Maxthon.exe"]),
    under(local, ["UCBrowser", "Application", "UCBrowser.exe"]),
    under(local, ["Quark", "Quark.exe"]),
    under(pf86, ["Microsoft", "Edge", "Application", "Microsoft Edge.exe"]),
    under(pf, ["Microsoft", "Edge", "Application", "Microsoft Edge.exe"]),
    under(pf86, ["Microsoft", "Edge", "Application", "msedge.exe"]),
    under(pf, ["Microsoft", "Edge", "Application", "msedge.exe"]),
  ].filter(Boolean)
}

function registryAppPath(exe) {
  const roots = ["HKCU", "HKLM"]
  const tails = [
    `SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\${exe}`,
    `SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\App Paths\${exe}`,
  ]
  for (const root of roots) {
    for (const tail of tails) {
      try {
        const out = execFileSync("reg", ["query", root + "\\" + tail, "/ve"], {
          encoding: "utf8",
          timeout: 3000,
          windowsHide: true,
          stdio: ["ignore", "pipe", "ignore"],
        })
        const match = /REG_SZ\s+(.+?)\s*$/m.exec(out)
        const file = match?.[1]?.trim().replace(/^"|"$/g, "")
        if (file && existsSync(file)) return file
      } catch {}
    }
  }
  return ""
}

// 纯函数方便单测：环境变量优先，其次注册表，最后常见安装目录。
function browserCandidates(platform = process.platform, env = process.env, lookup = registryAppPath) {
  const candidates = []
  const override = String(env.MAGPIE_LINGXI_BROWSER || "").trim()
  if (override) candidates.push(override)

  if (platform === "darwin") {
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
      "/Applications/Vivaldi.app/Contents/MacOS/Vivaldi",
      "/Applications/QQ浏览器.app/Contents/MacOS/QQBrowser",
    )
  } else if (platform === "win32") {
    candidates.push(...winBrowserPaths(env))
    for (const exe of WIN_REGISTRY_BROWSERS) {
      const found = lookup(exe)
      if (found) candidates.push(found)
    }
  } else {
    for (const name of ["google-chrome", "chromium", "chromium-browser", "microsoft-edge", "brave-browser", "vivaldi"]) {
      const found = which(name)
      if (found) candidates.push(found)
    }
  }
  return [...new Set(candidates)]
}

function findBrowser() {
  // 常见安装路径先查（快）；一个都没有才去翻注册表（最多 60 次 reg，慢）。
  const plain = browserCandidates(process.platform, process.env, () => "")
  const hit = plain.find((file) => existsSync(file))
  if (hit) return hit
  if (process.platform === "win32") {
    for (const exe of WIN_REGISTRY_BROWSERS) {
      const found = registryAppPath(exe)
      if (found) return found
    }
  }
  return ""
}

async function waitForFile(file, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(file)) return true
    await sleep(200)
  }
  return false
}

function cdpConnect(url, { requestTimeoutMs = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    if (typeof WebSocket !== "function") {
      reject(new Error("当前运行时不支持浏览器自动登录"))
      return
    }
    const socket = new WebSocket(url)
    const pending = new Map()
    let next = 1
    let opened = false
    let settled = false
    const handshakeTimer = setTimeout(() => {
      try { socket.close() } catch {}
      fail("CDP 建连超时")
    }, requestTimeoutMs)
    handshakeTimer.unref?.()
    const failPending = (message) => {
      for (const waiter of pending.values()) waiter.rej(new Error(message))
      pending.clear()
    }
    const fail = (message) => {
      clearTimeout(handshakeTimer)
      failPending(message)
      if (!settled) { settled = true; reject(new Error(message)) }
    }
    socket.onopen = () => { opened = true; settled = true; clearTimeout(handshakeTimer); resolve({
      send(method, params) {
        return new Promise((res, rej) => {
          if (!opened) { rej(new Error("CDP 连接未就绪")); return }
          const id = next++
          let settledReq = false
          const settle = (ok, value) => {
            if (settledReq) return
            settledReq = true
            clearTimeout(timer)
            pending.delete(id)
            ok ? res(value) : rej(value)
          }
          // v27.1.3：单条 CDP 请求也必须有超时；此前导航/enable/setCookie 任一不回包都可能无限挂起。
          const timer = setTimeout(() => settle(false, new Error(`CDP ${method} 超时`)), requestTimeoutMs)
          pending.set(id, { res: (v) => settle(true, v), rej: (e) => settle(false, e) })
          try { socket.send(JSON.stringify({ id, method, params: params ?? {} })) }
          catch (error) { settle(false, error) }
        })
      },
      close() { try { socket.close() } catch {} },
    }) }
    socket.onmessage = (event) => {
      let message
      try { message = JSON.parse(typeof event.data === "string" ? event.data : String(event.data)) } catch { return }
      const waiter = message?.id ? pending.get(message.id) : null
      if (!waiter) return
      pending.delete(message.id)
      if (message.error) waiter.rej(new Error(message.error.message || "CDP 错误"))
      else waiter.res(message.result)
    }
    socket.onclose = () => fail("浏览器调试连接已关闭")
    socket.onerror = () => fail("连不上浏览器的调试端口")
  })
}

async function cookiesOf(port) {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(10000) })
  if (!response.ok) return []
  const targets = await response.json()
  const page = Array.isArray(targets) ? targets.find((target) => target.type === "page") : null
  if (!page?.webSocketDebuggerUrl) return []
  const client = await cdpConnect(page.webSocketDebuggerUrl)
  try {
    await client.send("Network.enable")
    const result = await client.send("Network.getAllCookies")
    return Array.isArray(result?.cookies) ? result.cookies : []
  } finally {
    client.close()
  }
}

async function chromiumLogin({ browser, url, timeoutMs = 5 * 60 * 1000, signal }) {
  let __archiveAfterClose = null
  try { mkdirSync(join(STATE_DIR, "login-tmp"), { recursive: true }) } catch {}
  const profile = mkdtempSync(join(STATE_DIR, "login-tmp", "magpie-lingxi-"))
  const child = spawn(browser, [
    `--user-data-dir=${profile}`,
    "--remote-debugging-port=0",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-features=Translate",
    url,
  ], { stdio: "ignore" })
  try {
    const portFile = join(profile, "DevToolsActivePort")
    if (!(await waitForFile(portFile, 15000))) throw new Error("浏览器没有打开调试端口")
    const port = Number(readFileSync(portFile, "utf8").split(/\r?\n/)[0])
    if (!Number.isFinite(port) || port <= 0) throw new Error("浏览器调试端口无效")
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      signal?.throwIfAborted()
      let cookies = []
      try { cookies = await cookiesOf(port) } catch {}
      const sid = cookies.find((cookie) => cookie?.name === "wps_sid" && String(cookie.value || "").trim())
      if (sid) {
        const uid = cookies.find((cookie) => cookie?.name === "uid")?.value || ""
        const sidV = String(sid.value).trim(), uidV = String(uid || "").trim()
        // v27：登录用的浏览器配置按账号身份归档保留，之后「立即签到」开页复用同一配置，
        // 保证打开的就是刚登录的号；不再 rmSync 留下带 Cookie 明文的孤儿临时目录。
        const id = identityOf(`wps_sid=${sidV}${uidV ? `; uid=${uidV}` : ""}`)
        __archiveAfterClose = { profile, id, exe: browser }
        return { sid: sidV, uid: uidV, profile: { dir: profile, exe: browser } }
      }
      await sleep(1500)
    }
    throw new Error("等待登录超时")
  } finally {
    try { child.kill("SIGTERM") } catch {}
    // Windows 上 SIGTERM 杀不掉 Chromium；用 taskkill 连子进程一起收，避免孤儿浏览器。
    if (process.platform === "win32" && child.pid) {
      try { execFileSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" }) } catch {}
    }
    // local patch: lingxi full closure & anti-link pack v5 — archive profile only AFTER Chrome process tree exited
    if (__archiveAfterClose && existsSync(__archiveAfterClose.profile)) {
      try {
        mkdirSync(BROWSER_DIR, { recursive: true })
        const target = join(BROWSER_DIR, __archiveAfterClose.id)
        await new Promise((r) => setTimeout(r, 800))
        if (existsSync(target)) rmSync(target, { recursive: true, force: true })
        renameSync(__archiveAfterClose.profile, target)
        saveBrowserProfile(__archiveAfterClose.id, { dir: target, exe: __archiveAfterClose.exe })
      } catch (e) { console.warn("[magpie-wps-lingxi] 归档登录浏览器 profile 失败（保留原目录可用）:", e?.message || e) }
    }
  }
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.on("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port
      server.close(() => resolve(port))
    })
  })
}

// 读当前会话所有窗口的 Cookie（登录可能开弹窗/换 tab，只看当前窗口会漏）。
async function sessionCookies(base, id) {
  const seen = new Map()
  const handlesResponse = await fetch(`${base}/session/${id}/window/handles`).catch(() => null)
  const handlesPayload = handlesResponse ? await handlesResponse.json().catch(() => ({})) : {}
  const handles = Array.isArray(handlesPayload?.value) ? handlesPayload.value : []
  const currentResponse = await fetch(`${base}/session/${id}/window`).catch(() => null)
  const current = currentResponse ? (await currentResponse.json().catch(() => ({})))?.value : undefined
  const read = async () => {
    const response = await fetch(`${base}/session/${id}/cookie`).catch(() => null)
    const payload = response ? await response.json().catch(() => ({})) : {}
    for (const cookie of Array.isArray(payload?.value) ? payload.value : []) {
      seen.set(`${cookie.name}|${cookie.domain}`, cookie)
    }
  }
  if (handles.length === 0) {
    await read()
    return [...seen.values()]
  }
  for (const handle of handles) {
    if (handle !== current) {
      await fetch(`${base}/session/${id}/window`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ handle }),
      }).catch(() => {})
    }
    await read()
  }
  if (current) {
    await fetch(`${base}/session/${id}/window`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ handle: current }),
    }).catch(() => {})
  }
  return [...seen.values()]
}

// Safari 没有 CDP；用系统自带的 safaridriver（W3C WebDriver）读 Cookie。
// 需要一次性开启：Safari 设置 → 高级 → 显示网页开发者功能，然后
// 开发 → 允许远程自动化（或 sudo safaridriver --enable）。
async function safariLogin({ url, timeoutMs = 5 * 60 * 1000, signal }) {
  const driver = "/usr/bin/safaridriver"
  if (!existsSync(driver)) throw new Error("没有找到 safaridriver")
  const port = await freePort()
  const child = spawn(driver, ["-p", String(port)], { stdio: "ignore" })
  const base = `http://127.0.0.1:${port}`
  let sessionId = ""
  try {
    const deadline = Date.now() + 20000
    let ready = false
    while (Date.now() < deadline) {
      try {
        const response = await fetch(`${base}/status`)
        if (response.ok) { ready = true; break }
      } catch {}
      await sleep(300)
    }
    if (!ready) throw new Error("safaridriver 没有启动")

    const created = await fetch(`${base}/session`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ capabilities: { alwaysMatch: { browserName: "safari" } } }),
    })
    const createdBody = await created.json().catch(() => ({}))
    if (!created.ok) {
      const message = createdBody?.value?.message || `HTTP ${created.status}`
      throw new Error(`Safari 自动化未开启：${message}（Safari 设置 → 高级 → 显示网页开发者功能，然后 开发 → 允许远程自动化；或 sudo safaridriver --enable）`)
    }
    sessionId = createdBody?.value?.sessionId || createdBody?.sessionId || ""
    if (!sessionId) throw new Error("Safari 没有返回 sessionId")

    await fetch(`${base}/session/${sessionId}/url`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url }),
    })

    const end = Date.now() + timeoutMs
    while (Date.now() < end) {
      signal?.throwIfAborted()
      const cookies = await sessionCookies(base, sessionId).catch(() => [])
      const sid = cookies.find((cookie) => cookie?.name === "wps_sid" && String(cookie.value || "").trim())
      if (sid) {
        const uid = cookies.find((cookie) => cookie?.name === "uid")?.value || ""
        return { sid: String(sid.value).trim(), uid: String(uid || "").trim() }
      }
      await sleep(1500)
    }
    throw new Error("等待登录超时")
  } finally {
    if (sessionId) {
      try { await fetch(`${base}/session/${sessionId}`, { method: "DELETE" }) } catch {}
    }
    try { child.kill("SIGTERM") } catch {}
  }
}

async function browserLogin({ url, timeoutMs = 5 * 60 * 1000, signal }) {
  const chromium = findBrowser()
  if (chromium) return chromiumLogin({ browser: chromium, url, timeoutMs, signal })
  // Safari 的 WebDriver 窗口在自动化期间会锁住键盘，用户没法手动输入；
  // 而且它用的是临时配置，读不到现有登录态 —— 自动登录这条路对 Safari 不成立。
  // 需要自动登录请装 Chrome / Edge；否则用页面的手动粘贴。
  throw new Error(
    "没有找到 Chromium 内核浏览器（Chrome / Edge / 360极速 / QQ / Brave 等）。" +
    "任一都可：装一个，或用 MAGPIE_LINGXI_BROWSER 指向它的 exe；也可以直接在下方粘贴 Cookie。" +
    "360 安全浏览器可能不支持调试端口，建议 360极速或 Chrome/Edge"
  )
}

// 与客户端 app-server 发出的请求头一致（安装包 1.3.31 取证）：
// X-Client-Type / X-Client-Lang / X-Cc-Agent-Type + 每个 run 的 X-Cc-Session-ID / X-Cc-Run-ID。
// X-Cc-Region 只在账号登录时从 Cookie 里带了 copilot_server_branch 才加。
function requestId() {
  try {
    return globalThis.crypto.randomUUID()
  } catch {
    return `${Date.now()}-${Math.random().toString(16).slice(2, 10)}`
  }
}

function agentHeaders(cookie, base, extra = {}) {
  const region = cookieRegion(cookie)
  return {
    Cookie: clientCookie(cookie),
    "Content-Type": "application/json",
    "X-Client-Type": CLIENT_TYPE,
    "X-Client-Lang": CLIENT_LANG,
    "X-Cc-Agent-Type": CLIENT_TYPE,
    "X-Request-Id": requestId(),
    ...(region ? { "X-Cc-Region": region } : {}),
    Referer: `${base}/`,
    "User-Agent": UA,
    ...extra,
  }
}

// 灰度区域：客户端从 cookie `copilot_server_branch` 读取，跟着 query/头一起发。
function cookieRegion(cookie) {
  for (const part of String(cookie ?? "").split(";")) {
    const item = part.trim()
    if (item.startsWith("copilot_server_branch=")) return item.slice("copilot_server_branch=".length)
  }
  return ""
}

function wireModel(value) {
  let model = String(value ?? "").trim()
  model = model.replace(/^wps-lingxi\//, "").replace(/^lingxi[/-]/, "")
  return !model || model === "default" ? "deepseek-v4.1-flash" : model
}

// 上游的 schema 转换器只认最朴素的 JSON Schema（实测逐条验证）：
// anyOf / oneOf / allOf / not / const / $ref 会让 chat 直接回 AIError（AI服务异常），
// type 用数组则回 400 InvalidArgument —— ZCode 的 MCP 工具（documents/pdf 的 report_view）就带 anyOf，
// 整条请求因此必挂。这里把这些压平成上游认的形状：宁可参数变宽，也别让对话失败。

function resolveSchemaRef(ref, root, seen) {
  const pointer = String(ref ?? "")
  if (!pointer.startsWith("#/") || seen.has(pointer)) return {}
  const target = pointer.slice(2).split("/").reduce(
    (node, key) => node?.[key.replace(/~1/g, "/").replace(/~0/g, "~")],
    root,
  )
  if (!target || typeof target !== "object") return {}
  seen.add(pointer)
  const resolved = sanitizeSchema(target, root, seen)
  seen.delete(pointer)
  return resolved
}

function sanitizeSchema(node, root = node, seen = new Set()) {
  if (Array.isArray(node)) return node.map((item) => sanitizeSchema(item, root, seen))
  if (!node || typeof node !== "object") return node

  const out = {}
  const anyOf = []
  const allOf = []
  for (const [key, value] of Object.entries(node)) {
    if (key === "anyOf" || key === "oneOf") {
      if (Array.isArray(value)) anyOf.push(...value)
      continue
    }
    if (key === "allOf") {
      if (Array.isArray(value)) allOf.push(...value)
      continue
    }
    if (key === "not" || key === "$defs" || key === "definitions") continue
    if (key === "const") { out.enum = [value]; continue }
    if (key === "$ref") { Object.assign(out, resolveSchemaRef(value, root, seen)); continue }
    // properties/patternProperties 是「名字到 schema」的表，本身不是 schema，别给它补 type。
    if ((key === "properties" || key === "patternProperties") && value && typeof value === "object") {
      out[key] = Object.fromEntries(
        Object.entries(value).map(([name, schema]) => [name, sanitizeSchema(schema, root, seen)]),
      )
      continue
    }
    out[key] = sanitizeSchema(value, root, seen)
  }

  // allOf 全都要满足，合并；anyOf/oneOf 只能留一支，取信息量最大的，节点自身的键最优先。
  const both = {}
  for (const branch of allOf) {
    const value = sanitizeSchema(branch, root, seen)
    if (!value || typeof value !== "object") continue
    for (const [key, item] of Object.entries(value)) {
      if ((key === "properties" || key === "patternProperties") && item && typeof item === "object") {
        both[key] = { ...(both[key] || {}), ...item }
      } else if (key === "required" && Array.isArray(item)) {
        both.required = [...new Set([...(both.required || []), ...item])]
      } else {
        both[key] = item
      }
    }
  }
  const picked = anyOf
    .map((branch) => sanitizeSchema(branch, root, seen))
    .filter((branch) => branch && branch.type !== "null")
    .reduce((best, branch) => (!best || schemaRank(branch) > schemaRank(best) ? branch : best), null)
  const merged = { ...both, ...picked, ...out }

  if (Array.isArray(merged.type)) {
    const type = merged.type.find((item) => item !== "null")
    if (type) merged.type = type
    else delete merged.type
  }
  if (merged.type === "null") delete merged.type
  // 上游要求每个 schema 都带 type：空的、只有 description 的、只有 enum 的都会回 AIError。
  if (!merged.type) merged.type = inferSchemaType(merged)
  return merged
}

// anyOf/oneOf 里可能有两个都非 null 的分支（如 string | object）。上游只认单一 type，
// 只能留一支：选信息量最大的那个——对象分支通常带 properties，丢了模型就不知道字段名，
// 比退化成字符串更难用。
function schemaRank(node) {
  if (node.type === "object" || node.properties) return 3
  if (node.type === "array" || node.items) return 2
  return 1
}

function inferSchemaType(node) {
  if (node.properties || node.required || node.additionalProperties) return "object"
  if (node.items) return "array"
  const sample = Array.isArray(node.enum) ? node.enum[0] : undefined
  if (typeof sample === "number") return "number"
  if (typeof sample === "boolean") return "boolean"
  return "string"
}

function filterTools(value) {
  const items = Array.isArray(value) ? value : []
  const kept = []
  let dropped = 0
  for (const item of items) {
    const name = item?.function?.name
    if (item?.type !== "function" || typeof name !== "string" || !name.trim()) { dropped += 1; continue }
    const parameters = item.function.parameters
    kept.push(parameters && typeof parameters === "object"
      ? { ...item, function: { ...item.function, parameters: sanitizeSchema(parameters) } }
      : item)
  }
  return { tools: kept, dropped }
}

function lastUserText(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : []
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]
    if (message?.role !== "user") continue
    const content = message.content
    const text = typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content.map((part) => (typeof part?.text === "string" ? part.text : "")).join(" ")
        : ""
    const trimmed = text.trim()
    if (trimmed) return trimmed.slice(0, 60)
  }
  return "灵犀会话"
}

function invalidChatRequest(message) {
  const error = new Error(message)
  error.status = 400
  error.code = "invalid_request"
  return error
}

function responsesContentPart(part) {
  const type = String(part?.type || "")
  if (["input_text", "output_text", "text", "refusal"].includes(type)) {
    if (typeof part.text !== "string") throw invalidChatRequest(`Responses API ${type} 内容缺少 text`)
    return { type: "text", text: part.text }
  }
  if (type === "input_image") {
    const image = part.image_url
    const url = typeof image === "string" ? image : image?.url
    if (typeof url !== "string" || !url) throw invalidChatRequest("Responses API input_image 缺少 image_url")
    const detail = part.detail ?? (typeof image === "object" ? image.detail : undefined)
    return { type: "image_url", image_url: { url, ...(detail ? { detail } : {}) } }
  }
  throw invalidChatRequest(`不支持 Responses API 内容类型：${type || "(missing type)"}`)
}

function responsesMessage(item) {
  const role = String(item?.role || "")
  if (!["system", "developer", "user", "assistant"].includes(role)) {
    throw invalidChatRequest(`不支持 Responses API 消息角色：${role || "(missing role)"}`)
  }
  const content = typeof item.content === "string"
    ? item.content
    : Array.isArray(item.content)
      ? item.content.map(responsesContentPart)
      : item.content == null && role === "assistant"
        ? null
        : (() => { throw invalidChatRequest("Responses API message.content 必须是字符串或数组") })()
  return { role, content }
}

function responsesInputToMessages(input) {
  if (typeof input === "string") return [{ role: "user", content: input }]
  if (!Array.isArray(input)) throw invalidChatRequest("Responses API input 必须是字符串或数组")
  const messages = []
  let pendingCalls = []
  const flushCalls = () => {
    if (!pendingCalls.length) return
    messages.push({ role: "assistant", content: null, tool_calls: pendingCalls })
    pendingCalls = []
  }
  for (const item of input) {
    if (item?.type === "function_call") {
      const id = String(item.call_id || item.id || "").trim()
      const name = String(item.name || "").trim()
      if (!id || !name) throw invalidChatRequest("Responses API function_call 缺少 call_id 或 name")
      const args = item.arguments ?? "{}"
      pendingCalls.push({
        id,
        type: "function",
        function: { name, arguments: typeof args === "string" ? args : JSON.stringify(args) },
      })
      continue
    }
    flushCalls()
    if (item?.type === "function_call_output") {
      const callId = String(item.call_id || "").trim()
      if (!callId) throw invalidChatRequest("Responses API function_call_output 缺少 call_id")
      const output = item.output
      messages.push({ role: "tool", tool_call_id: callId, content: typeof output === "string" ? output : JSON.stringify(output ?? "") })
      continue
    }
    if (item?.type === "reasoning") continue
    if (item?.type === "message" || (item && typeof item.role === "string" && item.content !== undefined)) {
      messages.push(responsesMessage(item))
      continue
    }
    throw invalidChatRequest(`不支持 Responses API input 项：${String(item?.type || "(missing type)")}`)
  }
  flushCalls()
  return messages
}

function normalizeResponsesTools(tools) {
  if (!Array.isArray(tools)) return tools
  return tools.map((tool) => {
    if (tool?.type !== "function" || typeof tool.name !== "string") return tool
    const fn = {
      name: tool.name,
      ...(tool.description ? { description: tool.description } : {}),
      ...(tool.parameters ? { parameters: tool.parameters } : {}),
      ...(typeof tool.strict === "boolean" ? { strict: tool.strict } : {}),
    }
    return { type: "function", function: fn }
  })
}

function normalizeResponsesRequest(body) {
  if (Array.isArray(body?.messages) && (body.messages.length || !Object.prototype.hasOwnProperty.call(body || {}, "input"))) return body
  if (!Object.prototype.hasOwnProperty.call(body || {}, "input")) return body
  const messages = responsesInputToMessages(body.input)
  if (typeof body.instructions === "string" && body.instructions.trim()) {
    messages.unshift({ role: "system", content: body.instructions })
  }
  const out = { ...body, messages, tools: normalizeResponsesTools(body.tools) }
  if (body.tool_choice && typeof body.tool_choice === "object" && body.tool_choice.type === "function" && !body.tool_choice.function) {
    out.tool_choice = { type: "function", function: { name: body.tool_choice.name } }
  }
  const effort = body.reasoning?.effort
  if (typeof out.reasoning_effort !== "string" && typeof effort === "string") out.reasoning_effort = effort
  if (!(Number.isInteger(out.max_tokens) && out.max_tokens > 0) && Number.isInteger(body.max_output_tokens) && body.max_output_tokens > 0) {
    out.max_tokens = body.max_output_tokens
  }
  return out
}

function conversationThreadId(body) {
  const values = [
    body?.client_metadata?.thread_id,
    body?.metadata?.thread_id,
    body?.thread_id,
    body?.conversation_id,
  ]
  const value = values.find((item) => typeof item === "string" && item.trim() && item.length <= 512)
  return value ? value.trim() : ""
}

let uncachedRunSequence = 0

// v5：宿主没给稳定会话 ID 时，旧代码每轮请求都新建 session+run，而上游按 run 计费
//（实测一次对话 1499 → 1498 智点），账号因此很快被烧空。
// 实测结论：**同一个 run 不能复用**——第二次请求会被上游 409 ResourceConflict 拒绝，
// 而新建 run 仍按 1 智点/次计费，所以「复用 run 省智点」在上游走不通，默认关闭。
// 保留派生会话键作为实验开关：MAGPIE_LINGXI_RUN_REUSE=1（system+首条 user）或 =2
//（再加第二条 user）；命中 409 时 agentChat 会自动丢弃缓存 run 重建，不会报错。
function messageText(message) {
  const content = message?.content
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content.map((part) => (typeof part?.text === "string" ? part.text : "")).join("\n")
  }
  return ""
}

function derivedThreadId(body) {
  const mode = process.env.MAGPIE_LINGXI_RUN_REUSE ?? "0"
  if (mode === "0") return ""
  const messages = Array.isArray(body?.messages) ? body.messages : []
  if (!messages.length) return ""
  const system = messages.filter((m) => m?.role === "system").map(messageText).join("\n")
  const users = messages.filter((m) => m?.role === "user").map(messageText)
  if (!users[0]) return ""
  // 实验开关：=1 只用「system + 首条 user」派生键；=2 再加第二条 user。
  // 上游不支持同 run 追问（409），所以默认 =0 逐请求新建 run。
  const seed = mode === "2"
    ? `${system}\u0000${users[0]}\u0000${users[1] ?? ""}`
    : `${system}\u0000${users[0]}`
  return `derived:${createHash("sha256").update(seed).digest("hex").slice(0, 16)}`
}

function chatRunKey(cookie, model, clientType, sessionMode, body) {
  const base = `${identityOf(cookie)}|${model}|${clientType || ""}|${sessionMode || ""}`
  const threadId = conversationThreadId(body) || derivedThreadId(body)
  return threadId
    ? { key: `${base}|thread:${identityOf(threadId)}`, cache: true }
    : { key: `${base}|request:${Date.now()}:${++uncachedRunSequence}`, cache: false }
}

// ── agent-runtime 直连平面（会话 + run + chat/completions）──────────────
// 计费按 run：一个 run 内多次调用只扣一次智点；仅按稳定会话 ID 缓存，TTL 一小时。
// 缺少稳定会话 ID 时新建 run，避免不同对话共用同一段上游上下文。

const runs = new Map()

// PermissionDenied invalidates the session/run pair, even though the error is not retryable.
function invalidateRun(run) {
  for (const [key, cached] of runs) {
    if (cached === run) runs.delete(key)
  }
}

function looksLikeStaleRun(message) {
  const text = String(message ?? "").toLowerCase()
  return text.includes("sqlnorows") || text.includes("no rows") ||
    String(message).includes("会话不存在") || String(message).includes("数据不存在") ||
    (text.includes("session") && text.includes("not found"))
}

// 仅匹配已报告的错误标识/拒答文案；普通“审核”可能是服务故障，不足以判定内容拦截。
function isAuditError(error) {
  return /\bAuditFailed\b|\baudit_blocked\b|暂时无法回答此问题/i.test(
    [error?.code, error?.result, error?.message, textOfPayload(error), error?.error?.code].join(" ")
  )
}

function upstreamErrorCode(payload) {
  const code = payload?.code ?? payload?.error?.code ?? payload?.result
  return typeof code === "string" ? code.trim() : ""
}

function isPermissionDenied(error) {
  // 混合错误「PermissionDenied + 智点额度已用完」是额度问题，不能当账号风控压 3h。
  if (isQuotaError(error)) return false
  return Number(error?.status) === 403 &&
    String(error?.upstreamCode || "").toLowerCase() === "permissiondenied"
}

// v4：上游「智点额度已用完」实测是临时限额（余额 1900+ 仍报用完，1-2 小时后自动恢复），
// 不是登录失效也不是余额耗尽。判定只看文案（403 与 200+SSE 错误帧两条路径都覆盖）。
const QUOTA_EXHAUSTED_TEXT = /智点额度已用完|额度已用完|额度已用尽|额度不足|credits?\s*(?:exhausted|insufficient)|insufficient[_ ]quota/i
function isQuotaExhaustedText(text) { return QUOTA_EXHAUSTED_TEXT.test(String(text || "")) }
function isQuotaError(error) {
  if (error?.code === "insufficient_quota") return true
  return isQuotaExhaustedText(error?.message)
}
// v4：对话响应统一声明登录态，只有真 401 才 expired。
function signInHeaderFor(status) { return Number(status) === 401 ? "expired" : "kept" }
// v4：账号级风控 → 429+resets_at 长休整（raccoon 官方机制）；默认 3h。
const RISK_REST_S = Math.max(300, Number(process.env.MAGPIE_LINGXI_RISK_REST_S || 10800) || 10800)
// v16：受限号（账上仍有智点）多久放行一次真实请求做复检。0 = 关闭复检，只等 TTL。
const RISK_RECHECK_MS = Math.max(0, Number(process.env.MAGPIE_LINGXI_RISK_RECHECK_MS ?? 600000) || 0)
const riskProbeAt = new Map() // identity -> 上次复检放行时间
// v4：额度临时限额 → 429+resets_at 短休整，默认 1h 后宿主自动重试；0=退回纯 402。
const QUOTA_REST_S = Math.max(0, Number(process.env.MAGPIE_LINGXI_QUOTA_REST_S ?? 3600) || 0)

// ── v5：按真实余额区分「真耗尽」与「上游临时限额」 ──────────────────────
// v4 一律把「智点额度已用完」当成 1-2 小时自愈的临时限额并休整 1h。实测 7 个账号里
// 6 个余额就是 0（真耗尽，休整不会自愈，签到/任务也早已领完），只有余额还在的账号
// 才是临时限额（实测换新 run 立即重试即可成功）。这里按余额分流：
//   余额 > 0 / 未知 → 临时限额：原地重试一次，仍失败才短休整（默认 5 分钟）
//   余额 = 0        → 真耗尽：先只领不花地补额度（签到 + 已 claimable 任务），
//                     仍为 0 才报额度不足并休整（v6 默认 3 分钟）
const BALANCE_TTL_MS = 30 * 1000
// v6：真耗尽的账号靠「立即签到」补额度，休整 15 分钟会让签到后的恢复拖很久。
// 插件侧 isExhausted 前置拦截仍在，休整变短不会让请求多打上游。
const EXHAUSTED_REST_S = Math.max(60, Number(process.env.MAGPIE_LINGXI_EXHAUSTED_REST_S || 180) || 180)
const TEMP_CAP_REST_S = Math.max(30, Number(process.env.MAGPIE_LINGXI_TEMP_REST_S || 300) || 300)
const RECOVERY_COOLDOWN_MS = 10 * 60 * 1000
// v22：长驻进程（宿主面板 / 网关）必须看得见**别的进程后来写下**的状态。
// 自查发现：六份落盘台账里只有 taskDone 做了 mtime 增量重读，其余五份都是
// 「一个进程只读一次」。于是网关在面板首次读之后才记下的「领取被拒 / 风控 /
// 谁代答 / 做任务冷却」，面板永远看不到 —— 又会显示成「可领 +100」，
// 正是 v9/v19 想修掉的那个假邀请。统一按文件 mtime 变化失效，代价一次 stat。
const stateMtimes = new Map() // file -> mtimeMs（只在**解析成功**后登记，见 commitStateMtime）
function refreshIfChanged(file, invalidate) {
  try {
    const m = statSync(file).mtimeMs
    if (stateMtimes.get(file) === m) return
    invalidate()
  } catch {}
}
// v23：以前 refreshIfChanged 先登记 mtime 再让 loader 去读。若那一次读**失败**
// （Windows 上并发写入时读到半截 JSON，JSON.parse 抛错），loader 已置 loaded=true、
// mtime 也已登记 ⇒ 只要文件 mtime 不再变（同一时间戳刻度内写完，或粗粒度文件系统），
// 这份台账就**永久瞎掉** —— 正是我们一直在修的「面板看不见真实状态」。
// 改成：只有解析成功才登记 mtime；失败则下次调用仍判定「有变化」并重试。
function commitStateMtime(file) {
  try { stateMtimes.set(file, statSync(file).mtimeMs) } catch {}
}
// v23：状态文件一律原子写（先写同目录临时文件再 rename）。
// writeFileSync 是「先截断再写」，别的进程可能正好读到半截内容。
// 同目录 rename 是原子的，读者要么看到旧版本要么看到新版本，不会看到残缺。
function writeStateJson(file, obj) {
  const tmp = `${file}.tmp-${process.pid}`
  const data = JSON.stringify(obj)
  let wrote = false
  try {
    writeFileSync(tmp, data, "utf8")
    wrote = true
    renameSync(tmp, file)
    return true
  } catch (error) {
    // v32：只有临时文件确实由本次写入成功产生，才允许 rename/清理。
    // 否则 writeFileSync 失败（例如 tmp 路径已是目录）后还 rename，会把异常对象移到正式状态路径。
    if (wrote) {
      // v27：Windows 上 rename 可能被杀毒/索引器/另一进程的读句柄挡住（EPERM/EBUSY）。
      // 重试一次；仍失败就保留旧文件，不退回覆盖写。
      try { renameSync(tmp, file); return true } catch (retryError) {
        console.warn(`[magpie-wps-lingxi] 状态文件原子写失败，保留旧版本：${file}：${retryError?.message || retryError}`)
      }
      try { rmSync(tmp, { force: true }) } catch (cleanupError) {
        console.warn(`[magpie-wps-lingxi] 状态临时文件清理失败：${file}：${cleanupError?.message || cleanupError}`)
      }
    } else {
      console.warn(`[magpie-wps-lingxi] 状态临时文件写入失败，未触碰正式文件：${file}：${error?.message || error}`)
    }
    return false
  }
}
// ── v30：跨进程文件锁（mkdir 原子）+ 超时信号合成 ──────────────────────
// 状态写是「读盘→合并→rename」，面板/网关/CLI 并发时会互相覆盖；
// mkdir 全平台原子，用它做锁目录。等待有界；v32 起超时/异常一律失败关闭，
// 绝不退化为无锁写。stale 锁视为持有者崩溃，超期回收。注意：锁不可重入，fn 内不得再锁同一文件。
class StatePersistenceError extends Error {
  constructor(message, code = "STATE_PERSISTENCE_FAILED") {
    super(message)
    this.name = "StatePersistenceError"
    this.code = code
  }
}
const lockSparseArray = new Int32Array(new SharedArrayBuffer(4))
function sleepSync(ms) {
  try { Atomics.wait(lockSparseArray, 0, 0, ms) }
  catch { const end = Date.now() + ms; while (Date.now() < end) {} }
}
const lockHeartbeats = new Map()
function readStateLockOwner(lock) {
  try { return JSON.parse(readFileSync(join(lock, "owner"), "utf8")) || {} } catch { return {} }
}
function heartbeatStateLock(file, token, staleMs) {
  const lock = `${file}.lck`
  const refresh = () => {
    try {
      const owner = readStateLockOwner(lock)
      if (owner.token !== token) return
      writeFileSync(join(lock, "owner"), JSON.stringify({ pid: process.pid, at: Date.now(), token }), "utf8")
      utimesSync(lock, new Date(), new Date())
    } catch {}
  }
  const timer = setInterval(refresh, Math.max(500, Math.floor(staleMs / 3)))
  timer.unref?.()
  lockHeartbeats.set(file, { token, timer })
}
function acquireStateLock(file, staleMs = 30000, waitMs = 1500) {
  const lock = `${file}.lck`
  const start = Date.now()
  for (;;) {
    try {
      mkdirSync(lock)
      const token = `${process.pid}:${Date.now()}:${Math.random().toString(16).slice(2)}`
      try {
        writeFileSync(join(lock, "owner"), JSON.stringify({ pid: process.pid, at: Date.now(), token }), "utf8")
      } catch {
        try { rmSync(lock, { recursive: true, force: true }) } catch {}
        return false
      }
      heartbeatStateLock(file, token, staleMs)
      return { token }
    } catch (error) {
      if (error?.code !== "EEXIST") return false
      let stale = false
      try { stale = Date.now() - statSync(lock).mtimeMs > staleMs } catch { stale = true }
      if (stale) {
        // 删除前再读一次 mtime，心跳已刷新则不能当陈旧锁回收。
        try { if (Date.now() - statSync(lock).mtimeMs <= staleMs) continue } catch { continue }
        try { rmSync(lock, { recursive: true, force: true }) } catch {}
        continue
      }
      if (Date.now() - start >= waitMs) return false
      sleepSync(25)
    }
  }
}
function releaseStateLock(file, owned) {
  if (!owned) return
  const lock = `${file}.lck`
  const token = typeof owned === "object" ? owned.token : null
  const heartbeat = lockHeartbeats.get(file)
  if (heartbeat && (!token || heartbeat.token === token)) {
    clearInterval(heartbeat.timer)
    lockHeartbeats.delete(file)
  }
  try {
    // v37：只有当前 owner 才能释放。旧持有者在锁被回收后不得误删新持有者的锁。
    if (token && readStateLockOwner(lock).token !== token) return
    rmSync(lock, { recursive: true, force: true })
  } catch {}
}
function withFileLockSync(file, fn, { staleMs = 30000, waitMs = 1500 } = {}) {
  const owned = acquireStateLock(file, staleMs, waitMs)
  if (!owned) throw new StatePersistenceError(`状态文件锁获取失败，已拒绝无锁写入：${file}`, "STATE_LOCK_TIMEOUT")
  try { return fn() } finally { releaseStateLock(file, owned) }
}

// v32：保存失败必须回到磁盘上的最后一致版本，不能留下“内存已改、磁盘未改”的分叉。
// resetFromDisk 只负责清空并重新加载本 store 的内存；原子写失败时旧文件仍然完整。
// critical=true 时向上抛出，调用方必须中止后续依赖该状态的操作；观察性台账可仅回滚并返回 false。
function persistStateJson(file, obj) {
  if (!writeStateJson(file, obj)) throw new StatePersistenceError(`状态文件写入失败：${file}`)
  commitStateMtime(file)
}
function bestEffortState(label, fn) {
  try { return fn() } catch (error) {
    console.warn(`[magpie-wps-lingxi] ${label}失败（不影响已成功的上游结果）：${error?.message || error}`)
    return false
  }
}
function runStateSave(file, label, resetFromDisk, saveFn, { critical = true } = {}) {
  try {
    withFileLockSync(file, saveFn)
    return true
  } catch (error) {
    let rollbackNote = "已回滚到磁盘最后一致版本"
    try { resetFromDisk() } catch (rollbackError) {
      rollbackNote = `回滚失败：${rollbackError?.message || rollbackError}`
    }
    const wrapped = new StatePersistenceError(`${label}保存失败（${rollbackNote}）：${error?.message || error}`, error?.code || "STATE_PERSISTENCE_FAILED")
    console.warn(`[magpie-wps-lingxi] ${wrapped.message}`)
    if (critical) throw wrapped
    return false
  }
}
// 宿主可能不提供 AbortSignal：给上游调用补独立超时信号，同时跟随外部取消。
function linkedTimeoutSignal(parent, ms) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(Object.assign(new Error(`上游请求超时（${ms}ms）`), { status: 504 })), ms)
  timer.unref?.()
  if (parent) {
    if (parent.aborted) controller.abort(parent.reason)
    else parent.addEventListener("abort", () => controller.abort(parent.reason), { once: true })
  }
  return { signal: controller.signal, done: () => clearTimeout(timer) }
}
// v30：签到按账号互斥（含跨进程）。锁被其它活跃持有者占用 → 直接返回忙，不再打上游，
// 防止原生按钮/卡片 action/定时签到/CLI 并发双跑（重复消耗+破坏串行拟人节奏）。
const CHECKIN_LOCK_STALE_MS = 15 * 60 * 1000
async function withCheckinLock(cookie, fn) {
  const file = join(STATE_DIR, `lingxi-checkin-${identityOf(cookie)}`)
  if (!acquireStateLock(file, CHECKIN_LOCK_STALE_MS, 0)) {
    return { outcome: "inactive", message: "该账号签到/任务进行中，请稍候再试", signIn: "kept", until: new Date(Date.now() + 5 * 60 * 1000).toISOString() }
  }
  try { return await fn() } finally { releaseStateLock(file, true) }
}

// v6：一次性任务要真发对话（按 run 扣智点）才能翻转；自动流程上次毫无进展时 6 小时内不再重试。
// v33：不再以余额门槛拦截；用户手动点「立即签到」是明确授权，直接尝试并忽略旧冷却。
const TASK_ATTEMPT_TTL_MS = 6 * 60 * 60 * 1000
const TASK_ATTEMPT_UNCERTAIN_TTL_MS = 15 * 60 * 1000 // 崩溃/状态不可读：短冷却，而非假扣 6h
const taskAttemptAt = new Map() // `${identity}|task:${task_key}` -> { at, progressed, inFlight?, unconfirmed? }
const taskAttemptKey = (cookie, key) => `${identityOf(cookie)}|task:${key}`
// v20：冷却跨进程落盘；v31：改按 task_key 隔离，兼容旧版账号级记录（最多保留到其 6h 过期）。
const taskAttemptFile = () => join(STATE_DIR, "lingxi-task-attempt.json")
const taskAttemptCleared = new Set()
let taskAttemptLoaded = false
function taskAttemptTtl(v) { return v?.inFlight || v?.unconfirmed ? TASK_ATTEMPT_UNCERTAIN_TTL_MS : TASK_ATTEMPT_TTL_MS }
function loadTaskAttempt() {
  refreshIfChanged(taskAttemptFile(), () => { taskAttemptLoaded = false })
  if (taskAttemptLoaded) return
  taskAttemptLoaded = true
  let disk = null
  try { disk = JSON.parse(readFileSync(taskAttemptFile(), "utf8")) } catch { return }
  commitStateMtime(taskAttemptFile())
  for (const [rawId, v] of Object.entries(disk || {})) {
    const entries = rawId.includes("|task:")
      ? [[rawId, v]]
      : ["use_lingxi_client", "try_expert_mode", "try_group_chat"].map((key) => [`${rawId}|task:${key}`, v])
    for (const [id, record] of entries) {
      if (taskAttemptCleared.has(id)) continue
      const at = Number(record?.at) || 0
      if (!at || Date.now() - at > taskAttemptTtl(record)) continue
      if ((taskAttemptAt.get(id)?.at || 0) >= at) continue
      taskAttemptAt.set(id, { at, progressed: Boolean(record?.progressed), inFlight: Boolean(record?.inFlight), unconfirmed: Boolean(record?.unconfirmed) })
    }
  }
}
function taskAttemptCooling(cookie, key) {
  loadTaskAttempt()
  const v = taskAttemptAt.get(taskAttemptKey(cookie, key))
  return Boolean(v && !v.progressed && Date.now() - v.at < taskAttemptTtl(v))
}
function beginTaskAttempt(cookie, key) {
  const id = taskAttemptKey(cookie, key)
  taskAttemptAt.set(id, { at: Date.now(), progressed: false, inFlight: true })
  taskAttemptCleared.delete(id)
  saveTaskAttempt() // v31：网络动作前先落盘，崩溃才真的只剩 15 分钟短冷却
}
function finishTaskAttempt(cookie, key, status) {
  const id = taskAttemptKey(cookie, key)
  if (status && status !== "incomplete") {
    taskAttemptAt.delete(id)
    taskAttemptCleared.add(id)
    return
  }
  taskAttemptAt.set(id, {
    at: Date.now(), progressed: false,
    ...(status === null ? { unconfirmed: true } : {}),
  })
  taskAttemptCleared.delete(id)
}
function resetTaskAttemptFromDisk() {
  taskAttemptAt.clear()
  taskAttemptCleared.clear()
  taskAttemptLoaded = false
  loadTaskAttempt()
}
function saveTaskAttempt() {
  return runStateSave(taskAttemptFile(), "任务冷却状态", resetTaskAttemptFromDisk, saveTaskAttemptUnlocked)
}
function saveTaskAttemptUnlocked() {
  const out = {}
  let disk = {}
  try { disk = JSON.parse(readFileSync(taskAttemptFile(), "utf8")) || {} } catch {}
  for (const [id, v] of Object.entries(disk)) {
    const at = Number(v?.at) || 0
    if (!at || Date.now() - at > taskAttemptTtl(v)) continue
    if (taskAttemptAt.has(id) || taskAttemptCleared.has(id)) continue
    out[id] = { at, progressed: Boolean(v?.progressed), inFlight: Boolean(v?.inFlight), unconfirmed: Boolean(v?.unconfirmed) }
  }
  for (const [id, v] of taskAttemptAt) out[id] = v
  persistStateJson(taskAttemptFile(), out)
}

// ── v33：任务完成后一天内自动补领（持久化）─────────────────────────────
// 宿主里 WPS 自动签到可能关闭；手动任务结束后的状态翻转也可能晚于即时轮询。
// 队列只包含“任务已做/已尝试但尚未领到”的 key，24 小时内按随机退避补查/补领，不重新做任务。
const pendingClaimsFile = () => join(STATE_DIR, "lingxi-pending-claims.json")
const PENDING_CLAIMS_EXPIRES_MS = Math.max(60_000, Number(process.env.MAGPIE_LINGXI_PENDING_CLAIM_EXPIRES_MS ?? 24 * 60 * 60 * 1000) || 24 * 60 * 60 * 1000)
function pendingRetryDelays() {
  const raw = process.env.MAGPIE_LINGXI_PENDING_CLAIM_DELAYS_MS
  if (raw) {
    const parsed = String(raw).split(",").map((n) => Number(n.trim())).filter((n) => Number.isFinite(n) && n >= 10)
    if (parsed.length) return parsed
  }
  return [180_000, 600_000, 1_800_000, 3_600_000, 7_200_000]
}
function nextPendingClaimAt(attempts = 0, now = Date.now()) {
  const delays = pendingRetryDelays()
  const base = delays[Math.min(Math.max(0, attempts), delays.length - 1)]
  return now + Math.round(base * (0.8 + Math.random() * 0.4))
}
function normalizePendingClaims(raw) {
  const out = {}
  for (const [id, rec] of Object.entries(raw || {})) {
    const keys = Array.isArray(rec?.keys) ? [...new Set(rec.keys.filter((k) => typeof k === "string" && k))] : []
    if (!id || !keys.length) continue
    const now = Date.now()
    const createdAt = Number(rec.createdAt) || now
    out[id] = {
      keys,
      attempts: Math.max(0, Number(rec.attempts) || 0),
      createdAt,
      nextAt: Number(rec.nextAt) || now,
      expiresAt: Number(rec.expiresAt) || createdAt + PENDING_CLAIMS_EXPIRES_MS,
    }
  }
  return out
}
function readPendingClaims() {
  try {
    return normalizePendingClaims(JSON.parse(readFileSync(pendingClaimsFile(), "utf8")) || {})
  } catch {
    return {}
  }
}
function mutatePendingClaims(fn) {
  let result
  runStateSave(pendingClaimsFile(), "待领取积分队列", () => {}, () => {
    const data = readPendingClaims()
    result = fn(data)
    persistStateJson(pendingClaimsFile(), data)
  })
  return result
}
const pendingClaimTimers = new Map()
function schedulePendingClaim(id, cookie = null) {
  if (!id) return
  const old = pendingClaimTimers.get(id)
  if (old) { clearTimeout(old); pendingClaimTimers.delete(id) }
  const rec = readPendingClaims()[id]
  if (!rec) return
  const now = Date.now()
  if (rec.expiresAt <= now || rec.nextAt >= rec.expiresAt) {
    console.warn(`[magpie-wps-lingxi] 待领取积分已超过 24 小时，停止补领：${id} ${rec.keys.join("/")}`)
    mutatePendingClaims((data) => { delete data[id] })
    return
  }
  const wait = Math.max(5, rec.nextAt - now)
  const timer = setTimeout(() => {
    pendingClaimTimers.delete(id)
    void runPendingClaim(id, cookie).catch((error) => console.warn(`[magpie-wps-lingxi] 补领任务异常：${error?.message || error}`))
  }, wait)
  timer.unref?.()
  pendingClaimTimers.set(id, timer)
}
function recordPendingTaskClaims(cookie, keys) {
  const id = identityOf(cookie)
  const clean = [...new Set((keys || []).filter((k) => typeof k === "string" && k))]
  if (!id || !clean.length) return false
  const now = Date.now()
  mutatePendingClaims((data) => {
    const prev = data[id]
    if (!prev || prev.expiresAt <= now) {
      data[id] = {
        keys: clean,
        attempts: 0,
        createdAt: now,
        nextAt: Math.min(now + PENDING_CLAIMS_EXPIRES_MS, nextPendingClaimAt(0, now)),
        expiresAt: now + PENDING_CLAIMS_EXPIRES_MS,
      }
    } else {
      prev.keys = [...new Set([...prev.keys, ...clean])]
      prev.nextAt = Math.min(prev.nextAt, nextPendingClaimAt(prev.attempts, now))
      // v37：24h 是相对 createdAt 的固定窗口；重复入队不能把同一任务无限延期。
    }
  })
  schedulePendingClaim(id, cookie)
  return true
}
function clearPendingTaskClaims(cookie, keys) {
  const id = identityOf(cookie)
  const clean = new Set((keys || []).filter((k) => typeof k === "string" && k))
  if (!id || !clean.size) return false
  let changed = false
  mutatePendingClaims((data) => {
    const cur = data[id]
    if (!cur) return
    const before = cur.keys.length
    cur.keys = cur.keys.filter((k) => !clean.has(k))
    if (cur.keys.length !== before) changed = true
    if (!cur.keys.length) delete data[id]
  })
  if (changed) schedulePendingClaim(id, cookie)
  return changed
}
async function runPendingClaim(id, cookieHint = null) {
  const current = readPendingClaims()[id]
  if (!current) return
  const now = Date.now()
  if (now >= current.expiresAt) {
    console.warn(`[magpie-wps-lingxi] 待领取积分已超过 24 小时：${id} ${current.keys.join("/")}`)
    mutatePendingClaims((data) => { delete data[id] })
    return
  }
  // 与手动签到共用同一账号锁：补领时不会和用户刚点的任务/其它补领并发。
  const lockFile = join(STATE_DIR, `lingxi-checkin-${id}`)
  if (!acquireStateLock(lockFile, CHECKIN_LOCK_STALE_MS, 0)) {
    const retry = setTimeout(() => { void runPendingClaim(id, cookieHint).catch(() => {}) }, 30_000)
    retry.unref?.()
    return
  }
  try {
    const rec = readPendingClaims()[id]
    if (!rec) return
    // 优先使用最新登录凭据（用户重登后 sid 可能变化），旧 timer 的 cookieHint 只作兜底。
    let cookie = siblingCookies().find((candidate) => identityOf(candidate) === id) || null
    if (!cookie && cookieHint && identityOf(cookieHint) === id) cookie = cookieHint
    if (!cookie) {
      mutatePendingClaims((data) => {
        const cur = data[id]
        if (cur) cur.nextAt = Math.min(cur.expiresAt, Date.now() + 10 * 60 * 1000)
      })
      schedulePendingClaim(id, null)
      return
    }
    let tasks = await listTasks(cookie, BASE)
    let taskBase = BASE
    if (!Array.isArray(tasks) && BASE !== KDOCS_BASE) {
      tasks = await listTasks(cookie, KDOCS_BASE)
      taskBase = KDOCS_BASE
    }
    const removed = new Set()
    let permissionDenied = false
    if (Array.isArray(tasks)) {
      for (const key of rec.keys) {
        const hit = tasks.find((t) => t?.task_key === key)
        if (hit?.status === "claimed") { removed.add(key); bestEffortState("领取后旧拒绝清理", () => clearClaimDenied(cookie, key)); bestEffortState("补领后完成台账", () => noteTaskDone(cookie, key)); continue }
        if (hit?.status !== "claimable") continue
        try {
          const claim = await claimTask(cookie, taskBase, key)
          const value = Number(claim?.data?.reward_amount ?? 0)
          if (value > 0) {
            removed.add(key)
            bestEffortState("领取后旧拒绝清理", () => clearClaimDenied(cookie, key))
            bestEffortState("补领后完成台账", () => noteTaskDone(cookie, key))
            console.warn(`[magpie-wps-lingxi] 延迟补领成功：${key} +${value} 智点`)
          } else {
            const verify = await listTasks(cookie, taskBase)
            const v = Array.isArray(verify) ? verify.find((t) => t?.task_key === key) : null
            if (v?.status === "claimed") { removed.add(key); bestEffortState("领取后旧拒绝清理", () => clearClaimDenied(cookie, key)); bestEffortState("补领后完成台账", () => noteTaskDone(cookie, key)) }
          }
        } catch (error) {
          noteClaimDenied(cookie, key, error)
          if (error?.status === 403 || /^PermissionDenied$/i.test(String(error?.upstreamCode || ""))) permissionDenied = true
        }
      }
    }
    let remaining = 0
    let nextAt = 0
    mutatePendingClaims((data) => {
      const cur = data[id]
      if (!cur) return
      cur.keys = cur.keys.filter((k) => !removed.has(k))
      if (!cur.keys.length) {
        delete data[id]
        console.warn(`[magpie-wps-lingxi] 待领取积分全部已领取：${id}`)
        return
      }
      cur.attempts = Math.max(cur.attempts || 0, rec.attempts + 1)
      if (Date.now() >= cur.expiresAt) {
        console.warn(`[magpie-wps-lingxi] 待领取积分已超过 24 小时，剩余 ${cur.keys.join("/")}：${id}`)
        delete data[id]
        return
      }
      const now = Date.now()
      const planned = nextPendingClaimAt(cur.attempts, now)
      // 403/PermissionDenied 是账号级拒绝，不在 10–30 分钟内反复撞；按 6h 冷却后再试，
      // 仍不超过 24h 窗口的最后一次补查机会。
      const delayed = permissionDenied ? Math.max(planned, now + CLAIM_DENIAL_TTL_MS) : planned
      cur.nextAt = Math.min(Math.max(now, cur.expiresAt - 1), delayed)
      remaining = cur.keys.length
      nextAt = cur.nextAt
    })
    if (remaining) schedulePendingClaim(id, cookie)
  } finally {
    releaseStateLock(lockFile, true)
  }
}
function resumePendingTaskClaims() {
  const all = readPendingClaims()
  for (const id of Object.keys(all)) schedulePendingClaim(id, null)
}

const balanceCache = new Map()   // identity -> { at, value }
const exhaustedUntil = new Map() // identity -> 恢复前不再建 run
const recoveryAt = new Map()     // identity -> 上次补额度尝试
// v6：刚领取成功、奖励还在入账路上（实测约 10-12 秒）的账号；这段时间内余额读出来仍是 0，
// 不能因此再判一次「真耗尽」把刚补到的额度休整掉。余额一旦读到 > 0 就自动清除。
const pendingGrantUntil = new Map() // identity -> 入账窗口截止时间

// v39：补领冷却与奖励入账窗口跨进程/重启持久化，避免重启后重复补领或误判真耗尽。
const recoveryStateFile = () => join(STATE_DIR, "lingxi-recovery.json")
let recoveryStateLoaded = false
function loadRecoveryState() {
  refreshIfChanged(recoveryStateFile(), () => { recoveryStateLoaded = false })
  if (recoveryStateLoaded) return
  recoveryStateLoaded = true
  let raw = null
  try { raw = JSON.parse(readFileSync(recoveryStateFile(), "utf8")) } catch { return }
  recoveryAt.clear()
  pendingGrantUntil.clear()
  const now = Date.now()
  for (const [id, rec] of Object.entries(raw || {})) {
    const at = Number(rec?.recoveryAt) || 0
    const until = Number(rec?.pendingGrantUntil) || 0
    if (at && now - at <= 24 * 60 * 60 * 1000) recoveryAt.set(id, at)
    if (until > now) pendingGrantUntil.set(id, until)
  }
  commitStateMtime(recoveryStateFile())
}
function resetRecoveryStateFromDisk() {
  recoveryAt.clear()
  pendingGrantUntil.clear()
  recoveryStateLoaded = false
  loadRecoveryState()
}
function saveRecoveryStateUnlocked() {
  const now = Date.now()
  const out = {}
  for (const [id, at] of recoveryAt) {
    if (now - at > 24 * 60 * 60 * 1000) continue
    out[id] = { ...(out[id] || {}), recoveryAt: at }
  }
  for (const [id, until] of pendingGrantUntil) {
    if (until <= now) continue
    out[id] = { ...(out[id] || {}), pendingGrantUntil: until }
  }
  persistStateJson(recoveryStateFile(), out)
}
function mutateRecoveryState(fn) {
  let result
  runStateSave(recoveryStateFile(), "补领恢复状态", resetRecoveryStateFromDisk, () => {
    resetRecoveryStateFromDisk()
    result = fn()
    saveRecoveryStateUnlocked()
  }, { critical: false })
  return result
}
function setRecoveryAttempt(id, at = Date.now()) {
  return mutateRecoveryState(() => { recoveryAt.set(id, at) })
}
function setPendingGrant(id, until) {
  return mutateRecoveryState(() => { pendingGrantUntil.set(id, until) })
}
function clearRecoveryMarkers(id, { recovery = false, pending = false } = {}) {
  return mutateRecoveryState(() => {
    if (recovery) recoveryAt.delete(id)
    if (pending) pendingGrantUntil.delete(id)
  })
}

function peekBalance(cookie) {
  const hit = balanceCache.get(identityOf(cookie))
  return hit && Date.now() - hit.at < BALANCE_TTL_MS ? hit.value : null
}

async function cachedBalance(cookie, base = BASE) {
  const id = identityOf(cookie)
  loadRecoveryState()
  loadRiskState() // v16：同上，保证「余额 0 → 清限制」在新进程里也能落盘
  const hit = balanceCache.get(id)
  if (hit && Date.now() - hit.at < BALANCE_TTL_MS) return hit.value
  let value = await balanceTotal(cookie, base)
  if (value === null && base !== KDOCS_BASE) value = await balanceTotal(cookie, KDOCS_BASE)
  if (value !== null) balanceCache.set(id, { at: Date.now(), value })
  if (value !== null && value > 0 && pendingGrantUntil.has(id)) clearRecoveryMarkers(id, { pending: true }) // 奖励已入账，入账窗口结束
  // v11：余额读到 0 时，「真耗尽」就是权威解释（cowork_web 实测 CreditInsufficient/403433039）。
  // 此时残留的风控标记没有意义，只会让补到额度后仍被跳过 —— 直接清掉。
  if (value === 0 && riskUntil.delete(id)) { riskCleared.set(id, Date.now()); saveRiskState() }
  return value
}

function isExhausted(cookie) {
  return (exhaustedUntil.get(identityOf(cookie)) || 0) > Date.now()
}
// v6：奖励还在入账路上（余额此刻必然读成 0）——这段时间只给短休整，不判真耗尽。
function isPendingGrant(cookie) {
  loadRecoveryState()
  return (pendingGrantUntil.get(identityOf(cookie)) || 0) > Date.now()
}
function markExhausted(cookie, seconds = EXHAUSTED_REST_S) {
  exhaustedUntil.set(identityOf(cookie), Date.now() + seconds * 1000)
}
function noteSuccess(cookie, attemptId = "") {
  const id = identityOf(cookie)
  loadRiskState() // v16：先把磁盘上的限制标记读进来，否则新进程里内存是空的，delete 返回 false，清不掉 // v16：先把磁盘上的限制标记读进来，否则新进程里内存是空的，delete 返回 false，清不掉
  exhaustedUntil.delete(id)
  loadRecoveryState()
  if (pendingGrantUntil.has(id)) clearRecoveryMarkers(id, { pending: true })
  // v16：成功对话是最强的「这个号能用」证据 —— 必须把风控/受限标记也清掉。
  // 原来只清「已耗尽」，于是上游临时限制解除后，面板还会挂着「上游限制中·智点仍在但暂时不能用」
  // 好几个小时，调度也继续按 isRisky 跳过它 —— 实测 uid 1928132639 12 个模型全 200 时，
  // 面板仍在说它不能用。和 v11 修的是同一类错误，只是这次在「成功」这一侧。
  if (riskUntil.delete(id)) { riskCleared.set(id, Date.now()); bestEffortState("成功后风控清理", saveRiskState) }
  clearServedBy(cookie) // v18：本号自己答成功了，「由别人代答」的提示就该消失
  // v21：本号真的答成功了 —— 把「原号 → 本号」的待确认归因落盘。
  // 只有到这一步才算证据；挑中就打标会把「其实被拒了」的号说成代答者。
  for (const [k, v] of pendingServe) {
    if (identityOf(v.actual) !== id) continue
    // v37：生产请求必须同一 attempt 才能确认；无 attempt 的旧单测/兼容调用保持原行为。
    if (attemptId && v.attemptId !== attemptId) continue
    pendingServe.delete(k)
    if (identityOf(v.original) !== id) noteServedBy(v.original, v.actual)
  }
  if (process.env.MAGPIE_LINGXI_DEBUG_RISK === "1") console.error(`[risk] noteSuccess id=${id} had=${riskUntil.has(id)} cleared=${riskCleared.has(id)} file=${RISK_STATE_FILE}`)
  void cachedBalance(cookie).catch(() => {})
}

// v6：领取/签到成功后调用——立刻清掉缓存余额与「已耗尽」标记，并按上游入账延迟
// （实测 effect_time 比领取晚 10 秒以上）在后台补读余额，让下一轮路由与额度面板
// 马上看到新余额，而不是被旧缓存/旧休整卡住十几分钟。
function noteCreditsChanged(cookie, base = BASE, delays = [3000, 9000, 13000], holdSeconds = 0) {
  const id = identityOf(cookie)
  loadRecoveryState()
  loadRiskState() // v16：同上
  balanceCache.delete(id)
  clearRecoveryMarkers(id, { recovery: true })
  // v11：补到额度就把风控/受限标记一并清掉，否则 isRisky 还会把这个号跳过 3 小时，
  // 用户看到的就是「明明签到领到了智点，模型还是用不了」。
  if (riskUntil.delete(id)) { riskCleared.set(id, Date.now()); bestEffortState("领取后风控清理", saveRiskState) }
  // holdSeconds > 0：上游约 10 秒后才入账，先短按住，别在入账前白打一次上游；
  // 同时开一段入账窗口，窗口内即使再撞到额度错误也只短休整，不判真耗尽。
  if (holdSeconds > 0) {
    markExhausted(cookie, holdSeconds)
    setPendingGrant(id, Date.now() + Math.max(holdSeconds, 45) * 1000)
  } else {
    exhaustedUntil.delete(id)
    clearRecoveryMarkers(id, { pending: true })
  }
  for (const ms of delays) {
    const timer = setTimeout(() => {
      balanceCache.delete(id) // 强制重读，避免命中 30 秒内的旧缓存
      void cachedBalance(cookie, base).catch(() => {})
    }, ms)
    timer.unref?.()
  }
}

// v6：补到额度后的统一响应——上游约 10 秒后才入账，给宿主一个短休整再重试，
// 不要因为「此刻余额还是 0」就把账号当成真耗尽再休整十几分钟。
function quotaRecoveredResponse(message, seconds = 20) {
  return new Response(
    JSON.stringify({
      error: {
        message: `WPS 灵犀额度已补齐（${message}），约 10 秒后入账，请重试`,
        type: "rate_limit_error",
        code: "temporary_cap",
        resets_at: Math.ceil(Date.now() / 1000) + seconds,
      },
    }),
    { status: 429, headers: { "Content-Type": "application/json", "Retry-After": String(seconds), "X-Magpie-Sign-In": "kept" } },
  )
}

// ── v8：领取被上游拒绝的可见性 ────────────────────────────────────────────
// 实测（2026-12-10，uid 1928132639 = 面板 WPS_1794217287）：claim 端点对
// 「早已领过」的账号回 HTTP200 但只是幂等回放（total_claimed_credits 是累计值，
// 余额不变、不会二次发钱）；对「真正待领」的任务一律回
//   403 {"hint":"无权限","msg":"服务异常，请稍后重试或联系客服（40301）",
//        "result":"PermissionDenied","v7code":403000001}
// 两个域名、8 种请求头变体都一样 —— 首次真实发放被上游网关挡在客户端侧，纯 HTTP 领不到。
// 以前这些异常是 catch {} 静默吞掉的，面板只会显示「智点已耗尽」，用户永远不知道
// 是领取被拒、该去灵犀客户端/网页任务中心手动领。现在记下来并如实上报。
const CLAIM_DENIAL_TTL_MS = 6 * 60 * 60 * 1000
const claimDeniedAt = new Map() // identity -> { at, keys:Set, code }
// v16：本进程明确解除过「领取被拒」的账号（真领到了）。saveClaimDenials 会把磁盘旧记录并回来，
// 不显式记住「是我主动清的」，删除就永远落不了盘（与 riskCleared 同一类错）。
const claimDeniedCleared = new Map() // identity -> clearedAt（代际墓碑）
// v9：宿主面板与探针/CLI 不是同一个进程，纯内存记录会让面板一直显示
// 「可领任务 N 个 · 点立即签到领取」这种点了必然失败的邀请。落盘一份，跨进程可见。
// v13.1：插件自有状态统一目录。默认与宿主一致；离线 mock 必须能用
// MAGPIE_LINGXI_STATE_DIR 指到临时目录，否则 mock 里的假账号会把记录写进真实状态文件
// （实测发生过：跑一遍回归就在 lingxi-credits.json 里留下两个假身份）。
// local patch: lingxi full closure & anti-link pack v5 — plugin state on D drive
const STATE_DIR = process.env.MAGPIE_LINGXI_STATE_DIR || process.env.MAGPIE_LINGXI_D_DATA_DIR || "D:/MagpieData/lingxi"
try { mkdirSync(STATE_DIR, { recursive: true }) } catch {}
const CLAIM_DENIAL_FILE = join(STATE_DIR, "lingxi-claim-denied.json")
let claimDeniedLoaded = false

function loadClaimDenials() {
  refreshIfChanged(CLAIM_DENIAL_FILE, () => { claimDeniedLoaded = false }) // v22
  if (claimDeniedLoaded) return
  claimDeniedLoaded = true
  let raw = null
  try { raw = JSON.parse(readFileSync(CLAIM_DENIAL_FILE, "utf8")) } catch { return }
  // v37：外部版本变化后以磁盘快照替换，不能只增量并集，否则别进程删除的 key 会复活。
  claimDeniedAt.clear()
  commitStateMtime(CLAIM_DENIAL_FILE) // v23
  const now = Date.now()
  for (const [id, hit] of Object.entries(raw || {})) {
    // v27：per-key 时间戳。兼容旧格式 {at,keys:[...],code}（整账号同一时间）。
    const entries = []
    if (hit?.keys && typeof hit.keys === "object" && !Array.isArray(hit.keys)) {
      for (const [k, v] of Object.entries(hit.keys)) {
        const at = Number(v?.at) || 0
        if (k && at && now - at <= CLAIM_DENIAL_TTL_MS) entries.push([String(k), { at, code: String(v?.code || "403 无权限") }])
      }
    } else if (Array.isArray(hit?.keys)) {
      const at = Number(hit?.at) || 0
      if (at && now - at <= CLAIM_DENIAL_TTL_MS) {
        for (const k of hit.keys) if (k) entries.push([String(k), { at, code: String(hit?.code || "403 无权限") }])
      }
    }
    const latestAt = Math.max(Number(hit?.at) || 0, ...entries.map(([, v]) => v.at))
    if (claimDeniedCleared.has(id) && latestAt <= claimDeniedCleared.get(id)) continue
    if (latestAt > (claimDeniedCleared.get(id) || 0)) claimDeniedCleared.delete(id)
    if (!entries.length) continue
    const prev = claimDeniedAt.get(id) || { keys: new Map() }
    for (const [k, v] of entries) {
      const old = prev.keys.get(k)
      if (!old || old.at < v.at) prev.keys.set(k, v)
    }
    claimDeniedAt.set(id, prev)
  }
}

function resetClaimDenialsFromDisk() {
  claimDeniedAt.clear()
  claimDeniedCleared.clear()
  claimDeniedLoaded = false
  loadClaimDenials()
}
function saveClaimDenials() {
  return runStateSave(CLAIM_DENIAL_FILE, "领取拒绝状态", resetClaimDenialsFromDisk, saveClaimDenialsUnlocked)
}
function saveClaimDenialsUnlocked() {
  const now = Date.now()
  const out = {}
  let disk = {}
  try { if (existsSync(CLAIM_DENIAL_FILE)) disk = JSON.parse(readFileSync(CLAIM_DENIAL_FILE, "utf8")) || {} } catch {}
  // 锁内已经重新加载过磁盘；这里仍保留其它账号和 per-key 合并，兼容历史文件格式。
  for (const [id, hit] of Object.entries(disk)) {
    const keys = {}
    if (hit?.keys && typeof hit.keys === "object" && !Array.isArray(hit.keys)) {
      for (const [k, v] of Object.entries(hit.keys)) {
        const at = Number(v?.at) || 0
        if (k && at && now - at <= CLAIM_DENIAL_TTL_MS) keys[k] = { at, code: String(v?.code || "403 无权限").slice(0, 60) }
      }
    } else if (Array.isArray(hit?.keys)) {
      const at = Number(hit?.at) || 0
      if (at && now - at <= CLAIM_DENIAL_TTL_MS) for (const k of hit.keys.slice(0, 12)) if (k) keys[String(k)] = { at, code: String(hit?.code || "403 无权限").slice(0, 60) }
    }
    const latestAt = Math.max(Number(hit?.at) || 0, ...Object.values(keys).map((v) => v.at))
    if (claimDeniedCleared.has(id) && latestAt <= claimDeniedCleared.get(id)) continue
    if (latestAt > (claimDeniedCleared.get(id) || 0)) claimDeniedCleared.delete(id)
    if (Object.keys(keys).length) out[id] = { keys }
  }
  for (const [id, hit] of claimDeniedAt) {
    if (claimDeniedCleared.has(id)) { delete out[id]; continue }
    // 当前账号已在同一把锁内从最新磁盘加载，整账号替换才能保留本进程的 per-key 删除。
    const keys = {}
    for (const [k, v] of hit.keys) {
      if (now - v.at <= CLAIM_DENIAL_TTL_MS) keys[k] = { at: v.at, code: String(v.code).slice(0, 60) }
    }
    if (Object.keys(keys).length) out[id] = { keys }
    else delete out[id]
  }
  persistStateJson(CLAIM_DENIAL_FILE, out)
}
function mutateClaimDenials(fn) {
  let result
  runStateSave(CLAIM_DENIAL_FILE, "领取拒绝状态", resetClaimDenialsFromDisk, () => {
    // v37：读取最新磁盘、修改、保存必须在同一把锁里，不能先在旧内存改完再抢锁。
    resetClaimDenialsFromDisk()
    result = fn()
    saveClaimDenialsUnlocked()
  })
  return result
}

// v17：一次性任务的「实测已领过」永久台账。
// 上游 tasks 列表会把 11 月就领过的一次性任务一直标成 claimable（领取端点持续
// 403/403000001）。6 小时的 claimDenied 备忘一过期，面板又会显示「可领任务 N 个」，
// 用户就会反复去点却永远领不到。一次性任务不会重置，所以这份记录**不设过期**，
// 并且跨进程落盘；每日签到会天天重置，故不进这份台账（仍走 6h 备忘）。
const TASK_DONE_FILE = join(STATE_DIR, "lingxi-task-done.json")
const taskDone = new Map() // identity -> Set<task_key>
let taskDoneLoaded = false


function loadTaskDone() {
  refreshIfChanged(TASK_DONE_FILE, () => { taskDoneLoaded = false }) // v22：统一到共用 helper
  if (taskDoneLoaded) return
  taskDoneLoaded = true
  try {
    const raw = JSON.parse(readFileSync(TASK_DONE_FILE, "utf8"))
    // v37：以新快照替换，确保别进程的 clearTaskDone 会传播到长驻进程。
    taskDone.clear()
    for (const [id, keys] of Object.entries(raw || {})) {
      if (!Array.isArray(keys) || !keys.length) continue
      const cur = taskDone.get(id) || new Set()
      for (const k of keys) if (typeof k === "string" && k) cur.add(k)
      taskDone.set(id, cur)
    }
    commitStateMtime(TASK_DONE_FILE) // v23：解析成功才登记
  } catch {}
}

function resetTaskDoneFromDisk() {
  taskDone.clear()
  taskDoneLoaded = false
  loadTaskDone()
}
function saveTaskDone() {
  return runStateSave(TASK_DONE_FILE, "任务完成状态", resetTaskDoneFromDisk, saveTaskDoneUnlocked)
}
function saveTaskDoneUnlocked() {
  const out = {}
  for (const [id, keys] of taskDone) {
    if (keys?.size) out[id] = [...keys].slice(0, 24)
  }
  persistStateJson(TASK_DONE_FILE, out)
}
function mutateTaskDone(fn) {
  let result
  runStateSave(TASK_DONE_FILE, "任务完成状态", resetTaskDoneFromDisk, () => {
    resetTaskDoneFromDisk()
    result = fn()
    saveTaskDoneUnlocked()
  })
  return result
}

function noteTaskDone(cookie, taskKey) {
  const key = String(taskKey || "")
  if (!key || key === "daily_check_in") return
  const id = identityOf(cookie)
  mutateTaskDone(() => {
    const cur = taskDone.get(id) || new Set()
    cur.add(key)
    taskDone.set(id, cur)
  })
}

// v25：上游明确说 incomplete 时，它比一个旧本地台账更权威。
// 老版本曾把一次性任务 403 错记成 done；这里在实际执行前纠正，避免永久跳过。
function clearTaskDone(cookie, taskKey) {
  const key = String(taskKey || "")
  if (!key || key === "daily_check_in") return
  const id = identityOf(cookie)
  mutateTaskDone(() => {
    const cur = taskDone.get(id)
    if (!cur?.has(key)) return
    cur.delete(key)
    if (!cur.size) taskDone.delete(id)
  })
}

function taskDoneKeys(cookie) {
  loadTaskDone()
  // v17：宿主面板是长驻进程，别的进程（对话侧/CLI）新记的台账要能看见，
  // 否则面板会一直照抄上游过期的 claimable。v22 起由 loadTaskDone 内的
  // refreshIfChanged 统一按 mtime 增量重读，这里不再自己 stat。
  return taskDone.get(identityOf(cookie)) || new Set()
}

// v25：拒绝按 task_key 独立判断；daily 被拒不能把新手任务一起拖黑。
// v27：每个 key 有自己的被拒时间，单独过期，不再整账号共用一个 at。
function claimDeniedKeys(cookie) {
  loadClaimDenials()
  const hit = claimDeniedAt.get(identityOf(cookie))
  if (!hit) return new Set()
  const now = Date.now()
  const out = new Set()
  for (const [k, v] of hit.keys) if (now - v.at < CLAIM_DENIAL_TTL_MS) out.add(k)
  return out
}

function noteClaimDenied(cookie, taskKey, error) {
  const denied = error?.status === 403 || /^PermissionDenied$/i.test(String(error?.upstreamCode ?? ""))
  // v27：只有上游明确拒绝（403/PermissionDenied）才进 6h 冷却。
  // 500/超时/网络抖动等临时故障不该把任务按住 6 小时（旧版一律写冷却，导致能领的也领不到）。
  if (!denied) return false
  const id = identityOf(cookie)
  mutateClaimDenials(() => {
    const hit = claimDeniedAt.get(id) || { keys: new Map() }
    hit.keys.set(String(taskKey || "?"), { at: Date.now(), code: "403 无权限" })
    claimDeniedAt.set(id, hit)
    claimDeniedCleared.delete(id) // 又被拒了：撤销此前的「已解除」
  })
  // v25：403 只证明这次领取被拒，不证明任务已完成或奖励已领过。
  // 不再写永久 taskDone；6 小时冷却结束后仍可按上游最新状态重试。
  noteClaimBlocked(cookie, "403 无权限")
  return true
}

// v33：手动点击绕过 6h 拒绝冷却后若领取成功，必须撤掉旧拒绝记录，避免面板继续报 403。
function clearClaimDenied(cookie, taskKey) {
  const id = identityOf(cookie)
  const key = String(taskKey || "")
  if (!key) return false
  return mutateClaimDenials(() => {
    const hit = claimDeniedAt.get(id)
    if (!hit?.keys?.has(key)) return false
    hit.keys.delete(key)
    if (!hit.keys.size) { claimDeniedAt.delete(id); claimDeniedCleared.set(id, Date.now()) }
    return true
  })
}

// v19：6 小时备忘一过期，面板又会对一个领不到的号说「今日未签到，可领 +100」——
// 用户照着点永远拿不到（实测该号签到与任务领取全 403）。这里存一份**不过期**的
// 「这个号被拒过」历史，只用于把话说软（「多半也领不到」），不永久断言领不到：
// 上游哪天放行，一次成功领取就会清掉它。
const CLAIM_BLOCKED_FILE = join(STATE_DIR, "lingxi-claim-blocked.json")
const claimBlocked = new Map() // identity -> { at, code }
const claimBlockedCleared = new Map() // identity -> clearedAt
let claimBlockedLoaded = false

function loadClaimBlocked() {
  refreshIfChanged(CLAIM_BLOCKED_FILE, () => { claimBlockedLoaded = false }) // v22
  if (claimBlockedLoaded) return
  claimBlockedLoaded = true
  let raw = null
  try { raw = JSON.parse(readFileSync(CLAIM_BLOCKED_FILE, "utf8")) } catch { return }
  commitStateMtime(CLAIM_BLOCKED_FILE) // v23
  claimBlocked.clear()
  for (const [id, v] of Object.entries(raw || {})) {
    const at = Number(v?.at) || 0
    if (claimBlockedCleared.has(id) && at <= claimBlockedCleared.get(id)) continue
    if (at > (claimBlockedCleared.get(id) || 0)) claimBlockedCleared.delete(id)
    if (!at || !v?.code) continue
    if ((claimBlocked.get(id)?.at || 0) >= at) continue
    claimBlocked.set(id, { at, code: String(v.code) })
  }
}

function resetClaimBlockedFromDisk() {
  claimBlocked.clear()
  claimBlockedCleared.clear()
  claimBlockedLoaded = false
  loadClaimBlocked()
}
function saveClaimBlocked() {
  return runStateSave(CLAIM_BLOCKED_FILE, "领取封阻状态", resetClaimBlockedFromDisk, saveClaimBlockedUnlocked)
}
function saveClaimBlockedUnlocked() {
  const out = {}
  let disk = {}
  try { disk = JSON.parse(readFileSync(CLAIM_BLOCKED_FILE, "utf8")) || {} } catch {}
  for (const [id, v] of Object.entries(disk)) {
    if (v?.at && v?.code && !claimBlocked.has(id) && (!claimBlockedCleared.has(id) || Number(v.at) > claimBlockedCleared.get(id))) out[id] = { at: Number(v.at), code: String(v.code) }
  }
  for (const [id, v] of claimBlocked) out[id] = v
  persistStateJson(CLAIM_BLOCKED_FILE, out)
}

function noteClaimBlocked(cookie, code) {
  const id = identityOf(cookie)
  claimBlocked.set(id, { at: Date.now(), code: String(code || "403 无权限") })
  claimBlockedCleared.delete(id)
  saveClaimBlocked()
}

function clearClaimBlocked(cookie) {
  const id = identityOf(cookie)
  loadClaimBlocked()
  if (claimBlocked.delete(id)) { claimBlockedCleared.set(id, Date.now()); saveClaimBlocked() }
}

function claimBlockedInfo(cookie) {
  loadClaimBlocked()
  const v = claimBlocked.get(identityOf(cookie))
  if (!v) return null
  const d = new Date(v.at + 8 * 60 * 60 * 1000)
  return { code: v.code, at: v.at, label: `${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}` }
}

// v10：自动领取被拒时，用「用户自己的默认浏览器」把灵犀页面打开，让他手动点一下（半自动）。
// v27：开页复用「该账号登录时的浏览器配置」或按账号隔离的持久 profile（CDP 注入 Cookie），
// 不再 cmd/start 默认浏览器——默认浏览器里往往是另一个号，会显示错误的余额/任务状态。
// 仍不用带 navigator.webdriver 的内置调试 Chromium 做日常浏览，避免新增设备指纹。
const TASK_CENTER_OPEN_COOLDOWN_MS = 10 * 60 * 1000
const taskCenterOpenedAt = new Map() // identity -> ts

// v27：开页必须落在「该账号自己的浏览器会话」里。旧版 cmd/start 默认浏览器只传 URL，
// 默认浏览器里往往是另一个已登录（已耗尽/任务做完）的号，于是用户看到 0 智点+任务全做完。
// 现在：登录时归档的 profile 直接复用；粘贴/导入账号没有 profile 时，建一个按账号隔离的
// 持久 profile，用 CDP 注入该账号 Cookie 再导航，浏览器保持打开供用户手动领取。
const BROWSER_DIR = join(STATE_DIR, "lingxi-browser")
const BROWSER_PROFILES_FILE = join(STATE_DIR, "lingxi-browser.json")
let browserProfiles = null
function loadBrowserProfiles() {
  if (browserProfiles) return browserProfiles
  browserProfiles = {}
  try { Object.assign(browserProfiles, JSON.parse(readFileSync(BROWSER_PROFILES_FILE, "utf8")) || {}) } catch {}
  return browserProfiles
}
function resetBrowserProfilesFromDisk() {
  browserProfiles = null
  loadBrowserProfiles()
}
function saveBrowserProfile(id, rec) {
  return runStateSave(BROWSER_PROFILES_FILE, "浏览器配置状态", resetBrowserProfilesFromDisk, () => saveBrowserProfileUnlocked(id, rec))
}
function saveBrowserProfileUnlocked(id, rec) {
  const all = loadBrowserProfiles()
  all[id] = { ...rec, at: Date.now() }
  mkdirSync(STATE_DIR, { recursive: true })
  persistStateJson(BROWSER_PROFILES_FILE, all)
}

// v27.1：页面是否真的处于已登录态。只看 URL 会漏掉「首页能打开但右上是登录按钮」的情况；
// 用登录入口文本 + URL 双判据。返回 true = 明确已登录；false = 登录页/未登录/无法判断。
async function pageLooksLoggedIn(client) {
  try {
    const r = await Promise.race([
      client.send("Runtime.evaluate", { expression: "document.readyState+'|'+location.href+'|'+document.body?.innerText?.slice(0,4000)", returnByValue: true }),
      new Promise((_, rej) => setTimeout(() => rej(new Error("eval timeout")), 4000)),
    ])
    // cdpConnect 的 send() 已解包为 CDP 的 result（即 {result:{type,value}}）；诊断脚本可能传整条 message，两种都兼容。
    const text = String(r?.result?.value ?? r?.result?.result?.value ?? "")
    const [ready, href, body] = text.split("|")
    if (!ready || ready === "loading") return false
    if (/login|signin|passport|account\.wps\.cn/i.test(href || "")) return false
    const b = body || ""
    // 已登录首页里「登录」二字只会作为未登录按钮出现；若页面同时有已登录特征则不算登录页。
    const hasLoggedInMarker = /你说，灵犀来做|新任务|AI PPT|智点|下载客户端/.test(b)
    if (hasLoggedInMarker) return true
    if (/立即登录|请登录|扫码登录|手机号登录/.test(b)) return false
    return false
  } catch { return false }
}

// v30：只登记本插件 spawn 的调试浏览器，宿主退出时统一收掉——
// 避免 Magpie 已关、无鉴权 CDP 端口还长期挂在本机被任意本地进程读 Cookie。
// 不动用户自己打开的 Chrome 实例。
const ownedBrowserChildren = new Set()
let browserCleanupRegistered = false
function registerBrowserCleanup() {
  if (browserCleanupRegistered) return
  browserCleanupRegistered = true
  process.once("exit", () => {
    for (const child of ownedBrowserChildren) {
      try { child.kill("SIGTERM") } catch {}
      if (process.platform === "win32" && child.pid) {
        try { execFileSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" }) } catch {}
      }
    }
  })
}

// local patch: lingxi full closure & anti-link pack v5 — open browser with verified login state, region cookie, foreground focus, per-account lock
const browserProfileLocks = new Map()
async function openWithInjectedProfile(cookie, base, id, exe, url, existingDir = "", opts = {}) {
  const dir = existingDir || join(BROWSER_DIR, id)
  const prevP = browserProfileLocks.get(id) || Promise.resolve()
  const runP = prevP.catch(() => {}).then(() => openWithInjectedProfileInner(cookie, base, id, exe, url, existingDir, opts, dir))
  browserProfileLocks.set(id, runP)
  try { return await runP } finally { if (browserProfileLocks.get(id) === runP) browserProfileLocks.delete(id) }
}

async function openWithInjectedProfileInner(cookie, base, id, exe, url, existingDir, opts, dir) {
  let child
  let port = 0
  const existingPort = join(dir, "DevToolsActivePort")
  if (existsSync(existingPort)) {
    const p = Number(readFileSync(existingPort, "utf8").split(/\r?\n/)[0])
    if (Number.isFinite(p) && p > 0) {
      try { await (await fetch(`http://127.0.0.1:${p}/json/version`, { signal: AbortSignal.timeout(5000) })).json(); port = p } catch { port = 0 }
    }
  }
  try {
    if (!port) {
      for (const lockName of ["SingletonLock", "SingletonCookie", "SingletonSocket"]) {
        try { rmSync(join(dir, lockName), { force: true }) } catch {}
      }
    }
  } catch {}
  try {
    if (!port) {
      mkdirSync(dir, { recursive: true })
      rmSync(existingPort, { force: true })
      child = spawn(exe, [
        `--user-data-dir=${dir}`, "--remote-debugging-port=0",
        "--no-first-run", "--no-default-browser-check",
        "--disable-background-timer-throttling",
        "about:blank",
      ], { detached: true, stdio: "ignore", windowsHide: false })
      child.unref()
      const portFile = join(dir, "DevToolsActivePort")
      if (!(await waitForFile(portFile, 15000))) return false
      port = Number(readFileSync(portFile, "utf8").split(/\r?\n/)[0])
      if (!Number.isFinite(port) || port <= 0) return false
      await new Promise((r) => setTimeout(r, 800))
    }
    const list = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(8000) })).json()
    const page = Array.isArray(list) ? list.find((t) => t.type === "page") : null
    if (!page?.webSocketDebuggerUrl) return false
    const client = await cdpConnect(page.webSocketDebuggerUrl)
    let loggedIn = false
    let lastError = ""
    try {
      await client.send("Network.enable")
      try { await client.send("Page.enable") } catch {}
      try { await client.send("Page.bringToFront") } catch {}
      try {
        const w = await client.send("Browser.getWindowForTarget")
        if (w?.windowId) await client.send("Browser.setWindowBounds", { windowId: w.windowId, bounds: { windowState: "normal" } })
      } catch {}
      const sid = extractSid(cookie), uid = extractUid(cookie)
      const region = cookieRegion(cookie)
      for (const domain of [".wps.cn", ".kdocs.cn", "lingxi.wps.cn"]) {
        for (const name of ["wps_sid", "uid", "copilot_server_branch"]) {
          try { await client.send("Network.deleteCookies", { name, domain, path: "/" }) } catch {}
        }
        if (sid) await client.send("Network.setCookie", { name: "wps_sid", value: sid, domain, path: "/", secure: true, sameSite: "None" })
        if (uid) await client.send("Network.setCookie", { name: "uid", value: uid, domain, path: "/", secure: true, sameSite: "None" })
        if (region) await client.send("Network.setCookie", { name: "copilot_server_branch", value: region, domain, path: "/", secure: true, sameSite: "None" })
      }
      let navigated = false
      for (let attempt = 0; attempt < 2 && !navigated; attempt++) {
        try { await client.send("Page.navigate", { url }); navigated = true }
        catch (e) { lastError = String(e?.message || e || "navigate failed") }
      }
      try { await client.send("Page.bringToFront") } catch {}
      if (!navigated) throw new Error(lastError || "Page.navigate 失败")

      let loginPageStreak = 0
      for (let i = 0; i < 24 && !loggedIn; i++) {
        await new Promise((r) => setTimeout(r, 1000))
        loggedIn = await pageLooksLoggedIn(client)
        if (loggedIn) break
        try {
          const r = await client.send("Runtime.evaluate", { expression: "location.href + '|' + (document.body ? document.body.innerText.slice(0,1200) : '')", returnByValue: true })
          const txt = String(r?.result?.value ?? "")
          if (/passport|login|signin|account\.wps\.cn/i.test(txt) || /扫码登录|手机号登录|验证码登录/.test(txt)) loginPageStreak++
          else loginPageStreak = 0
          if (loginPageStreak >= 10) { lastError = "登录态已过期，页面停在登录页"; break }
        } catch {}
      }
      try {
        const w = await client.send("Browser.getWindowForTarget")
        if (w?.windowId) await client.send("Browser.setWindowBounds", { windowId: w.windowId, bounds: { windowState: "normal" } })
        await client.send("Page.bringToFront")
      } catch {}
      if (!loggedIn && lastError !== "登录态已过期，页面停在登录页") lastError = lastError || "页面未在限定时间内确认已登录特征"
      if (lastError) console.warn(`[magpie-wps-lingxi] open_browser: ${lastError}`)
    } finally { client.close() }
    if (!loggedIn && opts?.force !== true) return false
    if (lastError === "登录态已过期，页面停在登录页") return "expired_page"
    saveBrowserProfile(id, { dir, exe })
    return loggedIn ? true : "unverified"
  } catch (e) {
    console.warn(`[magpie-wps-lingxi] 打开浏览器失败：${e?.message || e}`)
    return false
  }
}

async function openTaskCenter(cookie, base, opts = {}) {
  const manual = opts?.force === true
  if (process.env.MAGPIE_LINGXI_NO_AUTOOPEN === "1" && !manual) return false
  loadAutoOpen()
  const id = identityOf(cookie)
  const legacyId = legacyIdentityOf(cookie)
  // local patch: 手动点击「打开该账号浏览器」不受 10 分钟冷却限制
  if (!manual && Date.now() - (taskCenterOpenedAt.get(id) || 0) < TASK_CENTER_OPEN_COOLDOWN_MS) return false
  const url = `${base || BASE}/`
  const profiles = loadBrowserProfiles()
  const prof = profiles[id] || (legacyId !== id ? profiles[legacyId] : null)
  const exe = prof?.exe || findBrowser()
  if (!exe) return false
  try {
    // v28：uid 稳定 identity 上线前的 profile 以整段 Cookie hash 命名。
    // 优先沿用旧目录并把新 identity 映射到同一目录，避免升级后丢失登录态。
    const legacyDir = legacyId !== id ? join(BROWSER_DIR, legacyId) : ""
    const existingDir = prof?.dir && existsSync(prof.dir)
      ? prof.dir
      : (legacyDir && existsSync(legacyDir) ? legacyDir : "")
    // 每次都重新种 Cookie 再导航，保证打开的就是该账号的已登录页面。
    const ok = await openWithInjectedProfile(cookie, base, id, exe, url, existingDir, opts)
    if (!ok || ok === "expired_page") return ok || false
    taskCenterOpenedAt.set(id, Date.now())
    saveAutoOpen()
    return ok
  } catch {
    return false
  }
}

// v13：开页冷却也要落盘。宿主面板/网关/CLI 是不同进程，进程重启后内存冷却清零，
// 同一个号会被反复弹窗（与 v9 的 claimDeniedAt 同一类错）。
const AUTOOPEN_FILE = join(STATE_DIR, "lingxi-autoopen.json")
let autoOpenLoaded = false
function loadAutoOpen() {
  refreshIfChanged(AUTOOPEN_FILE, () => { autoOpenLoaded = false }) // v22
  if (autoOpenLoaded) return
  autoOpenLoaded = true
  try {
    const disk = JSON.parse(readFileSync(AUTOOPEN_FILE, "utf8"))
    for (const [id, at] of Object.entries(disk || {})) {
      if (!Number.isFinite(at) || Date.now() - at > TASK_CENTER_OPEN_COOLDOWN_MS) continue
      if ((taskCenterOpenedAt.get(id) || 0) < at) taskCenterOpenedAt.set(id, at)
    }
    commitStateMtime(AUTOOPEN_FILE) // v23：解析成功才登记
  } catch {}
}
function resetAutoOpenFromDisk() {
  taskCenterOpenedAt.clear()
  autoOpenLoaded = false
  loadAutoOpen()
}
function saveAutoOpen() {
  return runStateSave(AUTOOPEN_FILE, "开页冷却状态", resetAutoOpenFromDisk, saveAutoOpenUnlocked)
}
function saveAutoOpenUnlocked() {
  let disk = {}
  try { disk = JSON.parse(readFileSync(AUTOOPEN_FILE, "utf8")) || {} } catch {}
  const now = Date.now()
  const out = {}
  for (const [id, at] of Object.entries(disk)) {
    if (Number.isFinite(at) && now - at <= TASK_CENTER_OPEN_COOLDOWN_MS) out[id] = at
  }
  for (const [id, at] of taskCenterOpenedAt) {
    if (now - at <= TASK_CENTER_OPEN_COOLDOWN_MS && (out[id] || 0) < at) out[id] = at
  }
  persistStateJson(AUTOOPEN_FILE, out)
}

// v13：赠送智点 31 天到期，且**到期批次会被上游整条删除**（实测：一条 800 的批次
// 到期后 total_value −800、total_consumed −455、balance −345）。只看当前余额的话，
// 「昨天还有 800 今天只剩 345」会被误读成「积分被吞了」。这里把每次读到的批次快照落盘，
// 下次发现某批次消失**且它的到期点确实已过**，才记一条「到期作废」事件——
// 提前消失（被用光）不记，避免把消耗误报成到期。
// 同一份快照顺便给调度提供「最早到期」提示，不额外打上游。
const CREDIT_LEDGER_FILE = join(STATE_DIR, "lingxi-credits.json")
const CREDIT_EVENT_TTL_MS = 7 * 24 * 60 * 60 * 1000
const CREDIT_HINT_TTL_MS = 30 * 60 * 1000
const EXPIRY_URGENT_MS = 72 * 60 * 60 * 1000
let creditLedger = null

function loadCreditLedger() {
  refreshIfChanged(CREDIT_LEDGER_FILE, () => { creditLedger = null }) // v27：别进程写的到期事件要能增量读到
  if (creditLedger) return creditLedger
  creditLedger = {}
  try {
    const disk = JSON.parse(readFileSync(CREDIT_LEDGER_FILE, "utf8"))
    for (const [id, rec] of Object.entries(disk || {})) {
      if (!rec || typeof rec !== "object") continue
      creditLedger[id] = {
        at: Number(rec.at) || 0,
        batches: rec.batches && typeof rec.batches === "object" ? rec.batches : {},
        events: Array.isArray(rec.events) ? rec.events.filter((e) => Number.isFinite(e?.at) && Number.isFinite(e?.amount)) : [],
      }
    }
    commitStateMtime(CREDIT_LEDGER_FILE) // v27：解析成功才登记
  } catch {}
  return creditLedger
}

function resetCreditLedgerFromDisk() {
  creditLedger = null
  loadCreditLedger()
}
function saveCreditLedger() {
  return runStateSave(CREDIT_LEDGER_FILE, "额度台账", resetCreditLedgerFromDisk, saveCreditLedgerUnlocked, { critical: false })
}
function saveCreditLedgerUnlocked() {
  let disk = {}
  try { disk = JSON.parse(readFileSync(CREDIT_LEDGER_FILE, "utf8")) || {} } catch {}
  const now = Date.now()
  const out = {}
  for (const [id, rec] of Object.entries(disk)) {
    if (rec && typeof rec === "object" && now - (Number(rec.at) || 0) <= CREDIT_EVENT_TTL_MS) out[id] = rec
  }
  for (const [id, rec] of Object.entries(creditLedger || {})) {
    const prev = out[id]
    // 内存里的快照更新；事件取并集（别进程记的到期不能被本进程抹掉）。
    const merged = { at: rec.at, batches: rec.batches, events: Array.isArray(rec.events) ? rec.events : [] }
    if (prev && (Number(prev.at) || 0) > rec.at) { merged.at = prev.at; merged.batches = prev.batches }
    const seen = new Set(merged.events.map((e) => `${e.at}:${e.amount}`))
    for (const e of Array.isArray(prev?.events) ? prev.events : []) {
      const k = `${e.at}:${e.amount}`
      if (!seen.has(k) && now - e.at <= CREDIT_EVENT_TTL_MS) { merged.events.push(e); seen.add(k) }
    }
    merged.events = merged.events.filter((e) => now - e.at <= CREDIT_EVENT_TTL_MS).slice(-24)
    out[id] = merged
  }
  persistStateJson(CREDIT_LEDGER_FILE, out)
}

// 返回本次新发现的「到期作废」事件（可能为空）。items 为上游原始 bonus_credits。
function noteCreditSnapshot(cookie, items, nowMs = Date.now()) {
  const ledger = loadCreditLedger()
  const id = identityOf(cookie)
  const curr = {}
  for (const it of Array.isArray(items) ? items : []) {
    const key = String(it?.expire_time ?? "")
    const bal = Number(it?.balance ?? 0)
    if (!key || !Number.isFinite(bal) || bal <= 0) continue
    curr[key] = (curr[key] || 0) + bal
  }
  const prev = ledger[id]
  const events = prev?.events ? [...prev.events] : []
  if (prev?.batches) {
    for (const [key, amount] of Object.entries(prev.batches)) {
      if (curr[key] !== undefined) continue // 还在（可能只是被消耗了一部分）
      const expireMs = Date.parse(key)
      if (!Number.isFinite(expireMs) || expireMs > nowMs) continue // 没到点就消失 = 被用光，不算到期
      if (!Number.isFinite(amount) || amount <= 0) continue
      if (events.some((e) => e.at === expireMs && e.amount === amount)) continue
      events.push({ at: expireMs, amount })
    }
  }
  ledger[id] = { at: nowMs, batches: curr, events: events.filter((e) => nowMs - e.at <= CREDIT_EVENT_TTL_MS).slice(-24) }
  saveCreditLedger()
  return ledger[id].events
}

function creditExpireEvents(cookie, windowMs = CREDIT_EVENT_TTL_MS) {
  const rec = loadCreditLedger()[identityOf(cookie)]
  if (!rec?.events?.length) return []
  const now = Date.now()
  return rec.events.filter((e) => now - e.at <= windowMs).sort((a, b) => b.at - a.at)
}

// 调度用：最早到期时点（毫秒）。只读落盘快照，超过 TTL 视为未知。
function creditExpiryHint(cookie) {
  const rec = loadCreditLedger()[identityOf(cookie)]
  if (!rec || Date.now() - (Number(rec.at) || 0) > CREDIT_HINT_TTL_MS) return null
  let best = null
  for (const key of Object.keys(rec.batches || {})) {
    const ms = Date.parse(key)
    if (!Number.isFinite(ms) || ms <= Date.now()) continue
    if (best === null || ms < best) best = ms
  }
  return best
}

function claimDeniedInfo(cookie) {
  loadClaimDenials()
  const hit = claimDeniedAt.get(identityOf(cookie))
  if (!hit) return null
  const now = Date.now()
  const active = [...hit.keys].filter(([, v]) => now - v.at <= CLAIM_DENIAL_TTL_MS)
  if (!active.length) return null
  active.sort((a, b) => b[1].at - a[1].at)
  return { keys: active.map(([k]) => k), code: active[0][1].code }
}

// 只领不花：签到 + 上游已判 claimable 的一次性任务。不发起任何新对话（那会花智点）。
// v37：与手动签到/24h 补领共用账号锁，防止多个入口同时 claim。
async function tryRecoverCredits(cookie, base = BASE) {
  const result = await withCheckinLock(cookie, () => tryRecoverCreditsLocked(cookie, base))
  if ((result?.outcome === "failed" || result?.outcome === "inactive") && result?.bonus === undefined) {
    return { bonus: 0, denied: false, message: "该账号签到/任务进行中，本次跳过自动补领" }
  }
  return result
}
async function tryRecoverCreditsLocked(cookie, base = BASE) {
  const id = identityOf(cookie)
  loadRecoveryState()
  if (Date.now() - (recoveryAt.get(id) || 0) < RECOVERY_COOLDOWN_MS) {
    // v8：冷却期内也别把「领取被拒」忘掉，否则后续提示会退化成「都已领完」。
    const known = claimDeniedInfo(cookie)
    return { bonus: 0, denied: Boolean(known), message: known ? `自动领取此前已被上游拒绝（${known.code}：${known.keys.join("/")}）` : "" }
  }
  setRecoveryAttempt(id, Date.now())
  let bonus = 0
  const got = []
  try {
    let taskBase = base
    let tasks = await listTasks(cookie, taskBase)
    if (!tasks && taskBase !== KDOCS_BASE) { taskBase = KDOCS_BASE; tasks = await listTasks(cookie, taskBase) }
    if (!tasks) return { bonus: 0, message: "" }
    const daily = tasks.find((task) => task?.task_key === "daily_check_in")
    const deniedKeys = claimDeniedKeys(cookie)
    if (daily && daily.status !== "claimed" && !deniedKeys.has("daily_check_in")) {
      try {
        const claim = await claimTask(cookie, taskBase, "daily_check_in", claimDate(daily))
        // 只认本次领取响应明确给出的奖励；daily.reward_amount 是任务标价，幂等回放不能据此虚报新增额度。
        const value = Number(claim?.data?.extra?.today_reward ?? claim?.data?.reward_amount ?? 0)
        if (value > 0) { bonus += value; got.push("每日签到") }
      } catch (error) {
        // v8：不再静默吞掉，记下是哪个任务被拒（403 无权限 / 其它异常）
        noteClaimDenied(cookie, "daily_check_in", error)
      }
    }
    for (const task of tasks) {
      if (task?.type !== "one_time" || !task?.task_key || task.status !== "claimable") continue
      // v17：实测早已领过的一次性任务别再打上游（每轮补额度都会白撞一次 403，
      // 既没用又给账号加无效请求画像）。上游列表过期是它的问题，不是可领。
      if (taskDoneKeys(cookie).has(task.task_key) || deniedKeys.has(task.task_key)) continue
      try {
        const claim = await claimTask(cookie, taskBase, task.task_key)
        const value = Number(claim?.data?.reward_amount ?? 0)
        if (value > 0) { bonus += value; got.push(task.task_key); bestEffortState("补领后完成台账", () => noteTaskDone(cookie, task.task_key)) }
      } catch (error) {
        noteClaimDenied(cookie, task.task_key, error)
      }
    }
  } catch (error) {
    console.warn(`[magpie-wps-lingxi] 自动补领失败：${error?.message || error}`)
  }
  if (bonus > 0) {
    balanceCache.delete(id)
    exhaustedUntil.delete(id)
    // v27：只撤销「这次真领到」的那几个 key 的拒绝记录，不再整账号清空
    // （旧版 bonus>0 就 delete 整账号，会把其它仍被拒任务的 6h 冷却一起抹掉）。
    for (const g of got) clearClaimDenied(cookie, g === "每日签到" ? "daily_check_in" : g)
    if (!claimDeniedInfo(cookie)) bestEffortState("补领后历史封阻清理", () => clearClaimBlocked(cookie)) // 全部解除才作废「领不到」历史
  }
  const denial = claimDeniedInfo(cookie)
  return {
    bonus,
    denied: Boolean(denial),
    message: bonus > 0
      ? `已自动领取 ${got.join("/")} +${bonus} 智点`
      : denial
        ? `领取被上游拒绝（${denial.code}：${denial.keys.join("/")}）· 6 小时后可重试，或到任务中心手动领取`
        : "",
  }
}

// ── v7：自动调度——当前账号没额度时，自动改用同供应商下还有额度的账号 ──────
// 宿主把「首选账号」固定交给插件（测试模型、面板用量都是如此），账号智点耗尽后
// 若不换号，面板会一直报 429。别的插件（raccoon）同样直接读宿主的 plugin-auth.json
// 做多账号重试，这里只取同供应商（wps-lingxi / wps-lingxi#<uid>）的 cookie。
const AUTH_STORE_PATH = process.env.MAGPIE_LINGXI_AUTH_STORE || join(homedir(), ".config", "magpie", "plugin-auth.json")
const SIBLING_TTL_MS = 5 * 1000
let siblingAt = 0
let siblingCache = []

function siblingCookies() {
  if (Date.now() - siblingAt < SIBLING_TTL_MS) return siblingCache
  const list = []
  let ok = false
  try {
    if (existsSync(AUTH_STORE_PATH)) {
      const raw = JSON.parse(readFileSync(AUTH_STORE_PATH, "utf8"))
      for (const [key, entry] of Object.entries(raw || {})) {
        if (key !== PROVIDER && !key.startsWith(`${PROVIDER}#`)) continue
        // v7.2：不再拿 access 兜底——那是 JWT，当 Cookie 发出去只会换来一次无效请求。
        const cred = parseCookieInput(entry?.cookie || entry?.metadata?.cookie || "")
        if (cred?.cookie) list.push(cred.cookie)
      }
      ok = true
    } else {
      ok = true // 文件确实不存在：这是可信的「没有兄弟账号」
    }
  } catch {}
  // v7.2：读失败/解析失败不写缓存，下次立刻重试；否则一次 JSON 半写就把调度关掉 5 秒。
  if (ok) { siblingAt = Date.now(); siblingCache = list }
  return list
}

// 挑一个还有额度的兄弟账号（余额最大者）；一个都没有就返回 null，不做猜测。
// 缓存里记着「没额度」的账号可能刚签到/刚补额度还没入账，最多每 5 秒强制重读一次，
// 否则 30 秒的余额缓存会把刚补到的账号挡在调度之外。
const siblingProbeAt = new Map() // identity -> 上次强制重读时间
// v7.1：被风控（PermissionDenied）的账号休整期内不参与调度，也不再拖累首选账号。
const riskUntil = new Map() // identity -> 风控休整截止
// v11：受限状态落盘。原来只在内存 —— 宿主一重启就丢，受限号会被重新选中再白撞一次 403；
// 而且面板与探针不是同一进程，面板看不见「受限」，只显示余额，用户以为额度凭空没了。
const RISK_STATE_FILE = join(STATE_DIR, "lingxi-risk.json")
let riskStateLoaded = false
// v16：本进程明确解除过限制的账号。saveRiskState 会把磁盘上仍有效的条目并回来
// （v9 加这是为了不让一次 CLI 运行抹掉别进程记的号），但那样**删除永远落不了盘**：
// 内存里删掉 → 磁盘条目因为「内存没有」又被写回去。必须显式记住「是我主动清的」。
const riskCleared = new Map() // identity -> clearedAt（代际墓碑，只屏蔽旧风控，不屏蔽后来新记录）
const riskMarkedAt = new Map() // identity -> markedAt

function loadRiskState() {
  refreshIfChanged(RISK_STATE_FILE, () => { riskStateLoaded = false }) // v22
  if (riskStateLoaded) return
  riskStateLoaded = true
  let raw = null
  try { raw = JSON.parse(readFileSync(RISK_STATE_FILE, "utf8")) } catch { return }
  commitStateMtime(RISK_STATE_FILE) // v23
  const now = Date.now()
  for (const [id, v] of Object.entries(raw || {})) {
    // v22：改成按 mtime 增量重读后，必须尊重「本进程主动解除过」——否则别的进程
    // 一写文件，本进程刚清掉的限制就会被磁盘旧条目复活（号又能用了却又被跳过）。
    const markedAt = Number(v?.at) || 0
    if (riskCleared.has(id) && markedAt <= riskCleared.get(id)) continue
    const until = Number(v?.until) || 0
    if (until <= now) continue
    if ((riskUntil.get(id) || 0) >= until) continue
    riskUntil.set(id, until)
    riskMarkedAt.set(id, markedAt)
  }
}

function resetRiskStateFromDisk() {
  riskUntil.clear()
  riskCleared.clear()
  riskMarkedAt.clear()
  riskStateLoaded = false
  loadRiskState()
}
function saveRiskState() {
  return runStateSave(RISK_STATE_FILE, "风控状态", resetRiskStateFromDisk, saveRiskStateUnlocked)
}
function saveRiskStateUnlocked() {
  const now = Date.now()
  const out = {}
  let disk = {}
  try { disk = JSON.parse(readFileSync(RISK_STATE_FILE, "utf8")) || {} } catch {}
  for (const [id, v] of Object.entries(disk)) {
    const until = Number(v?.until) || 0
    const markedAt = Number(v?.at) || 0
    if (until > now && !riskUntil.has(id) && (!riskCleared.has(id) || markedAt > riskCleared.get(id))) out[id] = { at: markedAt, until }
  }
  for (const [id, until] of riskUntil) if (until > now) out[id] = { at: riskMarkedAt.get(id) || now, until }
  persistStateJson(RISK_STATE_FILE, out)
}

function markRisk(cookie, seconds = RISK_REST_S) {
  const id = identityOf(cookie)
  // v11：余额为 0 的号其实是「真耗尽」——cowork_web 平面实测回 CreditInsufficient/403433039，
  // 而 agent-runtime 对耗尽和受限都只回「无权限」。以前一律按风控压 3 小时，
  // 结果签到刚补到额度也被 isRisky 跳过，表现就是「账号老是限流、补了钱也用不上」。
  if (peekBalance(cookie) === 0) { markExhausted(cookie); return }
  const markedAt = Date.now()
  riskUntil.set(id, markedAt + seconds * 1000)
  riskMarkedAt.set(id, markedAt)
  riskCleared.delete(id)
  saveRiskState()
  purgeServedByUid(extractUid(cookie)) // v21：这个号答不了，就不该继续被写成别人的代答者
}
function isRisky(cookie) {
  loadRiskState()
  const id = identityOf(cookie)
  const until = riskUntil.get(id) || 0
  if (until <= Date.now()) return false
  // v16：限制是**临时**的（实测 uid 1934535685 被压 3 小时期间，上游其实早已放行，
  // 12 个模型全 200）。只等 TTL 到点会让一个能用的号白白闲置几小时，而且因为
  // 调度一直跳过它，永远等不到「成功对话」来清标记 —— 死锁。
  // 所以：账上还有智点的受限号，每 RISK_RECHECK_MS 放行一次真实请求做复检；
  // 成功 → noteSuccess 清标记；仍被拒 → markRisk 重新计时。节流保证不会反复撞上游。
  const last = riskProbeAt.get(id) || 0
  // v27：余额未知时先补一次便宜的余额读取，本轮不放行真实对话复检。
  // 旧版「未知即放行」会让新进程对一批受限号盲发付费请求（每号每 10 分钟一发），
  // 是「没在用模型也掉智点」的来源之一。余额读到 >0 后下一轮才复检。
  const bal = peekBalance(cookie)
  if (bal === null) { void cachedBalance(cookie, BASE).catch(() => {}); return true }
  if (RISK_RECHECK_MS > 0 && Date.now() - last >= RISK_RECHECK_MS && bal !== 0) {
    riskProbeAt.set(id, Date.now())
    return false
  }
  return true
}
function riskRemainingMin(cookie) {
  loadRiskState()
  const until = riskUntil.get(identityOf(cookie)) || 0
  return until > Date.now() ? Math.max(1, Math.round((until - Date.now()) / 60000)) : 0
}

// 纯本地风控冷却截止读取：不走 isRisky 的复检放行与余额读取副作用，0 次上游请求。
function riskCooldownUntilMs(cookie) {
  try { loadRiskState() } catch {}
  return Number(riskUntil.get(identityOf(cookie)) || 0) || 0
}

// 付费/消耗智点任务统一门禁：风控冷却、领奖受限台账、智点余额任一不满足即拒绝。
async function checkPaidTaskAllowed(cookie, base = BASE) {
  try {
    if (riskCooldownUntilMs(cookie) > Date.now() || isRisky(cookie)) {
      return { ok: false, reason: "risk", note: "账号处于风控冷却期，跳过付费任务" }
    }
  } catch {}
  try {
    const blockedInfo = claimBlockedInfo(cookie)
    const deniedKeys = claimDeniedKeys(cookie)
    if (blockedInfo || (deniedKeys && deniedKeys.size > 0)) {
      return { ok: false, reason: "claim-blocked", note: "账号领奖权限受限（403 台账），为避免白烧智点跳过付费任务" }
    }
  } catch {}
  try { if (isExhausted(cookie)) return { ok: false, reason: "no-credit", note: "账号智点休整中，跳过付费任务" } } catch {}
  let bal = peekBalance(cookie)
  if (bal === null) {
    try { bal = await balanceTotal(cookie, base || BASE) } catch { bal = null }
    if (bal !== null && Number.isFinite(Number(bal))) balanceCache.set(identityOf(cookie), { at: Date.now(), value: Number(bal) })
  }
  const minBal = Math.max(1, Number(process.env.MAGPIE_LINGXI_MIN_TASK_BALANCE || 20) || 20)
  if (bal === null || Number(bal) < minBal) {
    return { ok: false, reason: "no-credit", note: `账号智点不足（当前 ${bal === null ? "读不到" : Number(bal)}，需至少 ${minBal}），跳过付费任务`, balance: bal }
  }
  return { ok: true, balance: Number(bal) }
}

// v18：自动调度换号后，宿主用量日志和面板都把请求记在**原账号**名下。
// 实测：uid 1935454317 被上游限制、2,500 智点一分没动，可它名下记着十几条 status 200；
// 真正答题的是 uid 1936674510（同期 1,338 → 1,129）。用户因此两次以为「额度显示错了」。
// 插件改不了宿主的日志字段，但可以把「谁实际代答」落盘，让面板自己说出来。
const SERVED_BY_FILE = join(STATE_DIR, "lingxi-served-by.json")
const SERVED_BY_TTL_MS = Math.max(60000, Number(process.env.MAGPIE_LINGXI_SERVED_BY_TTL_MS ?? 2 * 60 * 60 * 1000) || 2 * 60 * 60 * 1000)
const servedBy = new Map() // identity -> { by: uid, at: ms }
// v21：挑中的代答号先记这里，等它真答成功再落盘（同进程内有效，10 分钟自动丢弃）
const pendingServe = new Map() // originalIdentity -> { original, actual, at }
const servedByCleared = new Map() // identity -> clearedAt（代际墓碑）
let servedByLoaded = false

function loadServedBy() {
  refreshIfChanged(SERVED_BY_FILE, () => { servedByLoaded = false }) // v22
  if (servedByLoaded) return
  servedByLoaded = true
  let raw = null
  try { raw = JSON.parse(readFileSync(SERVED_BY_FILE, "utf8")) } catch { return }
  commitStateMtime(SERVED_BY_FILE) // v23
  servedBy.clear()
  const now = Date.now()
  for (const [id, v] of Object.entries(raw || {})) {
    const at = Number(v?.at) || 0
    if (servedByCleared.has(id) && at <= servedByCleared.get(id)) continue
    if (at > (servedByCleared.get(id) || 0)) servedByCleared.delete(id)
    const by = String(v?.by || "")
    if (!by || now - at > SERVED_BY_TTL_MS) continue
    if ((servedBy.get(id)?.at || 0) >= at) continue
    servedBy.set(id, { by, at })
  }
}

function resetServedByFromDisk() {
  servedBy.clear()
  servedByCleared.clear()
  servedByLoaded = false
  loadServedBy()
}
function saveServedBy() {
  return runStateSave(SERVED_BY_FILE, "代答归因状态", resetServedByFromDisk, saveServedByUnlocked, { critical: false })
}
function saveServedByUnlocked() {
  const now = Date.now()
  const out = {}
  let disk = {}
  try { disk = JSON.parse(readFileSync(SERVED_BY_FILE, "utf8")) || {} } catch {}
  // 与 risk 状态同样的坑：磁盘旧记录要并回来（别进程写的不能抹），
  // 但「我主动清的」必须真的删掉，否则删除永远落不了盘。
  for (const [id, v] of Object.entries(disk)) {
    const at = Number(v?.at) || 0
    if (v?.by && now - at <= SERVED_BY_TTL_MS && !servedBy.has(id) && (!servedByCleared.has(id) || at > servedByCleared.get(id))) out[id] = { by: String(v.by), at }
  }
  for (const [id, v] of servedBy) if (now - v.at <= SERVED_BY_TTL_MS) out[id] = v
  persistStateJson(SERVED_BY_FILE, out)
}

// v21：uid → 是否正被上游限制。用于清掉「把受限号写成代答者」的脏记录。
// 5 秒内的重复查询走缓存，避免面板每行都重算 14 个 identity。
let uidRiskCache = { at: 0, set: new Set() }
function isUidRisky(uid) {
  if (!uid) return false
  const now = Date.now()
  if (now - uidRiskCache.at > 5000) {
    loadRiskState()
    const set = new Set()
    for (const c of siblingCookies()) {
      const id = identityOf(c)
      if ((riskUntil.get(id) || 0) > now) { const u = extractUid(c); if (u) set.add(u) }
    }
    uidRiskCache = { at: now, set }
  }
  return uidRiskCache.set.has(String(uid))
}

function purgeServedByUid(uid) {
  if (!uid) return
  loadServedBy()
  let hit = false
  for (const [id, v] of [...servedBy]) {
    if (String(v?.by) !== String(uid)) continue
    servedBy.delete(id); servedByCleared.set(id, Date.now()); hit = true
  }
  if (hit) saveServedBy()
  uidRiskCache = { at: 0, set: new Set() }
}

function noteServedBy(originalCookie, actualCookie) {
  const id = identityOf(originalCookie)
  const by = extractUid(actualCookie)
  if (!by || by === extractUid(originalCookie)) return
  servedBy.set(id, { by, at: Date.now() })
  servedByCleared.delete(id)
  saveServedBy()
}

function clearServedBy(cookie) {
  const id = identityOf(cookie)
  loadServedBy()
  if (servedBy.delete(id)) { servedByCleared.set(id, Date.now()); saveServedBy() }
}

function servedByInfo(cookie) {
  loadServedBy()
  const v = servedBy.get(identityOf(cookie))
  if (!v || Date.now() - v.at > SERVED_BY_TTL_MS) return null
  // v21：v18 在「挑中」时就落盘，磁盘上可能残留把受限号写成代答者的旧记录
  // （实测面板出现过「王靖 由 uid 1935454317 代答」，而那个号根本答不了）。
  // 新逻辑已不会产生这种记录，这里再把历史脏记录就地清掉，面板不必等下一次 403。
  if (isUidRisky(v.by)) {
    if (servedBy.delete(identityOf(cookie))) { servedByCleared.set(identityOf(cookie), Date.now()); saveServedBy() }
    return null
  }
  return { by: v.by, minAgo: Math.max(0, Math.round((Date.now() - v.at) / 60000)) }
}

// v11：宿主「测试模型」只测被设为首选的那个账号。首选号没钱时，别的号有钱也测不通 ——
// 这是宿主行为，插件改不了，但必须在面板里说清楚，否则用户以为插件坏了。
// local patch: host-global logins.json stays in host config dir (read-only)
const LOGINS_PATH = join(process.env.MAGPIE_LINGXI_HOST_CFG_DIR || process.env.MAGPIE_CONFIG_DIR || join(homedir(), ".config", "magpie"), "logins.json") // v31：隔离测试不得写宿主真实登录历史
let firstUidCache = { at: 0, uid: "" }
function firstAccountUid() {
  if (Date.now() - firstUidCache.at < 30000) return firstUidCache.uid
  let uid = ""
  try {
    const list = JSON.parse(readFileSync(LOGINS_PATH, "utf8"))
    for (const e of Array.isArray(list) ? list : []) {
      if (e?.first !== true || !String(e?.agent || "").includes(PROVIDER)) continue
      // v18：logins.json 的 `user` 存的是 **accountId**，不是 uid。
      // 原来直接把它当 uid 和 extractUid(cookie) 比 —— 两者永远不相等，
      // 于是「本号是首选」分支从来没触发过，连真正的首选号也被面板说成「不是首选」。
      // 这里用 home（= auth store 的键）回查真实 uid；查不到再退回原值。
      const home = String(e?.home || "")
      try {
        const store = JSON.parse(readFileSync(AUTH_STORE_PATH, "utf8"))
        const meta = store?.[home]?.metadata || {}
        uid = String(meta.uid || extractUid(store?.[home]?.cookie || meta.cookie || "") || "")
      } catch {}
      if (!uid) uid = String(e?.user || "")
      break
    }
  } catch {}
  firstUidCache = { at: Date.now(), uid }
  return uid
}

// v7.3：并发分散。宿主并发 4 时，原来 4 条请求都挑「余额最大」的同一个账号，
// 压力全压在一个账号上（上游按账号限流）。这里给被选中的账号记一个短租约，
// 选择时优先挑在途最少的，平手再比余额。租约自动过期，不需要改请求生命周期。
const SIBLING_LEASE_MS = Math.max(1000, Number(process.env.MAGPIE_LINGXI_LEASE_MS ?? 20000) || 20000)
const siblingLeaseUntil = new Map() // identity -> [租约到期时间]
function leaseCount(id) {
  const now = Date.now()
  const list = (siblingLeaseUntil.get(id) || []).filter((t) => t > now)
  if (list.length) siblingLeaseUntil.set(id, list); else siblingLeaseUntil.delete(id)
  return list.length
}
function takeLease(id) {
  const list = (siblingLeaseUntil.get(id) || []).filter((t) => t > Date.now())
  list.push(Date.now() + SIBLING_LEASE_MS)
  siblingLeaseUntil.set(id, list)
}

async function pickUsableCookie(cookie, base = BASE, tried = new Set(), attemptId = "") {
  if (process.env.MAGPIE_LINGXI_NO_AUTOSCHEDULE === "1") return null
  const seen = new Set([...tried, identityOf(cookie)])
  const pool = []
  for (const c of siblingCookies()) {
    const id = identityOf(c)
    if (seen.has(id)) continue // v7.1：同一账号多条凭据去重
    seen.add(id)
    if (isRisky(c)) continue
    if (isExhausted(c) && !isPendingGrant(c)) continue // v7.1：已判耗尽的账号休整期内跳过
    pool.push(c)
  }
  // v7.1：并行读余额，避免 6 个账号串行查询拖慢首包。
  const values = await Promise.all(pool.map((c) => siblingValue(c, base)))
  let best = null
  let bestValue = 0
  let bestLoad = Infinity
  let bestUrgent = 1
  let bestHint = Infinity
  const now = Date.now()
  pool.forEach((c, i) => {
    const v = values[i]
    if (v === null || v <= 0) return
    const load = leaseCount(identityOf(c))
    // v13：72 小时内要到期的智点优先花掉（到期整条作废，攒着等于扔）。
    // 提示来自落盘快照，不额外打上游；没有提示的号一律按「不急」处理。
    const hint = creditExpiryHint(c)
    const urgent = hint !== null && hint - now <= EXPIRY_URGENT_MS ? 0 : 1
    const effHint = hint === null ? Infinity : hint
    // v7.3：先比在途条数，把请求摊到多个有额度的账号上；
    // 同等在途时先花快过期的，再比余额。
    if (load < bestLoad
        || (load === bestLoad && urgent < bestUrgent)
        || (load === bestLoad && urgent === bestUrgent
            && (urgent === 0 ? effHint < bestHint : v > bestValue))) {
      best = c; bestValue = v; bestLoad = load; bestUrgent = urgent; bestHint = effHint
    }
  })
  if (best) {
    takeLease(identityOf(best))
    // v21：以前在这里就写「由 X 代答」——但此刻只是**挑中**了 X，它照样可能 403/429。
    // 真实面板上就出现过「王靖 由 uid 1935454317 代答」，而那个号是被上游限制、根本答不了的。
    // 改成先记待确认，等 X 真的答成功（noteSuccess）再落盘归因。
    const now = Date.now()
    for (const [k, v] of pendingServe) if (now - v.at > 10 * 60 * 1000) pendingServe.delete(k)
    pendingServe.set(`${identityOf(cookie)}|${attemptId || "legacy"}`, { original: cookie, actual: best, at: now, attemptId })
  }
  return best
}

async function siblingValue(candidate, base) {
  const id = identityOf(candidate)
  let value = peekBalance(candidate)
  if (value !== null && value <= 0 && Date.now() - (siblingProbeAt.get(id) || 0) >= 5000) {
    siblingProbeAt.set(id, Date.now())
    try {
      const fresh = await balanceTotal(candidate, base)
      if (fresh !== null) {
        balanceCache.set(id, { at: Date.now(), value: fresh })
        value = fresh
      }
    } catch {}
  }
  if (value === null) {
    try { value = await cachedBalance(candidate, base) } catch { value = null }
  }
  return value
}

// 额度错误的最终处置（异步路径）：交给宿主的 429 响应。
async function quotaResponse(cookie, base, detail = "") {
  const balance = await cachedBalance(cookie, base)
  // v6.2：入账窗口内无论余额读成 0 还是读不到（缓存刚被清、后台补读还没落地），
  // 都只给 20 秒短休整——不判真耗尽，也不落到 5 分钟临时限额。
  if (isPendingGrant(cookie) && (balance === null || balance <= 0)) {
    return quotaRecoveredResponse("签到/任务奖励刚领取", 20)
  }
  if (balance !== null && balance <= 0) {
    const rec = await tryRecoverCredits(cookie, base)
    if (rec.bonus > 0) {
      // v6：上游约 10-12 秒后才入账，此刻读余额仍是 0；按「已补额度」处理，
      // 短按住并后台补读余额，宿主 20 秒后重试即可用上，而不是再判一次真耗尽。
      noteCreditsChanged(cookie, base, undefined, 20)
      return quotaRecoveredResponse(rec.message, 20)
    }
    markExhausted(cookie)
    const said = `WPS 灵犀智点已耗尽（余额 0）。${rec.denied ? `自动领取被上游挡在客户端侧：${rec.message}` : rec.message || "签到与可领任务都已领完"}。该账号休整 ${Math.round(EXHAUSTED_REST_S / 60)} 分钟，期间自动路由到其他账号；补充智点后自动恢复`
    return new Response(
      JSON.stringify({ error: { message: said, type: "insufficient_quota", code: "insufficient_quota", resets_at: Math.ceil(Date.now() / 1000) + EXHAUSTED_REST_S } }),
      { status: 429, headers: { "Content-Type": "application/json", "Retry-After": String(EXHAUSTED_REST_S), "X-Magpie-Sign-In": "kept" } },
    )
  }
  const said = `WPS 灵犀上游临时限额（余额 ${balance === null ? "未知" : balance} 智点仍在，实测稍后重试即可成功）；该账号休整 ${Math.round(TEMP_CAP_REST_S / 60)} 分钟后自动重试，登录态正常${detail ? `（上游原文：${String(detail).slice(0, 80)}）` : ""}`
  return new Response(
    JSON.stringify({ error: { message: said, type: "rate_limit_error", code: "temporary_cap", resets_at: Math.ceil(Date.now() / 1000) + TEMP_CAP_REST_S } }),
    { status: 429, headers: { "Content-Type": "application/json", "Retry-After": String(TEMP_CAP_REST_S), "X-Magpie-Sign-In": "kept" } },
  )
}

// 流式路径只能同步判定：按缓存余额分流；未知时按临时限额短休整并后台补查余额。
function quotaFrameSync(cookie, detail = "") {
  const balance = peekBalance(cookie)
  // v6.2：入账窗口内即使缓存余额读不到（刚清缓存、后台补读还没落地）也只给 20 秒短休整，
  // 不能落到 5 分钟临时限额。
  if (isPendingGrant(cookie) && (balance === null || balance <= 0)) {
    return {
      message: "WPS 灵犀签到/任务奖励入账中（约 10 秒），20 秒后自动重试",
      type: "rate_limit_error",
      code: "temporary_cap",
      resets_at: Math.ceil(Date.now() / 1000) + 20,
    }
  }
  if (balance !== null && balance <= 0) {
    const id = identityOf(cookie)
    const triedRecently = Date.now() - (recoveryAt.get(id) || 0) < RECOVERY_COOLDOWN_MS
    if (!triedRecently) {
      // v6：流式路径不能等；后台只领不花地补额度（签到 + 已 claimable 任务），
      // 补到就清缓存/短按住并让宿主 60 秒后重试，而不是直接判真耗尽休整。
      void tryRecoverCredits(cookie)
        .then((rec) => {
          if (rec.bonus > 0) noteCreditsChanged(cookie, BASE, undefined, 20)
        })
        .catch(() => {})
      const known = claimDeniedInfo(cookie)
      return {
        message: known
          ? `WPS 灵犀智点已耗尽（余额 0），且自动领取被上游拒绝（${known.code}）：需在灵犀客户端或网页任务中心手动领；60 秒后自动重试`
          : "WPS 灵犀智点已耗尽（余额 0），正在后台尝试补领（签到/可领任务）；60 秒后自动重试",
        type: "rate_limit_error",
        code: "temporary_cap",
        resets_at: Math.ceil(Date.now() / 1000) + 60,
      }
    }
    markExhausted(cookie)
    const known = claimDeniedInfo(cookie)
    return { message: `WPS 灵犀智点已耗尽（余额 0，${known ? `自动领取被上游拒绝（${known.code}），需在灵犀客户端或网页任务中心手动领` : "签到与可领任务都已领完"}）；该账号休整 ${Math.round(EXHAUSTED_REST_S / 60)} 分钟，期间自动路由到其他账号`, type: "insufficient_quota", code: "insufficient_quota", resets_at: Math.ceil(Date.now() / 1000) + EXHAUSTED_REST_S }
  }
  if (balance === null) void cachedBalance(cookie).catch(() => {})
  return { message: `WPS 灵犀上游临时限额（余额 ${balance === null ? "未知" : balance} 智点仍在）；该账号休整 ${Math.round(TEMP_CAP_REST_S / 60)} 分钟后自动重试${detail ? `（上游原文：${String(detail).slice(0, 80)}）` : ""}`, type: "rate_limit_error", code: "temporary_cap", resets_at: Math.ceil(Date.now() / 1000) + TEMP_CAP_REST_S }
}

function isInvalidArgument(error) {
  return Number(error?.status) === 400 &&
    String(error?.upstreamCode || "").toLowerCase() === "invalidargument"
}

function chatErrorCode(error) {
  if (["invalid_request", "unsupported_request", "tool_call_protocol_error", "context_length_exceeded"].includes(error?.code)) return error.code
  if (isAuditError(error)) return "audit_blocked"
  if (isQuotaError(error)) return "insufficient_quota"
  if (isPermissionDenied(error)) return error.upstreamCode
  if (isInvalidArgument(error)) return error.upstreamCode
  if (Number(error?.status) === 429) return "rate_limit_error"
  return "upstream_error"
}

async function postJson(url, cookie, base, body, signal, extra = {}) {
  const response = await fetch(url, {
    method: "POST",
    headers: agentHeaders(cookie, base, extra),
    body: JSON.stringify(body ?? {}),
    signal,
  })
  const text = await response.text().catch(() => "")
  let payload = {}
  try { payload = text ? JSON.parse(text) : {} } catch { payload = { message: text } }
  if (!response.ok) {
    const detail = envelopeError(payload) || textOfPayload(payload) || text.slice(0, 200)
    const upstreamCode = upstreamErrorCode(payload)
    const hint = response.status === 401 ? "（WPS 登录态已失效，请重新粘贴 Cookie）" : ""
    const error = new Error(`WPS 灵犀上游返回 ${response.status}${hint}${detail ? `：${detail}` : ""}`)
    error.status = response.status
    if (response.status === 429) { const ra = response.headers.get("retry-after"); if (ra) error.retryAfter = ra }
    if (upstreamCode) error.upstreamCode = upstreamCode
    if (isAuditError(payload)) error.code = "audit_blocked"
    if (isQuotaExhaustedText(detail)) error.code = "insufficient_quota"
    throw error
  }
  const envelope = envelopeError(payload) || (isAuditError(payload) ? textOfPayload(payload) || "AuditFailed" : "")
  if (envelope) {
    const error = new Error(`WPS 灵犀上游返回错误：${envelope}`)
    error.status = response.status
    if (isAuditError(payload)) error.code = "audit_blocked"
    throw error
  }
  return payload
}

async function createCoworkSession(base, cookie, signal, extra = {}) {
  const payload = await postJson(`${base}${AGENT_SESSIONS_PATH}`, cookie, base, {
    session_type: "cowork_client",
    agent_version: 2,
    ...extra,
    env: {
      // local patch: 不上报设备指纹/本机用户名/本机临时目录（去指纹直连）
      device_name: "LingxiClient",
      work_space_dir: "",
    },
  }, signal)
  const id = String(payload?.data?.session_id ?? "").trim()
  if (!id) throw new Error("灵犀未返回 session_id")
  return id
}

async function createCreditsRun(base, cookie, sessionId, model, title, signal, { currentMode, clientType } = {}) {
  const payload = await postJson(`${base}${AGENT_RUNS_PATH}`, cookie, base, {
    client_request_id: requestId(),
    session_id: sessionId,
    model_provider: "lingxi",
    model_id: model,
    ...(clientType ? { client_type: clientType } : {}),
    agent_input: {
      text: title,
      files: [],
      file_ids: [],
      expect_model: model,
      refs: [],
      permission_mode: "default",
      current_mode: currentMode || "agent",
      browser_plugin_enabled: false,
    },
  }, signal)
  const id = String(payload?.data?.run_id ?? "").trim()
  if (!id) throw new Error("灵犀未返回 run_id")
  return { runId: id, groupId: String(payload?.data?.group_id ?? id) }
}

async function ensureRun(cookie, key, model, title, signal, extra = {}, runExtra = {}, cache = true) {
  const hit = cache ? runs.get(key) : null
  if (hit && Date.now() - hit.at < RUN_TTL_MS) return hit
  // v30：宿主不给 signal 时也要给建 session/run 加上 30s 超时，避免上游挂起卡死对话。
  const linked = linkedTimeoutSignal(signal, 30000)
  let lastError
  // 先试 wps.cn（reference 实测的平面），404/401 再回落登录用的 kdocs 域名。
  try {
  for (const base of [BASE, KDOCS_BASE]) {
    try {
      const sessionId = await createCoworkSession(base, cookie, linked.signal, extra)
      const { runId, groupId } = await createCreditsRun(base, cookie, sessionId, model, title, linked.signal, runExtra)
      const run = { base, sessionId, runId, groupId, at: Date.now() }
      if (cache) runs.set(key, run)
      return run
    } catch (error) {
      if (isAuditError(error) || isPermissionDenied(error)) throw error
      // 仅明确的 404/401 换域；500/429/参数错误不得在另一域重复建 session/run。
      if (![401, 404].includes(Number(error?.status))) throw error
      lastError = error
    }
  }
  } finally { linked.done() }
  throw lastError ?? new Error("WPS 灵犀未能建立会话")
}

const byteLength = (text) => Buffer.byteLength(String(text ?? ""), "utf8")

// 按字节切，不能按字符切：中文一个字 3 字节，按字符切会超限 3 倍。
function sliceBytes(text, maxBytes, fromEnd = false) {
  if (maxBytes <= 0) return ""
  let lo = 0
  let hi = text.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    const piece = fromEnd ? text.slice(text.length - mid) : text.slice(0, mid)
    if (byteLength(piece) <= maxBytes) lo = mid
    else hi = mid - 1
  }
  return fromEnd ? text.slice(text.length - lo) : text.slice(0, lo)
}

function headTailBytes(text, limit) {
  const headBytes = Math.floor(limit * 0.6)
  const tailBytes = limit - headBytes
  return `${sliceBytes(text, headBytes)}\n…[本条消息过长，已截断（原 ${byteLength(text)} 字节）]…\n${sliceBytes(text, tailBytes, true)}`
}

function elideMessage(message) {
  const content = message?.content
  if (typeof content === "string") {
    return byteLength(content) > MAX_MESSAGE_BYTES
      ? { ...message, content: headTailBytes(content, MAX_MESSAGE_BYTES) }
      : message
  }
  if (Array.isArray(content)) {
    let changed = false
    const parts = content.map((part) => {
      if (part && typeof part.text === "string" && byteLength(part.text) > MAX_MESSAGE_BYTES) {
        changed = true
        return { ...part, text: headTailBytes(part.text, MAX_MESSAGE_BYTES) }
      }
      return part
    })
    return changed ? { ...message, content: parts } : message
  }
  return message
}

function stubToolMessage(message) {
  const originalBytes = byteLength(JSON.stringify(message?.content ?? ""))
  return { ...message, content: `[较早的工具结果已省略（原 ${originalBytes} 字节）；tool_call_id 与调用关系保留]` }
}

const modelContextById = new Map(DEFAULT_MODELS.map((m) => [m.id, { context: m.context, max_new_tokens: m.max_new_tokens }]))
function promptBudgetForModel(model, body = {}) {
  const info = modelContextById.get(model)
  const context = Number(info?.context) || 0
  if (!context) return MAX_PROMPT_BYTES
  const requestedOutput = Number(body?.base_llm_arguments?.max_tokens ?? body?.max_output_tokens ?? body?.max_tokens) || 0
  const defaultOutput = Number(info?.max_new_tokens) || 65536
  const outputReserve = Math.min(requestedOutput > 0 ? requestedOutput : defaultOutput, Math.floor(context / 4))
  const usableTokens = Math.max(32768, context - outputReserve)
  // 3 字节/token 是混合中英文的保守预算，并留出输出/推理和上游附加协议空间。
  // 这不是对上游 token 计数器的精确替代；极端内容仍可能由上游拒绝。
  return Math.max(MAX_PROMPT_BYTES, usableTokens * 3)
}

// 上游按 token 限量，超了整轮 400。这里按字节保守裁剪：
//   1. 先掐长条（单条超 MAX_MESSAGE_KB 的掐头去尾）；
//   2. 还超就从最老的一端整条丢，但开头的 system 消息一律保留（工具协议和 agent 指令在里面）；
//   3. 丢完如果头一条是 tool 结果，继续丢 —— tool_calls 和它的结果必须成对，孤儿结果会被上游拒。
function fitAgentBody(body, model = body?.model) {
  if (!Array.isArray(body.messages)) return { dropped: 0, elided: 0 }
  const promptBytes = promptBudgetForModel(model, body)
  const fixed = byteLength(JSON.stringify({ ...body, messages: [] }))
  const sizeOf = (list) => fixed + list.reduce((sum, m) => sum + byteLength(JSON.stringify(m)), 0)

  let elided = 0
  let stubbed = 0
  if (sizeOf(body.messages) > promptBytes) {
    // v37：优先把最老的工具结果替换成占位，保留 tool_call_id 和最近 3 条；
    // 不切割 JSON 工具结果，也不牺牲最新用户意图。
    const toolIndexes = body.messages.map((m, i) => m?.role === "tool" ? i : -1).filter((i) => i >= 0)
    const protectedTools = new Set(toolIndexes.slice(-3))
    for (const index of toolIndexes) {
      if (protectedTools.has(index) || sizeOf(body.messages) <= promptBytes) continue
      if (byteLength(JSON.stringify(body.messages[index]?.content ?? "")) <= 256) continue
      const next = [...body.messages]
      next[index] = stubToolMessage(next[index])
      body.messages = next
      stubbed++
    }
    const lastUserIndex = body.messages.map((m, i) => m?.role === "user" ? i : -1).filter((i) => i >= 0).at(-1) ?? -1
    if (sizeOf(body.messages) > promptBytes) {
      const next = body.messages.map((m, i) => (m?.role === "system" || m?.role === "tool" || i === lastUserIndex) ? m : elideMessage(m))
      elided = next.reduce((n, m, i) => n + (m === body.messages[i] ? 0 : 1), 0)
      if (elided) body.messages = next
    }
  }
  if (sizeOf(body.messages) <= promptBytes) return { dropped: 0, elided, stubbed }
  if (body.messages.length <= 1) {
    return { dropped: 0, elided, stubbed, error: "请求体或单条消息过大，截断后仍超过上限，已拒绝发送" }
  }

  const sizes = body.messages.map((m) => byteLength(JSON.stringify(m)))
  let total = fixed + sizes.reduce((a, b) => a + b, 0)
  let head = 0
  while (head < body.messages.length - 1 && body.messages[head]?.role === "system") head++
  let start = head
  while (total > promptBytes && start < body.messages.length - 1) {
    total -= sizes[start]
    start++
  }
  while (start < body.messages.length - 1 && body.messages[start]?.role === "tool") {
    total -= sizes[start]
    start++
  }

  // 标记本身也占字节，得算进去；不够就再多丢一条，直到真的装得下。
  const note = (count) => ({
    role: "system",
    content: `[历史已压缩：更早的 ${count} 条消息被省略${stubbed ? `，${stubbed} 条旧工具结果已占位` : ""}（模型 ${model || "unknown"} 的请求预算 ${Math.round(promptBytes / 1024)}KB）]`,
  })
  const fits = (list) => fixed + list.reduce((sum, m) => sum + byteLength(JSON.stringify(m)), 0) <= promptBytes

  while (start - head > 0) {
    const candidate = [...body.messages.slice(0, head), note(start - head), ...body.messages.slice(start)]
    if (fits(candidate)) {
      body.messages = candidate
      return { dropped: start - head, elided, stubbed }
    }
    if (start >= body.messages.length - 1) break
    start++
    while (start < body.messages.length - 1 && body.messages[start]?.role === "tool") start++
  }
  return { dropped: 0, elided, stubbed, error: "请求体在省略历史后仍超过上限，已拒绝发送" }
}

// v14：agent-runtime 只接受**字符串** content。Responses API 形态的
// content: [{type:"text",text:"…"}] 会被上游回 400 InvalidArgument「参数错误」。
// 实测控制变量（probe-content-shape.mjs，同账号同模型同 messages 路径）：
//   字符串 content → 200；数组 content → 400。
// 所以纯文本数组在这里拍平成字符串；含图片等非文本部件的数组保持原样（不改多模态行为）。
function flattenTextContent(messages) {
  if (!Array.isArray(messages)) return messages
  return messages.map((m) => {
    const c = m?.content
    if (!Array.isArray(c) || !c.length) return m
    if (!c.every((p) => p && typeof p === "object" && p.type === "text" && typeof p.text === "string")) return m
    return { ...m, content: c.map((p) => p.text).join("") }
  })
}

// v1.0.4 角色序列归一化（根治串台根因）：
// Anthropic 协议里的 <system-reminder>（Output Style / hook 提示 / 背景通知）转成 OpenAI Chat 后变成大量夹在中间的
// role:"system" 消息，甚至成为最后一条消息（如 "Concise output style is active..."）。
// 灵犀 agent-runtime 是 Agent 会话运行时而非纯 Chat API，遇到「末尾是 system 指令、中间多段 system 角色」会把末条
// system 指令当成当前提问去即兴作答（实测冒出康熙/鳌拜、曹操谋士、ChatGPT/Codex 等与编程任务完全无关的长篇问答）。
// 修复规则（对齐 Anthropic 原生语义）：
//   1. 开头连续的 system/developer 合并为唯一一条 leading system；
//   2. 其余非首位的 system/developer 一律改写为 role:"user"，文本内容包进 <system-reminder> 标签；
//   3. 相邻同角色（user/assistant 纯文本）合并不强制，但确保末尾若为非工具调用的 assistant 时补一条 user 接续指令。
function normalizeLingxiMessages(messages) {
  if (!Array.isArray(messages) || !messages.length) return messages
  const out = []
  let leadingDone = false
  const textOfContent = (c) => {
    if (typeof c === "string") return c
    if (Array.isArray(c)) return c.map((p) => (p && typeof p.text === "string" ? p.text : "")).filter(Boolean).join("\n")
    return ""
  }
  for (const raw of messages) {
    if (!raw || typeof raw !== "object") continue
    const role = raw.role
    if (role === "system" || role === "developer") {
      if (!leadingDone && out.length === 0) {
        out.push({ role: "system", content: raw.content })
        // keep subsequent contiguous leading system as separate entries until first non-system, handled below
        continue
      }
      // check if all preceding are still leading system (no user/assistant/tool yet)
      const onlyLeadingSystem = out.every((m) => m.role === "system")
      if (onlyLeadingSystem) {
        // merge consecutive leading system blocks into one system message to avoid multiple system roles
        const prevText = textOfContent(out[0].content)
        const curText = textOfContent(raw.content)
        out[0] = { ...out[0], content: prevText ? `${prevText}\n\n${curText}` : curText }
        continue
      }
      const t = textOfContent(raw.content)
      const wrapped = t ? `<system-reminder>\n${t}\n</system-reminder>` : "<system-reminder>请继续完成当前任务。</system-reminder>"
      out.push({ ...raw, role: "user", content: wrapped })
      continue
    }
    leadingDone = true
    out.push(raw)
  }
  // Also normalize any non-leading system that slipped in via out[0] only merge edge cases
  let seenNonSystem = false
  const cleaned = []
  for (const m of out) {
    if (m.role === "system") {
      if (!seenNonSystem) { cleaned.push(m); continue }
      const t = textOfContent(m.content)
      cleaned.push({ role: "user", content: `<system-reminder>\n${t}\n</system-reminder>` })
      continue
    }
    seenNonSystem = true
    cleaned.push(m)
  }
  // Ensure the last turn is a user (or tool) turn, never assistant/system
  const last = cleaned[cleaned.length - 1]
  if (last && last.role === "assistant") {
    const hasToolCalls = Array.isArray(last.tool_calls) && last.tool_calls.length > 0
    if (!hasToolCalls) {
      cleaned.push({ role: "user", content: "请根据以上上下文与工具结果继续回答。" })
    }
  }
  return cleaned
}

function buildAgentBody(body, model) {
  const { tools } = filterTools(body.tools)
  const out = { stream: true, model, messages: normalizeLingxiMessages(flattenTextContent(Array.isArray(body.messages) ? body.messages : [])) }
  if (typeof body.parallel_tool_calls === "boolean") out.parallel_tool_calls = body.parallel_tool_calls
  if (tools.length) {
    out.tools = tools
    if (body.tool_choice != null) out.tool_choice = body.tool_choice
  }
  if (typeof body.temperature === "number") out.temperature = body.temperature
  const rawMt = Number.isInteger(body.max_tokens) && body.max_tokens > 0 ? body.max_tokens
    : (Number.isInteger(body.max_completion_tokens) && body.max_completion_tokens > 0 ? body.max_completion_tokens : 0)
  const mxMt = Number(modelContextById.get(model)?.max_new_tokens) || 0
  const effMt = mxMt > 0 ? (rawMt > 0 ? Math.min(rawMt, mxMt) : 0) : rawMt
  if (effMt > 0) out.base_llm_arguments = { max_tokens: effMt }
  const effort = typeof body.reasoning_effort === "string" ? body.reasoning_effort.trim() : ""
  if (effort) {
    out.reasoning_effort = effort
    out.llm_arguments = { reasoning_effort: effort }
  }
  const promptBytes = promptBudgetForModel(model, out)
  const fitted = LOCAL_BODY_LIMITS ? fitAgentBody(out, model) : { dropped: 0, elided: 0, stubbed: 0 }
  if (fitted.error) {
    const error = new Error(`${fitted.error}（模型 ${model} 当前请求预算 ${Math.round(promptBytes / 1024)}KB；请压缩会话、减少图片或缩短工具结果）`)
    error.status = 413
    error.code = "context_length_exceeded"
    throw error
  }
  if (fitted.dropped || fitted.elided || fitted.stubbed) {
    console.warn(
      `[magpie-wps-lingxi] 请求超过模型 ${model} 的 ${Math.round(promptBytes / 1024)}KB 预算，已省略 ${fitted.dropped} 条历史、截断 ${fitted.elided} 条长消息、占位 ${fitted.stubbed || 0} 条旧工具结果`
    )
  }
  return out
}

// 上游帧：data:{"code":"Success","usage":{…},"choices":[{"text","reasoning_content","tool_calls","finish_reason"}]}
// 没有 [DONE]，靠 finish_reason 收尾；正文在 choices[].text（不是 delta.content）。
// 上游 usage 的缓存/推理字段名和 OpenAI 不完全一致（cached_tokens / prompt_tokens_details），
// 这里统一成 magpie 认的形状，别把缓存命中丢掉。
function normalizeUsage(usage) {
  if (!usage || typeof usage !== "object") return null
  const prompt = Number(usage.prompt_tokens ?? usage.input_tokens ?? 0) || 0
  const completion = Number(usage.completion_tokens ?? usage.output_tokens ?? 0) || 0
  const out = {
    prompt_tokens: prompt,
    completion_tokens: completion,
    // 上游的 total_tokens 不是本轮用量，而是「当前上下文大小」
    // （实测 42240 cache + 1097 prompt + 226 completion = 43563）：原样透传会让客户端
    // 拿它当每轮用量累加，会话总量虚高几十倍、TPS 算出两万多 tok/s。
    // 和 magpie 其它插件一致：自己按 prompt + completion 算。
    total_tokens: prompt + completion,
  }
  const cached = Number(usage.cached_tokens ?? usage.prompt_tokens_details?.cached_tokens ?? usage.input_tokens_details?.cached_tokens ?? 0)
  if (cached > 0) out.prompt_tokens_details = { cached_tokens: cached }
  const reasoning = Number(usage.reasoning_tokens ?? usage.completion_tokens_details?.reasoning_tokens ?? 0)
  if (reasoning > 0) out.completion_tokens_details = { reasoning_tokens: reasoning }
  return out
}

class LingxiTranslator {
  constructor(model, options = {}) {
    this.model = model
    this.promptEstimate = Math.max(1, Number(options.promptEstimate) || 1)
    this.outputChars = 0
    this.created = Math.floor(Date.now() / 1000)
    this.id = `chatcmpl-lingxi-${this.created}`
    this.buffer = ""
    this.started = false
    this.sawFinish = false
    this.finished = false
    this.pendingClose = false
    this.usageReal = false
    // v15：是否已经向客户端吐出过正文/推理/tool_calls。
    // 流内错误帧发生时，只有「还什么都没吐」才能安全整轮换号重试（吐过就没法撤回了）。
    this.emittedBody = false
    this.finishReason = ""
    this.usage = null
    this.externalId = ""
    this.firstModel = ""
    this.foreignFrames = 0
    this.ignoredIndexFrames = 0
  }
  frame(value) { return `data: ${JSON.stringify(value)}\n\n` }
  delta(delta) {
    return this.frame({
      id: this.id, object: "chat.completion.chunk", created: this.created, model: this.model,
      choices: [{ index: 0, delta, finish_reason: null }],
    })
  }
  nonZeroUsage() {
    const prompt = Number(this.usage?.prompt_tokens) > 0 ? Number(this.usage.prompt_tokens) : this.promptEstimate
    const completion = Number(this.usage?.completion_tokens) > 0
      ? Number(this.usage.completion_tokens)
      : Math.max(1, estTokens("x".repeat(Math.max(1, this.outputChars))))
    return { ...(this.usage || {}), prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion }
  }
  usageFrame(usage = this.usage) {
    return this.frame({ id: this.id, object: "chat.completion.chunk", created: this.created, model: this.model, choices: [], usage })
  }
  start(out) {
    if (this.started) return
    this.started = true
    out.push(this.delta({ role: "assistant", content: "" }))
  }
  // v15：out 由调用方传入。上游经常把「正文帧 + 错误帧」放在同一个 chunk 里，
  // 原来 push 内部自己建数组、中途 throw 就把整批已产出的帧一起丢了 ——
  // 客户端只看到错误、看不到已经生成的正文。传外部数组才能把 throw 之前的帧保住。
  push(text, out = []) {
    this.buffer += text
    let index
    while ((index = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, index).replace(/\r$/, "")
      this.buffer = this.buffer.slice(index + 1)
      this.consume(line, out)
      if (this.finished) break
    }
    return out
  }
  finish(out = []) {
    if (this.finished) return out
    if (this.buffer.trim()) {
      this.consume(this.buffer.replace(/\r$/, ""), out)
      this.buffer = ""
    }
    if (this.finished) return out
    this.finished = true
    if (!this.sawFinish) throw new Error("灵犀上游流在完成事件之前结束（响应被截断）")
    if (!this.usageReal || !this.usage || Number(this.usage.prompt_tokens) <= 0) {
      this.usage = this.nonZeroUsage()
      out.push(this.usageFrame(this.usage))
    } else if (!out.some((f) => typeof f === "string" && f.includes('"usage":'))) {
      out.push(this.usageFrame(this.usage))
    }
    out.push("data: [DONE]\n\n")
    return out
  }
  consume(raw, out) {
    if (this.finished) return
    const line = String(raw).trim()
    if (!line || line.startsWith(":") || line.startsWith("event:")) return
    const payload = line.startsWith("data:") ? line.slice(5).trim() : line
    if (!payload) return
    if (payload === "[DONE]") { this.sawFinish = true; return }
    let frame
    try { frame = JSON.parse(payload) } catch { return }
    this.consumeFrame(frame, out)
  }
  consumeFrame(frame, out) {
    if (this.guardAborted) return
    if (frame?.error && typeof frame.error === "object") frame = { ...frame, ...frame.error }
    if (isAuditError(frame)) {
      this.finished = true
      const error = new Error(`灵犀上游返回 AuditFailed：${textOfPayload(frame) || "内容被审核拦截"}`)
      error.code = "audit_blocked"
      throw error
    }
    const code = typeof frame?.code === "string" ? frame.code : ""
    if (code && code.toLowerCase() !== "success") {
      this.finished = true
      const detail = textOfPayload(frame) || "上游错误"
      const error = new Error(`灵犀上游返回 ${code}：${detail}`)
      // 先判额度，再判权限；混合 PermissionDenied + 额度文案不能误记为账号风控。
      if (isQuotaExhaustedText(detail)) {
        error.status = 403
        error.code = "insufficient_quota"
      } else if (code.toLowerCase() === "permissiondenied" || /无权限|40301|403000001/.test(detail)) {
        error.status = 403
        error.upstreamCode = "PermissionDenied"
      }
      throw error
    }
    const usage = normalizeUsage(frame?.usage)
    if (usage) {
      const hasPrompt = Number(usage.prompt_tokens) > 0
      const hasCompletion = Number(usage.completion_tokens) > 0
      if (hasPrompt) {
        this.usage = { ...(this.usage || {}), ...usage }
      } else if (hasCompletion) {
        this.usage = { ...usage, prompt_tokens: Number(this.usage?.prompt_tokens) || 0, total_tokens: (Number(this.usage?.prompt_tokens) || 0) + usage.completion_tokens }
      } else if (!this.usage) {
        this.usage = { ...usage }
      }
    }
    // v7.5：上游每一帧都带 usage 对象，开头几帧是全零（实测抓帧证实）。
    // 全零也是 truthy，只看「有没有 usage 对象」会在 finish 处提前收尾，
    // 把尾帧的真用量丢掉。这里只认「真的有 token 数」的用量。
    if (usage && (usage.prompt_tokens || 0) > 0) this.usageReal = true
    if (this.pendingClose) {
      // 已发过 finish_reason，只等真实非零 prompt 用量：到了就立刻收尾，正文一概不再接。
      if (this.usageReal) {
        this.finished = true
        out.push(this.usageFrame(this.nonZeroUsage()))
        out.push("data: [DONE]\n\n")
      }
      return
    }
    // v1.0.4 流归属校验：上游每帧带 external_id（首帧可空），同一流只允许一个非空 external_id / model；
    // 一旦混入其他请求的外来帧立即中止，绝不拼接进正文。
    if (frame && typeof frame === "object") {
      let foreignReason = ""
      if (typeof frame.external_id === "string" && frame.external_id.trim()) {
        const eid = frame.external_id.trim()
        if (!this.externalId) this.externalId = eid
        else if (this.externalId !== eid) foreignReason = "external_id_mismatch"
      }
      if (!foreignReason && typeof frame.model === "string" && frame.model.trim()) {
        const fm = frame.model.trim()
        if (!this.firstModel) this.firstModel = fm
        else if (this.firstModel !== fm && (this.externalId || this.externalId === "")) foreignReason = "model_mismatch"
      }
      if (foreignReason) {
        this.foreignFrames += 1
        this.guardAborted = true
        this.finished = true
        logStreamGuard("foreign_frame_blocked", {
          reason: foreignReason, expectedExternalId: this.externalId, gotExternalId: String(frame.external_id || ""),
          expectedModel: this.firstModel, gotModel: String(frame.model || ""), emittedBody: this.emittedBody,
        })
        throw makeStreamPollutedError(foreignReason)
      }
    }
    const choices = Array.isArray(frame?.choices) ? frame.choices : []
    for (const choice of choices) {
      // 只接受候选 0；忽略非 0 index 的其他候选流
      const choiceIndex = Number.isInteger(choice?.index) ? choice.index : 0
      if (choiceIndex !== 0) {
        this.ignoredIndexFrames += 1
        if (this.ignoredIndexFrames === 1) {
          logStreamGuard("nonzero_choice_index_ignored", { index: choiceIndex, externalId: this.externalId })
        }
        continue
      }
      const text = typeof choice?.text === "string" ? choice.text : ""
      const reasoning = typeof choice?.reasoning_content === "string" ? choice.reasoning_content : ""
      const calls = Array.isArray(choice?.tool_calls) ? choice.tool_calls : []
      if (text || reasoning || calls.length) {
        this.emittedBody = true
        this.outputChars += text.length + reasoning.length
        this.start(out)
        const delta = {}
        if (text) delta.content = text
        if (reasoning) delta.reasoning_content = reasoning
        if (calls.length) {
          delta.tool_calls = calls.map((call, index) => {
            const item = { index: Number.isInteger(call?.index) ? call.index : index }
            if (typeof call?.id === "string" && call.id) { item.id = call.id; item.type = "function" }
            const fn = {}
            if (typeof call?.function?.name === "string" && call.function.name) fn.name = call.function.name
            if (typeof call?.function?.arguments === "string" && call.function.arguments) fn.arguments = call.function.arguments
            item.function = fn
            return item
          })
        }
        out.push(this.delta(delta))
      }
      const reason = typeof choice?.finish_reason === "string" ? choice.finish_reason.trim() : ""
      if (reason) { this.sawFinish = true; this.finishReason = reason }
    }
    if (this.sawFinish && !this.finished && !this.pendingClose) {
      const finishUsage = this.nonZeroUsage()
      out.push(this.frame({
        id: this.id, object: "chat.completion.chunk", created: this.created, model: this.model,
        choices: [{ index: 0, delta: {}, finish_reason: this.finishReason || "stop" }],
        usage: finishUsage,
      }))
      if (this.usageReal) {
        // 用量已到手：立刻收尾，首包与尾包延迟都不变。
        this.finished = true
        out.push(this.usageFrame(finishUsage))
        out.push("data: [DONE]\n\n")
      } else {
        // v7.4：finish_reason 帧没带用量时，别急着发 [DONE]——有的上游把 usage
        // 放在紧随其后的单独一帧里，提前收尾会让这一轮 token 统计整条丢掉。
        // 继续收到流结束（finish()）再补 usage + [DONE]；期间只认用量，不再收正文。
        this.pendingClose = true
      }
    }
  }
}

function foldFrames(frames) {
  let content = ""
  let reasoning = ""
  let finish = "stop"
  let usage = null
  const calls = new Map()
  for (const raw of frames) {
    const text = String(raw).replace(/^data:\s*/, "").trim()
    if (!text || text === "[DONE]") continue
    let value
    try { value = JSON.parse(text) } catch { continue }
    if (value?.error) throw new Error(value.error.message || "灵犀上游错误")
    const normalized = normalizeUsage(value?.usage)
    if (normalized && (Number(normalized.prompt_tokens) > 0 || Number(normalized.completion_tokens) > 0 || !usage)) usage = normalized
    const choice = value?.choices?.[0]
    if (!choice) continue
    const delta = choice.delta || {}
    if (typeof delta.content === "string") content += delta.content
    if (typeof delta.reasoning_content === "string") reasoning += delta.reasoning_content
    for (const call of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
      const index = Number.isInteger(call.index) ? call.index : 0
      const current = calls.get(index) || { id: "", type: "function", function: { name: "", arguments: "" } }
      if (call.id) current.id = call.id
      if (call.function?.name) current.function.name = call.function.name
      if (call.function?.arguments) current.function.arguments += call.function.arguments
      calls.set(index, current)
    }
    if (choice.finish_reason) finish = choice.finish_reason
  }
  const message = { role: "assistant", content }
  if (reasoning) message.reasoning_content = reasoning
  if (calls.size) message.tool_calls = [...calls.entries()].sort((a, b) => a[0] - b[0]).map(([, call]) => call)
  const result = {
    id: `chatcmpl-lingxi-${Date.now()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: "",
    choices: [{ index: 0, message, finish_reason: finish }],
  }
  if (usage) result.usage = usage
  return result
}

function withResponseIdleTimeout(body, ms = CHAT_IDLE_TIMEOUT_MS) {
  let timer
  const arm = (controller) => {
    clearTimeout(timer)
    timer = setTimeout(() => {
      const error = Object.assign(new Error(`WPS 灵犀响应体超过 ${Math.round(ms / 1000)} 秒无数据`), { status: 504, code: "upstream_timeout" })
      controller.error(error)
    }, ms)
    timer.unref?.()
  }
  return body.pipeThrough(new TransformStream({
    start(controller) { arm(controller) },
    transform(chunk, controller) { arm(controller); controller.enqueue(chunk) },
    flush() { clearTimeout(timer) },
  }))
}

async function requestAgent(cookie, run, payload, signal, clientType, { background = false } = {}) {
  if (background) await throttleChat(cookie, signal, TASK_CHAT_MIN_INTERVAL_MS)
  // v1.0.4：同一账号在途推理流并发许可；锁内不再重复节流。
  const releasePermit = await acquireAccountStreamSlot(identityOf(cookie), signal)
  const linked = linkedTimeoutSignal(signal, CHAT_HEADER_TIMEOUT_MS)
  let response
  try {
    response = await fetch(`${run.base}${AGENT_CHAT_PATH}`, {
      method: "POST",
      headers: agentHeaders(cookie, run.base, {
        "x-cc-session-id": run.sessionId,
        "x-cc-run-id": run.runId,
        ...(clientType ? { "X-Client-Type": clientType } : {}),
      }),
      body: JSON.stringify(payload),
      signal: linked.signal,
    })
  } catch (err) {
    releasePermit()
    throw err
  } finally { linked.done() }
  if (!response.ok) {
    releasePermit()
    const text = await response.text().catch(() => "")
    const error = new Error(`WPS 灵犀上游返回 ${response.status}${text ? `：${text.slice(0, 200)}` : ""}`)
    error.status = response.status
    // 在截断展示文案前检查完整错误体，避免丢失末尾的审核标识。
    let payload
    try { payload = JSON.parse(text) } catch { payload = { message: text } }
    const upstreamCode = upstreamErrorCode(payload)
    if (upstreamCode) error.upstreamCode = upstreamCode
    if (response.status === 429) { const ra = response.headers.get("retry-after"); if (ra) error.retryAfter = ra }
    if (isAuditError(payload)) error.code = "audit_blocked"
    if (isQuotaExhaustedText(text)) error.code = "insufficient_quota"
    if (isPermissionDenied(error)) invalidateRun(run)
    throw error
  }
  if (!response.body) { releasePermit(); throw new Error("WPS 灵犀上游没有返回响应体") }
  const detachedBody = detachUpstreamBodyWithPermit(response.body, releasePermit)
  return new Response(detachedBody, { status: response.status, statusText: response.statusText, headers: response.headers })
}

// 审核拦截和明确的 InvalidArgument 保留请求级 400；PermissionDenied 保留 403。
// 其余沿用既有的模型/参数错误 404、登录失效 401 映射。
// 只有明确的鉴权失败才给 401（否则会把账号标成未登录、从路由里摘掉）。
function chatErrorStatus(error) {
  if (error?.code === "invalid_request" || error?.code === "unsupported_request" || error?.code === "context_length_exceeded") return error.code === "context_length_exceeded" ? 413 : 400
  if (isAuditError(error)) return 400
  if (isPermissionDenied(error)) return 403
  if (isInvalidArgument(error)) return 400
  if (isQuotaError(error)) return 402
  const status = Number(error?.status) || 0
  const text = String(error?.message || "")
  // v4：只有上游明确 401 才判掉登录。403 是权限/风控/临时限额拒绝，
  // 不再按文案里的「登录/Cookie」字样误判（0.3.9 的 hint 会触发旧正则）。
  if (status === 401) return 401
  if (status === 403) return 403
  if (status === 404) return 404
  if (status === 400 || status === 422) return 400
  if (status === 429) return 429
  return status >= 500 ? status : 502
}

function coworkWebUnsupportedReason(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : []
  const hasToolHistory = messages.some((message) =>
    message?.role === "tool" || (Array.isArray(message?.tool_calls) && message.tool_calls.length))
  const choice = body?.tool_choice
  const hasForcedToolChoice = choice !== undefined && !["auto", "none"].includes(choice)
  const hasDeclaredTools = choice !== "none" && filterTools(body?.tools).tools.length > 0
  if ((hasToolHistory || hasForcedToolChoice || hasDeclaredTools) && process.env.MAGPIE_LINGXI_EXPERIMENTAL_TOOL_CALLS !== "1") {
    return "cowork_web 的文本工具协议尚未经过真实上游闭环验证；默认保留 PermissionDenied。仅可通过 MAGPIE_LINGXI_EXPERIMENTAL_TOOL_CALLS=1 显式启用实验模式"
  }
  for (const message of messages) {
    if (Array.isArray(message?.content) && message.content.some((part) =>
      typeof part?.text !== "string" || (part.type && !["text", "input_text", "output_text"].includes(part.type)))) {
      return "cowork_web 降级通路仅支持纯文本消息"
    }
  }
  return ""
}

// ── cowork_web 工具调用文本协议 ──────────────────────────────────────────
// cowork_web 不支持原生 tools，把工具定义/调用/结果全部序列化为文本注入 prompt，
// 模型按约定格式输出工具调用，插件解析后转回 OpenAI tool_calls。

const TOOL_CALL_OPEN = "<tool_call>"
const TOOL_CALL_CLOSE = "</tool_call>"
const TOOL_RESULT_OPEN = "<tool_result>"
const TOOL_RESULT_CLOSE = "</tool_result>"

function toolsToPrompt(tools, toolChoice) {
  if (!Array.isArray(tools) || !tools.length) return ""
  const lines = [
    "你可以通过输出特定格式来调用工具。可用工具列表：",
    "",
  ]
  for (const tool of tools) {
    const fn = tool?.function
    if (!fn?.name) continue
    lines.push(`工具名：${fn.name}`)
    if (fn.description) lines.push(`描述：${fn.description}`)
    if (fn.parameters) lines.push(`参数（JSON Schema）：${JSON.stringify(fn.parameters)}`)
    lines.push("")
  }
  const namedChoice = toolChoice?.type === "function" ? toolChoice.function?.name : ""
  if (toolChoice === "required" || namedChoice) {
    lines.push(namedChoice ? `本轮必须调用工具：${namedChoice}` : "本轮必须调用至少一个已声明的工具。", "")
  }
  lines.push(
    "调用工具时，请严格按以下格式输出（可以多次调用）：",
    `${TOOL_CALL_OPEN}{"name": "工具名", "arguments": {参数对象}}${TOOL_CALL_CLOSE}`,
    "",
    "工具执行结果会以以下格式出现在对话中：",
    `${TOOL_RESULT_OPEN}{"tool_call_id":"调用 ID","name":"工具名","content":"工具返回的内容"}${TOOL_RESULT_CLOSE}`,
    "",
    "请根据工具返回结果继续回答。如果不需要调用工具，直接正常回复即可。",
  )
  return lines.join("\n")
}

function toolCallsToText(toolCalls) {
  return (Array.isArray(toolCalls) ? toolCalls : []).map((tc) => {
    const name = tc?.function?.name || tc?.name || "unknown"
    const id = typeof tc?.id === "string" ? tc.id : ""
    let args = tc?.function?.arguments ?? tc?.arguments ?? {}
    if (typeof args === "string") {
      try { args = JSON.parse(args) } catch { /* keep as-is */ }
    }
    return `${TOOL_CALL_OPEN}${JSON.stringify({ id, name, arguments: args })}${TOOL_CALL_CLOSE}`
  }).join("\n")
}

function toolValueMatchesSchema(value, schema) {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return true
  if (Array.isArray(schema.enum) && !schema.enum.some((item) => JSON.stringify(item) === JSON.stringify(value))) return false

  const type = schema.type
  if (type === "object") {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false
    const properties = schema.properties && typeof schema.properties === "object" ? schema.properties : {}
    if (Array.isArray(schema.required) && schema.required.some((key) => !Object.prototype.hasOwnProperty.call(value, key))) return false
    for (const [key, childSchema] of Object.entries(properties)) {
      if (Object.prototype.hasOwnProperty.call(value, key) && !toolValueMatchesSchema(value[key], childSchema)) return false
    }
    const extraKeys = Object.keys(value).filter((key) => !Object.prototype.hasOwnProperty.call(properties, key))
    if (schema.additionalProperties === false && extraKeys.length) return false
    if (schema.additionalProperties && typeof schema.additionalProperties === "object" &&
        extraKeys.some((key) => !toolValueMatchesSchema(value[key], schema.additionalProperties))) return false
    return true
  }
  if (type === "array") {
    return Array.isArray(value) && (!schema.items || value.every((item) => toolValueMatchesSchema(item, schema.items)))
  }
  if (type === "string") return typeof value === "string"
  if (type === "boolean") return typeof value === "boolean"
  if (type === "integer") return Number.isInteger(value)
  if (type === "number") return typeof value === "number" && Number.isFinite(value)
  return true
}

function parseToolCalls(text, tools = []) {
  if (typeof text !== "string" || !text.includes(TOOL_CALL_OPEN)) return { text, calls: [] }
  const allowedTools = new Map((Array.isArray(tools) ? tools : [])
    .map((tool) => [tool?.function?.name, tool?.function?.parameters])
    .filter(([name]) => typeof name === "string" && name.trim()))
  const calls = []
  let remaining = ""
  let pos = 0
  while (pos < text.length) {
    const start = text.indexOf(TOOL_CALL_OPEN, pos)
    if (start === -1) { remaining += text.slice(pos); break }
    remaining += text.slice(pos, start)
    const end = text.indexOf(TOOL_CALL_CLOSE, start + TOOL_CALL_OPEN.length)
    if (end === -1) { remaining += text.slice(start); break }
    const original = text.slice(start, end + TOOL_CALL_CLOSE.length)
    const raw = text.slice(start + TOOL_CALL_OPEN.length, end).trim()
    try {
      const parsed = JSON.parse(raw)
      const parameters = allowedTools.get(parsed?.name)
      let args = parsed?.arguments ?? {}
      if (typeof args === "string") args = JSON.parse(args)
      const validArgs = args !== null && typeof args === "object" && !Array.isArray(args) &&
        toolValueMatchesSchema(args, parameters)
      if (allowedTools.has(parsed?.name) && validArgs) {
        calls.push({
          id: `call_${Date.now()}_${calls.length}`,
          type: "function",
          function: { name: parsed.name, arguments: JSON.stringify(args) },
        })
      } else {
        remaining += original
      }
    } catch {
      remaining += original
    }
    pos = end + TOOL_CALL_CLOSE.length
  }
  return { text: remaining.trim(), calls }
}

function webPromptFromMessages(messages, tools, toolChoice) {
  const lines = []
  const activeTools = toolChoice === "none" ? [] : tools
  const toolsPrompt = toolsToPrompt(activeTools, toolChoice)
  if (toolsPrompt) lines.push(toolsPrompt)
  for (const message of Array.isArray(messages) ? messages : []) {
    const role = String(message?.role || "user")
    if (message?.role === "tool") {
      const content = typeof message?.content === "string" ? message.content : JSON.stringify(message?.content || "")
      lines.push(`${TOOL_RESULT_OPEN}${JSON.stringify({
        tool_call_id: typeof message?.tool_call_id === "string" ? message.tool_call_id : "",
        name: typeof message?.name === "string" ? message.name : "",
        content,
      })}${TOOL_RESULT_CLOSE}`)
      continue
    }
    const content = typeof message?.content === "string"
      ? message.content
      : Array.isArray(message?.content)
        ? message.content.map((part) => typeof part?.text === "string" ? part.text : "").join(" ")
        : ""
    const parts = []
    if (content.trim()) parts.push(content)
    if (activeTools.length && Array.isArray(message?.tool_calls) && message.tool_calls.length) {
      parts.push(toolCallsToText(message.tool_calls))
    }
    if (parts.length) lines.push(`${role}: ${parts.join("\n")}`)
  }
  return lines.join("\n\n").trim()
}

let coworkWSFactory = null
let coworkResponseSequence = 0
function openCoworkSocket(url, options) {
  if (coworkWSFactory) return coworkWSFactory(url, options)
  return new WebSocket(url, {
    headers: options?.headers,
    handshakeTimeout: 12000,
    perMessageDeflate: false,
  })
}

function coworkUsage(event) {
  const raw = event?.data?.full_content?.usage
  if (!raw || typeof raw !== "object") return null
  const prompt = Number(raw.input_tokens ?? raw.prompt_tokens ?? 0) || 0
  const completion = Number(raw.output_tokens ?? raw.completion_tokens ?? 0) || 0
  return prompt || completion ? normalizeUsage({ prompt_tokens: prompt, completion_tokens: completion }) : null
}

async function coworkWebChat({ cookie, base, body, stream, requestedModel, signal, errorResponse }) {
  const unsupported = coworkWebUnsupportedReason(body)
  if (unsupported) return errorResponse(unsupported, 400, "unsupported_request")
  const { tools: declaredTools } = filterTools(body.tools)
  const namedChoice = body.tool_choice?.type === "function" ? body.tool_choice.function?.name : ""
  if (namedChoice && !declaredTools.some((tool) => tool.function.name === namedChoice)) {
    return errorResponse("tool_choice 指定了未声明的工具", 400, "invalid_request")
  }
  const tools = body.tool_choice === "none"
    ? []
    : namedChoice
      ? declaredTools.filter((tool) => tool.function.name === namedChoice)
      : declaredTools
  const prompt = webPromptFromMessages(body.messages, tools, body.tool_choice)
  if (!prompt) return errorResponse("没有可发送的消息内容", 400, "invalid_request")

  let sessionId
  try {
    sessionId = await createCoworkSession(base, cookie, signal, {
      session_type: "cowork_web",
      agent_version: 2,
    })
  } catch (error) {
    return errorResponse(error?.message || String(error), chatErrorStatus(error), chatErrorCode(error))
  }

  const id = `chatcmpl-lingxi-${Date.now()}-${++coworkResponseSequence}`
  const created = Math.floor(Date.now() / 1000)
  const sse = (value) => `data: ${JSON.stringify(value)}\n\n`
  const chunk = (delta, finishReason = null) => sse({
    id, object: "chat.completion.chunk", created, model: requestedModel,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })
  const queue = []
  const encoder = new TextEncoder()
  let content = ""
  let reasoning = ""
  let usage = null
  let webError = null
  let closed = false
  const requireToolCall = body.tool_choice === "required" || Boolean(namedChoice)
  let wake = null
  let ws
  let timeout
  let resolveDone
  let abortHandler
  const done = new Promise((resolve) => { resolveDone = resolve })
  const notify = () => { const fn = wake; wake = null; fn?.() }
  const finish = (error = null) => {
    if (closed) return
    closed = true
    clearTimeout(timeout)
    if (abortHandler) signal?.removeEventListener?.("abort", abortHandler)
    try { ws?.close() } catch {}
    if (error) {
      webError = error
      queue.push(sse({ error: { message: error.message, type: "upstream_error", code: error.code || "upstream_error" } }))
    } else {
      // 解析工具调用：从完整文本中提取 <tool_call> 标记
      const { text: cleanText, calls } = parseToolCalls(content, tools)
      if (requireToolCall && !calls.length) {
        const error = Object.assign(new Error("cowork_web 未按要求返回有效工具调用"), { status: 502, code: "tool_call_protocol_error" })
        webError = error
        queue.push(sse({ error: { message: error.message, type: "upstream_error", code: error.code } }))
        notify()
        resolveDone()
        return
      }
      // 有工具定义时先缓冲文本，直到完整解析后再发出，避免把 <tool_call> 标签泄漏给流客户端。
      if (tools.length && cleanText) queue.push(chunk({ content: cleanText }))
      if (calls.length) {
        // 有工具调用：发出 tool_calls delta，finish_reason 为 tool_calls
        for (const call of calls) {
          queue.push(chunk({ tool_calls: [{ index: calls.indexOf(call), ...call }] }))
        }
        queue.push(chunk({}, "tool_calls"))
      } else {
        queue.push(chunk({}, "stop"))
      }
      if (usage) queue.push(sse({ id, object: "chat.completion.chunk", created, model: requestedModel, choices: [], usage }))
      queue.push("data: [DONE]\n\n")
    }
    notify()
    resolveDone()
  }
  timeout = setTimeout(() => finish(Object.assign(new Error("cowork_web 通路等待上游响应超时"), { status: 504 })), 240000)
  abortHandler = () => finish(Object.assign(new Error("请求已取消"), { status: 499 }))
  if (signal?.aborted) abortHandler()
  else signal?.addEventListener?.("abort", abortHandler, { once: true })

  if (!closed) {
    try {
      const url = `${base.replace(/^http/, "ws")}${COWORK_WS_PATH}/${sessionId}/sandbox/completions/ws`
      ws = openCoworkSocket(url, {
        headers: { Cookie: clientCookie(cookie), Origin: base, "User-Agent": UA },
      })
    } catch (error) {
      finish(Object.assign(new Error(`cowork_web 连接失败：${error?.message || String(error)}`), { status: 502 }))
    }
  }
  if (ws) {
    ws.onopen = () => {
      const agentInput = {
        text: prompt,
        files: [],
        file_ids: [],
        expect_model: requestedModel,
        refs: [],
        webpage_edit_selections: [],
        permission_mode: "default",
        current_mode: "agent",
        browser_plugin_enabled: false,
      }
      if (typeof body.reasoning_effort === "string" && body.reasoning_effort.trim()) {
        agentInput.reasoning_effort = body.reasoning_effort.trim()
      }
      if (Number.isInteger(body.max_tokens) && body.max_tokens > 0) agentInput.max_tokens = body.max_tokens
      try {
        ws.send(JSON.stringify({ event: "user.input", data: { agent_input: agentInput } }))
      } catch (error) {
        finish(Object.assign(new Error(`cowork_web 请求发送失败：${error?.message || String(error)}`), { status: 502 }))
      }
    }
    ws.onmessage = (event) => {
      let frame
      try { frame = JSON.parse(typeof event.data === "string" ? event.data : String(event.data)) } catch { return }
      const merged = { ...frame, ...(frame?.data && typeof frame.data === "object" ? frame.data : {}) }
      if (isAuditError(merged) || frame?.event === "error" || frame?.event === "force.stop") {
        const error = Object.assign(new Error(`cowork_web 上游拒绝或失败：${[upstreamErrorCode(merged), merged.v7code, textOfPayload(merged)].filter(Boolean).join(" / ") || "未知错误"}`), {
          status: /^PermissionDenied$/i.test(upstreamErrorCode(merged)) ? 403 : Number(merged.status) || 502,
          upstreamCode: upstreamErrorCode(merged),
          code: isAuditError(merged) ? "audit_blocked" : /^PermissionDenied$/i.test(upstreamErrorCode(merged)) ? "PermissionDenied" : isQuotaExhaustedText(textOfPayload(merged)) ? "insufficient_quota" : "upstream_error",
        })
        finish(error)
        return
      }
      if (frame?.event === "component.content") {
        const delta = String(frame.data?.delta ?? "")
        if (!delta) return
        if (frame.data?.type === "c_text") {
          content += delta
          if (!tools.length) queue.push(chunk({ content: delta }))
        } else if (frame.data?.type === "c_reasoning") {
          reasoning += delta
          queue.push(chunk({ reasoning_content: delta }))
        }
        notify()
      }
      if (frame?.event === "component.end") {
        usage = coworkUsage(frame) || usage
        if (frame?.data?.type === "c_reasoning" && typeof frame.data.full_content === "string") {
          const full = frame.data.full_content
          if (full && full !== reasoning) {
            // 已逐段输出的前缀不能再次发送；full_content 只补 suffix。
            const extra = full.startsWith(reasoning) ? full.slice(reasoning.length) : full
            reasoning = full
            if (extra) { queue.push(chunk({ reasoning_content: extra })); notify() }
          }
        }
      }
      if (["run.end", "stream.end", "done"].includes(frame?.event)) finish()
    }
    ws.onerror = () => finish(Object.assign(new Error("cowork_web WebSocket 连接失败"), { status: 502 }))
    ws.onclose = () => {
      if (!closed) finish(Object.assign(new Error("cowork_web 在完成前关闭了连接"), { status: 502 }))
    }
  }

  if (stream) {
    const streamBody = new ReadableStream({
      async start(controller) {
        while (!closed || queue.length) {
          if (!queue.length) await new Promise((resolve) => { wake = resolve })
          wake = null
          while (queue.length) controller.enqueue(encoder.encode(queue.shift()))
        }
        controller.close()
      },
      cancel() { finish() },
    })
    return new Response(streamBody, {
      headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache", Connection: "keep-alive", "X-Magpie-Sign-In": "kept" },
    })
  }

  await done
  if (webError) return errorResponse(webError.message, chatErrorStatus(webError), chatErrorCode(webError))
  const { text: cleanText, calls } = parseToolCalls(content, tools)
  if (requireToolCall && !calls.length) {
    return errorResponse("cowork_web 未按要求返回有效工具调用", 502, "tool_call_protocol_error")
  }
  const message = { role: "assistant", content: cleanText }
  if (reasoning) message.reasoning_content = reasoning
  const finishReason = calls.length ? "tool_calls" : "stop"
  if (calls.length) message.tool_calls = calls
  return new Response(JSON.stringify({
    id, object: "chat.completion", created, model: requestedModel,
    choices: [{ index: 0, message, finish_reason: finishReason }],
    ...(usage ? { usage } : {}),
  }), { headers: { "Content-Type": "application/json", "X-Magpie-Sign-In": "kept" } })
}

// v4：同账号 chat 最小间隔节流，降低高频机器人画像（MAGPIE_LINGXI_CHAT_MIN_INTERVAL_MS，0 关闭）
const CHAT_MIN_INTERVAL_MS = Math.max(0, Number(process.env.MAGPIE_LINGXI_CHAT_MIN_INTERVAL_MS ?? 0) || 0)
const TASK_CHAT_MIN_INTERVAL_MS = Math.max(0, Number(process.env.MAGPIE_LINGXI_TASK_MIN_INTERVAL_MS ?? 1500) || 0)
const lastChatAt = new Map()
// ── v1.0.4 流隔离与串台防护（local patch: lingxi stream isolation & anti-crosstalk v1）──
const STREAM_GUARD_LOG_FILE = join(STATE_DIR, "stream-guard.log")
function logStreamGuard(kind, info = {}) {
  try {
    try {
      if (existsSync(STREAM_GUARD_LOG_FILE) && statSync(STREAM_GUARD_LOG_FILE).size > 2 * 1024 * 1024) {
        writeFileSync(STREAM_GUARD_LOG_FILE, "")
      }
    } catch {}
    appendFileSync(STREAM_GUARD_LOG_FILE, JSON.stringify({ ts: new Date().toISOString(), kind, ...info }) + "\n", "utf8")
  } catch {}
}
function makeStreamPollutedError(reason) {
  const err = new Error("灵犀上游数据流异常，已拦截并保护会话，请重试")
  err.status = 502
  err.code = "lx_stream_guard"
  err.guardReason = reason
  return err
}

// 同一账号最多 N 条在途上游推理流（默认 1：灵犀上游在高并发同号流下会发生跨请求串流拼接）。
const ACCOUNT_STREAM_MAX = Math.max(1, Number(process.env.MAGPIE_LINGXI_CHAT_MAX_CONCURRENCY ?? 4) || 4)
const ACCOUNT_STREAM_QUEUE_TIMEOUT_MS = Math.max(100, Number(process.env.MAGPIE_LINGXI_STREAM_QUEUE_TIMEOUT_MS ?? 4000) || 4000)
const accountStreamPools = new Map()
function accountStreamPool(identity) {
  let st = accountStreamPools.get(identity)
  if (!st) { st = { active: 0, queue: [] }; accountStreamPools.set(identity, st) }
  return st
}
function makeAccountRelease(st) {
  let released = false
  return () => {
    if (released) return
    released = true
    st.active = Math.max(0, st.active - 1)
    drainAccountStreamQueue(st)
  }
}
function drainAccountStreamQueue(st) {
  while (st.queue.length && st.active < ACCOUNT_STREAM_MAX) {
    const item = st.queue.shift()
    if (!item) continue
    if (item.timer) clearTimeout(item.timer)
    try { item.signal?.removeEventListener("abort", item.onAbort) } catch {}
    if (item.signal?.aborted || item.expired) continue
    st.active += 1
    item.resolve()
  }
}
async function acquireAccountStreamSlot(identity, signal) {
  signal?.throwIfAborted()
  const st = accountStreamPool(identity)
  if (st.active < ACCOUNT_STREAM_MAX) {
    st.active += 1
    return makeAccountRelease(st)
  }
  await new Promise((resolve, reject) => {
    const item = { resolve, reject, signal, onAbort: null, timer: null, expired: false }
    item.onAbort = () => {
      item.expired = true
      const idx = st.queue.indexOf(item)
      if (idx >= 0) st.queue.splice(idx, 1)
      if (item.timer) clearTimeout(item.timer)
      try { signal?.removeEventListener("abort", item.onAbort) } catch {}
      reject(signal?.reason instanceof Error ? signal.reason : new Error("request aborted"))
    }
    if (signal) {
      if (signal.aborted) { item.onAbort(); return }
      signal.addEventListener("abort", item.onAbort, { once: true })
    }
    item.timer = setTimeout(() => {
      item.expired = true
      const idx = st.queue.indexOf(item)
      if (idx >= 0) st.queue.splice(idx, 1)
      try { signal?.removeEventListener("abort", item.onAbort) } catch {}
      const err = new Error("灵犀账号并发已满，排队等待超时，请换号或稍后重试")
      err.status = 429
      err.retryAfter = "2"
      reject(err)
    }, ACCOUNT_STREAM_QUEUE_TIMEOUT_MS)
    st.queue.push(item)
  })
  return makeAccountRelease(st)
}

// 后台泵：立即把上游响应流抽进本地独立队列并马上返回，客户端可并行 Promise.all 拿响应后再读（绝不死锁）。
// 账号并发许可在「上游流 EOF / 异常 / 取消 / 缓冲超限」时释放，绝不因客户端晚读而悬挂上游连接。
function detachUpstreamBodyWithPermit(body, release) {
  const reader = body.getReader()
  let released = false
  const releaseOnce = () => {
    if (released) return
    released = true
    try { release() } catch {}
  }
  let bufferedBytes = 0
  const MAX_BUFFER_BYTES = 16 * 1024 * 1024
  let cancelled = false
  const stream = new ReadableStream({
    async start(controller) {
      try {
        for (;;) {
          if (cancelled) break
          const { done, value } = await reader.read()
          if (done) {
            releaseOnce()
            if (!cancelled) { try { controller.close() } catch {} }
            return
          }
          if (value && value.byteLength) {
            bufferedBytes += value.byteLength
            if (bufferedBytes > MAX_BUFFER_BYTES) {
              cancelled = true
              try { await reader.cancel("stream buffer cap") } catch {}
              releaseOnce()
              try { controller.error(new Error("灵犀响应缓冲超限")) } catch {}
              return
            }
            try { controller.enqueue(value) } catch {}
          }
        }
      } catch (error) {
        releaseOnce()
        try { controller.error(error) } catch {}
      }
    },
    cancel(reason) {
      cancelled = true
      releaseOnce()
      return reader.cancel(reason).catch(() => {})
    },
  })
  return stream
}

function ensureRunSingleFlight(cookie, key, model, title, signal, extra, runExtra, cache) {
  if (!cache) return ensureRun(cookie, key, model, title, signal, extra, runExtra, cache)
  const flightKey = `${key}|${model}`
  const existing = ensureRunInflight.get(flightKey)
  if (existing) return existing
  const p = ensureRun(cookie, key, model, title, signal, extra, runExtra, cache)
    .finally(() => { if (ensureRunInflight.get(flightKey) === p) ensureRunInflight.delete(flightKey) })
  ensureRunInflight.set(flightKey, p)
  return p
}
const ensureRunInflight = new Map()

async function throttleChat(cookie, signal, minIntervalMs = CHAT_MIN_INTERVAL_MS) {
  const interval = Math.max(0, Number(minIntervalMs) || 0)
  if (!interval) return
  const key = identityOf(cookie)
  const wait = (lastChatAt.get(key) || 0) + interval - Date.now()
  lastChatAt.set(key, Date.now() + Math.max(0, wait))
  if (wait > 0) await sleep(wait)
  signal?.throwIfAborted()
}

async function agentChat({ cookie, body, stream, requestedModel, signal, errorResponse: baseErrorResponse, clientType, sessionMode, switched = false, tried = new Set(), attemptId = "", guardRetry = 0 }) {
  const currentAttemptId = attemptId || `${Date.now()}-${Math.random().toString(16).slice(2)}`
  const triedIdentities = new Set([...tried, identityOf(cookie)])
  const errorResponse = (message, status = 502, code = "upstream_error") => baseErrorResponse(message, status, code, cookie)
  if (!isChatModelId(requestedModel)) {
    return errorResponse(`WPS 灵犀不支持此聊天模型：${requestedModel}`, 404, "model_not_found")
  }
  const requestBody = normalizeResponsesRequest(body)
  const hasInput = Array.isArray(requestBody?.messages) && requestBody.messages.some((message) => {
    if (Array.isArray(message?.tool_calls) && message.tool_calls.length) return true
    if (typeof message?.content === "string") return message.content.trim().length > 0
    if (Array.isArray(message?.content)) return message.content.length > 0
    return false
  })
  // 空 JSON、空 messages/input 不得触发补领、建 session/run 或任何可能计费的上游动作。
  if (!hasInput) return errorResponse("请求缺少非空 messages/input", 400, "invalid_request")
  // 交互聊天默认不节流（CHAT_MIN_INTERVAL_MS=0）；若显式配置间隔也只在取许可之前执行。
  if (CHAT_MIN_INTERVAL_MS > 0) await throttleChat(cookie, signal, CHAT_MIN_INTERVAL_MS)
  // v7.3：本账号正在风控休整期内——直接换号，不再白打一次必被拒的上游请求。
  // （原来只有「额度耗尽」会换号，账号被风控时即使别的账号有额度也一直报 429。）
  if (!switched && isRisky(cookie)) {
    const alt = await pickUsableCookie(cookie, BASE, triedIdentities, currentAttemptId)
    if (alt) return agentChat({ cookie: alt, body, stream, requestedModel, signal, errorResponse: baseErrorResponse, clientType, sessionMode, switched: true, tried: triedIdentities, attemptId: currentAttemptId, guardRetry })
  }
  // 交互聊天主路径不再同步 await 补豆/查余额（避免多花数秒阻塞首字）：
  // 仅在明确额度耗尽/已知余额为 0 时后台 fire-and-forget 补领，同时立即换号或快速回 429 给网关换号。
  const scheduleBackgroundCreditRecovery = () => {
    const id = identityOf(cookie)
    if (Date.now() - (recoveryAt.get(id) || 0) < RECOVERY_COOLDOWN_MS) return
    setRecoveryAttempt(id, Date.now())
    void tryRecoverCredits(cookie, BASE).catch(() => {})
  }
  const fastQuota429 = (detail) => {
    const q = quotaFrameSync(cookie, detail)
    const retrySec = q.code === "insufficient_quota" ? EXHAUSTED_REST_S : 20
    return new Response(JSON.stringify({ error: q }), {
      status: 429,
      headers: { "Content-Type": "application/json", "Retry-After": String(retrySec), "X-Magpie-Sign-In": "kept" },
    })
  }
  if (isExhausted(cookie)) {
    if (isPendingGrant(cookie)) {
      const nowBalance = peekBalance(cookie)
      if (nowBalance === null || nowBalance <= 0) return quotaRecoveredResponse("签到/任务奖励刚领取", 20)
    }
    scheduleBackgroundCreditRecovery()
    const alt = await pickUsableCookie(cookie, BASE, triedIdentities, currentAttemptId)
    if (alt) return agentChat({ cookie: alt, body, stream, requestedModel, signal, errorResponse: baseErrorResponse, clientType, sessionMode, switched: true, tried: triedIdentities, attemptId: currentAttemptId, guardRetry })
    return fastQuota429("账号智点已耗尽")
  } else if (!switched) {
    const known = peekBalance(cookie)
    if (known !== null && known <= 0 && !isPendingGrant(cookie)) {
      scheduleBackgroundCreditRecovery()
      const alt = await pickUsableCookie(cookie, BASE, triedIdentities, currentAttemptId)
      if (alt) return agentChat({ cookie: alt, body, stream, requestedModel, signal, errorResponse: baseErrorResponse, clientType, sessionMode, switched: true, tried: triedIdentities, attemptId: currentAttemptId, guardRetry })
      return fastQuota429("账号智点已耗尽（余额 0）")
    }
  }
  const { key, cache } = chatRunKey(cookie, requestedModel, clientType, sessionMode, requestBody)
  const payload = buildAgentBody(requestBody, requestedModel)
  const sessionExtra = {
    ...(clientType ? { client_type: clientType } : {}),
    ...(sessionMode ? { session_mode: sessionMode } : {}),
  }
  const runExtra = {
    ...(clientType ? { clientType } : {}),
    ...(sessionMode === "expert" ? { currentMode: "expert" } : {}),
  }
  let run
  let response
  let quotaRetried = false
  let staleRetried = false
  const effectiveKey = guardRetry > 0 ? `${key}|guardretry:${guardRetry}:${Date.now()}:${++uncachedRunSequence}` : key
  const startRun = () => ensureRunSingleFlight(cookie, effectiveKey, requestedModel, lastUserText(requestBody), signal, sessionExtra, runExtra, cache)
  for (;;) {
    try {
      run = await startRun()
      response = await requestAgent(cookie, run, payload, signal, clientType)
      break
    } catch (error) {
      if (isAuditError(error)) throw error
      // v5：建 run 和发消息两个阶段都会报「智点额度已用完」（实测 403 从建 run 就返回）。
      if (isQuotaError(error)) {
        // 余额确实 > 0 才算上游临时限额，换新 run 原地重试一次。
        // v7.2：读不到余额（null）时不再白建一个 run——智点按 run 计费，读不到就按耗尽处理。
        if (!quotaRetried && (await cachedBalance(cookie)) > 0) {
          quotaRetried = true
          await sleep(1500)
          runs.delete(key)
          continue
        }
        // 真耗尽（或重试后仍失败）：先换一个还有额度的账号再试一次，都没有才报 429。
        const alt = await pickUsableCookie(cookie, BASE, triedIdentities, currentAttemptId)
        if (alt) return agentChat({ cookie: alt, body, stream, requestedModel, signal, errorResponse: baseErrorResponse, clientType, sessionMode, switched: true, tried: triedIdentities, attemptId: currentAttemptId, guardRetry })
        return quotaResponse(cookie, BASE, error.message)
      }
      // v5：复用同一个 run 追问会被上游 409 ResourceConflict 拒绝（实测，run 不可复用），
      // 所以复用失败时丢弃缓存的 run 重新建一个，保证多轮对话不再报 409。
      const conflict = error?.status === 409 || /ResourceConflict|资源已存在/i.test(String(error?.message || ""))
      if ((conflict || looksLikeStaleRun(error.message)) && !staleRetried) {
        staleRetried = true
        runs.delete(key)
        continue
      }
      // v7.3：账号级风控（非额度文案的 PermissionDenied）——记账后换一个还有额度的账号再试。
      if (isPermissionDenied(error)) {
        markRisk(cookie)
        const alt = await pickUsableCookie(cookie, BASE, triedIdentities, currentAttemptId)
        if (alt) return agentChat({ cookie: alt, body, stream, requestedModel, signal, errorResponse: baseErrorResponse, clientType, sessionMode, switched: true, tried: triedIdentities, attemptId: currentAttemptId, guardRetry })
      }
      // v7.2：只有风控（PermissionDenied）需要改判——外层 errorResponse 绑定的是首选账号，
      // 直接抛会把备用账号的风控记到首选账号头上、误休整 3 小时。其余错误照原样上报，不掩盖真实原因。
      if (switched && isPermissionDenied(error)) {
        return errorResponse(`备用账号被上游风控拒绝：${error.message}`, 429, "insufficient_quota")
      }
      throw error
    }
  }

  const promptEstimate = estimatePromptTokens(payload)
  const translator = new LingxiTranslator(requestedModel, { promptEstimate })

  if (!stream) {
    const frames = []
    let reader
    try {
      reader = withResponseIdleTimeout(response.body).getReader()
      const decoder = new TextDecoder()
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        frames.push(...translator.push(decoder.decode(value, { stream: true })))
      }
      frames.push(...translator.push(decoder.decode()))
      frames.push(...translator.finish())
      const folded = foldFrames(frames)
      folded.usage = translator.nonZeroUsage()
      folded.model = requestedModel
      noteSuccess(cookie, currentAttemptId)
      return new Response(JSON.stringify(folded), { headers: { "Content-Type": "application/json", "X-Magpie-Sign-In": "kept" } })
    } catch (error) {
      try { await reader?.cancel() } catch {}
      signal?.throwIfAborted()
      if (chatErrorCode(error) === "insufficient_quota") {
        // v7：非流式还没吐出任何内容，可以整轮换一个还有额度的账号重试。
        const alt = await pickUsableCookie(cookie, BASE, triedIdentities, currentAttemptId)
        if (alt) return agentChat({ cookie: alt, body, stream, requestedModel, signal, errorResponse: baseErrorResponse, clientType, sessionMode, switched: true, tried: triedIdentities, attemptId: currentAttemptId, guardRetry })
        return quotaResponse(cookie, BASE, error.message)
      }
      if (isPermissionDenied(error)) {
        markRisk(cookie)
        const alt = await pickUsableCookie(cookie, BASE, triedIdentities, currentAttemptId)
        if (alt) return agentChat({ cookie: alt, body, stream, requestedModel, signal, errorResponse: baseErrorResponse, clientType, sessionMode, switched: true, tried: triedIdentities, attemptId: currentAttemptId, guardRetry })
        if (switched) return errorResponse(`备用账号被上游风控拒绝：${error.message}`, 429, "insufficient_quota")
      }
      if (error?.code === "lx_stream_guard") {
        runs.delete(key)
        logStreamGuard("nonstream_guard_retry", { guardRetry, emittedBody: false })
        if (guardRetry < 1 && !signal?.aborted) {
          return agentChat({ cookie, body, stream, requestedModel, signal, errorResponse: baseErrorResponse, clientType, sessionMode, switched, tried: triedIdentities, attemptId: `${currentAttemptId}-g${guardRetry + 1}`, guardRetry: guardRetry + 1 })
        }
        return errorResponse(error.message, 502, "upstream_error")
      }
      return errorResponse(error.message, chatErrorStatus(error), chatErrorCode(error))
    }
  }

  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  let sawError = false
  let streamSwitching = false
  const fail = async (controller, error) => {
    if (sawError || streamSwitching) return
    if (error?.code === "lx_stream_guard") {
      streamSwitching = true
      runs.delete(key)
      logStreamGuard("stream_guard_fail", { guardRetry, emittedBody: translator.emittedBody })
      if (!translator.emittedBody && guardRetry < 1 && !signal?.aborted) {
        try {
          const next = await agentChat({ cookie, body, stream: true, requestedModel, signal, errorResponse: baseErrorResponse, clientType, sessionMode, switched, tried: triedIdentities, attemptId: `${currentAttemptId}-g${guardRetry + 1}`, guardRetry: guardRetry + 1 })
          if (next?.status === 200 && next.body) {
            const reader = next.body.getReader()
            for (;;) {
              const { done, value } = await reader.read()
              if (done) break
              controller.enqueue(value)
            }
            sawError = true
            return
          }
        } catch (innerErr) {
          error = innerErr
        }
      }
      streamSwitching = false
      if (sawError) return
      sawError = true
      const msg = "灵犀上游数据流异常，已拦截并保护会话，请重试"
      try { controller.enqueue(encoder.encode(`data: ${JSON.stringify({ error: { message: msg, type: "upstream_error", code: "upstream_error" } })}\n\n`)) } catch {}
      try { controller.close() } catch {}
      return
    }
    const errCode = chatErrorCode(error)
    // v15：上游 HTTP 200 之后在 SSE 里回错误帧的情况，以前只发一个 error 帧就结束，
    // 不换号（建 run / HTTP 阶段的额度与风控错误在上面的 for(;;) 里已经会换号）。
    // 只要还没吐出任何正文，就整轮换一个还有额度的账号，把它的流直接接进来。
    if (!translator.emittedBody && (errCode === "insufficient_quota" || isPermissionDenied(error))) {
      streamSwitching = true
      try {
        if (isPermissionDenied(error)) markRisk(cookie)
        const alt = await pickUsableCookie(cookie, BASE, triedIdentities, currentAttemptId)
        if (alt) {
          const next = await agentChat({ cookie: alt, body, stream: true, requestedModel, signal, errorResponse: baseErrorResponse, clientType, sessionMode, switched: true, tried: triedIdentities, attemptId: currentAttemptId, guardRetry })
          if (next?.status === 200 && next.body) {
            const reader = next.body.getReader()
            for (;;) {
              const { done, value } = await reader.read()
              if (done) break
              controller.enqueue(value)
            }
            sawError = true // 已由备用账号完整接管，不再补错误帧
            return
          }
        }
      } catch {}
      streamSwitching = false
    }
    sawError = true
    // v5：流式路径只能同步判定额度，按缓存余额分流（真耗尽 vs 临时限额）。
    const errBody = errCode === "insufficient_quota"
      ? quotaFrameSync(cookie, error.message)
      : { message: error.message, type: "upstream_error", code: errCode }
    controller.enqueue(encoder.encode(`data: ${JSON.stringify({ error: errBody })}\n\n`))
    // v37：最终错误必须终止客户端流，不能让宿主在错误帧后继续无限等待。
    try { controller.close() } catch {}
  }
  const transform = new TransformStream({
    async transform(chunk, controller) {
      const frames = []
      try {
        translator.push(decoder.decode(chunk, { stream: true }), frames)
        for (const frame of frames) controller.enqueue(encoder.encode(frame))
      } catch (error) {
        // 先把出错前已经产出的正文吐给客户端，再决定换号还是报错。
        for (const frame of frames) controller.enqueue(encoder.encode(frame))
        await fail(controller, error)
      }
    },
    async flush(controller) {
      const frames = []
      try {
        translator.push(decoder.decode(), frames)
        if (!translator.finished) translator.finish(frames)
        for (const frame of frames) controller.enqueue(encoder.encode(frame))
        if (!sawError) noteSuccess(cookie, currentAttemptId)
      } catch (error) {
        for (const frame of frames) controller.enqueue(encoder.encode(frame))
        await fail(controller, error)
      }
    },
  })
  return new Response(withResponseIdleTimeout(response.body).pipeThrough(transform), {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Magpie-Sign-In": "kept",
    },
  })
}

// ── 余额与任务领取（签到用）────────────────────────────────────────────

// v7.2：余额查询在调度热路径上（换号时要读兄弟账号），必须有超时——
// 原来是裸 fetch，上游挂住会把整条对话无限期卡死。
const BALANCE_TIMEOUT_MS = Math.max(1000, Number(process.env.MAGPIE_LINGXI_BALANCE_TIMEOUT_MS ?? 8000) || 8000)

async function balanceTotal(cookie, base = BASE) {
  try {
    const response = await fetch(`${base}/api/public/v1/credits/balance`, {
      headers: basicHeaders(cookie, base),
      signal: AbortSignal.timeout(BALANCE_TIMEOUT_MS),
    })
    if (!response.ok) return null
    const payload = await response.json()
    const value = Number(payload?.data?.total_balance ?? payload?.data?.balance)
    return Number.isFinite(value) ? value : null
  } catch {
    return null
  }
}

function taskResponseError(response, payload) {
  const code = upstreamErrorCode(payload)
  const unauthorized = response.status === 401 || /^(UserUnauthorized|Unauthorized)$/i.test(code)
  const denied = !unauthorized && (response.status === 403 || /^PermissionDenied$/i.test(code))
  // v27：HTTP200 但应用层失败（result!=ok / code!=success / 错误信封）也是失败，
  // 旧版 return null 把它当成功，导致「领取没领到却被记成已 settled」。
  const bizFail = response.ok && !unauthorized && !denied &&
    Boolean(envelopeError(payload) || (typeof payload?.result === "string" && payload.result.toLowerCase() !== "ok"))
  if (response.ok && !unauthorized && !denied && !bizFail) return null
  const status = unauthorized ? 401 : denied ? 403 : response.ok ? 400 : response.status
  const detail = [code, payload?.v7code, textOfPayload(payload)].filter(Boolean).join(" / ")
  return Object.assign(new Error(`任务中心请求失败 HTTP ${status}${detail ? `：${detail}` : ""}`), { status, upstreamCode: code })
}

async function claimTask(cookie, base, key, date) {
  const suffix = date ? `?date=${encodeURIComponent(date)}` : ""
  const response = await fetch(`${base}/api/public/v1/tasks/${encodeURIComponent(key)}/claim${suffix}`, {
    method: "POST",
    headers: { ...basicHeaders(cookie, base), "Content-Type": "application/json" },
    body: "{}",
    signal: AbortSignal.timeout(20000), // v7.2：领取也要有超时，别把签到/补额度挂死
  })
  const text = await response.text().catch(() => "")
  let payload = {}
  try { payload = text ? JSON.parse(text) : {} } catch { payload = { message: text } }
  const error = taskResponseError(response, payload)
  if (error) throw error
  return payload
}

// 领取日期优先取任务里「今天可领」那一档（+08 口径由上游给，别自己算）。
// ── 灵犀任务中心：一次性任务 ──────────────────────────────────────────
//
// 任务中心除每日签到外还有三个一次性任务：
//   try_expert_mode    「完整体验一次灵犀专家模式」  200 智点
//   try_group_chat     「体验一次群聊功能」            400 智点
//   use_lingxi_client  「使用灵犀客户端」              800 智点
//
// 本插件只走 HTTP：上游已判 claimable 的直接领；群聊任务用官方 imchat 接口
// 建群再解散；「专家模式 / 使用客户端」需要一次真实客户端对话（服务端按
// AI Gateway 的会话判定），纯 HTTP 做不到 —— 保持 incomplete，不假装修好了。
// 建群要求会话已完成（execution_status/terminal_status = completed），
// 没有已完成会话时这个任务做不了 —— 返回空串让调用方如实报告。
async function pickGroupChatSession(cookie, base) {
  try {
    // session_list 直接给 status（"finished" = 已完成），不用逐个查详情；
    // 详情接口的字段名与它不同（session_status 数字），别混用。
    const response = await fetch(
      `${base}/api/public/v1/session_list?limit=30&exclude_agent=false&session_types=cowork_client&session_types=cowork_web&session_types=chat`,
      { headers: basicHeaders(cookie, base), signal: AbortSignal.timeout(20000) },
    )
    if (!response.ok) return ""
    const payload = await response.json().catch(() => ({}))
    const list = Array.isArray(payload?.data?.list) ? payload.data.list : []
    for (const session of list) {
      const id = String(session?.session_id ?? "")
      const status = String(session?.status ?? "")
      if (id && (status === "finished" || status === "completed")) return id
    }
    return ""
  } catch {
    return ""
  }
}

async function createGroupChatWith(cookie, base, sessionId) {
  try {
    const response = await fetch(`${base}/api/imchat/v1/channels`, {
      method: "POST",
      headers: { ...basicHeaders(cookie, base), "Content-Type": "application/json" },
      body: JSON.stringify({ session_id: sessionId, expect_model: "plan_pro" }),
      signal: AbortSignal.timeout(20000),
    })
    const text = await response.text().catch(() => "")
    let payload = {}
    try { payload = JSON.parse(text) } catch {}
    if (!response.ok) {
      const detail = [payload?.result, payload?.v7code, textOfPayload(payload) || text].filter(Boolean).join(" / ").slice(0, 160)
      return { ok: false, error: `建群 HTTP ${response.status}${detail ? `：${detail}` : ""}` }
    }
    const channelId = String(payload?.data?.channel_id ?? "")
    return channelId ? { ok: true, channelId } : { ok: false, error: "无 channel_id" }
  } catch (e) {
    return { ok: false, error: String(e?.message || e).slice(0, 80) }
  }
}

/** 解散刚建的群，避免留垃圾群 */
async function deleteGroupChat(cookie, base, channelId) {
  if (!channelId) return
  try {
    await fetch(`${base}/api/imchat/v1/channels/${channelId}`, {
      method: "DELETE",
      headers: basicHeaders(cookie, base),
      signal: AbortSignal.timeout(15000),
    })
  } catch {}
}

/**
 * 把「做不出来」的一次性任务做出来：
 *   一次 app-server 对话 → 同时带出「专家模式」+「客户端」两个任务
 *   复用该会话建群 → 解散 → 重拉任务 → 领取所有 claimable
 * 余额为 0 时不做任何消耗性动作。
 * 返回 { bonus, message }。
 */
// 为了让「专家模式 / 使用客户端」两个任务有机会被服务端判定，发一次最小对话：
//   · 客户端任务：请求头与会话都标成 365wps-lingxi-client
//   · 专家任务：会话参数带 session_mode=expert，agent_input.current_mode=expert
// 纯 HTTP 只能做到这些；是否算完成由服务端决定，所以调用方必须重拉任务看状态，
// 不能假设成功（更不会伪造 claimed）。
// 专家模式走网页端同款 aigc 平面：session_mode:"expert" 建会话 + with_expert:true 发对话。
// 这是渲染层 `createSession(..., {session_mode:"expert"})` 的原样复刻，纯 HTTP。
async function runExpertConversationViaAigc(cookie, base, text = TASK_TEXT) {
  await throttleChat(cookie, undefined, TASK_CHAT_MIN_INTERVAL_MS) // v27：后台任务保留最小间隔节流
  const headers = {
    Cookie: clientCookie(cookie),
    "Content-Type": "application/json",
    "X-Cc-Version": "1",
    "X-Client-Type": "lingxi-web",
    "X-Cc-Entrance": "default",
    "User-Agent": UA,
    Referer: `${base}/`,
  }
  const session = await fetch(`${base}/api/aigc/v3/assistant/sessions`, {
    method: "POST",
    headers,
    body: JSON.stringify({ session_mode: "expert" }),
    signal: AbortSignal.timeout(30000),
  })
  if (!session.ok) return { ok: false, detail: `aigc 会话 HTTP ${session.status}` }
  const sj = await session.json().catch(() => ({}))
  const id = String(sj?.data?.session_id ?? "")
  if (!id) return { ok: false, detail: "aigc 会话未返回 session_id" }

  const payload = {
    question: text,
    expect_model: "plan_pro",
    user_input: { text },
    thinking: "auto",
    with_mcp: false,
    with_expert: true,
  }
  const res = await fetch(`${base}/api/aigc/v3/assistant/sessions/${id}/completions`, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(120000),
  })
  const body = await res.text().catch(() => "")
  if (!res.ok) return { ok: false, detail: `aigc 对话 HTTP ${res.status} ${body.slice(0, 120)}` }
  const bizError = taskConversationResponseError(body)
  if (bizError) return { ok: false, detail: `aigc 对话失败 ${bizError}` }
  return { ok: true, detail: "aigc 专家对话完成" }
}

// client_type 只能取白名单值（lingxi_claw / pc_web / …）；
// "365wps-lingxi-client" 是服务端从 lingxi_claw 映射出的网关 Product-Name，
// 直接当 client_type 发会话会被上游走到异常路径（实测 AuditFailed）。
// 文案也不能用 "hi" 这类裸词——cowork 平面的风控会拒（实测 AuditFailed）。
const TASK_TEXT = "请用两三句话介绍一下你自己，包括你擅长的任务类型"
// v33：模拟真人做任务——严格逐项串行，但顺序、反应时间、项间停顿和操作间隔都不固定。
// 这些只能降低“固定机器节拍”特征，不能承诺上游不风控。
const TASK_TEXTS = [
  TASK_TEXT,
  "你好，刚开始用灵犀，能简单说说你能帮我做哪些事吗？",
  "用两三句话介绍下你自己吧，不用太正式，我在熟悉这个工具",
  "帮我列一个本周工作计划的提纲，分优先级，控制在十条以内",
  "周报开头怎么写比较自然？给我两个不同风格的短例子",
  "把『项目推进顺利但排期有点紧』这句话润色得更专业一些",
  "帮我想五个给部门周会起标题的方式，轻松一点的",
  "Excel 里怎么按条件统计某列出现次数？给我一个简单公式并解释一下",
  "如果要在 10 页 PPT 里讲清楚一个新功能的价值，目录该怎么排？",
  "帮我起草一封给客户的进度同步邮件，语气礼貌简洁，100 字左右",
  "会议纪要一般应该包含哪几个固定部分？给我一个通用模板",
  "把『下午三点开会讨论方案』改写成一条正式的群通知",
  "给我三条提高工作效率的小建议，每条一句话就行",
  "帮我写一段产品的自我介绍文案，面向第一次接触的用户",
  "怎么把一堆零散的用户反馈归类整理？给我一个分类思路",
  "帮我列一个新手入职第一周的待办清单，偏行政和 IT 准备",
  "『这个方案的成本可控，但需要两周验证』翻译成英文邮件用语",
  "如果要做一次 15 分钟的读书分享，结构怎么安排比较舒服？",
  "给我几个团队破冰小问题的点子，不要太尬的那种",
  "帮我把『尽快、大概、可能』这类模糊词换成更明确的表达建议",
]
const obPromptTopics = [
  "季度复盘结论", "新品上线公告", "部门月度预算说明", "客户回访纪要", "版本更新日志",
  "年中述职摘要", "跨部门协作流程", "供应商比价结论", "团建活动方案", "新人培训安排",
  "售后常见问题汇总", "市场调研初步发现", "本周数据异动说明", "项目里程碑复盘", "差旅报销注意事项",
  "产品需求优先级说明", "渠道投放效果总结", "客服响应时长改进建议", "内部知识库目录", "季度目标拆解草稿",
]
const obPromptFormats = [
  "整理成一份条理清晰的三段式提纲", "提炼成五条关键要点，每条不超过 25 字", "写成一段 150 字左右的简短说明",
  "列出一个适合放进表格的对比框架", "给出三个最实际的下一步行动建议",
]
const obPromptOpeners = ["", "你好，", "麻烦帮我", "有空帮我", "我刚接触灵犀，想请你", "请帮我"]
const obRecentTaskTexts = []
function buildTaskPromptPool() {
  const extra = []
  for (const t of obPromptTopics) {
    for (const f of obPromptFormats) {
      for (const o of obPromptOpeners) extra.push(`${o}${t}${f}`)
    }
  }
  return [...TASK_TEXTS, ...extra]
}
const TASK_PROMPT_ALL = buildTaskPromptPool()
const randomBetween = (min, max) => min + Math.floor(Math.random() * Math.max(1, max - min + 1))
function nextAccountTaskText(cookie, used = []) {
  // local patch: lingxi full closure & anti-link pack v5 — per-account deterministic prompt deck (no two accounts draw same sequence on same day)
  const usedArr = Array.isArray(used) ? used : []
  const id = identityOf(cookie || "")
  const daySeed = createHash("sha256").update("prompt-deck:" + id + ":" + Math.floor(Date.now() / 86400000)).digest()
  const candidates = TASK_PROMPT_ALL.slice()
  let s0 = daySeed.readUInt32BE(0) || 1
  const rnd = () => { s0 = (Math.imul(s0, 1664525) + 1013904223) >>> 0; return s0 / 4294967296 }
  for (let i = candidates.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1))
    const t = candidates[i]; candidates[i] = candidates[j]; candidates[j] = t
  }
  const fresh = candidates.filter((t) => !usedArr.includes(t))
  const pool = fresh.length ? fresh : candidates
  return pool[Math.floor(rnd() * pool.length)]
}
function nextTaskText(used = []) {
  let pool = TASK_PROMPT_ALL.filter((text) => !used.includes(text) && !obRecentTaskTexts.includes(text))
  if (!pool.length) pool = TASK_TEXTS.filter((text) => !used.includes(text))
  if (!pool.length) pool = TASK_TEXTS
  const text = pool[Math.floor(Math.random() * pool.length)]
  used.push(text)
  obRecentTaskTexts.push(text)
  if (obRecentTaskTexts.length > 300) obRecentTaskTexts.splice(0, obRecentTaskTexts.length - 300)
  return text
}
const HUMAN_PAUSE_MIN_MS = Math.max(0, Number(process.env.MAGPIE_LINGXI_HUMAN_PAUSE_MIN_MS ?? 8000) || 0)
const HUMAN_PAUSE_MAX_MS = Math.max(HUMAN_PAUSE_MIN_MS, Number(process.env.MAGPIE_LINGXI_HUMAN_PAUSE_MAX_MS ?? 20000) || 0)
const HUMAN_LONG_PAUSE_RATE = Math.min(1, Math.max(0, Number(process.env.MAGPIE_LINGXI_HUMAN_LONG_PAUSE_RATE ?? 0.15) || 0))
const HUMAN_LONG_PAUSE_MIN_MS = Math.max(0, Number(process.env.MAGPIE_LINGXI_HUMAN_LONG_PAUSE_MIN_MS ?? 25000) || 0)
const HUMAN_LONG_PAUSE_MAX_MS = Math.max(HUMAN_LONG_PAUSE_MIN_MS, Number(process.env.MAGPIE_LINGXI_HUMAN_LONG_PAUSE_MAX_MS ?? 60000) || 0)
const HUMAN_REACTION_MIN_MS = Math.max(0, Number(process.env.MAGPIE_LINGXI_HUMAN_REACTION_MIN_MS ?? 1200) || 0)
const HUMAN_REACTION_MAX_MS = Math.max(HUMAN_REACTION_MIN_MS, Number(process.env.MAGPIE_LINGXI_HUMAN_REACTION_MAX_MS ?? 4500) || 0)
const HUMAN_CLICK_MIN_MS = Math.max(0, Number(process.env.MAGPIE_LINGXI_HUMAN_CLICK_MIN_MS ?? 250) || 0)
const HUMAN_CLICK_MAX_MS = Math.max(HUMAN_CLICK_MIN_MS, Number(process.env.MAGPIE_LINGXI_HUMAN_CLICK_MAX_MS ?? 1100) || 0)
const humanTimingEnabled = () => HUMAN_PAUSE_MAX_MS > 0
// 平方分布让短停顿更常见；偶发长停顿模拟阅读/思考，避免每次都是同一速率。
function nextHumanPauseMs({ allowLong = true } = {}) {
  const span = HUMAN_PAUSE_MAX_MS - HUMAN_PAUSE_MIN_MS
  let wait = HUMAN_PAUSE_MIN_MS + Math.floor(Math.random() ** 2 * (span + 1))
  if (allowLong && Math.random() < HUMAN_LONG_PAUSE_RATE) wait += randomBetween(HUMAN_LONG_PAUSE_MIN_MS, HUMAN_LONG_PAUSE_MAX_MS)
  return wait
}
function nextHumanReactionMs() { return randomBetween(HUMAN_REACTION_MIN_MS, HUMAN_REACTION_MAX_MS) }
function nextHumanClickMs() { return randomBetween(HUMAN_CLICK_MIN_MS, HUMAN_CLICK_MAX_MS) }
async function humanPause(opts = {}) {
  if (!humanTimingEnabled()) return
  const wait = nextHumanPauseMs(opts)
  if (wait > 0) await sleep(wait)
}
async function humanReaction() {
  if (humanTimingEnabled()) await sleep(nextHumanReactionMs())
}
async function humanClickGap() {
  if (humanTimingEnabled()) await sleep(nextHumanClickMs())
}
function shuffled(items) {
  const out = [...items]
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[out[i], out[j]] = [out[j], out[i]]
  }
  return out
}

async function pickTaskModel(cookie, base) {
  try {
    const skip = new Set(["auto", "plan_pro", "plan_max"])
    const list = await fetchModelPlans(cookie, base)
    // local patch: 选倍率最低的模型（解析 "～0.04x"/"0.12x"），避免误选贵价模型烧智点
    const rateOf = (m) => {
      const raw = String(m?.multiplier ?? "").replace(/[～~]/g, "").match(/(\d+(?:\.\d+)?)/)
      const n = raw ? Number(raw[1]) : NaN
      return Number.isFinite(n) && n > 0 ? n : 999
    }
    const candidates = Array.isArray(list) ? list.filter((m) => m?.id && !skip.has(m.id)) : []
    candidates.sort((a, b) => rateOf(a) - rateOf(b))
    if (candidates[0]?.id) return candidates[0].id
  } catch {}
  return "deepseek-v4.1-flash"
}

// 会话执行状态是客户端自己上报的（真实内核抓包）：
//   run 创建后 PUT {group_id, status:"running", run_token:group_id, lease_seconds:90}
//   对话完成后 PUT {status:"completed", terminal_reason:"completed"}
// 不上报的话服务端永远不知道会话结束 —— 会话不到 completed，
// 建群 400、任务翻转、会话列表状态全都会卡住。
async function putExecutionStatus(cookie, base, run, status) {
  const body = { group_id: run.groupId, status, run_token: run.groupId }
  if (status === "running") body.lease_seconds = 90
  if (status === "completed") body.terminal_reason = "completed"
  const response = await fetch(`${run.base || base}/api/public/v1/sessions/${run.sessionId}/execution_status`, {
    method: "PUT",
    headers: { Cookie: clientCookie(cookie), "Content-Type": "application/json", "User-Agent": UA },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  })
  if (!response.ok) throw new Error(`执行状态 ${status} 上报失败：HTTP ${response.status}`)
}

// v36：HTTP 200 不等于任务对话成功；解析 JSON/SSE 业务错误帧，避免把拒绝说成“对话完成”。
function taskConversationResponseError(text) {
  const raw = String(text || "")
  if (!raw.trim()) return ""
  const lines = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  for (const line of lines) {
    if (line === "[DONE]" || line.startsWith("event:") || line.startsWith(":")) continue
    const payloadText = line.startsWith("data:") ? line.slice(5).trim() : line
    if (!payloadText || payloadText === "[DONE]") continue
    let payload
    try { payload = JSON.parse(payloadText) } catch { continue }
    if (!payload || typeof payload !== "object") continue
    const merged = {
      ...payload,
      ...(payload.error && typeof payload.error === "object" ? payload.error : {}),
      ...(payload.data && typeof payload.data === "object" ? payload.data : {}),
    }
    const event = String(payload.event || payload.type || "")
    const code = String(merged.result || merged.code || "")
    if (event === "error" || event === "force.stop" ||
        /^(PermissionDenied|UserUnauthorized|Unauthorized)$/i.test(code) ||
        isAuditError(merged) || envelopeError(merged)) {
      const detail = [code, merged.v7code, textOfPayload(merged)].filter(Boolean).join(" / ")
      return (detail || event || "upstream_error").slice(0, 160)
    }
  }
  return ""
}

async function runTaskConversation(cookie, base, { clientType, sessionMode, currentMode, text } = {}) {
  const gate = await checkPaidTaskAllowed(cookie, base || BASE)
  if (!gate.ok) return { ok: false, blocked: true, reason: gate.reason, detail: gate.note }
  await throttleChat(cookie, undefined, TASK_CHAT_MIN_INTERVAL_MS) // v27：后台任务保留最小间隔节流
  const model = await pickTaskModel(cookie, base)
  const body = {
    stream: false,
    model,
    messages: [{ role: "user", content: text || TASK_TEXT }],
    // 上游按用量扣智点（整数余额）；回答太短可能凑不够 1 智点而不产生计费记录，
    // 给到正常对话的规模（实测真实客户端一句"你好"扣 1 智点）。
    max_tokens: 4096,
  }
  const errorResponse = (message, status = 502, code = "upstream_error") => new Response(
    JSON.stringify({ error: { message, code } }),
    { status, headers: { "Content-Type": "application/json" } },
  )
  try {
    const key = `${identityOf(cookie)}|task:${model}|${clientType || ""}|${sessionMode || ""}|${Date.now()}:${++uncachedRunSequence}`
    const sessionExtra = {
      ...(clientType ? { client_type: clientType } : {}),
      ...(sessionMode ? { session_mode: sessionMode } : {}),
    }
    const runExtra = {
      ...(clientType ? { clientType } : {}),
      ...(currentMode ? { currentMode } : {}),
    }
    const signal1 = AbortSignal.timeout(120000)
    let run = await ensureRun(cookie, key, model, text || TASK_TEXT, signal1, sessionExtra, runExtra, false)
    await putExecutionStatus(cookie, base, run, "running")
    let response
    try {
      response = await requestAgent(cookie, run, buildAgentBody(body, model), signal1, clientType, { background: true })
    } catch (error) {
      if (!looksLikeStaleRun(error.message)) throw error
      runs.delete(key)
      const signal2 = AbortSignal.timeout(120000) // local patch: 重试用全新超时信号
      run = await ensureRun(cookie, key, model, text || TASK_TEXT, signal2, sessionExtra, runExtra, false)
      response = await requestAgent(cookie, run, buildAgentBody(body, model), signal2, clientType, { background: true })
    }
    const text2 = await response.text().catch(() => "")
    if (!response.ok) return { ok: false, sessionId: run.sessionId, detail: `HTTP ${response.status} ${text2.slice(0, 120)}` }
    const responseError = taskConversationResponseError(text2)
    if (responseError) return { ok: false, sessionId: run.sessionId, detail: responseError }
    await putExecutionStatus(cookie, base, run, "completed") // local patch: 校验通过后再上报 completed
    return { ok: true, sessionId: run.sessionId, detail: "对话完成" }
  } catch (error) {
    return { ok: false, sessionId: "", detail: String(error?.message || error).slice(0, 140) }
  }
}

// 轮询会话直到服务端把它标成 completed（建群的前置条件）
async function waitSessionCompleted(cookie, base, sessionId, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      // 列表接口的 status（"finished"）是实测可靠字段；详情接口只有数字 session_status。
      const d = await fetch(
        `${base}/api/public/v1/session_list?limit=30&exclude_agent=false&session_types=cowork_client&session_types=cowork_web&session_types=chat`,
        { headers: basicHeaders(cookie, base), signal: AbortSignal.timeout(15000) },
      )
      if (d.ok) {
        const j = await d.json().catch(() => ({}))
        const list = Array.isArray(j?.data?.list) ? j.data.list : []
        const hit = list.find((x) => String(x?.session_id ?? "") === sessionId)
        const status = String(hit?.status ?? "")
        if (status === "finished" || status === "completed") return true
      }
    } catch {}
    await sleep(3000)
  }
  return false
}

// 昵称：GET /api/public/v1/account/profile → { data:{ id, name, corp_id } }。
// 只有这一个端点回昵称（issue #3 实测：user/info 等全是 404），没有手机号。
const profileCache = new Map()

async function fetchProfile(cookie, base = BASE) {
  const sid = extractSid(cookie)
  const hit = profileCache.get(sid)
  if (hit && Date.now() - hit.at < 60 * 60 * 1000) return hit.value
  try {
    const res = await fetch(`${base}/api/public/v1/account/profile`, { headers: basicHeaders(cookie, base), signal: AbortSignal.timeout(15000) }) // v30：昵称查询加超时
    if (!res.ok) return {}
    const json = await res.json().catch(() => ({}))
    const value = {
      id: String(json?.data?.id ?? ""),
      name: String(json?.data?.name ?? "").trim(),
    }
    profileCache.set(sid, { at: Date.now(), value })
    return value
  } catch {
    return {}
  }
}

// Refresh must distinguish a valid WPS cookie from a failed profile lookup.
// The normal profile helper is intentionally best-effort and cached for UI metadata,
// so it cannot be used to decide whether auth.refresh succeeded.
// local patch: 从本机灵犀桌面客户端 Cookie 库找回同一 uid 的新凭证（自动恢复登录）
async function tryRecoverCookieFromLocal(oldCookie, base = BASE) {
  try {
    const res = await Promise.race([
      importLocalAccount(),
      new Promise((r) => setTimeout(() => r(null), 15000)),
    ])
    const found = []
    const seen = new Set()
    const walk = (v, depth) => {
      if (!v || depth > 6) return
      if (typeof v === "string") {
        if (/wps_sid=/.test(v) && v.length < 4096) found.push(v)
        return
      }
      if (typeof v !== "object" || seen.has(v)) return
      seen.add(v)
      for (const k of Object.keys(v)) walk(v[k], depth + 1)
    }
    walk(res, 0)
    const wantUid = extractUid(oldCookie || "")
    const uniq = [...new Set(found)].filter((c) => extractSid(c)?.length >= 16 && (!wantUid || extractUid(c) === wantUid))
    for (const cand of uniq) {
      if (cand === oldCookie) continue
      const v = await verifyHost(cand, base, 10000).catch(() => null)
      if (v?.ok) return cand
    }
  } catch {}
  return ""
}

async function fetchProfileForRefresh(cookie, base = BASE) {
  const response = await fetch(`${base}/api/public/v1/account/profile`, {
    headers: basicHeaders(cookie, base),
    signal: AbortSignal.timeout(20000), // v30：refresh 校验不再裸等
  })
  if (response.status === 401 || response.status === 403) {
    // 空 body 的 401/403 往往是边缘/WAF 拒绝，不是凭据失效。先读 body，把「厂商真的
    // 说了登录态没了」和「边缘拒绝」分开，调用方才不会把还活着的账号标成掉登录。
    const text = typeof response.text === "function" ? await response.text().catch(() => "") : ""
    // local patch: 非空 HTML/WAF 401 同样可能是边缘拒绝；只有 JSON 明确报未授权才判登录失效
    const trimmed = String(text || "").trim()
    let edgeRefusal = !trimmed || trimmed.startsWith("<")
    if (!edgeRefusal) {
      try {
        const j = JSON.parse(trimmed)
        const code = String(j?.code ?? j?.result ?? "").toLowerCase()
        edgeRefusal = response.status === 401 ? !["userunauthorized", "unauthorized"].includes(code) : true
      } catch { edgeRefusal = true }
    }
    throw Object.assign(new Error(`WPS profile rejected the login: HTTP ${response.status}`), { status: response.status, edgeRefusal })
  }
  if (!response.ok) {
    throw Object.assign(new Error(`WPS profile request failed: HTTP ${response.status}`), { status: response.status })
  }

  const json = await response.json()
  const code = String(json?.code ?? json?.result ?? "").toLowerCase()
  if (["userunauthorized", "unauthorized", "permissiondenied"].includes(code)) {
    const status = code === "permissiondenied" ? 403 : 401
    throw Object.assign(new Error(`WPS profile rejected the login: ${code}`), { status })
  }
  if (!json?.data || typeof json.data !== "object") {
    throw Object.assign(new Error("WPS profile response did not contain account data"), { status: 502 })
  }

  return {
    id: String(json.data.id ?? ""),
    name: String(json.data.name ?? "").trim(),
  }
}

// 群聊任务全流程（网页端建群的原样复刻，纯 HTTP/WS）：
//   1. 建 cowork_web 会话
//   2. WSS completions/ws 发一次 user.input（服务端据此把会话标记为真实使用）
//   3. 等 run.end
//   4. POST channels 建群 → 解散（任务判定"创建或加入任意一个群聊"）
// 测试可注入 FakeWS；生产环境用全局 WebSocket（Node 22+ / Bun 均内置）
let groupWSFactory = null

async function runGroupTaskConversation(cookie, base, { text } = {}) {
  const headers = {
    Cookie: clientCookie(cookie),
    "Content-Type": "application/json",
    Accept: "application/json, text/plain, */*",
    "User-Agent": UA,
    Origin: base,
    Referer: `${base}/advanced/chat`,
  }
  let sessionId = ""
  try {
    const s = await fetch(`${base}/api/aioffice/v1/cowork/sessions`, {
      method: "POST", headers, body: JSON.stringify({ session_type: "cowork_web" }),
      signal: AbortSignal.timeout(30000),
    })
    sessionId = String((await s.json().catch(() => ({})))?.data?.session_id ?? "")
    if (!sessionId) return { ok: false, detail: `cowork_web 会话 HTTP ${s.status}` }
  } catch (error) {
    return { ok: false, detail: String(error?.message || error).slice(0, 120) }
  }

  const wsUrl = `${base.replace(/^http/, "ws")}/api/aioffice/v1/sessions/${sessionId}/completions/ws`
  const model = "plan_pro" // 群聊频道固定用 plan_pro（网页端一致）
  await throttleChat(cookie, undefined, TASK_CHAT_MIN_INTERVAL_MS) // v27：群聊 WS 走任务节流
  let wsFailure = ""
  const opened = await new Promise((resolve) => {
    const ws = (groupWSFactory || ((u, o) => new WebSocket(u, o)))(wsUrl, { headers: { Cookie: clientCookie(cookie), "User-Agent": UA, Origin: base } })
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    const close = () => { try { ws.close() } catch {} }
    const timer = setTimeout(() => { wsFailure = "等待 run.end 超时"; finish(false); close() }, 60000)
    ws.onopen = () => {
      ws.send(JSON.stringify({
        event: "user.input",
        data: {
          agent_input: {
            text: text || TASK_TEXT, files: [], refs: [],
            expect_model: model, reasoning_effort: "low",
            permission_mode: "default", current_mode: "agent",
            browser_plugin_enabled: false,
          },
          headers: { client_type: "lingxi_claw", open_position: "clawapp" },
        },
      }))
    }
    ws.onmessage = (ev) => {
      try {
        const j = JSON.parse(ev.data)
        if (j.event === "run.end" || j.event === "stream.end" || j.event === "done") {
          finish(true)
          close()
        }
        if (j.event === "error" || j.event === "force.stop") {
          const d = j.data || {}
          wsFailure = [d.result || j.code, d.v7code, d.hint || d.msg].filter(Boolean).join(" / ") || String(j.event)
          finish(false)
          close()
        }
      } catch {}
    }
    ws.onerror = (ev) => { if (!wsFailure) wsFailure = String(ev?.message || "连接失败").slice(0, 120); finish(false); close() }
    // v27.1.2：close 本身就是终态。此前这里只清 timer，超时 close 后 Promise 永远 pending，
    // 会让手动签到卡在群聊任务；正常 run.end 已 settle 时这里是 no-op。
    ws.onclose = (ev) => { if (!wsFailure) wsFailure = `连接关闭(${ev?.code ?? 0})`; finish(false) }
  })
  if (!opened) return { ok: false, detail: `WS 对话未完成${wsFailure ? `（${wsFailure}）` : ""}` }

  // 建群 → 解散（判定"创建或加入任意一个群聊"）
  const group = await createGroupChatWith(cookie, base, sessionId)
  if (!group.ok) return { ok: false, detail: group.error || "建群失败" }
  // local patch: lingxi full closure & anti-link pack v5 — ensure test group is actually deleted (verify status, retry once)
  let cleaned = false
  for (let i = 0; i < 2 && !cleaned; i++) {
    try {
      const dr = await lxAccountFetch(cookie, `${base}/api/imchat/v1/channels/${encodeURIComponent(group.channelId)}`, {
        method: "DELETE", headers: basicHeaders(cookie, base), signal: AbortSignal.timeout(15000),
      })
      cleaned = dr.ok || dr.status === 404
    } catch {}
    if (!cleaned) await sleep(1500)
  }
  return { ok: true, detail: cleaned ? "建群并解散 ✓" : "建群 ✓（解散接口未确认，请稍后核对群聊列表）" }
}

// ── local patch: growth_plan 成长计划引擎（每日专家对话/全量 claimable 领取/里程碑领取） ──
const GP_SCOPE = "lingxi_client"
const GP_EXPERT_COOLDOWN_MS = 20 * 60 * 1000
const gpExpertAttemptAt = new Map()
// local patch: lingxi full closure & anti-link pack v5 — persisted cooldown map on D drive (survives plugin reload without re-firing paid chats)
function gpAttemptDiskLoad() {
  try { return JSON.parse(readFileSync(join(STATE_DIR, "lingxi-gp-attempt.json"), "utf8")) || {} } catch { return {} }
}
function gpAttemptPersistGet(key) {
  const mem = gpExpertAttemptAt.get(key)
  if (mem) return mem
  const v = Number(gpAttemptDiskLoad()[key] || 0)
  if (v) gpExpertAttemptAt.set(key, v)
  return v
}
function gpAttemptPersistSet(key, value) {
  gpExpertAttemptAt.set(key, value)
  try {
    const all = gpAttemptDiskLoad()
    const now = Date.now()
    for (const k of Object.keys(all)) if (now - Number(all[k]) > 48 * 3600 * 1000) delete all[k]
    all[key] = value
    const tmp = join(STATE_DIR, `lingxi-gp-attempt.${process.pid}.tmp`)
    writeFileSync(tmp, JSON.stringify(all), "utf8")
    renameSync(tmp, join(STATE_DIR, "lingxi-gp-attempt.json"))
  } catch {}
}

async function listGrowthPlan(cookie, base) {
  try {
    const res = await fetch(`${base}/api/public/v1/growth_plan?entry_scope=${GP_SCOPE}`, {
      headers: basicHeaders(cookie, base),
      signal: AbortSignal.timeout(20000),
    })
    if (!res.ok) return null
    const j = await res.json().catch(() => null)
    if (j?.result !== "ok" || !j?.data) return null
    return {
      login_reward: Array.isArray(j.data.login_reward) ? j.data.login_reward : [],
      tasks: Array.isArray(j.data.tasks) ? j.data.tasks : [],
      milestones: Array.isArray(j.data.milestones) ? j.data.milestones : [],
    }
  } catch { return null }
}

async function claimGrowthTask(cookie, base, key, periodKey, body) {
  let url = `${base}/api/public/v1/growth_plan/tasks/${encodeURIComponent(key)}/claim?entry_scope=${GP_SCOPE}`
  if (periodKey) url += `&period_key=${encodeURIComponent(periodKey)}`
  const headers = { ...basicHeaders(cookie, base) }
  const opts = { method: "POST", headers, signal: AbortSignal.timeout(20000) }
  if (body !== undefined) {
    headers["Content-Type"] = "application/json"
    opts.body = JSON.stringify(body)
  }
  const res = await fetch(url, opts)
  const text = await res.text().catch(() => "")
  let json = null
  try { json = JSON.parse(text) } catch {}
  return { status: res.status, json }
}


// lingxi enhancement pack v3 (skill free channel + credit-zero fallback + claim-block aware onboarding)
const SKILL_PROMPTS_V3 = [
  "使用 deep-research 技能，帮我用两句话说说怎么快速查清楚一个陌生行业的基本情况",
  "使用 deep-research 技能，简单帮我查一下本周常见的办公软件小技巧，列三条就行",
  "使用 deep-research 技能，帮我总结一下整理会议纪要最实用的三个方法",
  "使用 deep-research 技能，帮我列一下新手做工作汇报时最容易忽略的两三点",
]
let __skillWSFactoryV3 = null
function __skillCookieV3(cookie) {
  const c = String(cookie || "").trim()
  return c.includes("wps_sid=") ? c : `wps_sid=${c}`
}
async function runFreeSkillConversation(cookie, base = "https://lingxi.wps.cn", opts = {}) {
  const text = opts.text || SKILL_PROMPTS_V3[Math.floor(Math.random() * SKILL_PROMPTS_V3.length)]
  const H = { Cookie: __skillCookieV3(cookie), "Content-Type": "application/json", Accept: "application/json", "User-Agent": UA, Origin: base, Referer: `${base}/` }
  try {
    await throttleChat(cookie, undefined, TASK_CHAT_MIN_INTERVAL_MS).catch(() => {})
  } catch {}
  const s = await fetch(`${base}/api/aioffice/v1/cowork/sessions`, {
    method: "POST",
    headers: H,
    body: JSON.stringify({ session_type: "cowork_client", agent_version: 2, client_type: "lingxi_claw", session_mode: "agent" }),
    signal: AbortSignal.timeout(20000),
  })
  const sj = await s.json().catch(() => ({}))
  const sid = String(sj?.data?.session_id || "")
  if (!sid) return { ok: false, detail: `session HTTP ${s.status}` }
  await sleep(opts.fast ? 50 : 2500 + Math.floor(Math.random() * 2500))
  const wsUrl = `${base.replace(/^http/, "ws")}/api/aioffice/v1/sessions/${sid}/completions/ws`
  const Ctor = __skillWSFactoryV3 || WebSocket
  const wsRes = await new Promise((resolve) => {
    let ws = null
    let done = false
    const finish = (ok, detail) => {
      if (done) return
      done = true
      clearTimeout(timer)
      try { ws && ws.close() } catch {}
      resolve({ ok, detail })
    }
    const timer = setTimeout(() => finish(false, "timeout"), opts.fast ? 15000 : 75000)
    try {
      ws = new Ctor(wsUrl, { headers: { Cookie: clientCookie(cookie), "User-Agent": UA, Origin: base } })
    } catch (e) {
      finish(false, "ws ctor " + String(e?.message || e).slice(0, 60))
      return
    }
    ws.onopen = () => {
      try {
        ws.send(JSON.stringify({
          event: "user.input",
          data: {
            agent_input: { text, files: [], refs: [], expect_model: "plan_pro", reasoning_effort: "low", permission_mode: "default", current_mode: "agent", browser_plugin_enabled: false, skills: ["deep-research"], skill_names: ["deep-research"] },
            headers: { client_type: "lingxi_claw", open_position: "clawapp" },
          },
        }))
      } catch (e) { finish(false, "ws send " + String(e?.message || e)) }
    }
    ws.onmessage = (ev) => {
      const raw = String(ev.data || "")
      const sl = raw.toLowerCase()
      if (sl.includes("permissiondenied") || sl.includes("creditinsufficient") || sl.includes("auditfailed")) finish(false, raw.slice(0, 120))
      else if (raw.includes("run.end")) finish(true, "run.end")
    }
    ws.onerror = (ev) => finish(false, "ws error")
    ws.onclose = (ev) => { if (!done) finish(false, `close ${ev?.code ?? 0}`) }
  })
  return { ...wsRes, sessionId: sid }
}

async function completeGrowthPlan(cookie, base, { allowActions = false, force = false } = {}) {
  const notes = []
  let bonus = 0
  try {
    let gp = await listGrowthPlan(cookie, base)
    if (!gp) return { bonus: 0, message: "" }

    // 1) 每日专家对话任务（已验证配方：expert 会话一次即翻转 claimable）
    const expertTask = gp.tasks.find((t) => t.task_key === "daily_expert_mode")
    // local patch: lingxi full closure & anti-link pack v5 — claim-block aware growth engine + persisted per-day cooldown
    const gpClaimBlocked = (() => {
      try { return Boolean(claimBlockedInfo(cookie)) || claimDeniedKeys(cookie).size > 0 } catch { return false }
    })()
    let gpClaimStopped = false
    const gpDay = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10)
    if (expertTask && expertTask.status === "incomplete" && allowActions && !gpClaimBlocked && !isRisky(cookie) && riskCooldownUntilMs(cookie) <= Date.now()) {
      const day = gpDay
      const mapKey = `${identityOf(cookie)}|gp-expert:${day}`
      const last = gpAttemptPersistGet(mapKey) || 0
      if (force || Date.now() - last > GP_EXPERT_COOLDOWN_MS) {
        const gpGate = await checkPaidTaskAllowed(cookie, base)
        if (!gpGate.ok) { notes.push(`成长计划·专家对话跳过（${gpGate.note}）`); gp = (await listGrowthPlan(cookie, base)) || gp } else {
        gpExpertAttemptAt.set(mapKey, Date.now())
        const r = await runTaskConversation(cookie, base, {
          clientType: "lingxi_claw",
          sessionMode: "expert",
          currentMode: "expert",
          text: nextAccountTaskText(cookie, []),
        }).catch((e) => ({ ok: false, detail: String(e?.message || e) }))
        gpAttemptPersistSet(mapKey, Date.now())
        if (r?.ok) {
          gpAttemptPersistSet(mapKey, Date.now() + 24 * 3600 * 1000)
          notes.push("成长计划·每日专家对话已完成")
        } else if (force) {
          notes.push(`专家对话未完成（${String(r?.detail || "").slice(0, 40)}）`)
        }
        gp = (await listGrowthPlan(cookie, base)) || gp
        }
      }
    }

    // 1.5) 体验记忆任务（按账号独立文案写入一次，翻转后清理测试记忆页，不污染账号数据） /* lingxi full closure & anti-link pack v5 */
    const memTask = gp.tasks.find((t) => t.task_key === "try_memory")
    if (memTask && memTask.status === "incomplete" && allowActions && !gpClaimBlocked && !isRisky(cookie)) {
      const headers = { ...basicHeaders(cookie, base), "Content-Type": "application/json" }
      const seed = createHash("sha256").update("mem-v5:" + identityOf(cookie)).digest("hex").slice(0, 10)
      const topics = ["偏好表格化整理", "习惯先看结论摘要", "喜欢分点列出待办", "常用简洁邮件回复", "汇报喜欢对比表格"]
      const mTopic = topics[parseInt(seed.slice(0, 4), 16) % topics.length]
      const mPath = `core/${mTopic}-${seed}`
      try {
        const r = await lxAccountFetch(cookie, `${base}/api/public/v1/agents/default/memory/pages`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            path: mPath,
            front_matter: { title: mTopic, summary: "个人工作习惯偏好" },
            content: `我的办公习惯记录（${seed}）：日常沟通中偏好${mTopic}，回复时直接给出重点即可。`,
          }),
          signal: AbortSignal.timeout(15000),
        })
        if (r.ok) {
          notes.push("成长计划·记忆能力已体验")
          await sleep(force ? 1500 : 8000)
        }
      } catch {}
      gp = (await listGrowthPlan(cookie, base)) || gp
      const memAfter = (gp.tasks || []).find((t) => t.task_key === "try_memory")
      if (memAfter && memAfter.status !== "incomplete") {
        try { await lxAccountFetch(cookie, `${base}/api/public/v1/agents/default/memory/pages/${encodeURIComponent(mPath)}`, { method: "DELETE", headers: basicHeaders(cookie, base), signal: AbortSignal.timeout(10000) }) } catch {}
      }
    }

    // 1.6) 技能体验任务 try_lingxi_skill（免费 WS deep-research 通道，0 智点也可翻转并领 +100）
    const skillTask = gp.tasks.find((t) => t.task_key === "try_lingxi_skill")
    if (skillTask && skillTask.status === "incomplete" && allowActions && !gpClaimBlocked && !isRisky(cookie) && riskCooldownUntilMs(cookie) <= Date.now()) {
      const day = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10)
      const skKey = `${identityOf(cookie)}|skill:${day}`
      const lastSk = gpAttemptPersistGet(skKey) || 0
      if (force || Date.now() - lastSk > 2 * 3600 * 1000) {
        gpAttemptPersistSet(skKey, Date.now())
        const rSk = await runFreeSkillConversation(cookie, base, { fast: force }).catch((e) => ({ ok: false, detail: String(e?.message || e) }))
        if (rSk?.ok) {
          gpAttemptPersistSet(skKey, Date.now() + 12 * 3600 * 1000)
          notes.push("成长计划·技能能力已体验")
          await sleep(force ? 1200 : 12000) // 给上游留判定翻转的时间（与真机一致）
        }
        gp = (await listGrowthPlan(cookie, base)) || gp
      }
    }

    // 2) 所有 claimable 的 growth_plan 任务统一领取
    for (const t of gp.tasks) {
      if (!t?.task_key || t.status !== "claimable") continue
      try {
        const r = await claimGrowthTask(cookie, base, t.task_key)
        const reward = Number(r.json?.data?.reward_amount || 0)
        if (r.json?.result === "ok") {
          if (reward > 0) {
            bonus += reward
            notes.push(`${t.title || t.task_key} +${reward} 智点`)
          } else {
            const after = await listGrowthPlan(cookie, base)
            const hit = after?.tasks?.find((x) => x.task_key === t.task_key)
            if (hit?.status === "claimed") notes.push(`${t.title || t.task_key} 已领取`)
          }
        } else if (r.status === 403 || r.json?.result === "PermissionDenied") {
          // local patch: lingxi full closure & anti-link pack v5 — stop claiming further growth rewards on first 403 to avoid upstream risk signal
          noteClaimDenied(cookie, t.task_key, { status: 403 })
          notes.push(`${t.title || t.task_key} 领取被上游拒绝（403），本阶段停止继续领取以保护账号`)
          gpClaimStopped = true
          break
        } else if (force && r.status !== 400) {
          notes.push(`${t.title || t.task_key} 领取被拒（${r.json?.result || r.status}）`)
        }
      } catch (e) {
        if (Number(e?.status) === 403) { gpClaimStopped = true; break }
      }
      if (force) await new Promise((res) => setTimeout(res, 600 + Math.floor(Math.random() * 900)))
    }

    // 3) 里程碑：仅对有 claimable 节点或 pending_rewards 时尝试，空 400 不记为拒绝
    for (const m of gp.milestones) {
      if (gpClaimStopped) break
      if (!m) continue
      const mk = m.task_key || m.key || "expert_dialogue_milestone"
      const nodes = Array.isArray(m.nodes) ? m.nodes : []
      const pendingDays = Array.isArray(m.pending_rewards) ? m.pending_rewards : []
      const targets = nodes.filter((n) => n && (n.status === "claimable" || pendingDays.includes(n.day)))
      if (!targets.length && pendingDays.length) targets.push({ day: pendingDays[0], period_key: undefined })
      for (const node of targets.slice(0, 4)) {
        try {
          const r1 = await claimGrowthTask(cookie, base, mk, node.period_key)
          let r = r1
          if (r1.json?.result !== "ok" && (r1.status === 400 || r1.status === 422)) {
            r = await claimGrowthTask(cookie, base, mk, undefined, {
              ...(node.period_key ? { period_key: node.period_key } : {}),
              ...(node.day ? { day: node.day } : {}),
            })
          }
          const reward = Number(r.json?.data?.reward_amount || 0)
          if (r.json?.result === "ok") {
            bonus += reward
            notes.push(`成长里程碑 +${reward} 智点`)
          }
        } catch {}
      }
    }

    if (force) {
      const latest = await listGrowthPlan(cookie, base)
      const rest = (latest?.tasks || gp.tasks).filter((t) => t?.status === "incomplete" && t.task_key !== "daily_expert_mode" && t.task_key !== "try_memory" && t.task_key !== "try_lingxi_skill")
      if (rest.length) notes.push(`其余 ${rest.length} 项体验任务需在灵犀桌面客户端内触发，未强行消耗智点`)
    }
  } catch {}
  return { bonus, message: notes.join("；") }
}

async function completeOneTimeTasks(cookie, base, tasks, opts = {}) {
  const msg = []
  let bonus = 0
  // v25：claimOnly 只由真实对话风险决定；daily_check_in 403 不等于不能完成任务。
  const claimOnly = opts?.claimOnly === true
  // v33：用户亲手点「立即签到」是明确授权——不看余额、风控标记、6h 拒绝冷却和旧尝试冷却。
  // 账号级 checkin 锁仍然生效，所以同一账号不会并发执行两轮任务。
  const forceTasks = opts?.forceTasks === true
  const paced = forceTasks || opts?.humanPacing === true

  const claimNow = []
  let needGroup = false
  let needExpert = false
  let needClient = false
  for (const task of tasks || []) {
    if (task?.type !== "one_time" || !task?.task_key) continue
    // v25：上游明确 incomplete 时，清掉老版本可能误写的 done；其他状态才沿用台账去重。
    if (task.status === "incomplete") clearTaskDone(cookie, task.task_key)
    else if (!forceTasks && taskDoneKeys(cookie).has(task.task_key)) continue
    // v25：每个任务独立遵守 6h 拒绝冷却；v33：手动授权时明确忽略旧冷却，交给上游裁决。
    if (!forceTasks && claimDeniedKeys(cookie).has(task.task_key)) continue
    if (task.status === "claimable") claimNow.push(task.task_key)
    else if (task.status === "incomplete") {
      // v28：可限定只自动执行指定任务（点签到只自动做客户端对话）；
      // 被排除的任务不进对话流程，但仍会留在 manualKeys 里提示用户手动完成。
      if (Array.isArray(opts?.taskKeys) && opts.taskKeys.length && !opts.taskKeys.includes(task.task_key)) continue
      if (task.action === "group_chat") needGroup = true
      else if (task.action === "expert_mode") needExpert = true
      else if (task.action === "download_client") needClient = true
    }
  }

  const needSpend = needGroup || needExpert || needClient
  if (claimOnly && needSpend) msg.push("自动模式不执行需要消耗智点的任务；点「立即签到」会自动逐项完成")
  const attempted = []
  // v31：每项独立冷却、独立结算；开始前记 inFlight，崩溃只短冷却，不会误锁其它任务 6h。
  // v33：手动授权不因余额不足、既有风控或旧冷却而跳过；自动模式仍只领不花。
  const prepareTask = (key, label) => {
    if (claimOnly) return false
    // local patch: lingxi full closure & anti-link pack v5 — never run paid task actions on an account in PermissionDenied risk-rest (even on force)
    if (isRisky(cookie) || riskCooldownUntilMs(cookie) > Date.now()) {
      msg.push(label + "：账号风控休整中，本次只领不花，跳过消耗性任务保护账号")
      return false
    }
    if (claimBlockedInfo(cookie) || claimDeniedKeys(cookie).size > 0) {
      msg.push(label + "：领奖权限被上游限制，跳过消耗性任务（防烧智点）")
      return false
    }
    if (!forceTasks && taskAttemptCooling(cookie, key)) {
      msg.push(`${label}上次无进展或仍在执行，暂不重复尝试`)
      return false
    }
    beginTaskAttempt(cookie, key)
    attempted.push(key)
    return true
  }

  // v33：严格逐项串行。手动授权时顺序随机；每项前有反应/停顿，项后有点击间隔，
  // 文案不重复。每项只尝试一轮，前一项失败不阻塞后一项。
  const usedTexts = []
  const actions = []
  if (needClient) actions.push({
    key: "use_lingxi_client", label: "客户端任务",
    run: () => runTaskConversation(cookie, base, { clientType: "lingxi_claw", text: nextAccountTaskText(cookie, usedTexts) }),
    done: (r) => (r.ok ? "客户端对话 ✓" : `客户端对话失败(${r.detail || "?"})`),
  })
  if (needExpert) actions.push({
    key: "try_expert_mode", label: "专家任务",
    run: async () => {
      const r = await runTaskConversation(cookie, base, {
        clientType: "lingxi_claw", sessionMode: "expert", currentMode: "expert", text: nextAccountTaskText(cookie, usedTexts),
      })
      if (r.ok) return { ok: true, detail: "专家对话 ✓" }
      // 兜底：cowork 失败时，专家任务退到网页端同款 aigc 平面再试一次。
      if (paced) await humanClickGap()
      const a = await runExpertConversationViaAigc(cookie, base)
      return { ok: a.ok, detail: a.ok ? "aigc 专家对话 ✓" : `专家对话失败(${r.detail || "?"})；aigc 专家对话失败(${a.detail || "?"})` }
    },
    done: (r) => r.detail,
  })
  // 群聊任务：服务端要求会话先在 WS completions 通道上收到过一次 user.input
  //（真实使用信号，网页端建群前的固定动作），然后才能 POST channels。
  if (needGroup) actions.push({
    key: "try_group_chat", label: "群聊任务",
    run: () => runGroupTaskConversation(cookie, base, { text: nextAccountTaskText(cookie, usedTexts) }),
    done: (r) => (r.ok ? `建群 ✓(${r.detail})` : `建群失败(${r.detail || "?"})`),
  })
  const orderedActions = paced ? shuffled(actions) : actions
  const actionSucceeded = new Set()
  let executed = 0
  if (paced && orderedActions.length) await humanReaction()
  for (const action of orderedActions) {
    if (!prepareTask(action.key, action.label)) continue
    const gate = await checkPaidTaskAllowed(cookie, base)
    if (!gate.ok) { msg.push(`${action.label}：${gate.note}`); continue }
    if (executed > 0) await humanPause()
    const r = await action.run()
    if (r?.ok) actionSucceeded.add(action.key)
    msg.push(action.done(r))
    executed++
    if (paced) await humanClickGap()
  }

  // 重拉任务，领取所有 claimable（含刚被动作带出来的）。v33：手动执行后上游判定
  // 可能滞后，随机等待并再查几次，避免任务刚完成却因状态尚未翻转而漏领。
  let after = await listTasks(cookie, base)
  if (forceTasks && attempted.length) {
    for (let round = 0; round < 5; round++) {
      const settledNow = Array.isArray(after) && attempted.every((key) => {
        const hit = after.find((t) => t?.task_key === key)
        return Boolean(hit && hit.status !== "incomplete")
      })
      if (settledNow) break
      await humanReaction()
      const next = await listTasks(cookie, base)
      if (Array.isArray(next)) after = next
    }
  }
  if (attempted.length) {
    for (const key of attempted) {
      const hit = Array.isArray(after) ? after.find((t) => t?.task_key === key) : null
      finishTaskAttempt(cookie, key, Array.isArray(after) ? (hit?.status || "incomplete") : null)
    }
    saveTaskAttempt() // v31：按任务分别记录进展/失败/未知，跨进程可见
  }
  const doneSet = taskDoneKeys(cookie)
  const deniedSet = claimDeniedKeys(cookie)
  const toClaim = after
    ? after.filter((t) => t?.type === "one_time" && t?.task_key && t.status === "claimable"
      && (forceTasks || (!doneSet.has(t.task_key) && !deniedSet.has(t.task_key)))).map((t) => t.task_key)
    : claimNow
  const orderedClaims = paced ? shuffled(toClaim) : toClaim
  if (paced && orderedClaims.length) await humanReaction()
  const got = []
  const deniedKeys = []
  const settled = new Set() // 领取请求成功的 key（含上游幂等「已领过」），任务列表是领取前拉的，要据此排除
  for (let i = 0; i < orderedClaims.length; i++) {
    const key = orderedClaims[i]
    // v33：领取也逐项点击，间隔随机；不并发、不固定节拍。
    if (paced && i > 0) await humanClickGap()
    try {
      const claim = await claimTask(cookie, base, key)
      const value = Number(claim?.data?.reward_amount ?? 0)
      if (value > 0) {
        settled.add(key)
        bonus += value
        got.push(key)
        bestEffortState("领取后旧拒绝清理", () => clearClaimDenied(cookie, key))
        bestEffortState("领取后完成台账", () => noteTaskDone(cookie, key))
      } else {
        // v31：200+ok 但 0 奖励不等于真的领到；仅重查明确 claimed 才排除，否则保留手动提示。
        const verify = await listTasks(cookie, base)
        const hit = Array.isArray(verify) ? verify.find((t) => t?.task_key === key) : null
        if (hit?.status === "claimed") { settled.add(key); bestEffortState("领取后旧拒绝清理", () => clearClaimDenied(cookie, key)); bestEffortState("领取后完成台账", () => noteTaskDone(cookie, key)) }
        else msg.push(`${key} 领取返回 0 智点且未确认到账，请自行到任务中心复核`)
      }
    } catch (error) {
      // v8：领取被拒要如实说，别再冒充「已领完」
      noteClaimDenied(cookie, key, error)
      deniedKeys.push(key)
    }
  }
  if (bonus > 0 && !claimDeniedInfo(cookie)) bestEffortState("领取后历史封阻清理", () => clearClaimBlocked(cookie))
  if (bonus > 0) msg.unshift(`一次性任务 ${got.join("/")} +${bonus} 智点`)
  else if (toClaim.length) {
    const denial = claimDeniedInfo(cookie)
    if (denial) msg.push(`任务领取被上游拒绝（${denial.code}）· ${forceTasks ? "本次未领取，可稍后再次点击重试" : "未记为已领取，6 小时后可重试"}`)
  }
  // v12：只要还有「没领到手」的一次性任务奖励，就标记需要用户手动处理。
  // 以前只有「每日签到被拒」才会开浏览器，导致「今天已签到、但任务积分没领」时永远不跳转。
  const afterTasks = Array.isArray(after) ? after : (tasks || [])
  const manualKeys = afterTasks
    .filter((t) => t?.type === "one_time" && t?.task_key && t.status !== "claimed" && !settled.has(t.task_key) && (forceTasks || !doneSet.has(t.task_key)))
    .map((t) => t.task_key)
  const needManual = deniedKeys.length > 0 || manualKeys.length > 0
  const manualAll = [...new Set([...deniedKeys, ...manualKeys])]
  if (forceTasks && manualAll.length) {
    // 只把“已可领”或“任务动作已成功、等待状态翻转”的 key 放进补领队列；
    // 动作本身失败（如群聊 WS PermissionDenied）的 key 不再无意义地补领 24 小时。
    const pendingKeys = manualAll.filter((key) => {
      const hit = afterTasks.find((t) => t?.task_key === key)
      return hit?.status === "claimable" || actionSucceeded.has(key)
    })
    const staleKeys = manualAll.filter((key) => !pendingKeys.includes(key))
    try {
      if (pendingKeys.length) recordPendingTaskClaims(cookie, pendingKeys)
      if (staleKeys.length) clearPendingTaskClaims(cookie, staleKeys)
    } catch (error) {
      msg.push(`待领取任务队列保存失败（${error?.message || error}）；请在一天内手动复核领取`)
    }
  }
  return { bonus, message: msg.join("；"), needManual, manualKeys: manualAll }
}

/** 查询任务列表（用于领取前重拉状态） */
async function listTasks(cookie, base) {
  try {
    const response = await fetch(`${base}/api/public/v1/tasks`, {
      headers: basicHeaders(cookie, base),
      signal: AbortSignal.timeout(20000),
    })
    if (!response.ok) return null
    const payload = await response.json().catch(() => ({}))
    return Array.isArray(payload?.data?.tasks) ? payload.data.tasks : null
  } catch {
    return null
  }
}

function claimDate(daily) {
  const today = getTodayString()
  const days = daily?.extra?.check_in_days
  if (Array.isArray(days)) {
    // 上游实际只会给 claimed / locked 两种状态，没有 "available"，
    // 所以先按**今天**去匹配那一档；匹配不到再看有没有显式 available 的。
    const hit = days.find((day) => day?.date === today && typeof day?.date === "string")
    if (hit) return hit.date
    const available = days.find((day) => day?.status === "available" && typeof day?.date === "string")
    if (available) return available.date
  }
  return today
}

// 只读取 data.models；data.plans 是模式，其适用接口尚未确认。
async function fetchModelPlans(cookie, base = BASE) {
  try {
    const res = await fetch(`${base}/api/aioffice/v1/sessions/plans`, { headers: basicHeaders(cookie, base), signal: AbortSignal.timeout(15000) }) // v30：模型目录查询加超时
    if (!res.ok) return []
    const json = await res.json()
    const data = json?.data || {}
    const list = []

    if (data.models && Array.isArray(data.models)) {
      for (const m of data.models) {
        if (!isChatModelId(m?.key)) continue
        modelContextById.set(m.key, { context: realContextForModel(m), max_new_tokens: m.max_new_tokens })
        list.push({
          id: m.key,
          name: m.name,
          desc: m.desc || m.intro || "",
          multiplier: m.multiplier || "",
          context: realContextForModel(m),
          max_new_tokens: m.max_new_tokens,
          support_multimodal: m.support_multimodal,
          reasoning_efforts: m.reasoning_efforts || [],
          reasoning: !!(m.reasoning_efforts && m.reasoning_efforts.length),
        })
      }
    }

    return list
  } catch {
    return []
  }
}

// ── 导入本机灵犀客户端账号 ───────────────────────────────────────────
// 客户端把会话 Cookie 放在 Electron 的 persist 分区里：
//   %APPDATA%\WPS 灵犀\Partitions\<分区>\Network\Cookies
// 值是 Chromium OSCrypt v10（AES-256-GCM），key 由 DPAPI 包在 Local State；
// 2026-10 实测明文前 32 字节是 host 哈希，真正的值从第 33 字节开始。

const DESKTOP_APP_NAME = "WPS 灵犀"

// 自动找客户端数据目录（不同版本/渠道的目录名不一样），不需要用户填路径。
function desktopDataDirs(explicit) {
  if (explicit && String(explicit).trim()) return [String(explicit).trim()]
  const names = [DESKTOP_APP_NAME, "Lingxi", "lingxi", "lingxi-desktop"]
  const roots = []
  if (process.platform === "win32") {
    roots.push(process.env.APPDATA || join(homedir(), "AppData", "Roaming"))
  } else if (process.platform === "darwin") {
    roots.push(join(homedir(), "Library", "Application Support"))
  } else {
    roots.push(join(homedir(), ".config"))
  }
  return roots.flatMap((root) => names.map((name) => join(root, name)))
}

// 一个数据目录下所有可能装着 Cookie 的库（Windows 与 macOS 两种布局都收）：
//   Windows: <dir>/Network/Cookies 与 <dir>/Partitions/<n>/Network/Cookies
//   macOS:   <dir>/Partitions/<n>/Cookies（没有 Network/ 子目录）
function clientCookieDbs(dir) {
  const dbs = []
  const add = (file) => { if (existsSync(file)) dbs.push(file) }
  add(join(dir, "Network", "Cookies"))
  add(join(dir, "Cookies"))
  try {
    for (const name of readdirSync(join(dir, "Partitions"))) {
      add(join(dir, "Partitions", name, "Network", "Cookies"))
      add(join(dir, "Partitions", name, "Cookies"))
    }
  } catch {}
  return dbs
}

// 数据目录判据：Windows 用 Local State 存加密 key，macOS 上没有 —— 判据放宽为
// 「像 Electron profile」：根 Cookies 库、Local State、Partitions 任一。
function looksLikeDataDir(dir) {
  return existsSync(join(dir, "Local State")) || existsSync(join(dir, "Cookies")) || existsSync(join(dir, "Partitions"))
}

// DPAPI(CurrentUser) —— 借 PowerShell 一次，不引入原生依赖。
function dpapiDecrypt(cipher) {
  if (process.platform !== "win32") throw new Error("DPAPI 只在 Windows 上可用（macOS 的客户端 Cookie 是明文存储，不需要解密）")
  const b64 = Buffer.from(cipher).toString("base64")
  const script =
    "Add-Type -AssemblyName System.Security; " +
    "[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Unprotect(" +
    `[Convert]::FromBase64String('${b64}'), $null, 'CurrentUser'))`
  const out = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8",
    timeout: 20000,
  })
  return Buffer.from(out.trim(), "base64")
}

function chromiumKey(dataDir) {
  const state = JSON.parse(readFileSync(join(dataDir, "Local State"), "utf8"))
  const wrapped = Buffer.from(state?.os_crypt?.encrypted_key ?? "", "base64")
  if (wrapped.subarray(0, 5).toString() !== "DPAPI") throw new Error("Local State 里没有 DPAPI 包装的 key")
  const key = dpapiDecrypt(wrapped.subarray(5))
  if (key.length !== 32) throw new Error(`AES key 长度异常：${key.length}`)
  return key
}

function decryptCookieValue(key, blob) {
  const version = blob.subarray(0, 3).toString()
  if (version !== "v10" && version !== "v11") throw new Error(`不支持的 Cookie 加密版本：${version}`)
  const nonce = blob.subarray(3, 15)
  const body = blob.subarray(15)
  const tag = body.subarray(body.length - 16)
  const decipher = createDecipheriv("aes-256-gcm", key, nonce)
  decipher.setAuthTag(tag)
  const plain = Buffer.concat([decipher.update(body.subarray(0, body.length - 16)), decipher.final()])
  // Chromium 的 host 绑定：前 32 字节是 SHA256(host_key)，后面才是值
  let value = plain
  if (value.length > 32) {
    const head = value.subarray(0, 32)
    const hashed = head.some((byte) => byte < 9 || (byte > 13 && byte < 32) || byte > 126)
    if (hashed) value = value.subarray(32)
  }
  return value.toString("utf8")
}

// node:sqlite 要 Node 22+；Bun 用 bun:sqlite。都没有就明确报错。
async function sqliteAll(file, sql) {
  try {
    const { DatabaseSync } = await import("node:sqlite")
    const db = new DatabaseSync(file, { readOnly: true })
    try { return db.prepare(sql).all() } finally { db.close() }
  } catch (error) {
    try {
      const { Database } = await import("bun:sqlite")
      const db = new Database(file, { readonly: true })
      try { return db.query(sql).all() } finally { db.close() }
    } catch {
      throw new Error(`读取客户端 Cookie 需要 Node 22+（node:sqlite）：${error?.message || error}`)
    }
  }
}

async function importLocalAccount(explicitDir) {
  const explicit = explicitDir && String(explicitDir).trim()
  const dirs = desktopDataDirs(explicitDir)
  // 目录判据放宽为「像 Electron profile」：Windows 靠 Local State，macOS 没有 ——
  // 根 Cookies 库、Local State、Partitions 任一即命中；空目录不算数，
  // 否则「目录不存在」和「目录在但没登录」两个错误会混成一条。
  let dataDir = dirs.find((dir) => looksLikeDataDir(dir))
  if (!dataDir) dataDir = dirs.find((dir) => clientCookieDbs(dir).length > 0)
  if (!dataDir) {
    // 用户显式指定的目录即使空着也按「没登录」报：路径是他给的，不该说「没找到」；
    // 但路径根本不存在时仍是「没找到」（多半拼错了）。
    if (explicit && explicit === dirs[0] && existsSync(dirs[0])) {
      return { error: "这个目录里没有已登录的 wps_sid —— 先在灵犀客户端登录一次，或改用浏览器登录" }
    }
    return { error: `没有找到灵犀客户端数据目录（找过：${dirs.join("、")}）。装了客户端并登录过一次后再试，或用 MAGPIE_LINGXI_HOME 指定目录` }
  }
  // 只有 Windows（或目录里有 Local State）才需要解密 key；macOS 的 Chromium
  // 不启用 OSCrypt，Cookie 值明文在 value 列，encrypted_value 分支在无 key 时跳过。
  let key = null
  // 解密仅当 Local State 存在（Windows OSCrypt）；macOS 明文布局没有它，直接读明文列
  if (existsSync(join(dataDir, "Local State"))) {
    try { key = chromiumKey(dataDir) } catch (error) { return { error: `读取客户端密钥失败：${error.message}` } }
  }

  const dbs = clientCookieDbs(dataDir)

  for (const file of dbs) {
    let rows
    try {
      rows = await sqliteAll(file, "select host_key,name,value,encrypted_value from cookies where name in ('wps_sid','uid')")
    } catch { continue }
    const byHost = new Map()
    for (const row of rows) {
      const host = String(row.host_key || "").toLowerCase().replace(/^\./, "")
      // v37：严格官方域匹配，attackerwps.cn 这类后缀欺骗不得混入。
      if (!["wps.cn", "kdocs.cn"].some((domain) => host === domain || host.endsWith(`.${domain}`))) continue
      const name = String(row.name || "")
      let value = row.value ? String(row.value) : ""
      if (!value && row.encrypted_value) {
        if (!key) continue
        try { value = decryptCookieValue(key, Buffer.from(row.encrypted_value)) } catch { continue }
      }
      if (!/^[\x21-\x7e]+$/.test(value)) continue
      if (!byHost.has(host)) byHost.set(host, {})
      byHost.get(host)[name] = value
    }
    // 同一 host 内配对 sid/uid，避免把两个账号的 Cookie 拼成一把。
    const hosts = [...byHost.keys()].sort((a, b) => Number(b.endsWith("wps.cn")) - Number(a.endsWith("wps.cn")))
    for (const host of hosts) {
      const found = byHost.get(host)
      const sid = found.wps_sid || ""
      if (sid.length < 16) continue
      const uid = found.uid || ""
      const cookie = `wps_sid=${sid}${uid ? `; uid=${uid}` : ""}`
      return {
        sid,
        uid,
        cookie,
        host: await probeBase(cookie),
        accountId: uid ? `wps-${uid}` : `wps-${sid.slice(-8)}`,
        tail: cookieTail(sid),
      }
    }
  }
  return { error: "客户端里没有已登录的 wps_sid —— 先在灵犀客户端登录一次，或改用浏览器登录" }
}

// local patch: humanized new-account auto-onboarding v1
const OB_FILE = join(STATE_DIR, "lingxi-auto-onboard.json")
const OB_LOCK = join(STATE_DIR, "lingxi-auto-onboard.lock")
const OB_MIN = 60 * 1000
const OB_HOUR = 60 * OB_MIN

// local patch: onboarding v2 — host check-in settle + real stage verification
// 所有「北京次日 00:xx」一律按 UTC+8 计算，不依赖宿主机本地时区；固定种子/哈希派生偏移，进程重启不漂移。
function beijingNextDayMs(hour, min, jitterMaxMin = 0, seedStr = "") {
  const shifted = new Date(Date.now() + 8 * 3600e3)
  let jitter = 0
  if (jitterMaxMin > 0) {
    if (seedStr) {
      const h = createHash("sha256").update(seedStr).digest().readUInt32BE(0)
      jitter = h % (jitterMaxMin + 1)
    } else jitter = Math.floor(Math.random() * (jitterMaxMin + 1))
  }
  const mins = Number(hour) * 60 + Number(min) + jitter
  return Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate() + 1, 0, 0, 0) - 8 * 3600e3 + mins * 60e3
}
function obNextDayUntil(seedStr = "") {
  return new Date(beijingNextDayMs(0, 5, 40, seedStr)).toISOString()
}
function obWithUntil(r, cookieHint = "") {
  try { /* lingxi enhancement pack v3 (skill free channel + credit-zero fallback + claim-block aware onboarding) */
    if (!r || typeof r !== "object") return r
    if (/进行中/.test(String(r.message || ""))) {
      if (!r.until) r.until = new Date(Date.now() + 5 * 60 * 1000).toISOString()
      return r
    }
    // 登录态失效 (signIn === "expired") 不给次日 until：允许后台/手动尽快重新检测或重登后立即恢复
    if (r.signIn === "expired") return r
    if (r.until !== undefined && r.until !== null && r.until !== "") {
      const t = typeof r.until === "number" ? r.until : Date.parse(r.until)
      if (Number.isFinite(t) && t > Date.now()) {
        if (typeof r.until !== "string") r.until = new Date(t).toISOString()
        return r
      }
    }
    const oc = String(r.outcome || "")
    const msg = String(r.message || "")
    const settled403 = (oc === "failed" || oc === "ineligible") && /403|无权限|权益受限/.test(msg) && !/异常|网络|timeout|失败\(WPS/i.test(msg)
    const settledToday = oc === "done" || oc === "claimed" || oc === "inactive" || oc === "ineligible" || settled403
    if (settledToday) r.until = obNextDayUntil(cookieHint || msg.slice(0, 40))
    else r.until = new Date(Date.now() + 60 * 60 * 1000).toISOString()
  } catch {}
  return r
}
let obStarted = false
let obBusy = false
let obCache = { at: 0, state: null }

function obDayKey() { return new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10) }
const obRand = (min, max) => min + Math.random() * (max - min)
const obSkew = (min, max, power = 1.65) => min + (max - min) * (Math.random() ** power)

function obAdjustQuiet(ts) {
  // 按北京时间判定夜间静默 23:40–07:30；顺延起点写入随机 07:30–09:50 区间。
  const bj = new Date(Number(ts) + 8 * 3600e3)
  const mins = bj.getUTCHours() * 60 + bj.getUTCMinutes()
  if ((mins >= 30 && mins < 450) || mins >= 23 * 60 + 40 || mins < 30) {
    const dayBaseUtc = Date.UTC(bj.getUTCFullYear(), bj.getUTCMonth(), bj.getUTCDate(), 0, 0, 0) - 8 * 3600e3
    const nextDayOffset = mins >= 23 * 60 + 40 || mins < 30 ? 24 * 3600e3 : 0
    const seedStr = `${ts}:${Math.random()}`
    return dayBaseUtc + nextDayOffset + (7 * 60 + 30) * 60e3 + (mins >= 30 && mins < 450 ? Math.floor(Math.random() * 141) : createHash("sha256").update(seedStr).digest().readUInt32BE(0) % 141) * 60e3
  }
  return ts
}

function obBetweenDelay(loginTriggered = false) {
  const r = Math.random()
  // local patch: login-triggered same-day pacing (fixed once at schedule time, never re-randomized per tick)
  const ms = loginTriggered
    ? (r < 0.72 ? obRand(9, 24) * OB_MIN : obRand(24, 48) * OB_MIN)
    : (r < 0.55 ? obRand(12, 38) * OB_MIN : r < 0.9 ? obRand(38, 90) * OB_MIN : obRand(1.5, 3) * OB_HOUR)
  return obAdjustQuiet(Date.now() + ms) - Date.now()
}

function obBuildStages() {
  const pool = ["client", "expert", "group"]
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    const t = pool[i]; pool[i] = pool[j]; pool[j] = t
  }
  const stages = Math.random() < 0.45 ? ["daily", "growth"] : ["growth", "daily"]
  for (const item of pool) stages.splice(Math.floor(Math.random() * (stages.length + 1)), 0, item)
  return stages
}

function obReadState(force = false) {
  if (!force && obCache.state && Date.now() - obCache.at < 15000) return obCache.state
  let st = null
  try { st = JSON.parse(readFileSync(OB_FILE, "utf8")) } catch { st = null }
  if (!st || typeof st !== "object") st = { version: 1, createdAt: Date.now(), accounts: {} }
  if (!st.accounts || typeof st.accounts !== "object") st.accounts = {}
  obCache = { at: Date.now(), state: st }
  return st
}

function obWriteState(st) {
  const tmp = `${OB_FILE}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(st, null, 2), "utf8")
  renameSync(tmp, OB_FILE)
  obCache = { at: Date.now(), state: st }
}

function obAcquireLock() {
  try {
    if (existsSync(OB_LOCK)) {
      try { if (Date.now() - statSync(OB_LOCK).mtimeMs > 15 * OB_MIN) rmSync(OB_LOCK, { force: true }) } catch {}
      if (existsSync(OB_LOCK)) return false
    }
    writeFileSync(OB_LOCK, `${process.pid}:${Date.now()}`, { flag: "wx" })
    return true
  } catch { return false }
}
function obReleaseLock() { try { rmSync(OB_LOCK, { force: true }) } catch {} }

function obStoreAccounts() {
  const out = new Map()
  try {
    const raw = JSON.parse(readFileSync(AUTH_STORE_PATH, "utf8")) || {}
    for (const [key, entry] of Object.entries(raw)) {
      if (key !== PROVIDER && !key.startsWith(PROVIDER + "#")) continue
      if (!entry || typeof entry !== "object") continue
      let cookie = ""
      try { cookie = resolveCookie(entry) || "" } catch {}
      if (!cookie) continue
      try {
        const id = identityOf(cookie)
        if (!out.has(id)) out.set(id, { id, cookie, key })
      } catch {}
    }
  } catch {}
  return out
}

function obEnsureDiscovered(st) {
  const now = Date.now()
  const found = obStoreAccounts()
  let changed = false
  const isFirstSeed = !st.seededAt
  if (isFirstSeed) { st.seededAt = now; changed = true }
  let idx = 0
  for (const [id] of found) {
    if (!st.accounts[id]) {
      const firstDelay = isFirstSeed ? obRand(8, 70) * OB_MIN : obSkew(10, 55) * OB_MIN
      st.accounts[id] = {
        firstSeenAt: now,
        stages: obBuildStages(),
        stageIndex: 0,
        retries: 0,
        runs: 0,
        status: "pending",
        nextDueAt: obAdjustQuiet(now + firstDelay + idx * obRand(4, 13) * OB_MIN),
        lastRunAt: 0,
        lastNote: isFirstSeed ? "初始账号入库，随机错峰安排" : "检测到新账号入库，随机延迟后开始",
      }
      idx++
      changed = true
    }
  }
  // 清理已不在凭证库里的记录（登录回调早于宿主写盘时，凭 st.loginPending 宽限保留最长 6h）
  if (!st.loginPending || typeof st.loginPending !== "object") st.loginPending = {}
  for (const id of Object.keys(st.loginPending)) {
    if (found.has(id)) { delete st.loginPending[id]; changed = true }
    else if (now - Number(st.loginPending[id]?.at || 0) > 6 * OB_HOUR) { delete st.loginPending[id]; changed = true }
  }
  for (const id of Object.keys(st.accounts)) {
    if (!found.has(id) && !st.loginPending[id]) { delete st.accounts[id]; changed = true }
  }
  return changed
}

// local patch: lingxi login auto-onboarding v4 (fixed target slots + global pacing + login-pending grace)
function scheduleLoginOnboarding(cookie, opts = {}) {
  try {
    if (process.env.MAGPIE_LINGXI_AUTO_ONBOARD === "0") return { scheduled: false, reason: "disabled" }
    if (!cookie || typeof cookie !== "string") return { scheduled: false, reason: "no-cookie" }
    const id = identityOf(cookie)
    const now = Date.now()
    const st = obReadState(true)
    if (!st.meta || typeof st.meta !== "object") st.meta = {}
    if (!st.loginPending || typeof st.loginPending !== "object") st.loginPending = {}
    const prev = st.accounts[id]
    const doneLongAgo = !prev || prev.status === "done" || Number(prev.doneAt || 0) > 0 && now - Number(prev.doneAt || 0) > 6 * OB_HOUR
    const firstDelay = opts.firstDelayMs != null ? Number(opts.firstDelayMs) : obRand(2.5, 8) * OB_MIN
    const nextDueAt = obAdjustQuiet(now + firstDelay)
    const prevActive = prev && prev.status !== "done" && Array.isArray(prev.stages) && Number(prev.stageIndex || 0) < prev.stages.length
    st.accounts[id] = {
      ...(prev || {}),
      firstSeenAt: Number(prev?.firstSeenAt || now),
      stages: prevActive ? prev.stages : obBuildStages(),
      stageIndex: prevActive ? Number(prev.stageIndex || 0) : 0,
      retries: 0,
      stageFails: 0,
      runs: Number(prev?.runs || 0),
      status: "pending",
      loginTriggered: true,
      doneAt: 0,
      nextDueAt,
      lastNote: "登录成功，已按真人节奏排入今日任务自动执行",
    }
    st.loginPending[id] = { at: now }
    // 新登录触发时也插到全局队列前部但不立即并发：首个账号全局目标时刻若已过期，保持它立即可被下个 tick 拾取
    obWriteState(st)
    try { startAutoOnboard() } catch {}
    return { scheduled: true, id, nextDueAt, stages: st.accounts[id].stages.slice() }
  } catch (e) {
    return { scheduled: false, reason: String(e?.message || e) }
  }
}

function obShouldDeferHeavyTasks(cookie) {
  try {
    if (process.env.MAGPIE_LINGXI_AUTO_ONBOARD === "0") return false
    const st = obReadState(false)
    const id = identityOf(cookie)
    const e = st.accounts[id]
    if (!e) return true // 尚未入库的新凭证一律先走调度器，避免 host 立即连发做任务
    return e.status !== "done"
  } catch { return false }
}

async function probeLoginUnauthorized(cookie, base) {
  try {
    const r = await fetch(`${base}/api/public/v1/tasks`, { headers: basicHeaders(cookie, base), signal: AbortSignal.timeout(10000) })
    return r.status === 401
  } catch { return false }
}
async function obThrowTasksUnavailable(cookie, base) {
  // local patch: distinguish 401 expired login from transient list failure so scheduler cools 5-13h
  if (await probeLoginUnauthorized(cookie, base)) throw Object.assign(new Error("登录态已失效（上游 401）"), { status: 401, retryable: false })
  throw Object.assign(new Error("任务列表读取失败，稍后重试"), { status: 0 })
}
async function obRunStageInner(cookie, base, stageKey) {
  // 本地风控/领奖受限短路：阶段准备阶段 0 请求直接拒绝，绝不带着受限画像打上游。
  if (riskCooldownUntilMs(cookie) > Date.now()) {
    throw Object.assign(new Error("账号处于风控冷却期，阶段跳过"), { status: 403, retryable: false })
  }
  if (stageKey === "client" || stageKey === "expert" || stageKey === "group" || stageKey === "growth") {
    const gate = await checkPaidTaskAllowed(cookie, base)
    if (!gate.ok) {
      const status = gate.reason === "no-credit" ? 402 : 403
      throw Object.assign(new Error(`${stageKey} 阶段跳过：${gate.note}`), { status, retryable: false, creditShortage: gate.reason === "no-credit" })
    }
  }
  if (stageKey === "daily") {
    const tasks = await listTasks(cookie, base)
    if (!Array.isArray(tasks)) await obThrowTasksUnavailable(cookie, base)
    const daily = tasks.find((t) => t?.task_key === "daily_check_in") || null
    if (!daily) return "任务中心无每日签到项，本阶段跳过"
    if (daily.status === "claimed") return "每日签到已是完成态，仅做状态确认"
    try {
      await claimTask(cookie, base, "daily_check_in", claimDate(daily))
      return "每日签到已领取"
    } catch (e) {
      const msg = String(e?.message || e || "")
      if (Number(e?.status) === 403 || /PermissionDenied|无权限/i.test(msg)) {
        noteClaimDenied(cookie, "daily_check_in", e)
        return "每日签到上游拒绝（403 无权限），已记入本地台账，本阶段跳过"
      }
      throw e
    }
  }
  if (stageKey === "client" || stageKey === "expert" || stageKey === "group") {
    const keyMap = { client: "use_lingxi_client", expert: "try_expert_mode", group: "try_group_chat" }
    const labelMap = { client: "客户端体验", expert: "专家对话体验", group: "群聊体验" }
    const targetKey = keyMap[stageKey]
    const tasks = await listTasks(cookie, base)
    if (!Array.isArray(tasks)) await obThrowTasksUnavailable(cookie, base)
    const before = tasks.find((t) => t?.task_key === targetKey) || null
    if (!before) return `${labelMap[stageKey]}：任务中心无此项，阶段跳过`
    if (before.status === "claimed") return `${labelMap[stageKey]}任务已是领取完成态` /* lingxi enhancement pack v3 (skill free channel + credit-zero fallback + claim-block aware onboarding) */
    // 该账号的领奖权限已被上游全局拦截（claim-denied / 历史 claim-blocked 含 daily_check_in）时，不再为它白烧付费对话：
    // 此类号即使任务翻转 claimable 也无法领取（实测上游全接口 403000001），跳过阶段并记录原因。
    try {
      const deniedKeysNow = claimDeniedKeys(cookie)
      const hasClaimBlock = (typeof claimBlockedInfo === "function" && claimBlockedInfo(cookie)) || (deniedKeysNow && deniedKeysNow.size > 0)
      if (hasClaimBlock && before.status !== "claimable") {
        return `${labelMap[stageKey]}：账号领奖权限当前受上游限制（403），为避免无意义消耗智点/触发风控，本阶段暂缓跳过`
      }
    } catch {}
    const r = await completeOneTimeTasks(cookie, base, tasks, { taskKeys: [targetKey], humanPacing: true, forceTasks: false })
    const after = await listTasks(cookie, base)
    const hit = Array.isArray(after) ? after.find((t) => t?.task_key === targetKey) : null
    if (hit && hit.status !== "incomplete") {
      const extra = r?.bonus ? `（+${r.bonus}智点）` : hit.status === "claimable" ? "（任务已完成，奖励待领取）" : ""
      return `${labelMap[stageKey]}阶段完成${extra}`
    }
    const detail = String(r?.message || "").replace(/\s+/g, " ").slice(0, 90) || "任务仍未完成" /* lingxi enhancement pack v3 (skill free channel + credit-zero fallback + claim-block aware onboarding) */
    const noCredit = /智点额度已用完|CreditInsufficient|智点不足/i.test(detail)
    throw Object.assign(new Error(`${labelMap[stageKey]}未完成：${detail}`), noCredit ? { status: 402, retryable: false, creditShortage: true } : { status: 0, retryable: true })
  }
  if (stageKey === "growth") {
    const gpo = await completeGrowthPlan(cookie, base, { allowActions: true, force: false })
    return `成长计划阶段完成${gpo?.bonus ? `（+${gpo.bonus}智点）` : ""}${gpo?.message ? `：${String(gpo.message).slice(0, 80)}` : ""}`
  }
  return "未知阶段跳过"
}

async function obRunStage(cookie, base, stageKey) {
  const r = await withCheckinLock(cookie, () => obRunStageInner(cookie, base, stageKey))
  if (r && (r.outcome === "failed" || r.outcome === "inactive") && !r.bonus && !String(r.message || "").includes("完成")) {
    if (/进行中/.test(String(r.message || ""))) return { ok: false, deferred: true, note: r.message }
    return { ok: false, deferred: false, note: String(r.message || "阶段未确认") }
  }
  return { ok: true, note: typeof r === "string" ? r : String(r?.note || "完成") }
}

async function obTick(manual = false) {
  if (obBusy) return { ran: false, reason: "busy" }
  if (process.env.MAGPIE_LINGXI_AUTO_ONBOARD === "0") return { ran: false, reason: "disabled" }
  if (!obAcquireLock()) return { ran: false, reason: "lock" }
  obBusy = true
  try {
    const now = Date.now()
    const st = obReadState(true)
    if (obEnsureDiscovered(st)) obWriteState(st)
    // local patch: lingxi full closure & anti-link pack v5 — daily maintenance for onboarded (done) accounts: fixed once-per-day slot, stored to disk, no re-randomization
    const dayKey = obDayKey()
    let maintDirty = false
    for (const e of Object.values(st.accounts)) {
      if (e.status === "done" && e.lastMaintDay !== dayKey && !e.maintDueAt) {
        const target = new Date()
        target.setHours(10, 0, 0, 0)
        const cand = obAdjustQuiet(target.getTime() + obRand(0, 630) * OB_MIN)
        e.maintDueAt = cand > Date.now() + 5 * OB_MIN ? cand : obAdjustQuiet(Date.now() + obRand(20, 120) * OB_MIN)
        maintDirty = true
      }
    }
    if (maintDirty) obWriteState(st)
    const due = Object.values(st.accounts)
      .filter((e) => e.status !== "done" && Number(e.nextDueAt || 0) <= now)
      .sort((a, b) => Number(a.nextDueAt || 0) - Number(b.nextDueAt || 0))[0]
    if (!st.meta || typeof st.meta !== "object") st.meta = {}
    if (!due) {
      if (Number(st.meta.nextGlobalAt || 0) > now) return { ran: false, reason: "global-gap" }
      const mId = Object.keys(st.accounts).find((k) => {
        const e = st.accounts[k]
        return e && e.status === "done" && e.lastMaintDay !== dayKey && Number(e.maintDueAt || 0) > 0 && Number(e.maintDueAt) <= now
      })
      if (!mId) return { ran: false, reason: "none-due" }
      const mFound = obStoreAccounts().get(mId)
      if (!mFound) { delete st.accounts[mId]; obWriteState(st); return { ran: false, reason: "gone-maint" } }
      const mAcc = st.accounts[mId]
      mAcc.maintDueAt = 0
      const base = "https://lingxi.wps.cn"
      try {
        loadRiskState()
        if ((riskUntil.get(mId) || 0) > Date.now() || isRisky(mFound.cookie)) {
          mAcc.lastMaintDay = dayKey
          mAcc.lastMaintNote = "账号风控休整中，今日日常维护跳过"
          st.meta.nextGlobalAt = Date.now() + obRand(4, 11) * OB_MIN
          obWriteState(st)
          return { ran: true, id: mId, ok: true, note: mAcc.lastMaintNote }
        }
      } catch {}
      try {
        const note = await withCheckinLock(mFound.cookie, async () => {
          const gpR = await completeGrowthPlan(mFound.cookie, base, { allowActions: true, force: false })
          return String(gpR?.message || "今日成长计划已检查")
        })
        mAcc.lastMaintDay = dayKey
        mAcc.lastMaintAt = Date.now()
        mAcc.lastMaintNote = note.slice(0, 160)
        st.meta.nextGlobalAt = Date.now() + obRand(4, 11) * OB_MIN
        obWriteState(st)
        return { ran: true, id: mId, ok: true, note: mAcc.lastMaintNote }
      } catch (e) {
        mAcc.maintDueAt = Date.now() + obRand(2, 5) * OB_HOUR
        mAcc.lastMaintNote = "日常维护暂缓：" + String(e?.message || e).slice(0, 60)
        st.meta.nextGlobalAt = Date.now() + obRand(5, 12) * OB_MIN
        obWriteState(st)
        return { ran: false, reason: "maint-error", note: mAcc.lastMaintNote }
      }
    }
    // 全局跨账号节流：固定目标时刻 nextGlobalAt（抽中后存盘，tick 不重抖）
    if (Number(st.meta.nextGlobalAt || 0) > now) return { ran: false, reason: "global-gap" }
    const id = Object.keys(st.accounts).find((k) => st.accounts[k] === due)
    const found = obStoreAccounts().get(id)
    if (!found) {
      if (st.loginPending && st.loginPending[id]) {
        due.nextDueAt = now + obRand(1.5, 4) * OB_MIN
        due.lastNote = "等待宿主完成凭证落盘后再执行任务"
        obWriteState(st)
        return { ran: false, reason: "awaiting-auth-store", id }
      }
      delete st.accounts[id]; obWriteState(st); return { ran: false, reason: "gone" }
    }
    if (st.loginPending && st.loginPending[id]) { delete st.loginPending[id] }

    // 风控休整中的账号（lingxi-risk.json：聊天 PermissionDenied 标记）先不打扰，顺延到休整结束
    try {
      loadRiskState()
      const ru = riskUntil.get(id) || 0
      if (ru > Date.now()) {
        due.nextDueAt = obAdjustQuiet(ru + obRand(5, 25) * OB_MIN)
        due.lastNote = `账号风控休整中，顺延到 ${new Date(due.nextDueAt).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })} 后继续`
        st.meta.nextGlobalAt = now + obRand(2, 5) * OB_MIN
        obWriteState(st)
        return { ran: false, reason: "risk-rest", id }
      }
    } catch {}

    const base = "https://lingxi.wps.cn"
    const stageKey = due.stages[due.stageIndex] || "growth"
    let res
    try {
      res = await obRunStage(found.cookie, base, stageKey)
    } catch (err) {
      const msg = String(err?.message || err || "error")
      const code = Number(err?.status || 0)
      if (code === 401 || /UserUnauthorized|unauthorized|\b401\b|expired|登录态已失效/i.test(msg)) {
        due.status = "cooling"
        due.nextDueAt = obAdjustQuiet(Date.now() + obRand(5, 13) * OB_HOUR)
        due.lastNote = `登录态异常，冷却 ${Math.round((due.nextDueAt - Date.now()) / OB_MIN)} 分钟后再试`
      } else if (code === 402 || err?.creditShortage) { /* lingxi enhancement pack v3 (skill free channel + credit-zero fallback + claim-block aware onboarding) */
        due.status = "pending"
        due.nextDueAt = obAdjustQuiet(Date.now() + obRand(10, 20) * OB_HOUR)
        due.lastNote = `账号智点余额不足（${stageKey} 需要消耗少量智点），已顺延到 ${Math.round((due.nextDueAt - Date.now()) / OB_HOUR)} 小时后再试`
      } else if (code === 403 || /PermissionDenied|无权限/i.test(msg)) {
        due.status = "cooling"
        due.nextDueAt = obAdjustQuiet(Date.now() + obRand(3, 6) * OB_HOUR)
        due.lastNote = `触发上游限制（403），冷却 ${Math.round((due.nextDueAt - Date.now()) / OB_MIN)} 分钟后再试`
      } else {
        due.retries = Number(due.retries || 0) + 1
        due.status = "pending"
        if (due.retries >= 4) {
          due.retries = 0
          due.nextDueAt = obAdjustQuiet(Date.now() + obRand(3, 7) * OB_HOUR)
          due.lastNote = `阶段 ${stageKey} 多次未完成，冷却后重试（${msg.slice(0, 50)}）`
        } else {
          due.nextDueAt = obAdjustQuiet(Date.now() + obRand(25, 70) * OB_MIN)
          due.lastNote = `阶段 ${stageKey} 未完成，稍后重试（${msg.slice(0, 50)}）`
        }
      }
      due.runs = Number(due.runs || 0) + 1
      due.stageFails = Number(due.stageFails || 0) + 1
      if (code !== 401 && code !== 403 && code !== 402 && !err?.creditShortage && due.stageFails >= 4) {
        due.stageIndex = Number(due.stageIndex || 0) + 1
        due.stageFails = 0
        due.retries = 0
        due.status = due.stageIndex >= due.stages.length ? "done" : "pending"
        due.doneAt = due.status === "done" ? Date.now() : 0
        due.nextDueAt = due.status === "done" ? 0 : obAdjustQuiet(Date.now() + obRand(20, 45) * OB_MIN)
        due.lastNote = `阶段 ${stageKey} 多次未成功已跳过（避免反复重试触发风控），继续后续阶段`
        if (due.status === "done") due.lastNote = "本轮可做的任务已按序处理完（含个别跳过项）"
      }
      st.meta.nextGlobalAt = Date.now() + obRand(4, 11) * OB_MIN
      obWriteState(st)
      return { ran: true, id, stageKey, ok: false, note: due.lastNote }
    }

    if (res.deferred) {
      due.nextDueAt = Date.now() + obRand(20, 50) * OB_MIN
      due.lastNote = "签到锁被占用，顺延执行"
    } else {
      due.runs = Number(due.runs || 0) + 1
      due.lastRunAt = Date.now()
      due.retries = 0
      due.stageFails = 0
      due.status = "pending"
      due.stageIndex = Number(due.stageIndex || 0) + 1
      due.lastNote = res.note.slice(0, 160)
      if (due.stageIndex >= due.stages.length) {
        due.status = "done"
        due.doneAt = Date.now()
        due.nextDueAt = 0
      } else {
        due.nextDueAt = obAdjustQuiet(Date.now() + obBetweenDelay(due.loginTriggered === true))
      }
    }
    st.meta.nextGlobalAt = Date.now() + obRand(4, 11) * OB_MIN
    obWriteState(st)
    return { ran: true, id, stageKey, ok: res.ok, nextDueAt: due.nextDueAt, status: due.status, note: due.lastNote }
  } finally {
    obBusy = false
    obReleaseLock()
  }
}

function startAutoOnboard() {
  if (obStarted || process.env.MAGPIE_LINGXI_AUTO_ONBOARD === "0") return
  obStarted = true
  try { const st = obReadState(true); if (obEnsureDiscovered(st)) obWriteState(st) } catch {}
  // 进程刚启动时，把已过期待执行的账号错峰顺延 10~50 分钟，避免重启雪崩
  try {
    const st = obReadState(true)
    let dirty = false
    for (const e of Object.values(st.accounts)) {
      if (e.status !== "done" && e.nextDueAt && e.nextDueAt < Date.now()) {
        e.nextDueAt = obAdjustQuiet(Date.now() + obRand(10, 50) * OB_MIN)
        dirty = true
      }
    }
    if (dirty) obWriteState(st)
  } catch {}
  const loop = () => {
    const timer = setTimeout(async () => {
      try { await obTick(false) } catch {}
      loop()
    }, obRand(45, 115) * 1000)
    if (timer && typeof timer.unref === "function") timer.unref()
  }
  const first = setTimeout(loop, obRand(25, 60) * 1000)
  if (first && typeof first.unref === "function") first.unref()
}

export async function WPSLingxiAuthPlugin(input = {}, options = {}) {
  const { client, magpie } = input

  const plugin = {
    config: async (config) => {
      config.provider ??= {}
      config.provider[PROVIDER] ??= {}
      const p = config.provider[PROVIDER]
      p.name ??= "WPS 灵犀"
      p.npm ??= NPM
      p.api ??= `${BASE}/api`
      // 网关等待耐心：kimi-k3.1-pro 等慢思考模型对大提示词的首字延迟可超 110s，
      // magpie 默认 60s 就把"上游失联"判成 502（fallback.go lastRetries=2 + 60s patience）。
      // 240s 是 magpie 的 PatienceLongest 上限；用户显式设置过则不覆盖。
      p.patience ??= 240
      // the variants are this plugin's own, not those a host stored from an
      // earlier release (an array, whose keys it read as "0", "1", "2"); a
      // model this plugin doesn't define is left without them, which a host
      // reads as one that thinks with no levels to pick, not as one that has
      // none. The default row stays under a stored one, so a stored row that
      // says less keeps what it doesn't say.
      const defaults = configModels()
      const stored = p.models ?? {}
      p.models = Object.fromEntries(
        Object.keys({ ...defaults, ...stored }).filter(isChatModelId).map((id) => {
          const base = defaults[id] ?? {}
          const m = { ...base, ...(stored[id] ?? {}) }
          if (base.variants) m.variants = base.variants
          else delete m.variants
          return [id, m]
        })
      )
    },

    provider: {
      id: PROVIDER,
      // 模型目录只取 /api/aioffice/v1/sessions/plans 的 data.models。
      async models(provider, { auth } = {}) {
        const cookie = resolveCookie(auth)
        if (cookie) {
          const live = await fetchModelPlans(cookie, resolveBase(auth))
          if (live.length) {
            return Object.fromEntries(live.map((m) => [m.id, modelOf(provider, m)]))
          }
        }
        // 未登录（或目录暂时不可达）时给一份客户端目录的快照，不假装是实时数据。
        return Object.fromEntries(DEFAULT_MODELS.map((m) => [m.id, modelOf(provider, m)]))
      },
    },

    auth: {
      provider: PROVIDER,
      icon: LINGXI_ICON,
      // WPS cookies have no refresh-token API. Validate on use instead of
      // letting the host continuously renew an expired, unrefreshable session.
      keepAlive: false,

      // 1. 每日签到：宿主账号行的原生「立即签到」和插件卡片动作都会执行新手任务并领取。
      //    仅显式传 claimOnly:true / allowTaskActions:false 的调用才只领不花（供测试或后台模式）。
      //    显式传 allowTaskActions:true 仍执行任务但遵守冷却；无参数调用视为用户手动强授权。
      async checkin(getAuth, options = {}) {
        const auth = await getAuth()
        const cookie = resolveCookie(auth)
        if (!cookie) return { outcome: "failed", message: "未配置 WPS Cookie，无法签到", signIn: "expired" }
        const explicitManualOptIn = options?.forceTasks === true || options?.allowTaskActions === true || options?.bypassCooldown === true

        // local patch: v1.0.3 本地风控/领奖受限短路 —— 在任何 fetch（含 GET /tasks）之前拦截。
        // 仍处风控冷却或今日（北京日）已被 403 拒领的账号，直接本地返回 ineligible 灰点，0 次上游请求。
        try {
          const cdUntil = riskCooldownUntilMs(cookie)
          if (cdUntil > Date.now()) {
            return obWithUntil({
              outcome: "ineligible",
              until: new Date(Math.max(cdUntil, Date.now() + 60e3)).toISOString(),
              signIn: "kept",
              message: "该账号处于上游风控/权益受限保护期（避免反复请求加重风控），暂缓每日签到；成长任务继续按节流保护跳过",
            }, cookie)
          }
          if (!explicitManualOptIn || riskCooldownUntilMs(cookie) > Date.now()) {
            const deniedKeysNow = claimDeniedKeys(cookie)
            const blockInfo = claimBlockedInfo(cookie)
            const nowBj = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10)
            const deniedToday = deniedKeysNow.has("daily_check_in") || (blockInfo && new Date(blockInfo.at + 8 * 3600e3).toISOString().slice(0, 10) === nowBj)
            // 台账即使略早于今日（如 07:27 被拒、now 08:00 仍在 6h 冷却内），claimDeniedKeys 也已判活跃。
            if (deniedToday || (deniedKeysNow.has("daily_check_in") && !explicitManualOptIn)) {
              return obWithUntil({
                outcome: "ineligible",
                until: obNextDayUntil(cookie),
                signIn: "kept",
                message: "该账号处于上游风控/权益受限保护期（避免反复请求加重风控），暂缓每日签到；成长任务继续按节流保护跳过",
              }, cookie)
            }
          }
        } catch {}

        // v30：同一账号的签到/任务串行（含跨进程），防止双按钮/定时器/CLI 并发双跑。
        return withCheckinLock(cookie, async () => {
        // 拿锁后再做一次 0-fetch 短路，挡住排队期间另一进程刚写入的 403/风控标记。
        try {
          if (!explicitManualOptIn && claimDeniedKeys(cookie).has("daily_check_in")) {
            return obWithUntil({ outcome: "ineligible", until: obNextDayUntil(cookie), signIn: "kept",
              message: "该账号处于上游风控/权益受限保护期（避免反复请求加重风控），暂缓每日签到；成长任务继续按节流保护跳过" }, cookie)
          }
          const cd2 = riskCooldownUntilMs(cookie)
          if (cd2 > Date.now()) {
            return obWithUntil({ outcome: "ineligible", until: new Date(cd2).toISOString(), signIn: "kept",
              message: "该账号处于上游风控/权益受限保护期（避免反复请求加重风控），暂缓每日签到；成长任务继续按节流保护跳过" }, cookie)
          }
        } catch {}
        try {
          const base = resolveBase(auth)
          // v19：本次尝试之前是否已知这个号领不到。必须在任何 noteClaimDenied 之前取，
          // 否则「第一次被拒」也会被当成「早就知道」，v12 的「任务没领到就开浏览器」就失效了。
          const blockedBefore = Boolean(claimBlockedInfo(cookie))
          // v35：宿主账号行原生「立即签到」调用的是 auth.checkin（没有 options），
          // 只有插件卡片 action 才显式传 forceTasks。两者都必须执行新手任务；
          // 仅显式 claimOnly:true（测试/后台只领模式）或 AUTO_TASKS=0 才跳过消耗任务。
          const autoOnlyRequested = options.claimOnly === true || options.allowTaskActions === false
          const legacyExplicitAllow = options.allowTaskActions === true
          const forceTasks = options.forceTasks === true
            || (options.forceTasks === undefined && !autoOnlyRequested && !legacyExplicitAllow)
          const allowTaskActions = options.allowTaskActions
            ?? (forceTasks || process.env.MAGPIE_LINGXI_AUTO_TASKS === "1")
          const tasksRes = await fetch(`${base}/api/public/v1/tasks`, { headers: basicHeaders(cookie, base), signal: AbortSignal.timeout(20000) }) // v30：签到拉任务不再裸等
          const taskJson = await tasksRes.json().catch(() => ({}))
          const taskError = taskResponseError(tasksRes, taskJson)
          if (taskError) throw taskError

          let tasks = taskJson?.data?.tasks || []
          const daily = tasks.find((task) => task.task_key === "daily_check_in")

          const streak = Number(daily?.extra?.consecutive_days) || undefined

          const before = await balanceTotal(cookie, base)
          let outcome
          let credited = false
          let pending = false // 上游已受理但尚未入账（约 10 秒）
          if (!daily) {
            outcome = { outcome: "done", message: "上游未返回每日签到项" }
          } else if (daily.status === "claimed") {
            // 签到奖励是智点（实测 50/100/150/200 随机档位）；上游确认已领即视为今日 done。
            // 当前余额 0 只说明智点已被对话/成长任务消耗或尚未入账，不再写成「未到账」吓人的红点提示。
            outcome = before !== null && before <= 0
              ? { outcome: "done", message: `今日已签到${streak ? `（连续 ${streak} 天）` : ""}；签到奖励为智点，当前智点余额 0（已用于对话/任务消耗）`, ...(streak ? { streak } : {}) }
              : { outcome: "done", message: "今日已签到", ...(streak ? { streak } : {}) }
          } else {
            let claim
            try {
              if (forceTasks) await humanReaction() // v33：手动点击后先反应，不一击即发
              claim = await claimTask(cookie, base, "daily_check_in", claimDate(daily))
            } catch (error) {
              // v9 更正：403 不是「必须用客户端」——其余账号同一端点今天都领成功了。
              // 这是账号级资格判定（该号多半已领过整轮奖励）。重试无意义。
              // v19：只在这个号「第一次」被拒时开一次浏览器让他自己确认；
              // 已经证实领不到的号再每 10 分钟弹一次窗纯属骚扰，也不再劝他去客户端点
              // （v9 已实测客户端身份头同样 403，那是空头承诺）。
              const firstEver = !blockedBefore
              if (noteClaimDenied(cookie, "daily_check_in", error) && error?.status === 403) {
                // v1.0.3：403 是账号级权益/领奖权限拒绝（非登录失效），写入本地冷却台账后返回 ineligible 灰点，
                // 次日北京 00:20 错峰再探；不再标红点 failed，避免后台半小时一轮空刷 403 加重风控。
                void firstEver
                outcome = {
                  outcome: "ineligible",
                  until: new Date(beijingNextDayMs(0, 20, 0)).toISOString(),
                  signIn: "kept",
                  message: "每日签到被上游拒绝（403 无权限），已进入本地保护期，次日错峰再试",
                  ...(streak ? { streak } : {}),
                }
              } else if (Number(error?.status) === 429) {
                outcome = {
                  outcome: "inactive",
                  until: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
                  signIn: "kept",
                  message: "每日签到触发上游频率限制（429），15 分钟后再试",
                }
              } else {
                throw error
              }
            }
            if (claim) {
            if (claim?.result && claim.result !== "ok") {
              return obWithUntil({ outcome: "failed", message: claim.hint || `签到失败：${claim.result}` })
            }
            // v16：签到真被受理了 —— 把「daily_check_in 领取被拒」这条撤掉并落盘，
            // 否则面板会继续挂着「自动领取被拒（403）」最多 6 小时。
            bestEffortState("签到后旧拒绝清理", () => clearClaimDenied(cookie, "daily_check_in"))
            if (!claimDeniedInfo(cookie)) bestEffortState("签到后历史封阻清理", () => clearClaimBlocked(cookie))
            const promised =
              Number(claim?.data?.extra?.today_reward ?? claim?.data?.reward_amount ?? 0) || 0 // v37：不把任务标价当本次新增奖励
            // v6：上游受理后约 10-12 秒才入账（实测批次 effect_time 比领取晚 10 秒以上），
            // 立刻读余额会误判成「没领到」。先短等一次；仍读不到增量就按「已受理」如实上报，
            // 金额取上游领取响应（不再凭空用 today_reward 伪造），并让账号立刻恢复可用。
            await new Promise((resolve) => setTimeout(resolve, 1500))
            const after = await balanceTotal(cookie, base)
            const measured = before != null && after != null ? after - before : null
            if (measured !== null && measured > 0) {
              outcome = { outcome: "claimed", credit: measured, message: `已签到 +${measured} 智点`, ...(streak ? { streak: streak + 1 } : {}) }
              credited = true
            } else if (promised > 0) {
              outcome = {
                outcome: "claimed",
                credit: promised,
                message: `签到已受理（+${promised} 智点，约 10 秒后入账；当前余额 ${after === null ? "读不到" : after}）`,
                ...(streak ? { streak: streak + 1 } : {}),
              }
              credited = true
              pending = true
            } else {
              outcome = { outcome: "done", message: "今日已签到（上游幂等，余额未变化）", ...(streak ? { streak } : {}) }
            }
            }
          }

          // local patch: humanized new-account auto-onboarding v1 — host 自动签到只领签到，任务交给真人节奏调度器
          // local patch: lingxi full closure & anti-link pack v5 — distinguish explicit manual force vs host scheduled/background call
          const explicitManual = options?.forceTasks === true || options?.allowTaskActions === true
          const obDefer = !explicitManual && obShouldDeferHeavyTasks(cookie)
          if (obDefer) outcome.message = (outcome.message ? outcome.message + "；" : "") + "新手任务已由新号引导调度器接管，按真人节奏分时段自动完成"
          // local patch: growth_plan 成长计划
          if (!obDefer) try {
            const gpo = await completeGrowthPlan(cookie, base, {
              allowActions: forceTasks || options?.allowTaskActions === true,
              force: forceTasks,
            })
            if (gpo.bonus > 0) {
              outcome.credit = Number(outcome.credit || 0) + gpo.bonus
              outcome.outcome = "claimed"
              credited = true
              pending = true
            }
            if (gpo.message) outcome.message = outcome.message ? `${outcome.message}；${gpo.message}` : gpo.message
          } catch {}

          // local patch: growth_plan 跑完后重拉一次任务列表，避免用过期状态重复做同一动作
          try { const freshRes = await listTasks(cookie, base); if (Array.isArray(freshRes) && freshRes.length) tasks = freshRes } catch {}

          // 一次性任务：先把「做不出来」的做出来（专家模式 / 群聊 / 客户端），
          // 再把上游所有 claimable 的一次性任务领回。
          const deniedBeforeTasks = claimDeniedKeys(cookie)
          const auto = obDefer ? { bonus: 0, message: "" } : await completeOneTimeTasks(cookie, base, tasks, {
            claimOnly: !forceTasks && (isRisky(cookie) || !allowTaskActions),
            taskKeys: allowTaskActions ? options.taskKeys : undefined,
            forceTasks,
          })
          if (auto.bonus > 0) {
            outcome.credit = Number(outcome.credit || 0) + auto.bonus
            outcome.outcome = "claimed"
            credited = true
            pending = true // 一次性任务奖励同样是受理后约 10 秒才入账
          }
          if (auto.message) {
            outcome.message = outcome.message ? `${outcome.message}；${auto.message}` : auto.message
          }
          // v25：是否需要手动处理按 task_key 判断。daily 历史不能压制其他任务；
          // 某任务第一次被拒可开一次页面，已经在冷却里的任务不重复弹窗。
          if (auto.needManual) {
            const keys = auto.manualKeys || []
            const deniedNow = claimDeniedKeys(cookie)
            const allDenied = keys.length > 0 && keys.every((key) => deniedNow.has(key))
            const newlyDenied = keys.filter((key) => deniedNow.has(key) && !deniedBeforeTasks.has(key))
            const label = keys.join("/") || "一次性任务"
            if (forceTasks) {
              const leftover = keys.filter((key) => !deniedNow.has(key))
              if (leftover.length) {
                outcome.message = (outcome.message ? outcome.message + "；" : "")
                  + `任务尚未领取（${leftover.join("/")}），请到灵犀任务中心检查`
              }
            } else if (allDenied && newlyDenied.length === 0) {
              outcome.message = (outcome.message ? outcome.message + "；" : "")
                + `${label} 刚才领取被拒（403），6 小时内不重复自动领取；可在灵犀任务中心手动检查`
            } else {
              // v29：删除「自动打开浏览器让用户手动做任务」的功能；只如实提示，不弹任何窗口。
              outcome.message = (outcome.message ? outcome.message + "；" : "")
                + `还有任务奖励没领到（${label}），请自行到灵犀任务中心处理`
            }
          }
          // v6：只要领取成功就立刻让账号恢复可用（清缓存余额 + 清「已耗尽」标记 + 后台补读余额），
          // 否则签到后还会被旧缓存/旧休整卡住十几分钟；尚未入账时先短按住 15 秒，别白打上游。
          if (credited) noteCreditsChanged(cookie, base, undefined, pending ? 15 : 0)
          return obWithUntil(outcome, cookie)
        } catch (error) {
          if (error?.status === 401 && !error?.edgeRefusal) {
            const rec = await tryRecoverCookieFromLocal(cookie, base)
            if (rec) {
              return obWithUntil({
                outcome: "inactive",
                until: new Date(Date.now() + 20 * 60 * 1000).toISOString(),
                message: "原凭证曾被拒，已从本机灵犀客户端找回同账号有效凭证；请再点一次签到或刷新即可",
                signIn: "kept",
              }, cookie)
            }
            return { outcome: "failed", message: "WPS 登录态已失效，请重新登录", signIn: "expired" }
          }
          if (Number(error?.status) === 403) {
            bestEffortState("403 风控冷却记录", () => { loadRiskState(); const until = Date.now() + RISK_REST_S * 1000; riskUntil.set(identityOf(cookie), until); riskMarkedAt.set(identityOf(cookie), Date.now()); riskCleared.delete(identityOf(cookie)); saveRiskState() })
            return obWithUntil({
              outcome: "ineligible",
              until: obNextDayUntil(cookie),
              signIn: "kept",
              message: "该账号处于上游风控/权益受限保护期（避免反复请求加重风控），暂缓每日签到；成长任务继续按节流保护跳过",
            }, cookie)
          }
          if (Number(error?.status) === 429) {
            return obWithUntil({ outcome: "inactive", until: new Date(Date.now() + 15 * 60 * 1000).toISOString(), signIn: "kept", message: "签到触发上游频率限制（429），15 分钟后重试" }, cookie)
          }
          return obWithUntil({ outcome: "failed", message: `签到异常: ${error.message}` }, cookie)
        }
        })
      },

      // 1.5 账号迁移：0.3.7 之前建的账号 accountId 是固定串「WPS 灵犀账户」，
      // refresh 的返回值会合并进账号记录，这里借它把旧记录改成 wps-<uid> 并补上昵称。
      async refresh(auth) {
        const cookie = resolveCookie(auth)
        if (!cookie) return { signIn: "expired", message: "未检测到有效 WPS 登录凭证" }
        const base = resolveBase(auth)
        let activeCookie = cookie
        let recoveredCookie = ""
        let profile
        try {
          profile = await fetchProfileForRefresh(activeCookie, base)
        } catch (error) {
          if (error?.status === 401 && !error?.edgeRefusal) {
            recoveredCookie = await tryRecoverCookieFromLocal(activeCookie, base)
            if (recoveredCookie) {
              try {
                profile = await fetchProfileForRefresh(recoveredCookie, base)
                activeCookie = recoveredCookie
              } catch {
                recoveredCookie = ""
                profile = null
              }
            }
            if (!profile) {
              return { signIn: "expired", message: "WPS 登录态已失效，请重新登录" }
            }
          }
          // 403 / 临时网络错误：交给宿主退避重试
          throw error
        }
        const sid = extractSid(activeCookie)
        const uid = auth.metadata?.uid || extractUid(cookie) || profile.id || ""
        const accountId = uid ? `wps-${uid}` : sid ? `wps-${sid.slice(-8)}` : undefined
        const metadata = { ...(auth.metadata || {}) }
        if (recoveredCookie) metadata.cookie = recoveredCookie
        if (sid) metadata.sid = metadata.sid || sid
        if (uid) metadata.uid = uid
        if (profile.name) metadata.name = profile.name
        if (accountId) metadata.accountId = accountId
        // A successful, uncached profile request validates the cookie. Use the
        // same 360-day local lease as login; an upstream 401/403 remains the
        // authoritative signal that the cookie has expired.
        const out = { expires: Date.now() + COOKIE_VALIDATION_LEASE_MS, metadata }
        if (recoveredCookie) {
          // local patch: refresh 返回值浅合并进账号记录，写回新 Cookie
          out.cookie = recoveredCookie
          out.key = recoveredCookie
          out.access = recoveredCookie
        }
        if (accountId && auth.accountId !== accountId) out.accountId = accountId
        return out
      },

      // 2. 用量与智点额度查询 (对齐 Magpie 的 balance 和 until 规范)
      async usage(getAuth) {
        const auth = await getAuth()
        const cookie = resolveCookie(auth)
        if (!cookie) {
          return { error: "未检测到有效 WPS 登录凭证", signIn: "expired" }
        }

        try {
          const base = resolveBase(auth)
          const profile = await fetchProfile(cookie, base).catch(() => ({}))
          const res = await fetch(`${base}/api/public/v1/credits/balance`, { headers: basicHeaders(cookie, base), signal: AbortSignal.timeout(20000) }) // v30：余额查询加超时

          if (res.status === 401) {
            // local patch: 非空 HTML/WAF 401 不再误判掉登录；真 401 也先尝试本机凭证自动找回
            const text = typeof res.text === "function" ? await res.text().catch(() => "") : ""
            let definiteLoss = false
            try {
              const j = JSON.parse(String(text || "").trim())
              const code = String(j?.code ?? j?.result ?? "").toLowerCase()
              definiteLoss = ["userunauthorized", "unauthorized"].includes(code)
            } catch { definiteLoss = false }
            if (!definiteLoss) {
              const chk = await verifyHost(cookie, base, 8000).catch(() => null)
              if (chk?.ok || !String(text).trim() || String(text).trim().startsWith("<")) {
                return { error: "余额查询被边缘拒绝（401，登录态仍有效或已保留）", signIn: "kept" }
              }
            }
            const rec = await tryRecoverCookieFromLocal(cookie, base)
            if (rec) {
              return {
                error: "已从本机灵犀客户端找回有效凭证，正在自动续期（稍后刷新可见余额）",
                signIn: "kept",
                metadata: { ...(auth.metadata || {}), cookie: rec },
              }
            }
            return { error: "登录态失效，请重新登录", signIn: "expired" }
          }
          if (res.status === 403) {
            return { error: "余额查询被上游拒绝（403，权限收紧/风控，登录态未必失效）", signIn: "kept" }
          }

          if (!res.ok) throw new Error(`Credit query failed: HTTP ${res.status}`)
          const creditResult = await res.json()
          if (!creditResult.data) throw new Error("Missing upstream credit data")
          const data = creditResult.data
          const totalBalance = Number(data.total_balance ?? data.balance ?? 0)
          const summary = data.bonus_summary || {}
          const totalValue = Number(summary.total_value ?? 0)
          const totalConsumed = summary.total_consumed == null ? null : Number(summary.total_consumed)
          if (![totalBalance, totalValue].every(Number.isFinite) || totalBalance < 0 || totalValue < 0 ||
              (totalConsumed !== null && (!Number.isFinite(totalConsumed) || totalConsumed < 0))) {
            throw new Error("Invalid upstream credit values")
          }

          const nowMs = Date.now()
          const bonusItems = data.bonus_credits || data.bonus_summary?.items || []
          // 路由只报告实际在最早到期时失效的批次金额，不把后续批次混进来。
          const allExpiring = summarizeExpiring(bonusItems, nowMs, 0)
          const earliestBatch = allExpiring.batches[0]
          const earliestExpire = earliestBatch?.earliest || ""

          // 路由页和额度面板要的是“窗口”（总额/剩余/已用/重置时间），
          // 只给 balance 字符串会被当成“剩余额度未知”。
          // used 必须是有限数字：有总额/已用时给百分比，钱包型（没有总额）给 0。
          const hasQuota = totalValue > 0 && totalConsumed !== null
          // v5：余额为 0 时上游不给总额（bonus_summary 为空），旧逻辑 used=0 会让面板显示
          // 「0 智点 · 剩余 100%」，与实际（已耗尽、被上游明确拒绝）矛盾。这里如实标 100%。
          const exhausted = totalBalance <= 0
          const usedPct = exhausted
            ? 100
            : hasQuota
              ? Math.max(0, Math.min(100, (totalConsumed / totalValue) * 100))
              : 0

          // 临时积分：15 天内到期的赠送批次（与 jet 插件同一判据）。
          // 不同到期日分开显示；这些额度已包含在总智点里，只作展示避免重复路由。
          const expiring = summarizeExpiring(bonusItems, nowMs)
          // v13：记录批次快照，识别「到期作废」并给调度提供最早到期提示。
          noteCreditSnapshot(cookie, bonusItems, nowMs)

          // v34：账号区只展示额度事实，不再写签到/风控/操作提示类注解。
          // 签到按钮由 actions 统一返回，宿主不支持时忽略该字段即可。
          const windows = []
          if (expiring.batches.length > 0) {
            const sum = expiring.batches.reduce((a, b) => a + b.balance, 0)
            windows.push({
              name: "临时积分",
              display: `${sum.toLocaleString()} 智点 · ${creditDateLabel(expiring.batches[0].earliest)} 到期`,
              unit: "智点",
              aside: true,
            })
          }
          windows.push({
            name: "智点",
            used: usedPct,
            remaining: totalBalance,
            ...(hasQuota ? { amount: totalConsumed, limit: totalValue } : {}),
            display: exhausted
              ? "0 智点"
              : hasQuota
                ? `${totalBalance.toLocaleString()} / ${totalValue.toLocaleString()} 智点`
                : `${totalBalance.toLocaleString()} 智点`,
            unit: "智点",
            ...(earliestBatch && totalBalance > 0
              ? { runsOutAt: toIso(earliestBatch.earliest), runsOut: Math.min(earliestBatch.balance, totalBalance) }
              : {}),
          })

          return {
            plan: "WPS 灵犀",
            user: profile?.name || auth.accountId || "WPS 账户",
            balance: `${totalBalance.toLocaleString()} 智点`,
            windows,
            until: toIso(earliestExpire),
            signIn: "kept",
            // v34：始终返回按钮；不再根据客户端的 cardActions 推测或按状态隐藏。
            actions: [{ id: "checkin", label: "立即签到" }, { id: "open_browser", label: "打开该账号浏览器" }],
          }
        } catch (e) {
          return { error: e.message, signIn: "kept" }
        }
      },

      // 3. 反代网关拦截器：自动维护会话并转发到官方 SSE Completions 接口
      async loader(getAuth) {

        return {
          baseURL: `${BASE}/api`,
          apiKey: "placeholder",
          async fetch(input, init = {}) {
            const auth = await getAuth()
            const cookie = resolveCookie(auth)
            const signal = init.signal ?? (input instanceof Request ? input.signal : undefined)
            signal?.throwIfAborted()
            let lastRetryAfterHint = null
            const errorResponse = (message, status = 502, code = "upstream_error", accountCookie = cookie, retryAfter = null) => {
              if (retryAfter) lastRetryAfterHint = retryAfter
              const cookie = accountCookie // v37：备用账号的错误只能记到当前实际执行账号
              // v4：账号级风控 → 429+resets_at(3h)+Retry-After（raccoon 官方同款），
              // 宿主长时间休整该账号并路由到其他账号，不再反复撞墙加重画像。
              if (code === "PermissionDenied" || (status === 403 && /PermissionDenied|无权限/.test(String(message)))) {
                const resetsAt = Math.ceil(Date.now() / 1000) + RISK_REST_S
                markRisk(cookie) // v7.1：风控账号不再被其他请求选作备用账号
                const said = `WPS 灵犀风控拒绝了这个账号（PermissionDenied/40301，账号级限制，重登无效）；该账号暂停使用 ${Math.round(RISK_REST_S / 3600)} 小时，期间自动路由到其他账号`
                return new Response(
                  JSON.stringify({ error: { message: said, type: "permission_error", code: "PermissionDenied", resets_at: resetsAt } }),
                  { status: 429, headers: {
                    "Content-Type": "application/json",
                    "Retry-After": String(RISK_REST_S),
                    "X-Magpie-Sign-In": "kept",
                  } }
                )
              }
              // v5：按真实余额分流（v4 一律当临时限额并谎称 1-2h 自愈，余额真为 0 时永不恢复）。
              // 余额 0 → 真耗尽：后台只领不花地补额度（签到 + 已 claimable 任务），报缺额度；
              // 余额仍在/未知 → 上游临时限额：短休整后自动重试。
              if (code === "insufficient_quota") {
                const qBase = resolveBase(auth)
                const balance = peekBalance(cookie)
                if (balance === null) void cachedBalance(cookie, qBase).catch(() => {})
                // v6.2：入账窗口内即使缓存余额读不到（刚清缓存、后台补读还没落地）也只给 20 秒短休整，
                // 不判真耗尽、也不落到 5 分钟临时限额。
                if (isPendingGrant(cookie) && (balance === null || balance <= 0)) {
                  return new Response(
                    JSON.stringify({ error: { message: "WPS 灵犀签到/任务奖励入账中（约 10 秒），20 秒后自动重试", type: "rate_limit_error", code: "temporary_cap", resets_at: Math.ceil(Date.now() / 1000) + 20 } }),
                    { status: 429, headers: {
                      "Content-Type": "application/json",
                      "Retry-After": "20",
                      "X-Magpie-Sign-In": "kept",
                    } }
                  )
                }
                if (balance !== null && balance <= 0) {
                  const qid = identityOf(cookie)
                  const triedRecently = Date.now() - (recoveryAt.get(qid) || 0) < RECOVERY_COOLDOWN_MS
                  if (!triedRecently) {
                    // v6：先后台只领不花地补额度；补到就清缓存/短按住，宿主 60 秒后重试即可用上，
                    // 而不是一上来就按真耗尽休整（上游约 10 秒才入账，此刻读余额必然还是 0）。
                    void tryRecoverCredits(cookie, qBase)
                      .then((rec) => {
                        if (rec.bonus > 0) noteCreditsChanged(cookie, qBase, undefined, 20)
                      })
                      .catch(() => {})
                    return new Response(
                      JSON.stringify({ error: { message: "WPS 灵犀智点已耗尽（余额 0），正在后台尝试补领（签到/可领任务）；60 秒后自动重试", type: "rate_limit_error", code: "temporary_cap", resets_at: Math.ceil(Date.now() / 1000) + 60 } }),
                      { status: 429, headers: {
                        "Content-Type": "application/json",
                        "Retry-After": "60",
                        "X-Magpie-Sign-In": "kept",
                      } }
                    )
                  }
                  markExhausted(cookie)
                  const resetsAt = Math.ceil(Date.now() / 1000) + EXHAUSTED_REST_S
                  const said = `WPS 灵犀智点已耗尽（余额 0，上游明确拒绝）；已尝试自动签到/领取任务，该账号暂停使用 ${Math.round(EXHAUSTED_REST_S / 60)} 分钟，期间自动路由到其他账号`
                  return new Response(
                    JSON.stringify({ error: { message: said, type: "insufficient_quota", code: "insufficient_quota", resets_at: resetsAt } }),
                    { status: 429, headers: {
                      "Content-Type": "application/json",
                      "Retry-After": String(EXHAUSTED_REST_S),
                      "X-Magpie-Sign-In": "kept",
                    } }
                  )
                }
                const resetsAt = Math.ceil(Date.now() / 1000) + TEMP_CAP_REST_S
                const said = `WPS 灵犀上游临时限额（余额 ${balance === null ? "未知" : balance} 智点仍在）；该账号暂停使用 ${Math.round(TEMP_CAP_REST_S / 60)} 分钟后自动重试，登录态正常`
                return new Response(
                  JSON.stringify({ error: { message: said, type: "rate_limit_error", code: "temporary_cap", resets_at: resetsAt } }),
                  { status: 429, headers: {
                    "Content-Type": "application/json",
                    "Retry-After": String(TEMP_CAP_REST_S),
                    "X-Magpie-Sign-In": "kept",
                  } }
                )
              }
              const retryAfterHeader = Number(status) === 429
                ? String(lastRetryAfterHint || "60")
                : undefined
              return new Response(
                JSON.stringify({ error: { message, type: code === "insufficient_quota" ? "insufficient_quota" : code === "rate_limit_error" ? "rate_limit_error" : "upstream_error", code } }),
                { status, headers: { "Content-Type": "application/json", "X-Magpie-Sign-In": signInHeaderFor(status), ...(retryAfterHeader ? { "Retry-After": retryAfterHeader } : {}) } }
              )
            }

            if (!cookie) {
              return errorResponse("WPS 灵犀未登录：请重新粘贴 Cookie", 401, "sign_in_required")
            }
            const base = resolveBase(auth)

            let body = {}
            let rawBody = init?.body
            const rawBodyTooLarge = () => errorResponse(`客户端请求体超过本地 ${Math.round(MAX_REQUEST_BYTES / 1024 / 1024)}MB 解析上限；请先压缩会话或减少图片`, 413, "request_too_large")
            if (rawBody === undefined && input instanceof Request) {
              const declared = Number(input.headers.get("content-length") || 0)
              if (LOCAL_BODY_LIMITS && declared > MAX_REQUEST_BYTES) return rawBodyTooLarge()
              // loader 已接管该 Request，无需 clone 再保留一份完整原始体，降低大图片/长输入峰值内存。
              rawBody = await input.text()
            }
            // v37：这里只防无界内存读取，不再提前阻断可正常压缩的长对话。
            const rawBytes = typeof rawBody === "string" ? byteLength(rawBody) : Number(rawBody?.byteLength || 0)
            if (LOCAL_BODY_LIMITS && rawBytes > MAX_REQUEST_BYTES) return rawBodyTooLarge()
            // v27.1.3：非空请求体解析失败必须拒绝，而不是吞成 {} 后继续打上游。
            if (rawBody !== undefined && String(rawBody).trim() !== "") {
              try {
                body = typeof rawBody === "string" ? JSON.parse(rawBody) : JSON.parse(new TextDecoder().decode(rawBody))
              } catch {
                return errorResponse("请求体不是有效 JSON", 400, "invalid_request")
              }
            }

            const stream = body.stream !== false
            const requestedModel = wireModel(body.model)

            // 明确的 PermissionDenied 仅对符合回退条件的请求尝试 cowork_web。
            try {
              if (process.env.MAGPIE_LINGXI_PLANE === "cowork_web") {
                const requestBody = normalizeResponsesRequest(body)
                return await coworkWebChat({ cookie, base, body: requestBody, stream, requestedModel, signal, errorResponse })
              }
              try {
                return await agentChat({ cookie, body, stream, requestedModel, signal, errorResponse })
              } catch (error) {
                if (!isPermissionDenied(error)) throw error
                // v4：cowork_web 平面同样被风控拒（官方 issue #30 实测），
                // 回退只会多打一次被拒请求加重画像。默认直接进长休整。
                if (process.env.MAGPIE_LINGXI_TRY_WEB_FALLBACK !== "1") {
                  return errorResponse(error.message, 403, "PermissionDenied")
                }
                const requestBody = normalizeResponsesRequest(body)
                const unsupported = coworkWebUnsupportedReason(requestBody)
                if (unsupported) {
                  return errorResponse(`${error.message}；未尝试 cowork_web 回退：${unsupported}`, 403, "PermissionDenied")
                }
                console.warn("[magpie-wps-lingxi] agent-runtime 返回 PermissionDenied，尝试 cowork_web 回退；其可用性由上游决定")
                return await coworkWebChat({ cookie, base, body: requestBody, stream, requestedModel, signal, errorResponse })
              }
            } catch (error) {
              signal?.throwIfAborted()
              lastRetryAfterHint = error?.retryAfter || lastRetryAfterHint
              return errorResponse(error?.message || String(error), chatErrorStatus(error), chatErrorCode(error))
            }
          },
        }
      },

      // 4. 登录认证方式 (支持 网页拉起 或 弹窗粘贴)
      methods: [
        {
          // 直接打开 Chromium 的登录页，用户在浏览器里登录，插件用 CDP 读会话。
          // 没有本地 HTML、不粘 Cookie、不需要用户复制任何东西。
          type: "oauth",
          label: "浏览器登录（打开 WPS 登录页）",
          async authorize() {
            const browser = findBrowser()
            if (!browser) {
              throw new Error(
                "没有找到 Chromium 内核浏览器（Chrome / Edge / 360极速 / QQ / Brave 等）。" +
                "装一个，或用 MAGPIE_LINGXI_BROWSER 指向它的 exe。360 安全浏览器可能不支持调试端口，建议 360极速或 Chrome/Edge",
              )
            }
            const controller = new AbortController()
            const done = new Promise((resolve, reject) => {
              void (async () => {
                try {
                  const login = await chromiumLogin({
                    browser,
                    url: `${BASE}/`,
                    timeoutMs: 5 * 60 * 1000,
                    signal: controller.signal,
                  })
                  const { sid, uid } = login
                  const cred = normalizeCredential(`wps_sid=${sid}${uid ? `; uid=${uid}` : ""}`)
                  if (cred.error) throw new Error(cred.error)
                  const host = await probeBase(cred.cookie)
                  try { scheduleLoginOnboarding(cred.cookie) } catch {} // local patch: login auto-onboarding hook 1
                  resolve({
                    type: "success",
                    access: cred.sid,
                    refresh: "",
                    // Cookie 约一年有效；没有刷新接口，真正的判据是上游 401。
                    expires: Date.now() + 360 * 24 * 3600 * 1000,
                    cookie: cred.cookie,
                    accountId: cred.accountId,
                    metadata: { sid: cred.sid, uid: cred.uid, cookieTail: cred.tail, accountId: cred.accountId, host, browserProfile: login.profile },
                  })
                } catch (error) {
                  reject(error)
                }
              })()
            })
            return {
              url: `${BASE}/`,
              instructions: "已在浏览器打开 WPS 登录页，登录成功后自动完成，不需要复制 Cookie",
              method: "auto",
              opened: true,
              callback: () => done,
            }
          },
        },
        {
          // 客户端已经登录过时最省事：直接读它的 Cookie 库，不弹浏览器、不重登。
          // 用 oauth + opened:true 而不是 api：api 类型在 magpie 里就是「输入一个 key」，
          // 即使没有 prompts 也会渲染输入框。这个方法是「点一下直接读本机客户端」。
          type: "oauth",
          label: "导入本机灵犀客户端账号",
          async authorize() {
            const cred = await importLocalAccount(process.env.MAGPIE_LINGXI_HOME)
            if (cred?.error) throw new Error(cred.error)
            return {
              url: `${BASE}/`,
              instructions: "已读取本机灵犀客户端登录态，无需输入任何内容",
              method: "auto",
              opened: true,
              callback: async () => {
                try { scheduleLoginOnboarding(cred.cookie) } catch {} // local patch: login auto-onboarding hook 2
                return ({
                type: "success",
                access: cred.sid,
                refresh: "",
                // Cookie 约一年有效；没有刷新接口，真正的判据是上游 401。
                expires: Date.now() + 360 * 24 * 3600 * 1000,
                cookie: cred.cookie,
                accountId: cred.accountId,
                metadata: {
                  sid: cred.sid,
                  uid: cred.uid,
                  cookieTail: cred.tail,
                  cookie: cred.cookie,
                  accountId: cred.accountId,
                  host: cred.host,
                },
              }
              )}
            }
          },
        },
        {
          // 兜底的手填方式：浏览器登录、客户端导入都走不通时（没装客户端、浏览器不支持
          // 调试端口、或在别人的机器上临时用），用户从浏览器 DevTools 里复制 wps_sid
          // （或整段 Cookie）直接粘进来。纯 HTTP 校验，不拉浏览器、不开页面。
          type: "oauth",
          label: "粘贴 Cookie 登录（wps_sid）",
          prompts: [
            {
              type: "text",
              key: "cookie",
              message: "WPS 的 wps_sid（也可粘整段 Cookie：wps_sid=…; uid=…）",
              placeholder: "wps_sid=…; uid=…",
              // 只在本地做格式校验，不发网络请求；返回字符串即错误信息，undefined 为通过。
              validate: (value) => normalizeCredential(value)?.error,
            },
          ],
          async authorize(inputs) {
            const raw = String(inputs?.cookie ?? inputs?.key ?? "")
            const cred = normalizeCredential(raw)
            // authorize 里失败只能抛异常：return { type: "failed" } 会被 magpie 当成
            // 登录流程对象去调 .callback()，崩在 "callback is not a function"。
            if (cred?.error) throw new Error(cred.error)

            // 立刻返回，网络校验放 callback（在 authorize 里死等会和 magpie 互锁）。
            const probe = verifyCookie(cred.cookie)

            return {
              url: `${BASE}/`,
              instructions: "正在校验这把 Cookie…",
              method: "auto",
              // 全程纯 HTTP，没开任何页面；opened:true 让 magpie 别再拉浏览器。
              opened: true,
              async callback() {
                let result
                try {
                  result = await probe
                } catch (error) {
                  return { type: "failed", error: String(error?.message || error) }
                }
                if (!result.ok) {
                  const detail = result.tried?.length ? `（${result.tried.join("；")}）` : ""
                  return { type: "failed", error: `Cookie 无效或已过期${detail}` }
                }
                try { scheduleLoginOnboarding(cred.cookie) } catch {} // local patch: login auto-onboarding hook 3
                return {
                  type: "success",
                  access: cred.sid,
                  refresh: "",
                  // Cookie 约一年有效；没有刷新接口，真正的判据是上游 401。
                  expires: Date.now() + 360 * 24 * 3600 * 1000,
                  cookie: cred.cookie,
                  accountId: cred.accountId,
                  metadata: {
                    sid: cred.sid,
                    uid: cred.uid,
                    cookieTail: cred.tail,
                    cookie: cred.cookie,
                    accountId: cred.accountId,
                    host: result.host,
                  },
                }
              },
            }
          },
        },
      ],
    },
  }

  // v24：Magpie 卡片动作与每日自动签到共用同一个实现，避免按钮只做展示、
  // 或另写一套领取逻辑后产生不同的余额/风控/冷却行为。闭包引用 plugin，
  // 即使宿主解构 action 后调用，也不依赖 this。
  // v33：恢复跨重启的待领取积分补领定时器（unref，不阻止进程退出）。
  try { startAutoOnboard() } catch (error) { console.warn(`[magpie-wps-lingxi] 新号引导调度器启动失败：${error?.message || error}`) }
  try { resumePendingTaskClaims() } catch (error) { console.warn(`[magpie-wps-lingxi] 恢复待领取队列失败：${error?.message || error}`) }
  plugin.auth.action = async (getAuth, provider, { id } = {}) => {
    if (id === "open_browser" || id === "open-task-center") {
      const auth = await getAuth()
      const cookie = resolveCookie(auth)
      if (!cookie) return { message: "该账号没有有效 Cookie，无法打开浏览器", signIn: "expired" }
      const ok = await openTaskCenter(cookie, resolveBase(auth), { force: true })
      if (ok === true) {
        return { message: "已为该账号打开独立隔离浏览器并确认登录态正常（已置顶到前台）" }
      }
      if (ok === "expired_page") {
        return { message: "浏览器已打开，但该账号 Cookie 在上游已失效（停在登录页），请直接在此窗口扫码或登录一次即可", signIn: "kept" }
      }
      if (ok === "unverified") {
        return { message: "已打开该账号独立浏览器窗口并置顶；页面已渲染但暂未匹配到登录特征，请看一眼右上角是否显示该账号头像" }
      }
      return { message: "未能拉起浏览器窗口：请确认本机已安装 Chrome/Edge（或设置 MAGPIE_LINGXI_BROWSER 指向浏览器路径），且该 profile 未被残留进程占用" }
    }
    if (id !== "checkin") return { message: `未知操作：${id || "（空）"}` }
    // v29：点签到 = 领取 + 逐项自动做完三个新手任务（客户端→专家→群聊）。
    // v33：手动授权，顺序随机、反应/间隔随机、严格串行；不自动打开浏览器。
    await humanClickGap()
    const result = await plugin.auth.checkin(getAuth, { allowTaskActions: true, forceTasks: true })
    return {
      ...result,
      message: result?.message || (result?.outcome === "failed" ? "签到失败" : "签到完成"),
    }
  }
  return plugin
}

export default WPSLingxiAuthPlugin

// 内部工具（单测/排障用；magpie 只读 default 与命名导出，不受影响）。
export const _internal = {
  scheduleLoginOnboarding,
  deviceIdFor,
  uaForAccount,
  nextAccountTaskText,
  proxyForAccount,
  lxAccountFetch,
  openWithInjectedProfile,
  obDayKey,
  autoOnboard: {
    scan: () => { const st = obReadState(true); if (obEnsureDiscovered(st)) obWriteState(st); return obReadState(true) },
    tickNow: () => obTick(true),
    state: () => obReadState(true),
    runStage: (cookie, base, stageKey) => obRunStage(cookie, base, stageKey),
  },
  completeGrowthPlan, listGrowthPlan, claimGrowthTask, pickTaskModel, openTaskCenter, tryRecoverCookieFromLocal,
  parseCookieInput,
  importLocalAccount,
  extractSid,
  extractUid,
  identityOf,
  legacyIdentityOf,
  withFileLockSync,
  acquireStateLock,
  releaseStateLock,
  linkedTimeoutSignal,
  withCheckinLock,
  fitAgentBody,
  buildAgentBody,
  verifyHost,
  taskAttemptCooling,
  beginTaskAttempt,
  finishTaskAttempt,
  noteServedBy,
  clearServedBy,
  servedByInfo,
  noteSuccess,
  siblingCookies,
  claimBlockedInfo,
  noteClaimBlocked,
  clearClaimBlocked,
  claimDeniedInfo, // v22：跨进程可见性回归需要直接读这几份台账
  claimDeniedKeys,
  noteClaimDenied,
  noteTaskDone,
  clearTaskDone,
  completeOneTimeTasks,
  tryRecoverCredits, // v27：批2 回归需要直接驱动补领
  taskDoneKeys,
  isRisky,
  checkPaidTaskAllowed,
  obWithUntil,
  purgeServedByUid,
  markRisk,
  riskRemainingMin,
  normalizeCredential,
  verifyCookie,
  resolveCookie,
  resolveBase,
  findBrowser,
  browserCandidates,
  summarizeExpiring,
  runExpertConversationViaAigc,
  runTaskConversation,
  setGroupWSFactory(fn) { groupWSFactory = fn },
  runFreeSkillConversation,
  completeOneTimeTasks,
  completeGrowthPlan,
  setSkillWSFactory(fn) { __skillWSFactoryV3 = fn } /* lingxi enhancement pack v3 (skill free channel + credit-zero fallback + claim-block aware onboarding) */,
  desktopDataDirs,
  looksLikeDataDir,
  clientCookieDbs,
  sqliteAll,
  decryptCookieValue,
  chromiumKey,
  dpapiDecrypt,
  createGroupChatWith,
  deleteGroupChat,
  agentChat,
  normalizeResponsesRequest,
  responsesInputToMessages,
  conversationThreadId,
  chatRunKey,
  coworkWebChat,
  coworkWebUnsupportedReason,
  webPromptFromMessages,
  openCoworkSocket,
  setCoworkWSFactory(fn) { coworkWSFactory = fn },
  sanitizeSchema,
  normalizeUsage,
  LingxiTranslator,
  chatErrorStatus,
  modelOf,
  fetchModelPlans,
  realContextForModel,
  acquireAccountStreamSlot,
  accountStreamPool,
  throttleChat,
  ACCOUNT_STREAM_MAX,
  ACCOUNT_STREAM_QUEUE_TIMEOUT_MS,
  CHAT_MIN_INTERVAL_MS,
  estTokens,
  filterTools,
  buildAgentBody,
  fitAgentBody,
  byteLength,
  maxPromptKb: () => MAX_PROMPT_KB,
  browserLogin,
  safariLogin,
  chromiumLogin,
  cdpConnect,
  parseToolCalls,
  toolsToPrompt,
  toolCallsToText,
  // v13：到期账本 / 到期感知调度 / 开页冷却（离线 mock 用）
  noteCreditSnapshot,
  creditExpireEvents,
  creditExpiryHint,
  pickUsableCookie,
  openTaskCenter,
  openWithInjectedProfile, // v27.1：离线验证/诊断用
  pageLooksLoggedIn,
  setBalanceCache(id, value) { balanceCache.set(id, { at: Date.now(), value }) },
  setRiskUntil(id, ms) { riskUntil.set(id, ms) },
  clearLeases() { siblingLeaseUntil.clear() },
  loadRecoveryState,
  isPendingGrant,
  setRecoveryAttempt,
  setPendingGrant,
  clearRecoveryMarkers,
  clearClaimDenied,
  recordPendingTaskClaims,
  clearPendingTaskClaims,
  readPendingClaims,
  runPendingClaim,
  resumePendingTaskClaims,
  humanPause,
  humanReaction,
  humanClickGap,
  nextTaskText,
  shuffled,
  nextHumanPauseMs,
  nextHumanReactionMs,
  nextHumanClickMs,
}
