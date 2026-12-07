/**
 * cu-memory.js — dsh-cu-n1 的记忆库（P0 骨架 + P1 账本），零依赖 ESM。
 *
 * 设计要点（与实施方案 §二/§三 对应）：
 *   · 五个生命周期层：working / episodes / entries(entry|element) /
 *     entries(recipe) / entries(trap)；
 *   · 三个区：tier=user / main / candidate。candidate 是"某个会话写下、还没被复现"的，
 *     它**不进核心卡、不进目录**，但 2026-12-01 起**进 cu_recall 的排序池**
 *     （匹配分 × 0.6 → 同样匹配时必然排在正式条目之后；**不压每页席位**，
 *     页照常填满 10 条；开始计 hits）；
 *     （2026-11-24 改动二：跨会话可见，附撞见次数/写它的会话/写下的时间）；
 *   · 票数制而不是浮点置信度（§2.3）—— 新条目 votes=2，
 *     独立复现 / 用户确认 +1，出现反例 -1，<=0 转 retired；
 *   · 三态：active / stale / retired，**永不删除文件**。
 *
 * ★ 这个文件不 spawn 任何子进程、不 import 任何 @deepseek-ai/*，
 *   所以它能被 `node --test` 这类纯 Node 环境直接跑（见 test/memory.test.mjs）。
 *   UIA 枚举 / expect 核对这些要动系统的活全部留在 index.js。
 *
 * ★ 写盘纪律：
 *   - 全部 utf8；写文件走「临时文件 + rename」保证原子；
 *   - 任何 IO 失败**绝不抛**到工具调用链上，只 warn（照 index.js:112 的 auditLine 风格）；
 *   - 记忆根目录落在 <DSH_HOME>/storages/cu-n1/memory/，**绝不落进仓库**。
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { appendFile, copyFile, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

// ══════════════════════════════════════════════════════════════════════════
// 常量与枚举（§3.2）
// ══════════════════════════════════════════════════════════════════════════
export const SCHEMA_VERSION = 1;
export const KINDS = ["entry", "element", "trap", "recipe", "timing"];
export const TIERS = ["user", "main", "candidate"];
export const STATES = ["active", "stale", "retired"];

/** 固定 scope。除此之外只允许 `app-<进程名>`。 */
export const FIXED_SCOPES = ["global", "desktop", "taskbar"];
export const INDEX_MAX_LINES = 60;
export const SNAPSHOT_KEEP = 20;
export const DAILY_KEEP_DAYS = 90;
export const CUE_MAX_CHARS = 40;
export const LESSON_MAX_CHARS = 500;
export const INITIAL_VOTES = 2;
export const RECALL_DEFAULT = 5;
export const RECALL_MAX = 10;
/**
 * 候选的席位上限（2026-12-01 改动四：**它已经不是每页默认值了**）。
 *
 * ★ 原来这里是「每页最多 2 席」的硬上限 —— 真库「豆包」19 条匹配里 18 条是候选，
 *   2 席/页要 9 页才看完，模型翻两页就停，候选等于还是不可见。
 * ★ 现在候选与正式条目**同一个池、同一页**：页照常填满 RECALL_MAX 条，
 *   「正式条目排前面」由 RECALL_CANDIDATE_FACTOR 的折扣保证（同样的匹配必然低一档），
 *   不需要、也不该再拿席位去压 —— 压席位压掉的是候选的可见性，不是它的排序。
 * ★ 这个常量只剩一个用途：调用方**明确**传 candidateLimit 时的上限（= 一页的容量）。
 */
export const RECALL_CANDIDATE_MAX = RECALL_MAX;
/**
 * 分页（2026-12-01 改动三）：一次给一页，取后续用 `offset`。
 * ★ 为什么不是"调大 limit"：limit 调大等于把整个库糊到模型脸上，
 *   而真正的需求是"先看前 10 条，不够再翻" —— 翻页是**节奏**，不是额度。
 */
export const RECALL_PAGE_SIZE = 10;
/**
 * 按 id 直取的批量上限（2026-12-01）。它不经排序，所以不受"每页 10 条"限制；
 * 50 是"整页结果回传 useful:false"的实用上限，再大就没意义了。
 */
export const RECALL_IDS_MAX = 50;
/**
 * 候选条目的匹配分折扣（2026-12-01 改动二）。
 * 同样一段文字，候选（模型自己写下的、还没复现过）排在同分正式条目之后。
 * 0.6 是初始值：低一档但不至于沉底 —— 候选区本来就是"值得看一眼"的东西。
 */
export const RECALL_CANDIDATE_FACTOR = 0.6;
/**
 * 查询片段的最短长度（2026-12-01 改动一）。
 * 单字（"的"、"入"）会把整库都拉进来 —— 那是噪声不是召回。
 * 中文按双字片段切（"网页输入" → 网页/页输/输入），所以 2 是天然下界。
 */
export const RECALL_TERM_MIN_CHARS = 2;
/** 一条命中至少要有多少分才进结果（改动一的门槛）。 */
export const RECALL_MIN_SCORE = 1.2;
export const CORE_CARD_MAX_ITEMS = 10;
export const CORE_CARD_MAX_TOKENS = 500;
/**
 * 上核心卡的门槛（2026-11-24 改动三；2026-11-25 裁决一改成「按信号来源」分）。
 *
 * 规则：撞见次数 >= 该**信号来源**的门槛，**或者**用户手动 promote 过。
 *
 * ★ 为什么不再按 kind 分：四类自动信号里有三类产出的都是 `kind=trap`，
 *   可它们的确定性完全不同 ——
 *     · guard（被守卫拦住）      ：插件自己拦下的，不存在误判 → 1 次即可上卡；
 *     · notfound（按名字没找到）  ：可能只是一次性偶发         → 要 2 次；
 *     · spin（同坐标同动作连做三次没变化）：可能只是应用暂时卡 → 要 2 次；
 *     · wait-timeout（等待超时）  ：观察，可能偶发           → 要 2 次。
 *   按 kind 分等于把「守卫拦截」和「按名字没找到」混进同一个门槛，
 *   所以判定依据换成**信号自己的归因键**（`evidence.signalSource` / `evidence.rule`，
 *   见 signalSourceOf()），不是 kind。
 *
 * ★ 未收录的信号（例如 exec_fail）与所有非信号条目（entry / element / recipe）
 *   一律走 default —— 宁可多要一次，也不给没把握的东西发上卡资格。
 * ★ 用户手动 promote 过的条目不受次数门槛限制（见 cardEligible）。
 */
export const CARD_MIN_OCCURRENCES = Object.freeze({
  guard: 1,
  notfound: 2,
  spin: 2,
  "wait-timeout": 2,
  default: 2,
});

/**
 * extractSignals() 的 `rule` → 裁决一用的来源名。
 * 两个名字不同是历史原因（rule 是提取器内部标识，来源名是判门槛用的词汇），
 * 在这里做一次性翻译，别在两处各写一份。
 */
const RULE_SOURCE = Object.freeze({
  guard: "guard",
  not_found: "notfound",
  spin: "spin",
  wait_timeout: "wait-timeout",
});

/** rule → 来源名；没收录的 rule 原样返回（于是自然落到 default 门槛）。 */
export function ruleSource(rule) {
  const r = String(rule ?? "").trim();
  return r === "" ? "" : (RULE_SOURCE[r] ?? r);
}

/**
 * 一条条目是**哪个信号**产出的（裁决一：门槛只看这个，不看 kind）。
 * 读取顺序：
 *   1. `evidence.signalSource` —— 2026-11-25 起新写入的条目直接带来源名；
 *   2. `evidence.rule` —— 老条目只有 rule（本机 38 条可召回条目全都有），按表翻译；
 *   3. 都没有 → 返回 ""（非信号条目），调用方按 default 判。
 * ★ 不按 id 里的归因键猜前缀：slugify 之后 `notfound-default-微信` 与
 *   `notfound-default-钉钉` 只差一段 hash，靠猜必错。
 */
export function signalSourceOf(entry) {
  const ev = entry?.evidence;
  if (!ev || typeof ev !== "object") return "";
  const stored = String(ev.signalSource ?? "").trim();
  if (stored !== "") return stored;
  return ruleSource(ev.rule);
}

const ID_RE = /^[a-z0-9._-]{3,80}$/;
const APP_SCOPE_RE = /^app-[a-z0-9._-]{1,40}$/;
const SHORT_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// ══════════════════════════════════════════════════════════════════════════
// 小工具
// ══════════════════════════════════════════════════════════════════════════

/** 记忆根目录（§3.1）。home = DSH_HOME（复用 index.js 的 resolveConfig）。 */
export function memoryRoot(home) {
  if (typeof home !== "string" || home.trim() === "") {
    throw new Error("createMemoryStore: 需要 home(<DSH_HOME>)");
  }
  return path.join(home, "storages", "cu-n1", "memory");
}

/** 库里只认这一种写法（全小写）。外部传进来的先过 normalizeScope() 再判。 */
export function isScope(scope) {
  return typeof scope === "string" && (FIXED_SCOPES.includes(scope) || APP_SCOPE_RE.test(scope));
}

/**
 * 把外部写的 scope 归一到库里的规范形态（2026-12-01 · D3）。
 *
 * 为什么要有它：Windows 的进程名本来就是 `Doubao.exe`，模型照着写 `app-Doubao.exe`
 * 完全合理；旧正则只允许小写，于是 31 次 cu_remember 里 11 次因为这个被拒，
 * 而拒绝又不置 isError —— 模型以为写成功了。
 *
 * 规则（只归一 app- 这一种，别的一概原样交回校验）：
 *   · `app-` 前缀大小写不敏感，进程名一律小写，去掉结尾的 `.exe`（只去一层）；
 *   · 固定 scope（global / desktop / taskbar）保持原样 —— 它们本来就是三个写死的词，
 *     不在这条改动的范围里（`Desktop` 仍然算非法，老行为不破）。
 * 归一后仍不合法就原样返回，交给 isScope() 去拒 —— 错误信息里要能看见**原值**。
 */
export function normalizeScope(scope) {
  if (typeof scope !== "string") return "";
  const s = scope.trim();
  const lower = s.toLowerCase();
  if (!lower.startsWith("app-")) return s;
  const name = lower
    .slice(4)
    .trim()
    .replace(/\.exe$/, "")
    .replace(/[.\s]+$/, "");
  return `app-${name}`;
}

/** 字符数（不是 UTF-16 长度）：中文一个字算一个。 */
export function charLen(s) {
  return typeof s === "string" ? Array.from(s).length : 0;
}

function hash8(s) {
  return createHash("sha1").update(String(s), "utf8").digest("hex").slice(0, 8);
}

/**
 * 把任意文本压成 id 可用的 ascii slug；中文只能靠 hash，绝不拼中文进 id。
 * ★ 含非 ascii 字符时必须挂 hash —— 否则 "notfound:微信" 和 "notfound:钉钉"
 *   都会退化成 "notfound"，两条完全不同的记忆抢同一个 id（实测踩过）。
 */
export function slugify(text, { max = 32 } = {}) {
  const raw = String(text ?? "");
  const ascii = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (ascii.length >= 2 && !/[^\x00-\x7f]/.test(raw)) {
    return ascii.slice(0, max).replace(/-+$/g, "");
  }
  const base = ascii.length >= 2 ? `${ascii.slice(0, Math.max(2, max - 9))}-` : "h";
  return `${base}${hash8(raw)}`;
}

/** 由 (scope, kind, cue) 派生稳定 id —— 同一条观察重复写入必然命中同一 id（幂等）。 */
export function makeId(scope, kind, cue) {
  return `${scope}.${kind}.${slugify(cue)}`;
}

/**
 * 把一句查询切成"片段"（改动一的核心）。
 *
 * 为什么不能整句匹配：模型爱问"豆包 网页 输入"，而库里写的是"往网页输入框打…"——
 * 整句原样连续出现才有分，多词查询几乎全灭（实测 39 次召回只中 1 次）。
 *
 * 规则：
 *   1. 按空白与标点切段（`豆包 网页 输入` → 豆包 / 网页 / 输入）；
 *   2. 每段里的连续中文再补双字片段（`网页输入` → 网页 / 页输 / 输入），
 *      中文没有空格，模型写"网页输入"时库里可能是"网页输入框"，双字是唯一稳的桥；
 *   3. 丢掉 1 个字的片段 ——"的"、"入"这种会把整库拉进来，是噪声不是召回。
 *
 * 纯函数：不碰 IO，好单测。
 */
export function queryTerms(query) {
  const raw = String(query ?? "").toLowerCase().trim();
  if (raw === "") return [];
  const seen = new Set();
  const push = (t) => {
    if (charLen(t) >= RECALL_TERM_MIN_CHARS) seen.add(t);
  };
  // 段：字母/数字/中日韩字母，其余（空格、标点、/ 、= ）一律当分隔符
  for (const seg of raw.split(/[^\p{L}\p{N}]+/u)) {
    if (seg === "") continue;
    push(seg);
    // 中文段补双字片段；英文段不需要（英文单词本身就是词边界）
    const cjkRuns = seg.match(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g) ?? [];
    for (const run of cjkRuns) {
      for (let i = 0; i + 2 <= run.length; i++) push(run.slice(i, i + 2));
    }
  }
  // 片段上限：查询太长时只取前 32 个，避免一条召回算成几千次 includes
  return [...seen].slice(0, 32);
}

/**
 * 把排好序的条目流切成"页"（改动三）。
 *
 * 输入是按分数排好的 `[{ e, score, isCand }]`，输出是**稳定的**页数组：
 *   · 每页最多 pageSize 条；
 *   · 其中候选最多 candSeats 条 —— 这一页装不下的候选**顺延到下一页**（不丢，也不挤掉正式条目）。
 *
 * ★ 2026-12-01 改动四起，调用方传的是 `candSeats = Infinity`（取消"每页 2 席"），
 *   于是这段顺延逻辑**不会触发**，页就是老实按 pageSize 切。
 *   留着它是因为它仍是"要压席位时才成立"的正确实现（candidateLimit 传了 N 就用到它）。
 *
 * 为什么不在每次调用里临时截一段：临时截会让第 2 页与第 1 页重复或漏条
 * （候选席位是页级的，同一段 10 条在不同起点上席位算法不一样），翻页也就不成立。
 * 纯函数，不碰 IO，好单测。
 */
export function planRecallPages(ordered, pageSize, candSeats) {
  const pages = [];
  let cur = [];
  let cands = 0;
  const deferred = [];
  let i = 0;
  while (i < ordered.length || deferred.length > 0) {
    let progressed = false;
    // 顺延的候选先补回页首（它们原本的分数更高，只是被上一页的席位挤下来了）
    while (deferred.length > 0 && cands < candSeats && cur.length < pageSize) {
      cur.push(deferred.shift());
      cands++;
      progressed = true;
    }
    while (i < ordered.length && cur.length < pageSize) {
      const it = ordered[i++];
      if (it.isCand && cands >= candSeats) {
        deferred.push(it);
        progressed = true;
        continue;
      }
      cur.push(it);
      if (it.isCand) cands++;
      progressed = true;
    }
    if (cur.length > 0) {
      pages.push(cur);
      cur = [];
      cands = 0;
    }
    if (!progressed) break;
  }
  return pages;
}

/**
 * 名字归一化（T1.4）：治「EasyConnect vs Easy Connect 让模型反复截图」。
 * 小写 + 去掉空白/连字符/下划线/各种点/全角空格 + 去掉括号。
 */
export function normName(s) {
  return String(s ?? "")
    .toLowerCase()
    .replace(/[\s\-_\u00b7\u2022.\u3000]/g, "")
    .replace(/[（）()\[\]【】]/g, "");
}

/**
 * 粗糙的 token 估算：CJK 一字≈1 token，其余≈4 字符 1 token。
 * 只要量级对得上就够用（核心卡预算是 500 token，不是精确计价）。
 */
export function estimateTokens(s) {
  const text = String(s ?? "");
  let cjk = 0;
  for (const ch of text) if (/[\u3400-\u9fff\uf900-\ufaff\u3000-\u303f\uff00-\uffef]/.test(ch)) cjk++;
  const rest = Array.from(text).length - cjk;
  return cjk + Math.ceil(rest / 4);
}

function pad4(n) {
  return String(n).padStart(4, "0");
}

function shortDate(ms) {
  if (!Number.isFinite(ms)) return "--";
  const d = new Date(ms);
  const p = (x) => String(x).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** `MM-DD HH:MM` —— 只报事实的地方要精确到分钟（"最近一次 11-22 16:45"）。 */
function stamp(ms) {
  if (!Number.isFinite(ms)) return "--";
  const d = new Date(ms);
  const p = (x) => String(x).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** `YYYY-MM-DD HH:MM` —— 候选条目"写下的时间"用完整日期，翻旧账时不至于认错年。 */
function fullStamp(ms) {
  if (!Number.isFinite(ms)) return "--";
  const d = new Date(ms);
  const p = (x) => String(x).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function dayKey(ms) {
  const d = new Date(ms);
  const p = (x) => String(x).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function safeName(s) {
  return String(s ?? "unknown").replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80) || "unknown";
}

/** 一行一条的记忆文本：去换行 + 截断（索引硬要求「每条必须一行」）。 */
function oneLine(s, max = 60) {
  const t = String(s ?? "").replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
  const chars = Array.from(t);
  return chars.length <= max ? t : chars.slice(0, max - 1).join("") + "…";
}

// ══════════════════════════════════════════════════════════════════════════
// 失败信号提取器（T1.1）
//   纯函数，不碰 IO —— 这样能直接对历史 audit.jsonl 回放，也能单测。
// ══════════════════════════════════════════════════════════════════════════

const SPIN_WINDOW_MS = 60_000;
const SPIN_THRESHOLD = 3;

/**
 * 守卫拦截的归因（T1.1 的「按拦截原因聚合」）。
 * ★ 归因键必须用**守卫自己的规则分类**，不能只抓进程名：
 *   实测 20 条拦截里只有 15 条带进程名，剩下的 `[hotkey]` 黑名单组合键、
 *   `取不到目标窗口` 的 fail-closed 分支根本没有进程 —— 全塞进 app-unknown
 *   会产出一条"往 unknown 的窗口输入"这种模型看了毫无用处的记忆。
 */
function guardCategory(detail) {
  const s = String(detail ?? "");
  const m = /不许往\s*([A-Za-z0-9_.\-]+)\s*的窗口/.exec(s);
  if (m) {
    const exe = m[1].toLowerCase();
    return {
      scope: `app-${exe.replace(/\.exe$/, "")}`,
      key: `guard:${exe}`,
      cue: `要往 ${exe} 的窗口输入时`,
      lesson: `往 ${exe} 的窗口输入会被 cu-guard 拦下（地址栏/运行框能直接执行命令）。`
        + "这是系统层拒绝，换个写法重试也一样。换入口：点窗口里的按钮、或先用 cu_probe 查状态。",
    };
  }
  if (/已提权进程/.test(s)) {
    return {
      scope: "global",
      key: "guard:elevated",
      cue: "目标窗口是提权窗口时",
      lesson: "目标窗口属于提权进程，按策略一律不许操作。让用户自己点这一下，或改用 cu_close_app。",
    };
  }
  if (/\[hotkey\]|黑名单/.test(s)) {
    return {
      scope: "global",
      key: "guard:hotkey",
      cue: "用 Win+R / Win+L 这类组合键时",
      lesson: "Win+R / Win+L / Win+X / Ctrl+Shift+Esc 这类组合键在系统层被拦（全局热键不看焦点窗口）。"
        + "别换组合写法，换做法：cu_close_app 关程序、cu_probe 只读查状态。",
    };
  }
  if (/取不到目标窗口/.test(s)) {
    return {
      scope: "global",
      key: "guard:unknown-window",
      cue: "守卫取不到目标窗口时",
      lesson: "守卫取不到目标窗口时按 fail-closed 拒绝。先把鼠标移到目标窗口上再发按键，"
        + "或改用 click（有明确坐标，守卫能定位窗口）。",
    };
  }
  return { scope: "global", key: "guard:other", cue: "被守卫拒绝时", lesson: "被守卫拒绝，按返回里的原因换做法。" };
}

/** 把一条动作记录压成一句人话目标，给「原地打转」的 cue 用。 */
function targetLabel(rec) {
  if (rec.findText !== undefined) return `"${rec.findText}"`;
  if (rec.x !== undefined && rec.y !== undefined) return `(${rec.x},${rec.y})`;
  if (rec.key !== undefined) return String(rec.key);
  if (rec.text !== undefined) return `"${String(rec.text).slice(0, 8)}"`;
  return "";
}

/** 一条审计记录里能看出的「动作指纹」，用于原地打转判定。
 *  ★ 必须把 text/key 也拼进去：否则 `type` 没有坐标、签名恒为 "type|"，
 *    连打三段正常文字就会被误判成"原地打转"（实测回放会虚高 20+ 次）。 */
export function actionSignature(rec) {
  const target = rec.findText !== undefined
    ? `find:${rec.findText}`
    : (rec.x !== undefined && rec.y !== undefined ? `xy:${rec.x},${rec.y}` : "");
  const extra = rec.key !== undefined ? `key:${rec.key}` : (rec.text !== undefined ? `text:${String(rec.text).slice(0, 24)}` : "");
  return `${rec.action ?? "?"}|${target}|${extra}`;
}

/**
 * 从一条 audit 记录抽取失败信号。
 *
 * @param {object} rec   audit 记录（含 ts / tool / session / ok / detail / ...）
 * @param {object} opts  { recent: [{ts, sig}]，用于打转判定（会被就地修改） }
 * @returns {Array<{kind,rule,scope,key,cue,lesson,occurrence}>}
 *
 * ★ 必须排除「连带失败」：批量里前一条失败后，后面的记录带 stoppedWhy，
 *   实测 40 条失败里 7 条是连带，不排除会把 trap 数虚高约 20%。
 */
export function extractSignals(rec, opts = {}) {
  const out = [];
  if (!rec || typeof rec !== "object") return out;
  const ts = Number(rec.ts) || Date.now();

  // ① 指纹变化（P1 的表格里有这一行；它只改状态，不产条目）
  //    真正处理放在 store.observeFingerprint，这里不重复。

  if (rec.tool === "cu_act") {
    const detail = String(rec.detail ?? rec.error ?? "");

    // ② 守卫拦截：按拦截原因里的进程名/规则名聚合（trap）
    if (/CU-GUARD\s*拦截/.test(detail)) {
      const cat = guardCategory(detail);
      out.push({
        kind: "trap",
        rule: "guard",
        scope: cat.scope,
        key: cat.key,
        cue: cat.cue,
        lesson: cat.lesson,
        occurrence: ts,
      });
      return out;
    }

    // ③ 未找到（trap）—— 只对「完整查完、确实 0 匹配」成立（2026-11-27 · 08b M9a/M9b）
    //
    // ★ 以前这里只看 `rec.notFound === true`，于是三种「没查完 / 没查」也被写成「没找到」：
    //     · findResult:"incomplete" —— 超时、预算不足、桌面熔断等中途放弃；
    //     · windowTitleGuard      —— 又长又像窗口标题，**压根没启动枚举**；
    //     · desktopBreaker / desktopTimeout —— 旧版审计的「没查 / 熔断」标记（防御用）。
    //   假 trap 会污染归因键（和真 not-exist 共用 `notfound:<scope>:<text>` 计数池），
    //   撞第 2 次就上核心卡；counterexampleFor 还会拿它给正常条目错扣票（实测 2 票→1 票）。
    //   三态是「查完的结论」，所以只有 not-exist / no-match 产信号；
    //   incomplete / window-title / 其它值都**不产**。
    //
    // ★ 兼容旧审计（2026-10-22 及更早）：那时的 notFound 只在「枚举成功且 elements 为空」
    //   时写，还没有三态 / incomplete 概念，所以 `findResult` 缺省可视为「完整 0 匹配」，
    //   **仍然产**（现有断言就是这么锁的）。依据：旧版
    //   `~\.dsh\plugins\dsh-cu-n1\lib\index.js:1107-1117`（只读参考，仓库外）。
    //
    // ★ 不论产不产都必须 return：notFound 记录同时是 ok:false，掉到下面 ⑤ 会被
    //   执行失败分支再记一条 exec_fail —— 同一个事实记成两种坑。
    if (rec.notFound === true) {
      // 「没查」不是「没找到」：长标题闸（压根没枚举）与旧版桌面熔断/超时一律不产。
      if (rec.windowTitleGuard === true) return out;
      if (rec.desktopBreaker === true || rec.desktopTimeout === true) return out;
      // 有 findResult 时按三态判：只有「完整查完且确实 0 匹配」的两种产信号。
      const findResult = rec.findResult;
      if (findResult !== undefined && findResult !== "not-exist" && findResult !== "no-match") return out;
      const text = String(rec.findText ?? rec.text ?? "").trim();
      if (text) {
        // Gap③ 的收益：日志现在记了 findScope，于是这条能从"没找到"升级成
        // "**在哪个范围**没找到" —— 后者才告诉模型下一步该换什么。
        const scope = String(rec.findScope ?? "").trim();
        const scopeHint = scope && scope !== "foreground"
          ? `在 ${scope} 范围里`
          : "在默认的 foreground（前台窗口）范围里";
        out.push({
          kind: "trap",
          rule: "not_found",
          scope: "global",
          key: `notfound:${scope || "default"}:${text}`,
          cue: `用 find_text("${text}") 找东西时`,
          lesson: `${scopeHint}没匹配到这个名字。先换关键词或换 find_scope`
            + "（foreground→taskbar→desktop），别据此断定东西不存在。",
          occurrence: ts,
        });
      }
      return out;
    }

    // ④ 原地打转：同一动作指纹 60 秒内第 3 次，且**三次都真执行过、都没看到窗口级变化**（trap）
    //    ★ 只对「有明确目标的动作」生效 —— 方案的判据写的是 (action, x/y 或 findText)，
    //      不含 key/type。实测按 key 判会产出 "key enter 连做三次" 这种假阳性：
    //      连按三次回车是正常操作，不是打转。
    //    ★ 2026-11-27（08b M11a）：以前只看指纹 + 次数，完全不读界面变化证据，
    //      真实日志 session-e3a56402 三次 click(1636,1752) 的 obsChanged 全 true
    //      仍产出了假 spin。现在的证据门槛（缺一不产）：
    //        1) 本条必须**真执行成功**：ok===true && notFound!==true；
    //        2) 本条必须**有窗口级证据** obsChanged===false（缺证据 ≠ 没变化）；
    //        3) 60 秒内同指纹的历史项里，只有 changed===false 的才计数（undefined 不算）。
    //      「第 3 次才产」不变（hits.length + 1 === SPIN_THRESHOLD）。
    const hasTarget = rec.x !== undefined || rec.findText !== undefined;
    if (Array.isArray(opts.recent) && rec.action !== undefined && rec.batch === undefined && hasTarget
      && rec.ok === true && rec.notFound !== true && rec.obsChanged === false) {
      const sig = actionSignature(rec);
      const cutoff = ts - SPIN_WINDOW_MS;
      const hits = opts.recent.filter((r) => r.sig === sig && r.ts >= cutoff && r.changed === false);
      if (hits.length + 1 === SPIN_THRESHOLD) {
        const label = targetLabel(rec);
        out.push({
          kind: "trap",
          rule: "spin",
          scope: "global",
          key: `spin:${sig}`,
          cue: `${rec.action ?? "动作"} ${label} 连做三次、都没观察到窗口变化时`.trim(),
          lesson: `「${sig}」在 60 秒内被重复了 ${SPIN_THRESHOLD} 次，都没观察到前台窗口/窗口集合发生变化。`
            + "这可能是原地打转（也可能是页面内容变了、只是窗口没变）：先 cu_probe 核对前台窗口/焦点，"
            + "再换做法，别第三次硬试。",
          occurrence: ts,
        });
      }
    }

    // ⑤ 执行失败（trap）—— **必须排除连带失败**
    if (rec.ok === false) {
      const carry = rec.stoppedWhy !== undefined && rec.stoppedWhy !== null && rec.stoppedWhy !== "";
      const at = rec.stoppedAt !== undefined || rec.notFoundAt !== undefined;
      if (carry || at) return out; // 连带 / 批内定位信息：不当独立失败统计
      if (rec.batch !== undefined) {
        // ★ 批量记录的审计**只记 batch/executed/ok**，不记是哪一条失败，
        //   所以只能聚成一条"批量里出过错"，硬拆成 action 级的 trap 全靠猜。
        out.push({
          kind: "trap",
          rule: "exec_fail",
          scope: "global",
          key: "fail:batch",
          cue: "批量动作里有失败时",
          lesson: "批量里至少一条失败，但审计日志只记 executed/ok、不记是哪条 ——"
            + "看那一次返回里的 steps 定位，别整批重跑。",
          occurrence: ts,
        });
        return out;
      }
      const cls = (/^([A-Za-z]+Error)/.exec(detail)?.[1]) ?? "fail";
      out.push({
        kind: "trap",
        rule: "exec_fail",
        scope: "global",
        key: `fail:${rec.action ?? "?"}:${cls}`,
        cue: `${rec.action || "动作"} 报 ${cls} 时`,
        lesson: `最近一次失败：${oneLine(detail, 90)}`,
        occurrence: ts,
      });
    }
    return out;
  }

  if (rec.tool === "cu_wait" && rec.ok === false) {
    // ⑥ 等待超时（timing）
    //    ★ 以前只能按 condition 聚合，产出的是"用 pixel 等界面时"这种**没有对象、
    //      也没有时长**的废话 —— 而 timing 这一层的全部价值恰恰在于
    //      "等的是哪个界面、等了多久"。审计日志补上 titleContains / waitPath / x,y
    //      之后，这条才能说出人话。
    const cond = String(rec.condition ?? "?");
    const target = rec.titleContains !== undefined
      ? `标题含「${rec.titleContains}」的窗口`
      : rec.waitPath !== undefined
        ? `文件 ${rec.waitPath}`
        : (rec.x !== undefined && rec.y !== undefined ? `像素 (${rec.x},${rec.y})` : "");
    const keyTail = rec.titleContains ?? rec.waitPath ?? (rec.x !== undefined ? `${rec.x},${rec.y}` : "any");
    const ms = Number(rec.timeoutMs);
    out.push({
      kind: "timing",
      rule: "wait_timeout",
      scope: "global",
      key: `wait:${cond}:${keyTail}`,
      cue: target ? `等${target}时` : `用 cu_wait(${cond}) 等界面时`,
      lesson: `等了 ${Number.isFinite(ms) ? ms : "?"}ms 没等到（条件 ${cond}）。`
        + "要么把 timeout_ms 放大一档，要么改用能直接查的判据（window/file 比 pixel 稳）。",
      occurrence: ts,
    });
  }
  return out;
}

// ══════════════════════════════════════════════════════════════════════════
// Store
// ══════════════════════════════════════════════════════════════════════════
export function createMemoryStore({ home, root: rootOverride, auditPath, logger, now = () => Date.now() } = {}) {
  const root = typeof rootOverride === "string" && rootOverride.trim() !== "" ? path.resolve(rootOverride) : memoryRoot(home);
  const dirs = {
    root,
    entries: path.join(root, "entries"),
    index: path.join(root, "index"),
    episodes: path.join(root, "episodes"),
    working: path.join(root, "working"),
    history: path.join(root, "history"),
    daily: path.join(root, "history", "daily"),
  };
  const files = {
    manifest: path.join(root, "MANIFEST.json"),
    review: path.join(root, "REVIEW.md"),
    votes: path.join(root, "VOTES.log"),
    expires: path.join(root, "EXPIRES.log"),
    fingerprint: path.join(root, "fingerprint.json"),
  };

  const warn = (msg) => { try { logger?.(`cu-memory: ${msg}`); } catch { /* ignore */ } };

  // ── 底层 IO ─────────────────────────────────────────────────────────────
  // ── 条目列表缓存（2026-12-02 · perf-1）──────────────────────────────────
  // 为什么加：装机后 9 个会话 478 次调用里，`cu_recall` 热路径中位 117ms，但**每个会话
  //   第一次带 query 的召回**中位 6.72s（9 次占召回总耗时 95%）。根因是每次召回都把
  //   `entries/` 下 113 个条目文件全读一遍（实测读一遍 80ms），且没有任何缓存。
  // 失效判据（必须是**每个文件**的 mtime+size，不能只看目录）：
  //   ① 目录 mtime 只在**增/删/改名**时变；`writeFileSync` 原地改写一个已存在的条目
  //      文件时目录 mtime 一个字都不动（memory 套件里"用户手改 entries/*.json"就是这种），
  //      只盯目录会读到旧内容 —— 实测这条用例当场变红。
  //   ② 所以指纹 = 文件名清单 + 每个文件的 mtimeMs/size。113 个文件并行 stat 实测 1.3ms
  //      （并行；串行 await 是 6.8ms）—— 仍然比读 113 个文件的 80ms 便宜两个量级。
  //   ③ 进程内写序号 `entriesWriteSeq`（atomicWrite 写 entries/ 时自增）是第三道：
  //      本进程刚写完就一定不再用旧行，不依赖文件系统时间精度。
  // ★ 解析结果按文件名再缓存一层（mtime/size 没变就不重新 JSON.parse）：
  //   一次 miss 只读"变过的那几个文件"，不是整库重读。
  // ★ recall 自己每页都会写 hits/last_hit，写完调 `rebaseEntriesCache()` 把基线抬到当前
  //   —— 否则一次召回就把自己的缓存打掉，等于没缓存。
  // ⚠ 缓存里存的是**条目对象本身**（不是副本）：所有写入都是 getEntry → 改 → atomicWrite
  //   （读-改-写，不共享引用），调用方对 listEntries 的返回值一律只读，所以共享是安全的。
  let entriesCache = null;       // { key: string, rows: object[] }
  let entriesFileCache = new Map(); // name -> { mt, size, e }
  let entriesWriteSeq = 0;       // 本进程写 entries/ 的次数
  const entriesCacheHits = { n: 0 };
  const entriesCacheMisses = { n: 0 };

  // 目录只建一次：recall 每页要重写 10 个条目文件，每次 mkdir(recursive) 实测 0.3ms
  //（并行 10 个 3ms），占掉"第二次召回 <20ms"预算的一大截。目录被外力删掉时下面
  // 会 catch 到 ENOENT 再补建一次，行为与原来一致。
  const madeDirs = new Set();
  const atomicWrite = async (file, text) => {
    const dir = path.dirname(file);
    const writeOnce = async () => {
      const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
      await writeFile(tmp, text, "utf8");
      await rename(tmp, file);
    };
    if (!madeDirs.has(dir)) {
      await mkdir(dir, { recursive: true });
      madeDirs.add(dir);
    }
    try {
      await writeOnce();
    } catch (e) {
      if (e?.code !== "ENOENT") throw e;
      await mkdir(dir, { recursive: true });
      madeDirs.add(dir);
      await writeOnce();
    }
    // 写的是条目 → 进程内缓存立刻作废（写操作后必须能马上查到）
    if (file.startsWith(dirs.entries + path.sep)) entriesWriteSeq += 1;
  };

  const readJson = async (file) => {
    const raw = await readFile(file, "utf8");
    return JSON.parse(raw);
  };

  const tryReadJson = async (file) => {
    try { return await readJson(file); } catch { return null; }
  };

  const appendLog = async (file, line) => {
    try {
      await mkdir(path.dirname(file), { recursive: true });
      await appendFile(file, line.endsWith("\n") ? line : line + "\n", "utf8");
    } catch (e) { warn(`写日志失败 ${path.basename(file)}: ${e?.message ?? e}`); }
  };

  // ── T0.1 目录与 MANIFEST ────────────────────────────────────────────────
  const defaultManifest = () => ({
    schemaVersion: SCHEMA_VERSION,
    commitSeq: 0,
    entries: 0,
    lastCommit: null,
    lastDaily: null,
  });

  const loadManifest = async () => {
    const m = await tryReadJson(files.manifest);
    if (!m || typeof m !== "object") return defaultManifest();
    return { ...defaultManifest(), ...m };
  };

  const saveManifest = async (manifest) => {
    try { await atomicWrite(files.manifest, JSON.stringify(manifest, null, 2) + "\n"); }
    catch (e) { warn(`写 MANIFEST 失败: ${e?.message ?? e}`); }
  };

  const ensureDirs = async () => {
    try {
      for (const d of [dirs.entries, dirs.index, dirs.episodes, dirs.working, dirs.history, dirs.daily]) {
        await mkdir(d, { recursive: true });
      }
      if (!existsSync(files.manifest)) await saveManifest(defaultManifest());
      // REVIEW.md 是给人看的复核队列：先落一个带表头的空文件
      if (!existsSync(files.review)) {
        await atomicWrite(files.review,
          "# 人工复核队列\n\n<!-- 自动生成，勿手改；清空本文件等于确认已复核完毕。 -->\n\n");
      }
      return true;
    } catch (e) {
      warn(`建目录失败(不影响工具调用): ${e?.message ?? e}`);
      return false;
    }
  };

  // ── 条目读写（T0.2）────────────────────────────────────────────────────
  const entryPath = (id) => path.join(dirs.entries, `${id}.json`);

  const getEntry = async (id) => {
    if (typeof id !== "string" || !ID_RE.test(id)) return null;
    return tryReadJson(entryPath(id));
  };

  /** 扫一遍 entries/：文件名清单 + 每个文件的 mtime/size，拼成一个指纹。
   *  读 113 个文件 ≈ 80ms；这一步只是 readdir + 并行 stat ≈ 1.5ms。 */
  const scanEntriesDir = async () => {
    let names;
    try { names = (await readdir(dirs.entries)).filter((n) => n.endsWith(".json")).sort(); }
    catch { return { names: [], stats: [], key: null }; }
    const stats = await Promise.all(names.map((n) => stat(path.join(dirs.entries, n)).catch(() => null)));
    const parts = [`w${entriesWriteSeq}`];
    for (let i = 0; i < names.length; i++) {
      const s = stats[i];
      parts.push(`${names[i]}:${s ? `${s.mtimeMs}/${s.size}` : "-"}`);
    }
    return { names, stats, key: parts.join("|") };
  };

  /** 缓存自检用（测试/报告拿它证明"这次确实没读盘"）。 */
  const cacheStats = () => ({
    hits: entriesCacheHits.n, misses: entriesCacheMisses.n, writeSeq: entriesWriteSeq,
    cached: entriesCache === null ? 0 : entriesCache.rows.length,
    files: entriesFileCache.size,
  });

  /** recall 自己写完 hits 后调：rows 不动（写的还是同一批对象），只把指纹抬到当前。 */
  const rebaseEntriesCache = async () => {
    if (entriesCache === null) return;
    const { key } = await scanEntriesDir();
    if (key !== null) entriesCache.key = key;
  };

  const loadEntries = async () => {
    const { names, stats, key } = await scanEntriesDir();
    if (key === null) return [];
    if (entriesCache !== null && entriesCache.key === key) {
      entriesCacheHits.n += 1;
      return entriesCache.rows;
    }
    entriesCacheMisses.n += 1;
    const rows = [];
    const fileCache = new Map();
    for (let i = 0; i < names.length; i++) {
      const n = names[i];
      const s = stats[i];
      if (!s) continue;
      const prev = entriesFileCache.get(n);
      const e = (prev && prev.mt === s.mtimeMs && prev.size === s.size)
        ? prev.e
        : await tryReadJson(path.join(dirs.entries, n));
      if (!e || typeof e !== "object") continue;
      fileCache.set(n, { mt: s.mtimeMs, size: s.size, e });
      rows.push(e);
    }
    entriesFileCache = fileCache;
    entriesCache = { key, rows };
    return rows;
  };

  const listEntries = async (filter = {}) => {
    const all = await loadEntries();
    const keys = ["scope", "kind", "state", "tier"].filter((k) => filter[k] !== undefined);
    if (keys.length === 0) return all;
    return all.filter((e) => keys.every((k) => e[k] === filter[k]));
  };

  /**
   * 写一条条目（新增或更新）。
   *
   * @param {object} input
   * @param {object} opts
   *   source: "model" | "system" | "user"
   *   ★ 模型来源的硬约束（§3.2）：
   *     - 不允许传 votes / hits / success / state / tier —— **拒绝并说明**；
   *     - tier 一律 candidate；
   *     - evidence 原样存，但**不写 verified** —— 模型自己捏一个 audit ref
   *       也不会让这条变成"已验证"，因为这一版根本不记验证状态（见下）。
   *   ★ 2026-11-24（原则一「程序不做判断，只记录事实」）：
   *     新建的条目**不写** `evidence.verified`、**不写** `unverified`、**不写** `last_verified`。
   *     一条记忆"算什么"由使用它的那一方看客观事实（撞见几次、什么时候、来源）决定，
   *     程序不替它下判断。旧数据里的这两个字段读取侧一律忽略，不做批量迁移。
   * @returns {{ok:true,id:string,created:boolean,entry:object}|{ok:false,code:string,reason:string}}
   */
  const putEntry = async (input, opts = {}) => {
    const source = opts.source ?? "system";
    const e = { ...(input ?? {}) };
    const reject = (code, reason) => ({ ok: false, code, reason });

    if (source === "model") {
      for (const f of ["votes", "hits", "success", "state", "tier"]) {
        if (e[f] !== undefined) {
          return reject("forbidden_field",
            `字段 ${f} 只能由系统写，模型传了会被拒绝。记忆的票数/状态由系统按证据给，不由模型自称。`);
        }
      }
    }

    // id：没给就按 (scope, kind, cue) 派生 —— 同一条观察必然命中同一 id
    // ★ 2026-12-01 · D3：scope 先归一（大小写不敏感 + 去 .exe），app-Doubao.exe / app-Doubao
    //   与 app-doubao 是同一个 scope、同一条 id；旧数据本来就是小写，读取侧一个字都不用改。
    const rawScope = e.scope;
    const scope = normalizeScope(e.scope);
    const kind = String(e.kind ?? "");
    if (!isScope(scope)) {
      const normalized = scope !== "" && scope !== String(rawScope ?? "") ? `（归一后为 ${JSON.stringify(scope)}，仍不合法）` : "";
      return reject("bad_scope",
        `scope 必须是 ${FIXED_SCOPES.join(" / ")} 或 app-<进程名>：小写字母/数字/. _ -，最长 40 字符；`
        + `.exe 可以带、会自动去掉（app-Doubao.exe 等价于 app-doubao）。收到 ${JSON.stringify(rawScope)}${normalized}`);
    }
    if (!KINDS.includes(kind)) {
      return reject("bad_kind", `kind 必填，只能是 ${KINDS.join(" / ")}，收到 ${JSON.stringify(e.kind)}`);
    }
    const cue = typeof e.cue === "string" ? e.cue.trim() : "";
    if (cue === "") {
      return reject("bad_cue", `cue 不能为空：一句话说清**什么情况下**用得上（最多 ${CUE_MAX_CHARS} 字）`);
    }
    if (charLen(cue) > CUE_MAX_CHARS) {
      const over = charLen(cue) - CUE_MAX_CHARS;
      return reject("bad_cue",
        `cue 最多 ${CUE_MAX_CHARS} 字（当前 ${charLen(cue)} 字，超了 ${over} 字）：压成一句「什么情况下用得上」，`
        + `例「在豆包网页输入框打字前先点一下」。`);
    }
    const lesson = typeof e.lesson === "string" ? e.lesson.trim() : "";
    if (lesson === "") return reject("bad_lesson", "lesson 不能为空");
    if (charLen(lesson) > LESSON_MAX_CHARS) {
      return reject("bad_lesson", `lesson 超过 ${LESSON_MAX_CHARS} 字（收到 ${charLen(lesson)} 字）`);
    }
    const id = e.id === undefined ? makeId(scope, kind, cue) : String(e.id);
    if (!ID_RE.test(id)) {
      return reject("bad_id",
        `id 必须匹配 ${ID_RE}（小写字母/数字/. _ -，3~80 字符），收到 ${JSON.stringify(id)}`);
    }

    const t = now();
    const existing = await getEntry(id);
    const evidence = (e.evidence && typeof e.evidence === "object" && !Array.isArray(e.evidence))
      ? { ...e.evidence } : {};
    // ★ 2026-11-24（原则一）：程序不做判断，只记录事实。
    //   新建时**不再写** evidence.verified，也**不再写** unverified。
    //   旧条目里已经有的两个字段：读取侧一律忽略，也不批量改历史数据 ——
    //   这里把传进来的 verified 丢掉，是为了让"被重写过的那一条"自然干净下来。
    delete evidence.verified;

    const tier = source === "model"
      // ★ 任务单 07 · M4：模型写入**不许让已有条目的可信度下降**。
      //   以前模型来源**无条件**落 candidate —— 只要 (scope, kind, cue) 撞上库里的
      //   main / user 条目（id 派生规则相同），那条高可信度条目就被降级成 candidate、
      //   从核心卡上消失，而且一声不响。现在：
      //     · 已有条目是 user / main → 保持原 tier；
      //     · 已有条目是 candidate → 保持 candidate（这条本来是对的，别改坏）；
      //     · 新建条目 → 仍然落 candidate（模型写的东西还是不进可召回区）。
      ? (existing !== null && (existing.tier === "user" || existing.tier === "main")
        ? existing.tier
        : "candidate")
      // ★ 关键：已存在的 candidate **不会**因为规则提取器又写了一遍就自动升成 main。
      //   否则模型先 cu_remember 一条、规则提取器撞上同一个 (scope,kind,cue)，
      //   那条"没经过任何确认"的记忆就静默进了可召回区 —— 候选区形同虚设。
      : (source === "user"
        ? (e.tier === "candidate" ? "main" : (e.tier ?? "user"))
        : (existing?.tier === "user" ? "user"
          : (existing?.tier === "candidate" ? "candidate" : (e.tier ?? "main"))));

    const entry = {
      id, scope, kind, tier, cue, lesson,
      // 写下它的会话：跨会话可见之后，它只用于在结果里如实报"谁写的"（改动二）
      ...(existing?.originSession ?? e.originSession ? { originSession: existing?.originSession ?? e.originSession } : {}),
      evidence,
      votes: existing?.votes ?? INITIAL_VOTES,
      hits: existing?.hits ?? 0,
      success: existing?.success ?? 0,
      occurrences: existing?.occurrences ?? (Number.isFinite(e.occurrences) ? e.occurrences : 0),
      state: existing?.state === "retired" ? "retired" : (e.state ?? existing?.state ?? "active"),
      fingerprint: existing?.fingerprint ?? (e.fingerprint ?? currentFingerprint()),
      valid_from: existing?.valid_from ?? (e.valid_from ?? t),
      valid_to: existing?.valid_to ?? (e.valid_to ?? null),
      created_at: existing?.created_at ?? t,
      updated_at: t,
      expired_at: existing?.expired_at ?? null,
      last_hit: existing?.last_hit ?? null,
      last_occurrence: existing?.last_occurrence ?? null,
      // 「用户手动 promote 过」—— 核心卡的第二个上卡资格（改动三）。
      // ★ 模型来源**不能**自己置这个位：它是权限，不是观察。
      //   已存在的 true 必须原样传下去，否则系统再写一次就把它挤出核心卡。
      ...((existing?.promoted === true || (source !== "model" && e.promoted === true))
        ? { promoted: true, ...(existing?.promotedAt ? { promotedAt: existing.promotedAt } : {}) }
        : {}),
    };

    try { await atomicWrite(entryPath(id), JSON.stringify(entry, null, 2) + "\n"); }
    catch (err) {
      warn(`写条目 ${id} 失败: ${err?.message ?? err}`);
      return reject("io", `写盘失败：${err?.message ?? err}`);
    }
    return { ok: true, id, created: existing === null, entry };
  };

  /** 软删（§2.5）：只把 state 置 retired + 填 expired_at，文件永久保留。 */
  const deleteEntry = async (id, reason = "") => {
    const e = await getEntry(id);
    if (!e) return { ok: false, code: "not_found", reason: `没有条目 ${id}` };
    e.state = "retired";
    e.expired_at = now();
    e.retireReason = oneLine(reason, 120);
    e.updated_at = now();
    await atomicWrite(entryPath(id), JSON.stringify(e, null, 2) + "\n");
    await appendLog(files.expires, `${new Date(now()).toISOString()}\t${id}\tretired\t${oneLine(reason, 120)}`);
    await rebuildIndex(e.scope);
    return { ok: true, id, state: e.state };
  };

  // ── 票数账本（T1.2）────────────────────────────────────────────────────
  // ★ 2026-12-01 备注：召回**不再**用这个排（它含 last_hit —— 每次召回都会改，
  //   翻页就会漂；召回内部改成"票数 → created_at → id"）。人读索引 renderIndex 仍然用它。
  const rank = (a, b) => (b.votes - a.votes)
    || ((b.last_hit ?? 0) - (a.last_hit ?? 0))
    || ((b.created_at ?? 0) - (a.created_at ?? 0));

  /**
   * @param {string} id
   * @param {1|-1} delta
   * @param {string} reason  user_confirm | independent_repro | counterexample | 自由文本
   * @param {string} by
   */
  const vote = async (id, delta, reason = "", by = "system") => {
    const e = await getEntry(id);
    if (!e) return { ok: false, code: "not_found", reason: `没有条目 ${id}` };
    if (delta !== 1 && delta !== -1) return { ok: false, code: "bad_delta", reason: "delta 只能是 +1 或 -1" };
    if (typeof reason !== "string" || reason.trim() === "") {
      return { ok: false, code: "bad_reason", reason: "投票必须写理由（便于审计）" };
    }
    e.votes = (e.votes ?? INITIAL_VOTES) + delta;
    e.updated_at = now();
    if (e.votes <= 0) {
      e.state = "retired";
      e.expired_at = now();
    }
    await atomicWrite(entryPath(id), JSON.stringify(e, null, 2) + "\n");
    await appendLog(files.votes,
      `${new Date(now()).toISOString()}\t${id}\t${delta > 0 ? "+1" : "-1"}\t${oneLine(reason, 80)}\tby=${by}\tvotes=${e.votes}\tstate=${e.state}`);
    await rebuildIndex(e.scope);
    return { ok: true, id, votes: e.votes, state: e.state };
  };

  /** candidate → main（§2.1 的晋升路径；方案只写了条件、没写实现，这里补上）。
   *  ★ 2026-11-24（改动三）：晋升 = 「用户本人确认过」，这件事本身就是一条可记的事实。
   *    所以写 `promoted: true`（核心卡认这个资格），**不再**写 verified / last_verified ——
   *    程序不判断"可信不可信"，只记"谁在什么时候把它提到了 main"。 */
  const promote = async (id, { by = "user", reason = "用户确认" } = {}) => {
    const e = await getEntry(id);
    if (!e) return { ok: false, code: "not_found", reason: `没有条目 ${id}` };
    // ★ 2026-11-27（08b M10b）：retired = 「退场」，不是「候选」，普通 promote 不能复活它。
    //   实测（复核记录）：candidate 被 retire（cu_forget 或投票 <=0）后 promote 会把它
    //   置回 active + main，而 promoted:true 直接够核心卡门槛 —— 静默复活会重新进召回和卡片。
    //   retired 条目身上还带着 votes<=0 / expired_at / retireReason，语义是「被否掉」；
    //   恢复必须走显式流程（或人工处理文件），不能靠一句 promote 混过去。
    //   ★ 不写盘、不 rebuild、不改任何字段：拒绝就是拒绝。
    if (e.state === "retired") {
      return {
        ok: false,
        code: "retired",
        reason: "条目已 retired（退场），普通 promote 不能把它复活；"
          + "如确需恢复请走显式恢复流程（或人工处理文件）",
      };
    }
    // ★ 2026-11-27（08b M10a）：main / user 上再 promote = **补「用户确认」资格**，不是空操作。
    //   以前这里直接 return {ok:true,changed:false}：不写盘、不写 promoted —— 于是
    //   「人工把一条 main/user 条目补进核心卡」的通道是死的（工具层还把 ok:true 回给模型）。
    //   现在写 promoted=true（cardEligible 认它）+ 确认时间/人，**tier 不动**
    //   （晋升只对 candidate 有意义；已经 main/user 的条目不需要再升）。
    if (e.tier !== "candidate") {
      e.promoted = true;
      e.promotedBy = by;
      e.promotedAt = now();
      e.updated_at = now();
      e.evidence = { ...(e.evidence ?? {}), confirmedBy: by, confirmedAt: now() };
      await atomicWrite(entryPath(id), JSON.stringify(e, null, 2) + "\n");
      await appendLog(files.votes,
        `${new Date(now()).toISOString()}\t${id}\tPROMOTE\t${oneLine(reason, 80)}\tby=${by}\ttier=${e.tier}`);
      await rebuildIndex(e.scope);
      return { ok: true, id, tier: e.tier, changed: true };
    }
    e.tier = "main";
    // retired 已在上面拦掉；active / stale 的候选晋升后 state 保持不变。
    e.promoted = true;
    e.promotedBy = by;
    e.promotedAt = now();
    e.updated_at = now();
    e.evidence = { ...(e.evidence ?? {}), confirmedBy: by, confirmedAt: now() };
    delete e.evidence.verified;
    delete e.unverified;
    delete e.last_verified;
    await atomicWrite(entryPath(id), JSON.stringify(e, null, 2) + "\n");
    await appendLog(files.votes, `${new Date(now()).toISOString()}\t${id}\tPROMOTE\t${oneLine(reason, 80)}\tby=${by}\ttier=main`);
    await rebuildIndex(e.scope);
    return { ok: true, id, tier: "main", changed: true };
  };

  // ── 索引（T0.5 / §3.4）─────────────────────────────────────────────────
  const indexHeader = (scope, desc) => `# ${scope}${desc ? " · " + desc : ""}\n\n`
    + "<!-- 自动生成，勿手改。条目本体在 entries/<id>.json -->\n\n";

  const scopeDesc = (scope) => (scope === "global" ? "全局" : scope === "desktop" ? "桌面" : scope === "taskbar" ? "任务栏" : "");

  const renderIndex = (scope, entries) => {
    // retired 不进索引（验收 #7）；candidate 也不进（它还没资格被模型看见）
    const visible = entries
      .filter((e) => e.state !== "retired" && e.tier !== "candidate")
      .sort(rank);
    const lines = visible.slice(0, INDEX_MAX_LINES).map((e) => {
      // 2026-11-24：不再往索引里写"未验证"这类判断词（原则二），只留事实字段。
      const marks = [e.state === "stale" ? "⚠stale" : ""].filter(Boolean).join(" ");
      return `- [${e.kind}] ${oneLine(e.cue, CUE_MAX_CHARS)} → ${oneLine(e.lesson, 54)}`
        + ` · ${e.votes}票 · ${shortDate(e.last_hit ?? e.created_at)}`
        + (marks ? ` · ${marks}` : "")
        + ` · \`${e.id}\``;
    });
    let text = indexHeader(scope, scopeDesc(scope)) + (lines.length ? lines.join("\n") + "\n" : "（暂无条目）\n");
    if (visible.length > INDEX_MAX_LINES) {
      text += `\n<!-- 另有 ${visible.length - INDEX_MAX_LINES} 条未展示 -->\n`;
    }
    return { text, shown: Math.min(visible.length, INDEX_MAX_LINES), total: visible.length };
  };

  const rebuildIndex = async (scope) => {
    // 归一后再判：别让 app-Doubao.exe 写出一份 `app-Doubao.exe.md`（2026-12-01 · D3）
    const s = normalizeScope(scope);
    if (!isScope(s)) return { ok: false, code: "bad_scope", reason: `scope 不合法: ${scope}` };
    try {
      const all = await listEntries({ scope: s });
      const { text, shown, total } = renderIndex(s, all);
      await atomicWrite(path.join(dirs.index, `${s}.md`), text);
      return { ok: true, scope: s, shown, total };
    } catch (e) {
      warn(`重建索引 ${scope} 失败: ${e?.message ?? e}`);
      return { ok: false, code: "io", reason: String(e?.message ?? e) };
    }
  };

  const rebuildAll = async () => {
    const all = await listEntries({});
    const scopes = new Set([...FIXED_SCOPES, ...all.map((e) => e.scope).filter(isScope)]);
    const results = [];
    for (const s of [...scopes].sort()) results.push(await rebuildIndex(s));
    return results;
  };

  // ── 工作记忆（T0.3 / §3.5）────────────────────────────────────────────
  const workingPath = (session) => path.join(dirs.working, `${safeName(session)}.json`);

  const getWorking = async (session) => {
    const w = await tryReadJson(workingPath(session));
    return w ?? { session: safeName(session), goal: null, done: [], current: null, pending: [], openDialogs: [], updated_at: null };
  };

  /** merge 语义：只覆盖 patch 里出现的键。 */
  const updateWorking = async (session, patch = {}) => {
    try {
      const prev = await getWorking(session);
      const next = { ...prev, ...patch, session: safeName(session), updated_at: now() };
      for (const k of ["done", "pending", "openDialogs"]) {
        if (!Array.isArray(next[k])) next[k] = [];
      }
      await atomicWrite(workingPath(session), JSON.stringify(next, null, 2) + "\n");
      return next;
    } catch (e) {
      warn(`写工作记忆失败: ${e?.message ?? e}`);
      return null;
    }
  };

  const clearWorking = async (session) => {
    try { await rm(workingPath(session), { force: true }); return true; } catch { return false; }
  };

  // ── 指纹（§3.2 / T1.1 的「指纹变化」一列）──────────────────────────────
  let fingerprintCache = null;
  const currentFingerprint = () => fingerprintCache ?? { res: null, dpi: null, appVersion: null };

  const loadFingerprint = async () => {
    if (fingerprintCache === null) fingerprintCache = await tryReadJson(files.fingerprint) ?? { res: null, dpi: null };
    return fingerprintCache;
  };

  /**
   * 记录当前屏幕指纹。变化时把不匹配的条目转 stale（不是删除）。
   * ★ 数据来源只有 audit 的 screenWidth/screenHeight（dpi 在日志里没有），
   *   所以 dpi 只能留 null —— 这是日志字段不足，不是实现偷懒。
   */
  const observeFingerprint = async (fp) => {
    if (!fp || !fp.res) return null;
    const prev = await loadFingerprint();
    const changed = prev.res !== null && prev.res !== fp.res;
    const next = { ...prev, ...fp, updated: now() };
    fingerprintCache = next;
    try { await atomicWrite(files.fingerprint, JSON.stringify(next, null, 2) + "\n"); } catch { /* ignore */ }
    if (!changed) return null;
    const all = await listEntries({});
    let marked = 0;
    for (const e of all) {
      const r = e.fingerprint?.res;
      if (r && r !== fp.res && e.state === "active") {
        e.state = "stale";
        e.staleReason = `屏幕指纹变了(${r} → ${fp.res})`;
        e.updated_at = now();
        await atomicWrite(entryPath(e.id), JSON.stringify(e, null, 2) + "\n");
        marked++;
      }
    }
    if (marked > 0) await rebuildAll();
    return { from: prev.res, to: fp.res, marked };
  };

  // ── 召回（§2.4 的「主动查」）──────────────────────────────────────────
  /** "本会话已对这条扣过分"的闸门，键是 `${session}\0${id}`。 */
  const downvotedKeys = new Set();
  /**
   * 一条正常结果底下那行小字：**只报事实**（原则二）。
   * 撞见过几次、最近一次什么时候、来源是哪类记录 —— 用不用它，由读到的人自己决定。
   */
  const evidenceNote = (e) => {
    const occ = e.occurrences ?? 0;
    const last = e.last_occurrence ?? e.created_at;
    const kind = e.evidence?.type;
    const src = kind === "audit" ? "audit"
      : kind === "obs" ? "观察"
        : kind === "claim" ? "写下这条时的一句话"
          : (kind ?? "未记来源");
    return `撞见 ${occ} 次 · 最近 ${stamp(last)} · 来源 ${src}`;
  };

  /** 候选条目那行小字：三样事实 —— 撞见次数、写它的会话、写下的时间（改动二）。 */
  const candidateFacts = (e) => {
    const occ = e.occurrences ?? 0;
    const when = fullStamp(e.created_at);
    const hasSession = typeof e.originSession === "string" && e.originSession !== "";
    // 会话 id 是 UUID：只取前 8 位够认人，又不至于一条候选多花 30 个 token。
    // 早期写下的条目没有这个字段（本机 28 条候选里一条都没有）—— 那时**如实**说没记，
    // 不要编一个会话出来：这里只报事实。
    return hasSession
      ? `撞见 ${occ} 次 · 写于会话 ${e.originSession.slice(0, 8)} ${when}`
      : `撞见 ${occ} 次 · 写于 ${when}（当时没记会话）`;
  };

  /**
   * @param {object} q { query?, scope?, kind?, ids?, limit?, offset?, candidateLimit?, candidateWeight?, useful?, session? }
   *
   * ★ 2026-12-01 三改（任务单 `_loop_memory_20261201/SPEC_记忆召回_20261201.md`）：
   *   1. **匹配**：查询按空白/标点切片，中文段落再补双字片段；任一片段命中即算命中，
   *      片段越罕见分越高；整句原样命中仍是最高一档。有最低分门槛（防短片段噪声）。
   *   2. **候选参与**：候选与正式条目进**同一个排序池**，匹配分 × RECALL_CANDIDATE_FACTOR
   *      → 同样一段匹配，候选必然排在正式条目之后；**不压每页席位**（页照常填满）；
   *      候选开始计 hits。
   *   3. **分页**：每页 RECALL_PAGE_SIZE 条，`offset` 取后续，返回条数/总数/是否还有下一页/下一页起点。
   *
   * ★ 2026-12-01 改动四：取消「每页最多 2 席」。真库「豆包」19 条匹配里 18 条是候选，
   *   2 席/页要 9 页才看完，模型翻两页就停 —— 席位压掉的不是排序，是可见性。
   *   排序的活已经由 0.6 折扣干完了，不必再重复设卡。
   *
   * ★ 2026-11-24 "候选单独一节、不参与排序" 已被本次覆盖：那套的实测结果是
   *   45 条候选等于死的 —— 模型看得见 candidateTotal，却拿不到第 11 条之后的任何一条。
   * ★ retired 查不到；stale 能查到，但 note 里带过期警告。
   * ★ useful:false 的减票只在第 1 页生效（翻页时票数一变，下一页的边界就会跟着变）。
   */
  const recall = async (q = {}) => {
    // ★ 按 id 直取（2026-10-23 新增）：给"看完结果之后回一句有用/没用"留的入口。
    //   它不经排序，所以批量上限放宽到 50，也不受"每页 10 条"约束。
    const ids = Array.isArray(q.ids) ? q.ids.filter((x) => typeof x === "string" && x !== "") : null;
    const idLookup = ids !== null;
    const pageSize = Math.min(
      idLookup ? RECALL_IDS_MAX : RECALL_MAX,
      Math.max(1, Number.isInteger(q.limit) ? q.limit : (idLookup ? RECALL_IDS_MAX : RECALL_PAGE_SIZE)),
    );
    const offset = Math.max(0, Number.isInteger(q.offset) ? q.offset : 0);
    // 候选席位（2026-12-01 改动四：**默认不设上限**）。
    // ★ 取消"每页 ≤2 席"：不传 candidateLimit 就不压 —— 一页照常装满 10 条，
    //   候选多了就多几条候选在页里。候选排在后面的保证来自 0.6 的折扣，不是席位。
    // ★ candidateLimit 只留作调用方**明确**要求的入口：
    //   传 0 = 这次不要候选；传 N = 本页最多 N 条（上限 RECALL_CANDIDATE_MAX）。
    const candidateLimit = Number.isInteger(q.candidateLimit)
      ? Math.min(RECALL_CANDIDATE_MAX, Math.max(0, q.candidateLimit))
      : null;
    const candidateSeats = idLookup || candidateLimit === null ? Infinity : candidateLimit;
    const dropCandidates = candidateLimit === 0;
    const candidateWeight = Number.isFinite(q.candidateWeight)
      ? Math.min(1, Math.max(0.05, q.candidateWeight))
      : RECALL_CANDIDATE_FACTOR;
    const query = typeof q.query === "string" ? q.query.trim() : "";
    const qn = query.toLowerCase();
    const terms = queryTerms(qn);
    const session = typeof q.session === "string" && q.session !== "" ? q.session : null;
    let all = await listEntries({});
    all = all.filter((e) => e.state !== "retired");
    if (q.scope !== undefined) {
      // ★ 2026-12-01 · D3：查询侧同样归一 —— 用 app-doubao 或 app-Doubao.exe 查都命中同一条。
      const wantScope = normalizeScope(q.scope);
      all = all.filter((e) => normalizeScope(e.scope) === wantScope);
    }
    if (q.kind !== undefined) all = all.filter((e) => e.kind === q.kind);
    if (ids !== null) all = all.filter((e) => ids.includes(e.id));

    // 片段稀有度：df = 有多少条含这个片段。越罕见越值分 ——
    // "打"、"的"这种到处都有的片段不该和"豆包"一样算一次命中。
    const df = new Map();
    if (terms.length > 0) {
      for (const e of all) {
        const hay = `${String(e.cue ?? "")}\n${String(e.lesson ?? "")}`.toLowerCase();
        for (const t of terms) if (hay.includes(t)) df.set(t, (df.get(t) ?? 0) + 1);
      }
    }
    const corpus = all.length;
    const weightOf = (t) => {
      // 1（全库都含）… 3（全库只有一两条）：上限 3，于是整句命中（6）永远压过单词命中
      const rarity = Math.min(3, 1 + Math.log((corpus + 1) / ((df.get(t) ?? 0) + 1)));
      return rarity * Math.min(2, charLen(t) / RECALL_TERM_MIN_CHARS);
    };

    const scoreOf = (e) => {
      const cue = String(e.cue ?? "").toLowerCase();
      const lesson = String(e.lesson ?? "").toLowerCase();
      const idLower = String(e.id ?? "").toLowerCase();
      let score = 0;
      if (qn !== "") {
        // ① 整句原样连续出现 = 最高一档（旧行为保留，只是不再是唯一通路）
        if (cue.includes(qn)) score += 6;
        else if (lesson.includes(qn)) score += 3;
        else if (idLower.includes(qn)) score += 1.5;
        // ② 逐片段：cue 全分 > lesson 六折 > id 三折；同一片段只按最好的那一栏算一次
        for (const t of terms) {
          if (t === qn) continue;
          const w = weightOf(t);
          if (cue.includes(t)) score += w;
          else if (lesson.includes(t)) score += w * 0.6;
          else if (idLower.includes(t)) score += w * 0.3;
        }
      }
      return score;
    };

    const scored = [];
    let candidateMatched = 0;
    for (const e of all) {
      const isCand = e.tier === "candidate";
      if (isCand && dropCandidates) continue;
      const base = scoreOf(e);
      // 门槛：空查询不过滤（按票数排，是旧行为）；有查询时至少要有 1.2 分
      if (qn !== "" && base < RECALL_MIN_SCORE) continue;
      let score = base;
      // 票数 / 过期只微调排序，不改变"命中与否"
      score += Math.min(e.votes ?? 0, 10) * 0.5;
      if (e.state === "stale") score -= 0.4;
      // 候选低一档：放在最后乘，于是同分时必然排在正式条目之后
      if (isCand) score *= candidateWeight;
      if (isCand) candidateMatched++;
      scored.push({ e, score, isCand });
    }

    // ★ 排序必须稳定：同样输入两次调用顺序一致，翻页期间不漂移。
    //   所以最后一级**不用** last_hit（每次召回都会改它），改用 id 兜底；
    //   同分时正式条目优先（tierRank），再比票数 / 写下时间。
    const tierRankOf = (e) => (e.tier === "candidate" ? 1 : 0);
    scored.sort((a, b) => (b.score - a.score)
      || (tierRankOf(a.e) - tierRankOf(b.e))
      || ((b.e.votes ?? 0) - (a.e.votes ?? 0))
      || ((b.e.created_at ?? 0) - (a.e.created_at ?? 0))
      || String(a.e.id).localeCompare(String(b.e.id)));

    const matched = scored.length;
    const pages = planRecallPages(scored, pageSize, candidateSeats);
    // offset 是"扁平条目序号"，吸附到页边界：页是按候选席位切好的，
    // 从页中间切会把席位规则撕开（于是要么多一条候选、要么少一条正式条目）。
    let pageStart = 0;
    let page = [];
    for (const p of pages) {
      if (offset < pageStart + p.length) { page = p; break; }
      pageStart += p.length;
    }
    const picked = page.map((x) => x.e);

    // 命中计数（§2.3：只记 hits，不加分）。
    // ★ 2026-12-01：候选**也计** hits —— "这条被真取出去几次"是将来能不能自动升正级的事实依据。
    if (picked.length > 0) {
      const t = now();
      // ★ 2026-12-02 · perf-1：这些写是**并行**的（原来 10 条串行 await，一次召回光
      //   记账就 15ms 上下），而且写完要把缓存基线抬到当前 —— 否则每召回一次就把
      //   自己的缓存打掉，"第二次召回 <20ms"根本不可能成立。
      //   picked 里的对象就是缓存里的那批（同一引用），hits/last_hit 已经就地改好，
      //   所以 rebase 不需要重读盘。
      await Promise.all(picked.map((e) => {
        e.hits = (e.hits ?? 0) + 1;
        e.last_hit = t;
        return atomicWrite(entryPath(e.id), JSON.stringify(e, null, 2) + "\n").catch(() => {});
      }));
      await rebaseEntriesCache();
    }
    // ★ 相关性反馈（2026-10-23 新增，方案 ⑥）。
    //   为什么只让 false 扣分、true 不加分：
    //     "有用"很容易是模型随口一说（甚至只是"这条看起来像"），加分等于把运气当成功；
    //     "没用"是它真读了内容、真比对了任务之后才可能给出的判断，信息量高得多。
    //   三道闸：候选条目不扣票；同一会话同一条最多扣一次；**翻页时不扣票**。
    let downvoted = 0;
    let feedback;
    if (q.useful === false && picked.length > 0) {
      if (offset > 0) {
        feedback = { downvoted: 0, note: "翻页时不扣票（票数一改，下一页的边界就跟着变，会漏条/重条）" };
      } else {
        for (const e of picked) {
          if (e.tier === "candidate") continue;
          if (e.state === "retired") continue;
          const key = `${session ?? "-"}\u0000${e.id}`;
          if (downvotedKeys.has(key)) continue;
          downvotedKeys.add(key);
          const r = await vote(e.id, -1, "查了之后判断与本次任务无关（recall useful:false）", "model");
          if (r.ok) downvoted++;
        }
        if (downvoted > 0) feedback = { downvoted, note: `已把这 ${downvoted} 条记成"本次不相关"（各 −1 票）` };
      }
    }
    const items = picked.map((e) => ({
      id: e.id,
      kind: e.kind,
      scope: e.scope,
      cue: e.cue,
      lesson: e.lesson,
      votes: e.votes,
      state: e.state,
      tier: e.tier ?? "main",
      occurrences: e.occurrences ?? 0,
      // 候选条目要带"写于哪个会话 / 写下时间"（原样保留这两样事实）
      ...(e.tier === "candidate" ? { originSession: e.originSession ?? null, created_at: e.created_at ?? null } : {}),
      note: (e.tier === "candidate" ? candidateFacts(e) : evidenceNote(e))
        + (e.state === "stale" ? `｜⚠ 可能已过期：${e.staleReason ?? "指纹/有效期变了"}` : ""),
    }));
    const shown = picked.length;
    const hasMore = pageStart + shown < matched;
    return {
      // total 的口径没变：**可查的正常条目**有多少条（候选不算在内，它单独报）
      total: all.filter((e) => e.tier !== "candidate").length,
      matched,
      // 分页事实（改动三）：本页从第几条开始、本页几条、还有没有下一页、下一页从第几条开始
      offset: pageStart,
      count: shown,
      pageSize,
      hasMore,
      nextOffset: hasMore ? pageStart + shown : null,
      items,
      // 兼容字段：本页里的候选条目（内容与 items 里 tier=candidate 的那些一致）
      candidates: items.filter((x) => x.tier === "candidate"),
      candidateTotal: candidateMatched,
      ...(feedback ? { feedback } : {}),
    };
  };

  // ── 核心卡（§2.4 第一层；方案说 P1 做，但任务清单里漏了）──────────────
  //
  // ★ 排序为什么不能用 rank()（2026-10-22 用真实日志干跑时发现的）：
  //   回放 2264 条日志产出 18 条 trap，全是 2 票、都没被召回过的 last_hit；
  //   按 rank() 排就退化成 created_at desc，于是"最新"的坑排前面 ——
  //   结果最疼的「往 explorer 地址框敲字被拦 9 次」没进卡，
  //   反而是「click (2091,1752) 打转 1 次」进了卡。
  //   核心卡是要**常驻系统提示词**的，位置极其宝贵，必须按"这个坑咬过我们多少次"排。
  //
  // ★ 还加了同类去重上限：一张卡上同 kind 最多 2 条。
  //   否则 3 条 timing（"等 pixel 超时了 19/10/7 次"）会把 5 个位置吃掉 3 个，
  //   而这本质上是**同一件事**（cu_wait 爱超时），一个人只需要被提醒一次。
  // ★ 为什么只限 timing、不限 trap：
  //   timing 条目在结构上是**近重复**（都是"等某个界面，等超时了"，差别只在等的是谁），
  //   一张卡上放 3 条等于用 3 个位置说同一件事。
  //   而 trap 每条对应**一种不同的失败原因**（守卫拦、找不到、打转、报错…），
  //   限流会把真正值钱的东西挡在门外 —— 我第一版就是限了所有 kind，
  //   结果"机器上只有 trap"时卡片只剩 2 条。
  // ★ 2026-10-23 补：同类限流必须**随卡片大小缩放**。
  //   固定 2 条的后果实测到了：默认卡只放 3 条时，"cu_wait(pixel) 撞 19 次"和
  //   "cu_wait(window) 撞 10 次"两条近重复把两个位置占掉，真正不同的
  //   "往 explorer 地址栏敲字被拦 9 次"被 token 预算挤出了卡 —— 又被最重复的东西占满。
  //   所以：小卡只留 1 条 timing，大卡最多 2 条（超过 2 条本质还是同一件事）。
  const CARD_TIMING_CAP = 2;
  const timingCapFor = (maxItems) => Math.max(1, Math.min(CARD_TIMING_CAP, Math.floor(maxItems / 2)));
  const cardRank = (a, b) => ((b.occurrences ?? 0) - (a.occurrences ?? 0))
    || ((b.votes ?? 0) - (a.votes ?? 0))
    || ((b.last_hit ?? 0) - (a.last_hit ?? 0))
    || ((b.created_at ?? 0) - (a.created_at ?? 0));

  /**
   * 这条够不够格上核心卡（改动三 / 裁决一）。
   * ★ 门槛按**信号来源**查，不按 kind 查 —— 见 CARD_MIN_OCCURRENCES 的注释。
   */
  const minOccurrencesFor = (e) => {
    const src = signalSourceOf(e);
    const bySource = Object.hasOwn(CARD_MIN_OCCURRENCES, src) ? CARD_MIN_OCCURRENCES[src] : undefined;
    return Number.isFinite(bySource) ? bySource : CARD_MIN_OCCURRENCES.default;
  };
  const cardEligible = (e) => e.promoted === true || (e.occurrences ?? 0) >= minOccurrencesFor(e);

  const coreCard = async ({ maxItems = CORE_CARD_MAX_ITEMS, maxTokens = CORE_CARD_MAX_TOKENS } = {}) => {
    const all = await listEntries({});
    // ★ 2026-11-24（改动三）：上卡门槛从"没有 unverified 标记"换成**次数**：
    //   撞见次数 >= 该信号来源的门槛（守卫拦截 1 次、其余 2 次），或用户手动 promote 过。
    //   2026-11-25（裁决一）：门槛按**信号来源**查，不按 kind —— 见 CARD_MIN_OCCURRENCES。
    //   旧条目上的 unverified 字段**读取侧忽略** —— 只按次数判断，不批量改历史数据。
    const recallable = all.filter((e) => e.state === "active" && e.tier !== "candidate");
    const pool = recallable.filter(cardEligible).sort(cardRank);
    const picked = [];
    const timingCap = timingCapFor(maxItems);
    let timing = 0;
    for (const e of pool) {
      if (picked.length >= maxItems) break;
      if (e.kind === "timing") {
        if (timing >= timingCap) continue;
        timing++;
      }
      picked.push(e);
    }
    const fp = await loadFingerprint();
    // 头上那个「记忆 N 条」仍按**可召回的条目数**报（口径与改前一致），
    // 不是"够格上卡的条数" —— 否则这一行会莫名变小，读的人以为库被删了。
    const head = `【机器画像】屏幕 ${fp.res ?? "未知"}｜记忆 ${recallable.length} 条`
      + `｜今天 ${dayKey(now())}`;
    const lines = [head];
    for (const e of picked) {
      const times = (e.occurrences ?? 0) > 1 ? `，撞过 ${e.occurrences} 次` : "";
      lines.push(`· [${e.kind}] ${oneLine(e.cue, 32)} → ${oneLine(e.lesson, 40)}（${e.votes}票${times}）`);
    }
    let text = lines.join("\n");
    while (estimateTokens(text) > maxTokens && lines.length > 1) {
      lines.pop();
      text = lines.join("\n");
    }
    return { text, items: Math.max(0, lines.length - 1), tokens: estimateTokens(text) };
  };

  // ── 记忆目录（2026-10-23 新增：从"塞内容"改成"给目录"）────────────────
  //
  // 背景：原来是把「5 条最常犯的错」以内容形式常驻系统提示词。三个毛病：
  //   a) 这 5 条这次任务可能一条都不相关 —— 每轮都在为无关信息付费；
  //   b) 位置固化，新坑挤不进来；
  //   c) 模型只能"读"，不能"选"，没有表达"这次不相关"的渠道。
  // 目录只回答"库里有哪些门类、大概讲什么"，把"要不要查、查哪个"交给
  // 唯一知道任务是什么的那一方（模型自己）。
  //
  // ★ 三条硬约束（改这个函数时别丢）：
  //   1) **必须封顶**。按字符预算贪心装填，装不下的收进"另有 N 个门类"。
  //      机器用一个月会有几十个门类，不封顶的话目录比工具说明书还贵。
  //   2) candidate 不进目录 —— 候选区是"某个会话写下、还没被复现过"的东西，
  //      不该被当成"库里有这个东西"去宣传（它们只在 cu_recall 的候选区里出现）。
  //   3) 摘要直接用条目自己的 cue，**不维护"进程名→中文名"映射表**：
  //      映射表维护不动、必过期，而 cue 本来就是人写的。
  const DIR_SCOPE_LABEL = { global: "全局", desktop: "桌面", taskbar: "任务栏" };
  const dirLabel = (scope) => DIR_SCOPE_LABEL[scope] ?? scope;

  const memoryDirectory = async ({ maxScopes = 8, maxChars = 520, maxCues = 2, cueChars = 22 } = {}) => {
    let all = [];
    try { all = await listEntries({}); } catch { return { text: "", empty: true, scopes: 0, total: 0 }; }
    const usable = all.filter((e) => e.state !== "retired" && e.tier !== "candidate" && isScope(e.scope));
    if (usable.length === 0) return { text: "", empty: true, scopes: 0, total: 0 };

    const groups = new Map();
    for (const e of usable) {
      let g = groups.get(e.scope);
      if (!g) { g = { scope: e.scope, items: [], pain: 0, last: 0 }; groups.set(e.scope, g); }
      g.items.push(e);
      g.pain += Math.max(1, e.occurrences ?? 0);
      g.last = Math.max(g.last, e.updated_at ?? e.created_at ?? 0);
    }
    // 排序口径：这个门类**咬过我们多少次** > 条目数 > 最近更新。
    // 不按条目数排 —— 一次扫描能刷出 5 条一次性的元素记忆，而"往 explorer
    // 地址栏敲字被拦 9 次"只有 1 条，后者才值得占目录的位置。
    const ranked = [...groups.values()].sort((a, b) =>
      (b.pain - a.pain) || (b.items.length - a.items.length) || (b.last - a.last));

    const header = `记忆目录（${ranked.length} 个门类，共 ${usable.length} 条）：`;
    const lines = [header];
    let used = charLen(header) + 1;
    const shown = [];
    const rest = [];
    for (const g of ranked) {
      if (shown.length >= maxScopes) { rest.push(g); continue; }
      const cues = g.items.slice()
        .sort((a, b) => ((b.occurrences ?? 0) - (a.occurrences ?? 0)) || ((b.votes ?? 0) - (a.votes ?? 0)))
        .slice(0, maxCues)
        .map((e) => oneLine(e.cue, cueChars))
        .filter(Boolean);
      const line = `· ${dirLabel(g.scope)}（${g.items.length} 条）—— ${cues.join("；")}`;
      const cost = charLen(line) + 1;
      if (shown.length > 0 && used + cost > maxChars) { rest.push(g); continue; }
      lines.push(line);
      used += cost;
      shown.push(g);
    }
    if (rest.length > 0) {
      const budget = Math.max(0, maxChars + 80 - used);
      const names = [];
      for (const g of rest) {
        const next = dirLabel(g.scope);
        if (charLen(names.join("、")) + charLen(next) + 2 > budget && names.length > 0) break;
        names.push(next);
      }
      const more = rest.length - names.length;
      lines.push(`（另有 ${rest.length} 个门类${names.length ? `：${names.join("、")}` : ""}`
        + `${more > 0 ? ` 等 ${more} 个` : ""} —— 用 cu_recall(scope=…) 直接查）`);
    }
    const text = lines.join("\n");
    return { text, empty: false, scopes: ranked.length, total: usable.length, shown: shown.length, tokens: estimateTokens(text) };
  };

  /** 单个门类的一行广告（截图时贴在返回值里用）。没有可用条目就返回 null。 */
  const scopeHint = async (scope) => {
    const s = normalizeScope(scope);
    if (!isScope(s)) return null;
    let all = [];
    try { all = await listEntries({ scope: s }); } catch { return null; }
    const usable = all.filter((e) => e.state !== "retired" && e.tier !== "candidate");
    if (usable.length === 0) return null;
    const top = usable.slice().sort(cardRank)[0];
    return { scope: s, count: usable.length, top: oneLine(top?.cue, 22) };
  };

  // ── 复核队列（T1.7）───────────────────────────────────────────────────
  const reviewConditions = {
    low_score: (e) => (e.votes ?? 0) <= 1 && (e.hits ?? 0) >= 5,
    recovered: (e) => e.recovered === true,
    cue_conflict: null, // 由 detectReview 统一算
  };

  const appendReview = async (condition, e, extra = "") => {
    try {
      const current = existsSync(files.review) ? await readFile(files.review, "utf8") : "# 人工复核队列\n\n";
      const key = `${condition}:${e.id}`;
      if (current.includes(`<!-- key:${key} -->`)) return false;
      const line = `- [${condition}] ${oneLine(e.cue, 40)} · votes ${e.votes} · hits ${e.hits} · \`${e.id}\`${extra ? " · " + extra : ""} <!-- key:${key} -->\n`;
      await atomicWrite(files.review, current + line);
      return true;
    } catch (err) {
      warn(`写复核队列失败: ${err?.message ?? err}`);
      return false;
    }
  };

  const detectReview = async () => {
    const all = await listEntries({});
    let added = 0;
    for (const e of all) {
      if (e.state === "retired") continue;
      if (reviewConditions.low_score(e)) added += (await appendReview("低分高命中", e)) ? 1 : 0;
      if (reviewConditions.recovered(e)) added += (await appendReview("回滚过", e)) ? 1 : 0;
    }
    // 同 scope 下两条 active 且 cue 完全相同 = 冲突（不同 id 不该有同一 cue）
    const seen = new Map();
    for (const e of all) {
      if (e.state !== "active") continue;
      const k = `${e.scope}\u0000${normName(e.cue)}`;
      const prev = seen.get(k);
      if (prev && prev !== e.id) {
        added += (await appendReview("cue 冲突", e, `与 ${prev} 重复`)) ? 1 : 0;
      } else {
        seen.set(k, e.id);
      }
    }
    return added;
  };

  const reviewCount = async () => {
    try {
      if (!existsSync(files.review)) return 0;
      const text = await readFile(files.review, "utf8");
      return text.split("\n").filter((l) => l.startsWith("- [")).length;
    } catch { return 0; }
  };

  // ── 版本快照（§3.7）───────────────────────────────────────────────────
  const listSnapshots = async () => {
    let names;
    try { names = await readdir(dirs.history); } catch { return []; }
    return names.filter((n) => /^v\d{4,}$/.test(n)).sort();
  };

  /** 递归复制（可指定顶层跳过的名字）。 */
  const copyTree = async (srcDir, dstDir, { skip = [] } = {}) => {
    await mkdir(dstDir, { recursive: true });
    const items = await readdir(srcDir, { withFileTypes: true });
    let n = 0;
    for (const it of items) {
      if (skip.includes(it.name)) continue;
      const s = path.join(srcDir, it.name);
      const d = path.join(dstDir, it.name);
      if (it.isDirectory()) n += await copyTree(s, d, { skip: [] });
      else if (it.isFile()) { await copyFile(s, d); n++; }
    }
    return n;
  };

  const pruneSnapshots = async () => {
    const snaps = await listSnapshots();
    const drop = snaps.slice(0, Math.max(0, snaps.length - SNAPSHOT_KEEP));
    for (const d of drop) {
      try { await rm(path.join(dirs.history, d), { recursive: true, force: true }); } catch { /* ignore */ }
    }
    return drop;
  };

  const pruneDaily = async () => {
    let names;
    try { names = await readdir(dirs.daily); } catch { return []; }
    const days = names.filter((n) => SHORT_DATE_RE.test(n)).sort();
    const cut = new Date(now() - DAILY_KEEP_DAYS * 86400_000);
    const cutoff = dayKey(cut.getTime());
    const drop = days.filter((d) => d < cutoff);
    for (const d of drop) {
      try { await rm(path.join(dirs.daily, d), { recursive: true, force: true }); } catch { /* ignore */ }
    }
    return drop;
  };

  /**
   * commit：把 memory/（除 history/）复制成 history/vNNNN。
   * 原子性：先写 `history/.tmp-<seq>`，复制完再 rename 成 `vNNNN`。
   */
  const commit = async (reason = "") => {
    try {
      const manifest = await loadManifest();
      const seq = (manifest.commitSeq ?? 0) + 1;
      const name = `v${pad4(seq)}`;
      const tmp = path.join(dirs.history, `.tmp-${process.pid}-${seq}`);
      const target = path.join(dirs.history, name);
      if (existsSync(target)) {
        return { ok: false, code: "exists", reason: `${name} 已存在；MANIFEST.commitSeq 与实际目录不一致` };
      }
      await rm(tmp, { recursive: true, force: true });
      const copied = await copyTree(root, tmp, { skip: ["history"] });
      await rename(tmp, target);
      const dropped = await pruneSnapshots();

      // 每天第一次 commit 额外留一份 daily
      const day = dayKey(now());
      let dailyMade = false;
      if (manifest.lastDaily !== day) {
        const dailyTmp = path.join(dirs.daily, `.tmp-${process.pid}-${day}`);
        await rm(dailyTmp, { recursive: true, force: true });
        await copyTree(root, dailyTmp, { skip: ["history"] });
        await rm(path.join(dirs.daily, day), { recursive: true, force: true });
        await rename(dailyTmp, path.join(dirs.daily, day));
        dailyMade = true;
      }
      await pruneDaily();

      const total = (await listEntries({})).length;
      await saveManifest({
        ...manifest, commitSeq: seq, entries: total, lastCommit: now(),
        lastDaily: dailyMade ? day : manifest.lastDaily,
      });
      await appendLog(files.votes,
        `${new Date(now()).toISOString()}\t${name}\tCOMMIT\t${oneLine(reason || "manual", 60)}\tfiles=${copied}${dropped.length ? `\tpruned=${dropped.join(",")}` : ""}`);
      return { ok: true, version: name, seq, files: copied, pruned: dropped, daily: dailyMade };
    } catch (e) {
      warn(`commit 失败: ${e?.message ?? e}`);
      return { ok: false, code: "io", reason: String(e?.message ?? e) };
    }
  };

  const resolveSnapshotDir = (version) => {
    const v = String(version ?? "").trim();
    if (/^v\d{4,}$/.test(v)) return path.join(dirs.history, v);
    if (SHORT_DATE_RE.test(v)) return path.join(dirs.daily, v);
    return null;
  };

  /**
   * recover：把某个快照**作为一次新的 commit** 写回，历史保持线性，不回退。
   * ★ 语义按「覆盖式合并」实现：快照里有的文件覆盖当前，当前有而快照没有的**保留**
   *   （方案没写清"多出来的新条目怎么办"；这里选不丢数据的一侧，见偏离记录）。
   * ★★ 三个文件**绝不从快照恢复**（这是实现时踩出来的坑）：
   *   - MANIFEST.json：它是计数器。恢复它会让 commitSeq 倒退，
   *     下一次 commit 撞上已存在的 vNNNN 直接失败（实测复现）；
   *   - VOTES.log / EXPIRES.log：追加式审计流水。用旧快照覆盖它们
   *     等于把"为什么回滚"这段证据抹掉，违反"归档只追加"。
   */
  const RESTORE_SKIP = ["history", "MANIFEST.json", "VOTES.log", "EXPIRES.log"];

  const recover = async (version) => {
    const src = resolveSnapshotDir(version);
    if (!src || !existsSync(src)) {
      return { ok: false, code: "not_found", reason: `没有快照 ${version}（可用 v0007 / 2026-10-21 这种写法）` };
    }
    const manifest = await loadManifest();
    if (manifest.commitSeq === 0) return { ok: false, code: "no_history", reason: "还没有任何 commit，无从恢复" };
    try {
      const restored = await copyTree(src, root, { skip: RESTORE_SKIP });
      // 标一下"这条被回滚过"，给复核队列用
      const all = await listEntries({});
      for (const e of all) {
        e.recovered = true;
        await atomicWrite(entryPath(e.id), JSON.stringify(e, null, 2) + "\n");
      }
      const c = await commit(`recover ${version}`);
      return {
        ok: c.ok === true,
        fromVersion: version,
        newVersion: c.version,
        files: restored,
        reason: c.reason,
      };
    } catch (e) {
      warn(`recover 失败: ${e?.message ?? e}`);
      return { ok: false, code: "io", reason: String(e?.message ?? e) };
    }
  };

  // ── 扫描结果的落库（T0.4）────────────────────────────────────────────
  /**
   * 把一份 UIA 元素清单转成 entry 条目。
   * ★ 只写 entries/ 与索引，**不注入上下文、不截图**（方案 T0.4 的硬约束）。
   * ★ 幂等靠 id：同一个 (scope, name) 永远派生同一个 id。
   *
   * Gap④：加一张**通用词黑名单**。原来的规则（类型 ∈ {ListItem,Button,MenuItem}
   * 且名字 2~20 字）会把「确定」「取消」「关闭」「最小化」这类每个窗口都有的按钮
   * 全收进来 —— 那正是方案自己列的"绝不记：工具一秒能查的"。
   * 一个 60 行上限的索引，被这些填满就等于没有索引。
   */
  const GENERIC_NAMES = new Set([
    // 中文
    "确定", "取消", "关闭", "最小化", "最大化", "还原", "帮助", "更多", "返回",
    "下一步", "上一步", "完成", "知道了", "稍后", "设置", "菜单", "搜索", "订阅",
    "分享", "编辑", "删除", "复制", "粘贴", "撤销", "重做", "全选", "刷新",
    "打开", "保存", "另存为", "打印", "退出", "登录", "注册", "发送", "接收",
    "全部", "收起", "展开", "新建", "添加", "提交", "确认", "继续", "跳过",
    // 英文（按归一化后比较）
    "ok", "cancel", "close", "minimize", "maximize", "restore", "help", "more",
    "back", "next", "finish", "done", "settings", "menu", "search", "share",
    "edit", "delete", "copy", "paste", "undo", "redo", "refresh", "open", "save",
    "print", "exit", "login", "signin", "send", "skip", "continue", "apply", "submit",
  ]);

  const ingestScan = async ({ elements, scope, session, screenDesc, res }) => {
    const ACCEPT_TYPES = new Set(["ListItem", "Button", "MenuItem"]);
    const created = [];
    const updated = [];
    const skipped = [];
    const generic = [];
    const seen = new Set();
    for (const el of Array.isArray(elements) ? elements : []) {
      const name = String(el?.name ?? "").trim();
      const type = String(el?.type ?? "").trim();
      if (!ACCEPT_TYPES.has(type)) { skipped.push(`${type}:${name}`); continue; }
      if (charLen(name) < 2 || charLen(name) > 20) { skipped.push(`${type}:${name}`); continue; }
      // 通用词：每个窗口都有的按钮，记了等于没记
      if (GENERIC_NAMES.has(name) || GENERIC_NAMES.has(normName(name))) { generic.push(name); continue; }
      // 纯数字/符号/时间（"12:30"、"..."、"---"）：不可能是"要打开什么"
      if (/^[\d\s:：.．,，/\\|·\-—]+$/.test(name)) { generic.push(name); continue; }
      const key = `${name}\u0000${type}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const cue = `要打开 ${name} 时`;
      const r = await putEntry({
        id: makeId(scope, "entry", cue),
        scope,
        kind: "entry",
        cue,
        lesson: `在${screenDesc ?? scope}里用 find_text("${name}") 定位；没命中也别断定它不存在（可能被滚动/遮挡）。`,
        evidence: { type: "obs", session, steps: [], note: `自动采集于 ${dayKey(now())}` },
        fingerprint: { res: res ?? null, dpi: null, appVersion: null },
      }, { source: "system" });
      if (!r.ok) { skipped.push(`${name}:${r.code}`); continue; }
      (r.created ? created : updated).push(r.id);
    }
    if (created.length + updated.length > 0) {
      await rebuildIndex(scope);
      const manifest = await loadManifest();
      await saveManifest({ ...manifest, entries: (await listEntries({})).length });
    }
    return { created, updated, skipped, generic };
  };

  // ── 信号观察（T1.1 的落库端）──────────────────────────────────────────
  const recentBySession = new Map();
  let observeChain = Promise.resolve();

  const observeNow = async (rec) => {
    // 屏幕指纹：从截图记录里薅（日志里只有 screenWidth/screenHeight，没有 dpi）
    if (rec.tool === "cu_screenshot" && Number.isFinite(rec.screenWidth) && Number.isFinite(rec.screenHeight)) {
      await observeFingerprint({ res: `${rec.screenWidth}x${rec.screenHeight}`, dpi: null });
    }
    if (rec.tool === "cu_act") {
      const session = String(rec.session ?? "unknown");
      const list = recentBySession.get(session) ?? [];
      // ★ 2026-11-27（08b M11b）：只有**已执行**的动作才进打转历史。
      //   以前无条件 push：notFound（压根没点）、ok:false（失败）、批量记录都混进
      //   「最近动作」，后面一次真实执行就能凑成「三次」—— 而那三次里其实两次没执行。
      //   条件与 extractSignals 的 spin 分支同口径：单动作 + 有 action + 成功 + 非 notFound。
      const executed = rec.batch === undefined && rec.action !== undefined
        && rec.notFound !== true && rec.ok === true;
      let history = list;
      if (executed) {
        list.push({
          ts: Number(rec.ts) || now(),
          sig: actionSignature(rec),
          // 窗口级变化证据：true/false 原样带；缺失就留 undefined（缺证据不算「没变」）。
          changed: rec.obsChanged === true ? true : (rec.obsChanged === false ? false : undefined),
        });
        while (list.length > 200) list.shift();
        recentBySession.set(session, list);
        history = list.slice(0, -1);
      }
      const signals = extractSignals(rec, { recent: history });
      for (const s of signals) await applySignal(s, rec);
      // 反例：**只有完整查完的 not-exist** 才给「教我用 find_text 找 X」的条目记反例。
      // ★ 2026-11-27（08b M9）：incomplete / 窗口标题闸 / no-match 都不是「确实没有」，
      //   旧记录（findResult 缺省）也无从区分 no-match —— 这些一律不扣票，
      //   否则一次超时就能把正常条目从 2 票按到 1 票（复核已实测）。
      if (rec.notFound === true && rec.findResult === "not-exist" && rec.findText) {
        await counterexampleFor(rec.findText, session);
      }
      return;
    }
    if (rec.tool === "cu_wait") {
      for (const s of extractSignals(rec, {})) await applySignal(s, rec);
    }
  };

  const applySignal = async (sig, rec) => {
    // ★ 信号条目按**归因键**派生 id，而不是按 cue：
    //   cue 是给人看的一句话，可能撞车（"同一个动作连做三次"曾把所有打转塌成一条）；
    //   key 才是「同一件坏事」的身份（guard:explorer.exe / spin:click|xy:10,20|）。
    const id = `${sig.scope}.${sig.kind}.${slugify(sig.key)}`;
    const existing = await getEntry(id);
    if (existing) {
      existing.occurrences = (existing.occurrences ?? 0) + 1;
      existing.last_occurrence = sig.occurrence ?? now();
      existing.updated_at = now();
      try { await atomicWrite(entryPath(id), JSON.stringify(existing, null, 2) + "\n"); } catch { /* ignore */ }
      if (existing.occurrences === 3) await detectReview();
      return { id, updated: true, occurrences: existing.occurrences };
    }
    const r = await putEntry({
      id,
      scope: sig.scope,
      kind: sig.kind,
      // ★ cue 必须夹到 40 字以内：文件路径类归因键（`等文件 D:\a\b\c...`）会超长，
      //   而 putEntry 对超长 cue 是**硬拒绝** —— 不夹就等于把这条信号静默丢掉。
      cue: oneLine(sig.cue, CUE_MAX_CHARS),
      lesson: sig.lesson,
      evidence: {
        type: "audit",
        ref: [rec?.ts, rec?.session, rec?.action].filter((x) => x !== undefined).join("|"),
        rule: sig.rule,
        // 裁决一：上卡门槛按来源查。把来源名当场写下，免得以后靠 rule 反推。
        signalSource: ruleSource(sig.rule),
      },
      occurrences: 1,
      last_occurrence: sig.occurrence ?? now(),
    }, { source: "system" });
    if (r.ok) {
      await rebuildIndex(sig.scope);
      const e = await getEntry(id);
      if (e) {
        e.occurrences = 1;
        e.last_occurrence = sig.occurrence ?? now();
        await atomicWrite(entryPath(id), JSON.stringify(e, null, 2) + "\n");
      }
    }
    return { id, created: r.ok };
  };

  /**
   * 反例：某条 entry 教"用 find_text 找 X"，现在 X 找不到了 → -1。
   * ★ 只在**这条曾经命中过**时才算反例（last_hit 非空）；
   *   从没找到过的猜测失败不扣分，否则一次窗口切换就能把整张入口图清空。
   */
  const counterexampleFor = async (name, session) => {
    const all = await listEntries({});
    let n = 0;
    for (const e of all) {
      if (e.kind !== "entry" && e.kind !== "element" && e.kind !== "recipe") continue;
      if (e.state !== "active") continue;
      if (!String(e.lesson ?? "").toLowerCase().includes(String(name).toLowerCase())) continue;
      if (e.last_hit === null || e.last_hit === undefined) continue;
      const r = await vote(e.id, -1, `counterexample: find_text("${name}") 没找到（session ${session}）`, "system");
      if (r.ok) n++;
    }
    return n;
  };

  /** 串行化观察链：保证打转判定看到的顺序与真实调用顺序一致。 */
  const observe = (rec) => {
    observeChain = observeChain.then(() => observeNow(rec).catch((e) => {
      warn(`信号提取失败(不影响工具): ${e?.message ?? e}`);
    }), () => undefined);
    return observeChain;
  };

  // ── 统计（报告/自检用）────────────────────────────────────────────────
  const stats = async () => {
    const all = await listEntries({});
    const by = (k) => all.reduce((m, e) => { m[e[k]] = (m[e[k]] ?? 0) + 1; return m; }, {});
    const manifest = await loadManifest();
    let indexFiles = [];
    try { indexFiles = (await readdir(dirs.index)).filter((n) => n.endsWith(".md")); } catch { /* ignore */ }
    return {
      root,
      total: all.length,
      byKind: by("kind"),
      byTier: by("tier"),
      byState: by("state"),
      byScope: by("scope"),
      // 旧字段计数：2026-11-24 起不再写 unverified，这两个数只是"历史数据里还剩多少条"。
      // 改名是为了让 cu_memory stats 的返回值里不再出现判断词（原则二）。
      legacyUnverified: all.filter((e) => e.unverified).length,
      cardEligible: all.filter((e) => e.state === "active" && e.tier !== "candidate" && cardEligible(e)).length,
      manifest,
      snapshots: await listSnapshots(),
      indexFiles,
    };
  };

  /** 清空整个记忆库（只给测试/重置用，正常流程永远不删条目）。 */
  const destroy = async () => {
    try { await rm(root, { recursive: true, force: true }); fingerprintCache = null; recentBySession.clear(); return true; }
    catch { return false; }
  };

  return {
    root, dirs, files,
    ensureDirs, loadManifest, saveManifest,
    getEntry, listEntries, putEntry, deleteEntry, rebuildIndex, rebuildAll,
    // ★ 2026-12-02 · perf-1：条目列表缓存的自检读数（只读，给测试/报告证明"没读盘"）
    cacheStats,
    updateWorking, getWorking, clearWorking,
    vote, promote,
    recall, coreCard,
    memoryDirectory, scopeHint,
    observe, observeFingerprint,
    ingestScan,
    commit, recover, listSnapshots,
    appendReview, detectReview, reviewCount,
    stats, destroy,
    extractSignals,
  };
}

export default {
  createMemoryStore, memoryRoot, makeId, normName, extractSignals, estimateTokens,
  signalSourceOf, ruleSource,
};
