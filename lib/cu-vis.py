# cu-vis.py - 「这一步动作有没有改变界面」的**画面级**证据。
#
# 背景（任务单 D4）：cu-act.py 原来只比前台窗口标题和窗口集合 —— 网页内部的
# 点击/输入/滚动一律判「没变」（实测 1,449 条动作 1,382 条 false），
# 于是空转检测（spin）拿不到证据，模型也收不到「点了没反应」的提示。
#
# 本模块只做两件事，都不抢焦点、不置顶、不移动鼠标：
#   1. grab(hwnd)     用 PrintWindow(PW_RENDERFULLCONTENT) 把**指定窗口**画到内存
#                     DIB 上再缩成小缩略图 —— 被其它窗口遮挡也能截，且不打扰用户。
#   2. compare(a, b)  两张缩略图逐像素求差，按「超过阈值的像素占比」判有没有变。
#
# 三态（与 index.js 的 obsChanged 语义一致）：
#   变了 → changed=True；确实没变 → changed=False；**取不到画面/截出全黑 → changed=None**
#   「没截到」不等于「没变化」，这一条不能退让。
#
# 阈值为什么这么定（见 evidence\d4\measure.txt 的实测）：
#   缩略图先把画面按 reduce 平均成 ~320 宽，块内噪声被摊薄；
#   再要求 |Δ| ≥ PIX 的像素占到 FRAC 以上才算「变了」——
#   光标/插入符闪烁只动一两像素，占比远低于 FRAC，不会误报；
#   弹窗、输入、滚动这类真实变化动的是成片像素，远超 FRAC。
#   ⚠️ A10 负对照要能"把阈值改成任何像素都算变"：设 CU_VIS_PIX=0 / CU_VIS_FRAC=0 即可。
import ctypes
import ctypes.wintypes as wt
import os
import time

u32 = ctypes.WinDLL("user32", use_last_error=True)
g32 = ctypes.WinDLL("gdi32", use_last_error=True)

# 坐标必须是**物理像素**（cu_act 的 x/y 就是物理像素）。cu-act.py 已经先设过一次，
# 这里是给"单独 import 本模块"的场景（测量脚本 / 将来的其它调用方）补上；重复设置无副作用。
try:
    u32.SetProcessDPIAware.restype = wt.BOOL
    u32.SetProcessDPIAware()
except Exception:                                   # noqa: BLE001
    pass

u32.GetWindowRect.argtypes = [wt.HWND, ctypes.POINTER(wt.RECT)]
u32.GetWindowRect.restype = wt.BOOL
u32.GetClientRect.argtypes = [wt.HWND, ctypes.POINTER(wt.RECT)]
u32.IsWindow.argtypes = [wt.HWND]
u32.IsWindow.restype = wt.BOOL
u32.IsIconic.argtypes = [wt.HWND]
u32.IsIconic.restype = wt.BOOL
u32.GetWindowDC.argtypes = [wt.HWND]
u32.GetWindowDC.restype = wt.HDC
u32.ReleaseDC.argtypes = [wt.HWND, wt.HDC]
u32.PrintWindow.argtypes = [wt.HWND, wt.HDC, wt.UINT]
u32.PrintWindow.restype = wt.BOOL

g32.CreateCompatibleDC.argtypes = [wt.HDC]
g32.CreateCompatibleDC.restype = wt.HDC
g32.CreateCompatibleBitmap.argtypes = [wt.HDC, ctypes.c_int, ctypes.c_int]
g32.CreateCompatibleBitmap.restype = wt.HBITMAP
g32.SelectObject.argtypes = [wt.HDC, wt.HGDIOBJ]
g32.SelectObject.restype = wt.HGDIOBJ
g32.DeleteObject.argtypes = [wt.HGDIOBJ]
g32.DeleteDC.argtypes = [wt.HDC]
g32.GetBitmapBits.argtypes = [wt.HBITMAP, ctypes.c_long, ctypes.c_void_p]
g32.GetBitmapBits.restype = ctypes.c_long

PW_RENDERFULLCONTENT = 0x00000002

THUMB_W = int(os.environ.get("CU_VIS_THUMB_W", "320") or 320)
PIX_THR = int(os.environ.get("CU_VIS_PIX", "12") or 0)
FRAC_THR = float(os.environ.get("CU_VIS_FRAC", "0.0005") or 0.0)


def _thresh_note() -> dict:
    return {"pixThr": PIX_THR, "fracThr": FRAC_THR, "thumbW": THUMB_W}


def _to_thumb(raw: bytes, w: int, h: int):
    """BGRA 原始位图 → 灰度缩略图（宽 ~THUMB_W）。全程 C 代码，不走 Python 循环。"""
    from PIL import Image
    img = Image.frombuffer("RGB", (w, h), raw, "raw", "BGRX", 0, 1)
    # 先按整数块平均缩小（快），再压到 THUMB_W 宽；块平均正好把一两个像素的
    # 光标闪烁摊薄，不至于在缩略图上留下孤立的强差值。
    f = max(1, int(min(w, h) // 240))
    if f > 1:
        img = img.reduce(f)
    tw, th = img.size
    if tw > THUMB_W:
        th = max(1, int(round(th * THUMB_W / float(tw))))
        img = img.resize((THUMB_W, th), Image.BOX)
    return img.convert("L")


def grab(hwnd: int) -> dict:
    """截**指定窗口**的一帧。不抢焦点、不置顶；被遮挡也照样能截（PrintWindow 自绘）。"""
    out = {"ok": False}
    t0 = time.perf_counter()
    try:
        if not hwnd:
            out["err"] = "no-hwnd"
            return out
        if not u32.IsWindow(hwnd):
            out["err"] = "window-gone"
            return out
        r = wt.RECT()
        if not u32.GetWindowRect(hwnd, ctypes.byref(r)):
            out["err"] = "GetWindowRect-failed"
            return out
        w, h = int(r.right - r.left), int(r.bottom - r.top)
        if w <= 0 or h <= 0:
            out["err"] = f"bad-rect {w}x{h}"
            return out
        if w * h > 40_000_000:                      # 4K 以上的巨型窗口：不值得为它花时间
            out["err"] = f"too-big {w}x{h}"
            return out
        hdc_screen = u32.GetWindowDC(hwnd) or g32.CreateCompatibleDC(None)
        hdc = g32.CreateCompatibleDC(hdc_screen)
        bmp = g32.CreateCompatibleBitmap(hdc_screen, w, h)
        if not bmp:
            g32.DeleteDC(hdc)
            out["err"] = "CreateCompatibleBitmap-failed"
            return out
        old = g32.SelectObject(hdc, bmp)
        try:
            ok = u32.PrintWindow(hwnd, hdc, PW_RENDERFULLCONTENT)
            if not ok:                              # 老窗口不认这个 flag，退回 0
                ok = u32.PrintWindow(hwnd, hdc, 0)
            if not ok:
                out["err"] = "PrintWindow-failed"
                return out
            buf = ctypes.create_string_buffer(w * h * 4)
            g32.GetBitmapBits(int(bmp), w * h * 4, buf)
            thumb = _to_thumb(buf.raw, w, h)
        finally:
            g32.SelectObject(hdc, old)
            g32.DeleteObject(bmp)
            g32.DeleteDC(hdc)
            if hdc_screen:
                u32.ReleaseDC(hwnd, hdc_screen)
        # 全黑 = 没渲染出来（最小化 / 显卡拒绘 / 锁屏）→ 这是"没证据"，不是"没变化"
        ext = thumb.getextrema()
        if ext[0] == 0 and ext[1] == 0:
            out["err"] = "all-black"
            return out
        out.update(ok=True, thumb=thumb, w=w, h=h, thumbSize=thumb.size,
                   extrema=ext, ms=int((time.perf_counter() - t0) * 1000))
    except Exception as e:                          # noqa: BLE001 取画面失败绝不抛
        out["err"] = f"{type(e).__name__}: {e}"
    finally:
        out.setdefault("ms", int((time.perf_counter() - t0) * 1000))
    return out


def compare(a: dict, b: dict) -> dict:
    """两张 grab() 结果 → 三态判定。任何一边没截到就返回 changed=None。"""
    from PIL import Image, ImageChops
    t0 = time.perf_counter()
    res = {"changed": None, **_thresh_note()}
    try:
        if not a or not a.get("ok") or not b or not b.get("ok"):
            res["reason"] = (a or {}).get("err") or (b or {}).get("err") or "no-frame"
            res["ms"] = int((time.perf_counter() - t0) * 1000)
            return res
        ta, tb = a["thumb"], b["thumb"]
        if tb.size != ta.size:                      # 窗口被缩放/最大化过：拉到同一尺寸再比
            tb = tb.resize(ta.size, Image.BOX)
        d = ImageChops.difference(ta, tb)
        hist = d.histogram()
        npix = ta.size[0] * ta.size[1]
        dpix = sum(hist[PIX_THR:]) if PIX_THR > 0 else npix - hist[0]
        frac = dpix / float(npix) if npix else 0.0
        res.update(changed=bool(dpix > 0 and frac >= FRAC_THR),
                   dpix=dpix, npix=npix, frac=round(frac, 6),
                   maxDelta=d.getextrema()[1])
    except Exception as e:                          # noqa: BLE001
        res.update(changed=None, reason=f"{type(e).__name__}: {e}")
    res["ms"] = int((time.perf_counter() - t0) * 1000)
    return res


def target_hwnd(a: dict, fg_hwnd: int) -> int:
    """这一条动作该看哪个窗口：点/拖看坐标底下那个顶层窗口，其余看前台窗口。"""
    try:
        if a.get("action") in ("click", "double_click", "right_click", "move", "drag"):
            x, y = a.get("x"), a.get("y")
            if isinstance(x, int) and isinstance(y, int):
                w = u32.WindowFromPoint(wt.POINT(x, y))
                if w:
                    root = u32.GetAncestor(w, 2) or w     # GA_ROOT
                    if u32.IsWindow(root):
                        return int(root)
        return int(fg_hwnd or 0)
    except Exception:                               # noqa: BLE001
        return int(fg_hwnd or 0)


# ── 三帧法：基线 / 动作前 / 动作后 ───────────────────────────────────────────
# 为什么多拍一张基线：**会动的画面不能当证据**。实测微信窗口 8/8 次比较都"变了"
# （循环动画，差异像素稳定在 0.26%），若只拍两帧，这种窗口上每一个动作都会被判 true，
# 空转检测照样失效 —— 只是从"永远 false"换成"永远 true"。
# 所以先拍两帧自比：基线就判"变了" → 这块窗口本来就在动 → 返回「没证据」(None)，
# 让窗口级证据和"不知道"各自承担该承担的，而不是硬猜。
SETTLE = os.environ.get("CU_VIS_SETTLE", "1") != "0"

# 动作后等多久再拍"后帧"：实测 Chrome 的滚动是**平滑滚动**，滚轮事件返回时画面还没动；
#   在 0ms 立刻 PrintWindow 会拿到上一帧（量到 frac=0.0 → 滚动永远判"没变"）。
#   等 40ms 就能看到，等 90ms 画面基本定型。
#   ⚠️ 这个延迟不是"补偿误差"，是 **Chrome 合成线程的必须**：不等就是错的。
AFTER_MS = int(os.environ.get("CU_VIS_AFTER_MS", "50") or 0)

# 「小变化要复核」：差异很小（< CONFIRM_FRAC）时再拍一张，**必须仍然不同**才算变了。
#   为什么：页面刚装载完、或者某个元素刚失焦时，会有一类"一次性瞬变"——字体重新栅格化、
#   滚动条淡出、焦点框一闪 —— 实测能到 0.09%~0.7%，足以顶过阈值，但人根本不觉得界面变了。
#   真实变化（打字、弹窗、滚动）是**留在画面上**的，隔 70ms 再看还在。
#   代价：只有"小变化"才多花一次截图 + 70ms，大变化不受影响。
CONFIRM_MS = int(os.environ.get("CU_VIS_CONFIRM_MS", "50") or 0)
CONFIRM_FRAC = float(os.environ.get("CU_VIS_CONFIRM_FRAC", "0.01") or 0.0)

# 排查用：设了 CU_VIS_DUMP=<目录> 就把每次比较的两帧和差掩码落盘（默认关，不产生任何 I/O）。
DUMP_DIR = os.environ.get("CU_VIS_DUMP", "")
_DUMP_N = [0]


def _dump(tag: str, a, b) -> None:
    try:
        if not DUMP_DIR:
            return
        from PIL import ImageChops
        os.makedirs(DUMP_DIR, exist_ok=True)
        n = f"{os.getpid()}-{_DUMP_N[0]}"      # 每个动作是独立进程，光靠序号会互相覆盖
        _DUMP_N[0] += 1
        a["thumb"].save(os.path.join(DUMP_DIR, f"{n}-{tag}-a.png"))
        b["thumb"].save(os.path.join(DUMP_DIR, f"{n}-{tag}-b.png"))
        d = ImageChops.difference(a["thumb"], b["thumb"])
        d.point(lambda v: 255 if v >= PIX_THR else 0).save(os.path.join(DUMP_DIR, f"{n}-{tag}-d.png"))
    except Exception:                               # noqa: BLE001
        pass


def watch_start(hwnd: int) -> dict:
    """动作前：拍基线帧 + 动作前帧（两帧相隔一次截图的时间，~50–80ms）。"""
    t0 = time.perf_counter()
    f1 = grab(hwnd)
    f2 = grab(hwnd) if SETTLE else f1
    return {"hwnd": hwnd, "f1": f1, "f2": f2, "t0": t0}


def watch_finish(st: dict, delay_ms: int = None) -> dict:
    """动作后：等 delay_ms 再补拍一帧并给出三态。返回的 ms 是"这一步动作因此多花的时间"。"""
    if not st:
        return {"changed": None, "reason": "no-watch", "ms": 0}
    cost = 0
    try:
        d = AFTER_MS if delay_ms is None else int(delay_ms)
        if d > 0:
            time.sleep(d / 1000.0)
            cost += d
        f1, f2 = st.get("f1") or {}, st.get("f2") or {}
        cost += int(f1.get("ms") or 0) + int(f2.get("ms") or 0)

        if SETTLE:
            pre = compare(f1, f2)
            cost += int(pre.get("ms") or 0)
            if pre.get("changed") is True:          # 画面本来就在动 → 不可作为证据
                return {"changed": None, "reason": "unstable",
                        "preFrac": pre.get("frac"), **_thresh_note(), "ms": cost}
            if pre.get("changed") is None:
                return {"changed": None, "reason": pre.get("reason") or "no-frame",
                        **_thresh_note(), "ms": cost}
        after = grab(st["hwnd"])
        cost += int(after.get("ms") or 0)
        res = compare(f2, after)
        _dump("act", f2, after)
        cost += int(res.get("ms") or 0)
        changed = res.get("changed")
        # 小变化复核：瞬变（字体重新栅格化 / 滚动条淡出 / 焦点框一闪）扛不过第二眼
        if changed is True and CONFIRM_FRAC > 0 and (res.get("frac") or 0) < CONFIRM_FRAC and CONFIRM_MS >= 0:
            time.sleep(CONFIRM_MS / 1000.0)
            cost += CONFIRM_MS
            again = grab(st["hwnd"])
            cost += int(again.get("ms") or 0)
            res2 = compare(f2, again)
            cost += int(res2.get("ms") or 0)
            _dump("confirm", f2, again)
            changed = res2.get("changed")
            if changed is False:
                out_reason = "transient"
            else:
                out_reason = None
            res = {**res2, "frac": res2.get("frac"), "firstFrac": res.get("frac")}
            out = {"changed": changed, "frac": res.get("frac"),
                   "firstFrac": res.get("firstFrac"),
                   **_thresh_note(), "ms": cost,
                   "hwnd": st["hwnd"], "w": f2.get("w"), "h": f2.get("h")}
            if out_reason:
                out["reason"] = out_reason
            if changed is None:
                out["reason"] = res.get("reason") or "no-frame"
            return out
        out = {"changed": changed, "frac": res.get("frac"),
               **_thresh_note(), "ms": cost,
               # 截的是哪个窗口 + 多大 —— 排查"量错窗口"时唯一能对上的线索
               "hwnd": st["hwnd"], "w": f2.get("w"), "h": f2.get("h")}
        if changed is None:
            out["reason"] = res.get("reason") or "no-frame"
        return out
    except Exception as e:                          # noqa: BLE001
        return {"changed": None, "reason": f"{type(e).__name__}: {e}", "ms": cost}

