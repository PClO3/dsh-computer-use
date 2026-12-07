// cu-struct.js — 「点击前后结构对比」的纯函数（不碰 IO、不碰 UIA、不发输入）。
//
// 背景（任务单 A · P0-1）：12-03 模型点了选项，工具回报「画面没变化」，它分不清
//   「没点中」和「点中了但还没画出来」，于是重重点、换地方点，最后 F5 刷新，
//   用户已经答完的 7 道题全丢了。
//
// 这个模块只回答三个问题（数据来自 cu-uia.ps1 的枚举产物）：
//   1. 这个屏幕坐标落在哪个元素上？（hitAt）
//   2. 两次枚举之间，结构上变了什么？（diffSnapshots）
//   3. 怎么把变化压成一句话？（describeDiff）
//
// 数据形状（cu-uia.ps1 写出的 elements JSON）：
//   elements: [{ i, name, type, x, y, winHwnd, winName, ...(禁用时 enabled:false) }]
//   ux:       [[i, left, top, width, height, enabled(0/1), selected(-1/0/1), toggle(-1/0/1/2)], ...]
//             ↑ 内部字段，**不给模型看**（elements 的形状保持原样）
//   hostHwnd / hostRect: 这次枚举的是哪个窗口、窗口矩形
//
// 三态原则与 cu-vis.py / obsChanged 一致：
//   changed=true  = 确实看到了变化
//   changed=false = 两次都完整枚举、逐项比过，确实没变
//   changed=null  = 没查全/没数据 —— **不下结论**（绝不把"没证据"说成"没变化"）

/** 名字/类型归一化：折叠空白、去首尾、小写。只用于比较，不改输出。 */
export function normName(s) {
  return String(s ?? "").replace(/\s+/g, " ").trim().toLowerCase();
}

function num(v, d = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
}

function rectArea(r) {
  return Math.max(0, num(r?.w)) * Math.max(0, num(r?.h));
}

/**
 * 把一次枚举的 JSON 变成快照对象。
 * @param {object} json cu-uia.ps1 写出的文件内容
 * @returns {object} 快照（永远不抛）
 */
export function buildSnapshot(json) {
  const els = [];
  const uxRows = Array.isArray(json?.ux) ? json.ux : [];
  const byI = new Map();
  for (const row of uxRows) {
    if (Array.isArray(row) && row.length >= 5) byI.set(num(row[0], -1), row);
  }
  const raw = Array.isArray(json?.elements) ? json.elements : [];
  for (const e of raw) {
    const i = num(e?.i, 0);
    const row = byI.get(i) ?? null;
    const rect = row
      ? { l: num(row[1]), t: num(row[2]), w: num(row[3]), h: num(row[4]) }
      : null;
    els.push({
      i,
      name: String(e?.name ?? ""),
      type: String(e?.type ?? ""),
      // enabled 以 ux 为准（它是同一次读取的原始位）；没有 ux 时才看 elements 的
      // `enabled:false` 标记；两者都没有 ⇒ 按"可用"处理（缺字段 ≠ 禁用）。
      enabled: row && row.length >= 6 ? num(row[5], 1) !== 0 : e?.enabled !== false,
      selected: row && row.length >= 7 ? num(row[6], -1) : -1,
      toggle: row && row.length >= 8 ? num(row[7], -1) : -1,
      // 第 9 列（任务单 C 新增）：元素自己的原生窗口句柄，0 = 没有（Chromium 内容元素）。
      // 老数据只有 8 列 ⇒ 0，不影响任何既有判断。
      hwnd: row && row.length >= 9 ? num(row[8], 0) : 0,
      offscreen: e?.offscreen === true,
      rect,
      x: rect ? rect.l + rect.w / 2 : num(e?.x, 0),
      y: rect ? rect.t + rect.h / 2 : num(e?.y, 0),
    });
  }
  // ★ 2026-12-06（任务单 E）：-Find 的"视口外、没有坐标"命中（PS 的 unplaceable）——
  //   只用于"这个元素在不在"这类状态判断（cu_wait element / expect text），
  //   不参与点击命中、结构对比（rect 为 null，hitAt/diff 都会跳过）。
  for (const e of (Array.isArray(json?.unplaceable) ? json.unplaceable : [])) {
    els.push({
      i: 0,
      name: String(e?.name ?? ""),
      type: String(e?.type ?? ""),
      enabled: true,
      selected: -1,
      toggle: -1,
      hwnd: 0,
      offscreen: true,
      rect: null,
      x: 0,
      y: 0,
    });
  }
  const hostRect = Array.isArray(json?.hostRect) && json.hostRect.length === 4
    ? json.hostRect.map((v) => num(v))
    : null;
  return {
    ok: true,
    els,
    // complete 的含义：**这一屏的可交互元素都收进来了**（没被 OUT_CAP 截断、没跳过窗口）
    complete: json?.truncated !== true && json?.partial !== true,
    truncated: json?.truncated === true,
    partial: json?.partial === true,
    total: num(json?.totalInteractive, els.length),
    hostHwnd: num(json?.hostHwnd, 0),
    hostRect,
    enumMs: num(json?.enumMs, 0),
    scopeDesc: String(json?.scopeDesc ?? ""),
  };
}

/**
 * 屏幕坐标落在哪个元素上。
 * 规则：矩形包含该点的元素里取**面积最小**的（嵌套时更深的那个）；
 *       同面积时取树序靠后（i 更大）的。
 * ⚠️ 已知局限：扁平列表没有层级/z 序，**弹层盖住按钮时可能选到被盖住的按钮**。
 *    调用方另外用 UIA FromPoint 的 atPoint 做一次交叉核对（见 index.js），
 *    但 WinForms 里"没有 UIA peer 的 Panel"连 FromPoint 也看不出来 —— 报告里写明。
 * @returns {{kind:string, el?:object, candidates?:number, reason?:string, complete?:boolean}}
 *   kind: hit | disabled | none | none-incomplete | outside | unknown
 */
export function hitAt(snap, x, y) {
  if (!snap || snap.ok !== true) return { kind: "unknown", reason: "no-snapshot" };
  const hr = snap.hostRect;
  if (!hr) return { kind: "unknown", reason: "no-host-rect" };
  if (!(x >= hr[0] && y >= hr[1] && x < hr[0] + hr[2] && y < hr[1] + hr[3])) {
    return { kind: "outside", reason: "point-outside-window" };
  }
  if (!Array.isArray(snap.els) || snap.els.length === 0) {
    // 一个可交互元素都没有：更像画布/自绘界面，不能当成"那里是空白"
    return { kind: "unknown", reason: "empty-list", complete: snap.complete === true };
  }
  let best = null;
  let n = 0;
  for (const e of snap.els) {
    const r = e.rect;
    if (!r || !(r.w > 0) || !(r.h > 0)) continue;
    if (x >= r.l && y >= r.t && x < r.l + r.w && y < r.t + r.h) {
      n++;
      if (best === null
        || rectArea(r) < rectArea(best.rect)
        || (rectArea(r) === rectArea(best.rect) && e.i > best.i)) {
        best = e;
      }
    }
  }
  if (best === null) {
    return {
      kind: snap.complete === true ? "none" : "none-incomplete",
      reason: snap.truncated === true ? "truncated" : "no-element",
      complete: snap.complete === true,
    };
  }
  return {
    kind: best.enabled ? "hit" : "disabled",
    el: best,
    candidates: n,
  };
}

// ══════════════════════════════════════════════════════════════════════════
// 2026-12-06（任务单 E）：点前身份核对 / 同名候选挑最近
//   · elementsAtPoint：落点**包含**的所有元素（hitAt 只取最小那个；身份核对要多看一层，
//     点在小图标/文字上时，外层的按钮/链接也可能就是声明的目标）
//   · matchDeclaredTarget：声明名与元素名相等或互为子串（与 find_text 的匹配语义一致）
//   · pickNearestCandidate：只在「名字匹配的候选」里挑最近；两个差不多近就不猜
// 全部是纯函数，不碰 IO / UIA / 输入。
// ══════════════════════════════════════════════════════════════════════════

/** 「差不多近」的判据（写进报告）：两个候选到估计点的距离差
 *  ≤ max(32px, 0.25 × 最近距离) ⇒ 分不清、不许猜。
 *  32px 的来历：`_实验_估坐标准确度_20261205\report.md` 的 300/300 最近命中，
 *  误差中位 3.6 图像像素（1280 宽图 ×2.25 ≈ 8.1 物理 px），32px ≈ 4 倍中位误差。 */
export const TARGET_TIE_ABS_PX = 32;
export const TARGET_TIE_RATIO = 0.25;

/**
 * 落点底下**所有**矩形包含它的元素（面积小→大排序，最深的在前）。
 * 与 hitAt 的区别：hitAt 只回一个"落点判给谁"；身份核对需要看"这一点是不是落在
 * 声明的那个东西里面"，所以要把包含它的每一层都列出来。
 * @returns {{ok:boolean, els:Array, complete?:boolean, reason?:string}}
 */
export function elementsAtPoint(snap, x, y) {
  if (!snap || snap.ok !== true) return { ok: false, reason: "no-snapshot", els: [] };
  const hr = snap.hostRect;
  if (!Array.isArray(hr) || hr.length < 4) return { ok: false, reason: "no-host-rect", els: [] };
  if (!(x >= hr[0] && y >= hr[1] && x < hr[0] + hr[2] && y < hr[1] + hr[3])) {
    return { ok: false, reason: "outside", els: [] };
  }
  const els = [];
  for (const e of (Array.isArray(snap.els) ? snap.els : [])) {
    const r = e?.rect;
    if (!r || !(r.w > 0) || !(r.h > 0)) continue;
    if (x >= r.l && y >= r.t && x < r.l + r.w && y < r.t + r.h) els.push(e);
  }
  els.sort((a, b) => rectArea(a.rect) - rectArea(b.rect));
  return { ok: true, els, complete: snap.complete === true };
}

/**
 * 声明名 `declared` 与这堆元素里有没有"同一个"。
 * 判据与 hitVerdict / find_text 一致：归一后**相等**优先；否则互为子串也算
 * （「保存」vs「保存并关闭」这种格式差异不算点错）。
 * @returns {{matched:boolean, best:object|null, exact:boolean, seen:number}}
 */
export function matchDeclaredTarget(hits, declared) {
  const want = normName(declared);
  if (want === "") return { matched: false, best: null, exact: false, seen: 0 };
  let exact = null;
  let partial = null;
  let seen = 0;
  for (const e of (Array.isArray(hits) ? hits : [])) {
    const n = normName(e?.name);
    if (n === "") continue;
    seen++;
    if (n === want) { if (exact === null) exact = e; }
    else if (n.includes(want) || want.includes(n)) { if (partial === null) partial = e; }
  }
  const best = exact ?? partial;
  return { matched: best !== null, best, exact: exact !== null, seen };
}

/**
 * 在"名字匹配的候选"里挑离估计点最近的一个。
 * ★ 只做数学：调用方负责先把候选过滤成「可点 + 有坐标 + 名字匹配」。
 * @param {Array} cands [{x,y,name,type,i,...}]
 * @param {{x:number,y:number}|null} near 估计位置；null/非法 = 没有估计（按原顺序取第一个）
 * @returns {{pick:object|null, ambiguous:boolean, ranked:Array, d1:number|null,
 *            d2:number|null, tieBand:number|null, reason:string}}
 */
export function pickNearestCandidate(cands, near) {
  const list = (Array.isArray(cands) ? cands : [])
    .filter((c) => Number.isFinite(c?.x) && Number.isFinite(c?.y))
    .map((c) => ({ ...c }));
  if (list.length === 0) {
    return { pick: null, ambiguous: false, ranked: [], d1: null, d2: null, tieBand: null, reason: "empty" };
  }
  if (!near || !Number.isFinite(near.x) || !Number.isFinite(near.y)) {
    return {
      pick: list[0], ambiguous: false,
      ranked: list.map((c, k) => ({ ...c, dist: null, rank: k })),
      d1: null, d2: null, tieBand: null, reason: "no-near",
    };
  }
  const ranked = list
    .map((c) => ({ ...c, dist: Math.hypot(c.x - near.x, c.y - near.y) }))
    .sort((a, b) => (a.dist - b.dist) || (Number(a.i) || 0) - (Number(b.i) || 0));
  if (ranked.length === 1) {
    return { pick: ranked[0], ambiguous: false, ranked, d1: ranked[0].dist, d2: null, tieBand: null, reason: "single" };
  }
  const d1 = ranked[0].dist;
  const d2 = ranked[1].dist;
  const tieBand = Math.max(TARGET_TIE_ABS_PX, TARGET_TIE_RATIO * d1);
  const ambiguous = (d2 - d1) <= tieBand;
  return {
    pick: ambiguous ? null : ranked[0], ambiguous, ranked, d1, d2, tieBand,
    reason: ambiguous ? "tie" : "nearest",
  };
}

function keyOf(e) {
  return normName(e.type) + "\u0000" + normName(e.name);
}

function brief(e) {
  return { name: e.name, type: e.type };
}

/** 同名同类型的元素可能有多条：按位置排序后逐条配对，避免张冠李戴。 */
function groupByKey(snap) {
  const m = new Map();
  for (const e of snap.els) {
    const k = keyOf(e);
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(e);
  }
  for (const list of m.values()) {
    list.sort((a, b) => (num(a.rect?.t) - num(b.rect?.t))
      || (num(a.rect?.l) - num(b.rect?.l))
      || (a.i - b.i));
  }
  return m;
}

function stateText(e, field, from, to) {
  if (field === "enabled") return `${e.name || e.type}${to ? "变可用" : "变禁用"}`;
  if (field === "selected") return `${e.name || e.type}${to ? "被选中" : "取消选中"}`;
  if (field === "toggle") {
    if (to === 2) return `${e.name || e.type}变半选`;
    return `${e.name || e.type}${to ? "被勾选" : "取消勾选"}`;
  }
  return `${e.name || e.type}状态变了`;
}

/**
 * 两次快照的结构差异。
 * @returns {{changed:(boolean|null), complete:boolean, added:Array, removed:Array,
 *            states:Array, moved:number, counts:object, reason?:string}}
 */
export function diffSnapshots(a, b) {
  const empty = { changed: null, complete: false, added: [], removed: [], states: [], moved: 0, counts: { before: 0, after: 0 } };
  if (!a || !b || a.ok !== true || b.ok !== true) return { ...empty, reason: "no-snapshot" };
  const A = groupByKey(a);
  const B = groupByKey(b);
  const added = [];
  const removed = [];
  const states = [];
  let moved = 0;
  for (const [k, bl] of B) {
    const al = A.get(k) ?? [];
    for (let i = 0; i < bl.length; i++) {
      const be = bl[i];
      const ae = al[i];
      if (!ae) { added.push(brief(be)); continue; }
      if (ae.enabled !== be.enabled) {
        states.push({ name: be.name, type: be.type, field: "enabled", from: ae.enabled, to: be.enabled });
      }
      if (ae.selected >= 0 && be.selected >= 0 && ae.selected !== be.selected) {
        states.push({ name: be.name, type: be.type, field: "selected", from: ae.selected, to: be.selected });
      }
      if (ae.toggle >= 0 && be.toggle >= 0 && ae.toggle !== be.toggle) {
        states.push({ name: be.name, type: be.type, field: "toggle", from: ae.toggle, to: be.toggle });
      }
      if (ae.rect && be.rect) {
        const dx = (be.rect.l + be.rect.w / 2) - (ae.rect.l + ae.rect.w / 2);
        const dy = (be.rect.t + be.rect.h / 2) - (ae.rect.t + ae.rect.h / 2);
        if (Math.abs(dx) >= 4 || Math.abs(dy) >= 4) moved++;
      }
    }
    for (let i = bl.length; i < al.length; i++) removed.push(brief(al[i]));
  }
  for (const [k, al] of A) {
    if (B.has(k)) continue;
    for (const e of al) removed.push(brief(e));
  }
  const complete = a.complete === true && b.complete === true;
  const any = added.length + removed.length + states.length + moved;
  return {
    changed: any > 0 ? true : (complete ? false : null),
    complete,
    added: added.slice(0, 5),
    removed: removed.slice(0, 5),
    states: states.slice(0, 6),
    moved,
    counts: { before: a.els.length, after: b.els.length },
    ...(any > 0 ? {} : { reason: complete ? "equal" : "incomplete" }),
  };
}

/**
 * 把差异压成一句话（给模型看）。changed!==true 时返回空串。
 * 长度上限 160 字：这只是回执的一句，不能变成第二份清单。
 */
export function describeDiff(d) {
  if (!d || d.changed !== true) return "";
  const bits = [];
  if (d.added.length > 0) {
    bits.push(`新出现${d.added.map((e) => `「${e.name || e.type}」`).join("")}`);
  }
  if (d.removed.length > 0) {
    bits.push(`消失了${d.removed.map((e) => `「${e.name || e.type}」`).join("")}`);
  }
  if (d.states.length > 0) {
    bits.push(d.states.map((s) => stateText(s, s.field, s.from, s.to)).join("、"));
  }
  if (d.moved > 0) bits.push(`${d.moved} 个控件位置变了`);
  const s = bits.join("；");
  return s.length > 160 ? s.slice(0, 159) + "…" : s;
}

// ══════════════════════════════════════════════════════════════════════════
// 2026-12-05（任务单 C）：遮挡判定 / 事件解析的纯函数
//   · applyPointProbe：把 cu-uia.ps1 的 pointProbe 盖到 hitAt 的落点上
//   · describeCover：把 coverBy 说成人话（窗口 vs 浮层，必须分清）
//   · parseWatchEvents / pickEvent / eventDelayMs：把常驻回的事件行解析成
//     「收到了什么、点击后多久」。
// ══════════════════════════════════════════════════════════════════════════

/**
 * 把 pointProbe 的覆盖结论盖到 hitAt 的落点上。
 * kind 只会变成 "window" / "overlay"；其它情况原样返回（不改变 hit/disabled/none）。
 * @param {object} hit hitAt 的返回
 * @param {object} probe cu-uia.ps1 的 pointProbe
 * @returns {object}
 */
export function applyPointProbe(hit, probe) {
  const h = hit && typeof hit === "object" ? hit : {};
  const p = probe && typeof probe === "object" ? probe : null;
  if (!p) return h;
  const kind = String(p.coverKind ?? "unknown");
  if (kind !== "window" && kind !== "overlay") return h;
  const by = p.coverBy && typeof p.coverBy === "object" ? p.coverBy : {};
  return {
    ...h,
    kind,
    cover: {
      kind,
      how: String(p.coverHow ?? ""),
      hwnd: num(by.hwnd, 0),
      name: String(by.name ?? ""),
      title: String(by.title ?? ""),
      type: String(by.type ?? ""),
      class: String(by.class ?? ""),
      rect: Array.isArray(by.rect) ? by.rect.map((v) => num(v)) : null,
    },
  };
}

/**
 * 覆盖者说成人话。区分"另一个窗口"和"同窗口浮层"——这两句模型接下来要做的事不同。
 * @param {object} cover applyPointProbe 产出的 cover
 * @returns {string}
 */
export function describeCover(cover) {
  if (!cover) return "";
  const isWindow = cover.kind === "window";
  const nm = String(cover.title || cover.name || "").trim();
  const cls = String(cover.class || "").trim();
  const label = nm
    ? `「${nm.slice(0, 60)}」`
    : (cls ? `（${cls.slice(0, 40)}）` : "（无名称）");
  return isWindow ? `另一个窗口${label}` : `同窗口的浮层${label}`;
}

/**
 * 解析常驻回的事件行（C# 用 \u0001 分隔）。
 * 行格式：kind \u0001 eventId \u0001 name \u0001 type \u0001 native \u0001 rid \u0001 depth \u0001 ticks [\u0001 old \u0001 new]
 * @param {string[]} lines
 * @returns {Array<object>}
 */
export function parseWatchEvents(lines) {
  const out = [];
  for (const line of Array.isArray(lines) ? lines : []) {
    if (typeof line !== "string") continue;
    const p = line.split("\u0001");
    if (p.length < 8) continue;
    out.push({
      kind: p[0],
      eventId: p[1],
      name: p[2],
      type: String(p[3] ?? "").replace(/^ControlType\./, ""),
      native: num(p[4], 0),
      rid: p[5],
      depth: num(p[6], 0),
      ts: num(p[7], 0),
      oldValue: p[8] ?? "",
      newValue: p[9] ?? "",
    });
  }
  out.sort((a, b) => (a.ts - b.ts) || (a.depth - b.depth));
  return out;
}

/**
 * 取第一条事件并说成人话。没有事件返回 null。
 * @param {Array<object>} events parseWatchEvents 的结果
 * @returns {object|null}
 */
export function pickEvent(events) {
  const ev = Array.isArray(events) && events.length > 0 ? events[0] : null;
  if (!ev) return null;
  let text = "";
  if (ev.kind === "invoked") text = "按钮被调用（Invoked）";
  else if (ev.kind === "selected") text = "选项被选中（ElementSelected）";
  else if (ev.kind === "toggle") {
    const on = String(ev.newValue) === "1" || String(ev.newValue).toLowerCase() === "on";
    text = on ? "勾选状态变成已勾选（ToggleState）" : "勾选状态变成未勾选（ToggleState）";
  } else text = "元素事件";
  return { ...ev, text };
}

/**
 * 事件时间（C# DateTime.UtcNow.Ticks）→ 距点击的毫秒数；取不到返回 null。
 * @param {object} ev
 * @param {number} clickEpochMs 点击开始时的 Date.now()
 * @returns {number|null}
 */
export function eventDelayMs(ev, clickEpochMs) {
  const ts = num(ev?.ts, 0);
  const click = num(clickEpochMs, 0);
  if (!(ts > 0) || !(click > 0)) return null;
  // 0001-01-01 → 1970-01-01 的毫秒数
  const evMs = ts / 10000 - 62135596800000;
  const d = Math.round(evMs - click);
  return d >= 0 ? d : 0;
}

