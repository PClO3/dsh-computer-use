# dsh-cu-n1 · computer-use 三件套

给 dsh 一双眼睛和一双手(Windows 桌面路径)。靠 **SoM 编号定位**绕开模型的 grounding 短板(模型说"点几号"，不猜像素坐标)；模型侧用任意具备视觉能力的模型即可，本项目针对 DeepSeek / GLM 系列做过调优。

| 工具 | 作用 | 要点 |
|---|---|---|
| `cu_screenshot` | 截主屏，PNG 直接回传模型(走 dsh attachments 服务，同内置 `read_image` 机制) | `som:true` 同时枚举可交互元素(UIA)，叠加编号徽章并返回清单;**枚举范围由 `scope` 决定**：`foreground`(默认，前台窗口) / `taskbar`(任务栏——点开始菜单、任务栏图标用这个) / `desktop`(整个桌面，兜底)。**`find` 按名字过滤清单**（如 `find="保存"`，把 ~800 token 的清单压到几十；**一个都没匹配到会如实报 0**，不会假装清单本来就空）。**扫描上限 5000（安全阀）、输出上限 60；被截断时会明说「本范围至少 N 个可交互元素」（收满 60 就早退、没数完，所以只给下界，`totalInteractiveLowerBound:true`）**，并提示"没编号的元素图上看得见，可直接看图估位置点击"**;UIA 失败/太慢自动降级普通截图(somDegraded)。**默认降采样到 1280 宽**(`maxWidth` 可调，传 0 = 原分辨率)：实测 2880×1800 全屏走 provider 计费是 962 视觉 token，降到 1024 宽只剩 **418**(省 57%)、降到默认的 1280 宽是 **642**(省 33%)——**不主动降就一定吃满 provider 的单图 token 上限**，理由见 `ROADMAP-VERIFY.md` §2.1。⚠️ 本行的 token 数字已于 2026-10-15 更正（见 `ROADMAP-VERIFY.md` §D3）；**枚举范围的静默降级 bug 已于同日修复**（见 §D6），并新增 `scope` 参数与可见截断（见 §D7）|
| `cu_act` | 一次鼠标/键盘动作:click / double_click / right_click / type / key / scroll / move / drag / **focus_dsh** | 坐标用物理像素;`element:N` 自动取 SoM 编号中心;**`find_text:"微信"` = 按名字找目标再点它（见下）**;中文 type 走剪贴板粘贴;每次移动类动作后自检鼠标真实到位(防受限令牌静默失败);`focus_dsh` 把 dsh 主界面带回前台(汇报前必调)。**点击后带回执**：点到了谁（名字/类型/可用/禁用/点空）+ 界面结构变了什么（谁被选中/谁变可用/谁消失）；「暂时没看到变化」会建议用 `cu_wait` 等，而不是让你重复点（见 §「点击回执」） |
| `cu_vis` | 开关 `cu_act` 的**画面级比对**（`obs.vis`）:`action: on / off / status`，`scope: session(默认) / all` | 优先级 **环境变量 `CU_VIS=0\|1`（硬开关）> 会话设置 > 全局设置 > 默认开**；`all` 写 `~/.dsh/storages/cu-n1/vis.json`（跨会话、跨重启）——**必须先问用户**（按用户要求不做技术拦截）；只有 click / double_click / right_click / type / key / scroll / drag 才拍，move、focus_dsh 不拍（省 ~330ms）；`obsChanged` 三态读法：true=画面**有反应**（不代表任务达成）/ false=窗口级与画面级**都**明确没变 / undefined=画面在动或截不到，**不下结论** |
| `cu_probe` | **只读**查询，永不改状态:`windows`(窗口清单/标题/进程/位置) / `processes` / `screen` / `pixel` / `file_tail` / `dir` / **`clickable`** / **`find`** | 用它替代"为了看一眼而写一段 Python";⚠️受限令牌下进程枚举会被系统过滤，返回里带告诫字段。**`find` 按名字找可点击元素，不截图、不发图，只回坐标**（见下） |
| `cu_wait` | 等条件成立(pixel 变色 / window 出现 / file 出现消失 / **element 元素状态** / **time 纯等待**)，替代写死 `time.sleep` 干等 | 轮询在 Python 侧**一次进程内**完成，不反复起进程;命中即返回，超时返回 `ok:false` 而不抛错;`timeout_ms` **必填** 1~1200000（20 分钟）;**`condition:"element"`** 等某个元素 `appear / gone / enabled / disabled / selected / unselected`（`name` 是名字子串；走 UIA 枚举，默认 400ms 一轮）；**`condition:"time"` = 受管的 sleep**，只睡 `timeout_ms`、不判断条件（等视频播完/等冷却用它，别再拿假条件凑） |
| **（护栏）** | `lib/cu-guard.py` + `cu-guard.policy.json`:cu_act 注入前的**输入目标护栏** + **全局热键黑名单** | 管理员窗口/任务管理器/终端/设置等一律不许碰;热键拦 `win+r/l/x/i`、`ctrl+shift+esc`、`ctrl+shift+enter`、`ctrl+alt+del`;**装不上就拒绝执行**(fail-closed) |

### `cu_act(find_text="微信")` — 按名字点，**找不到就说"没找到"**（2026-10-16 新增）

**解决什么**：模型经常"知道它叫微信，但不知道坐标"。以前只能
`cu_probe(kind="find")` 先查、再由**模型自己决定**要不要点 —— 那个"决定"插件管不着，
实测出现过模型拿**上一次的 SoM 编号**去点（旧位置）的静默点错。

现在把"找 → 点"合成一步：

```jsonc
cu_act(action="double_click", find_text="微信")                       // 找到就双击它
cu_act(action="click", find_text="保存", find_scope="taskbar")        // 在任务栏范围里找
cu_act(actions=[{action:"click", find_text:"开始"},
                {action:"type", text:"记事本"}])                      // 批量里也能混用
```

**行为（都有断言守着）**：

| 情形 | 行为 |
|---|---|
| 找到了 | 用**元素中心坐标**执行，返回里回传 `foundText` / `foundType` / `foundAt`（重名时这是唯一能发现点错的地方） |
| **一个都没找到** | **不抛错** —— 返回 `ok:false` + `notFound:true`，说明里写清「**没有点任何东西**」并给三条下一步建议（换关键词／换 `find_scope`／`cu_screenshot` 看一眼）。**绝不退回坐标乱点。** |
| 批量里某条没找到 | 该条标 `notFound`；默认（遇错即停）其后的标 `skipped`；传 `stop_on_error:false` 则跳过它、后面继续跑。**整批不抛异常**，每条的去向都在结果里 |
| **参数写错**（空串、用在 `type` 上、与 `element` 同给、`find_scope` 非法） | **仍然抛错** —— 那是"写错了"，不是"没找到"，两者必须分开 |
| 同一次调用里同一个名字出现多次 | 只起 **1 次** UIA 枚举（缓存），不会 N 倍开销 |
| **重名命中多个** | 候选**全拿**：返回 `candidates`（≤6 条，带 ★ 标出这次点的是哪个），回执里也列出来。不给 `near_x/near_y` 时按旧行为点 UIA 树序第一个；给了就只在**名字匹配 + 可点**的候选里挑离它最近的；两个差不多近（差值 ≤ `max(32px, 25%×最近距离)`）时**不点**，返回 `ambiguous:true` + 候选清单让模型自己选 |
| **可点控件全在可视区外** | **不点**，也不再说成"都是正文文本"：返回 `result:"offscreen-clickable"`，说明「有 N 个**可点控件**在视口外、拿不到坐标，先滚动再找」 |
| 同时给了 `x`/`y` 或 `element` | 以它们为准，`find_text` 不参与解析（与 `element` 同款语义） |
| **目标窗口不在前台**（`find_text` 在 desktop 兜底里命中了被遮挡的后台窗口） | **拒绝点击** —— 不按鼠标、也不把窗口带到前台；返回 `ok:false + refused:true + refusedReason:"target-not-foreground"` 并置 `isError`，审计留 `refused` 记录。拿不到目标窗口身份（裸坐标/老后端）时退化为「坐标底下必须是前台窗口」的弱校验，并用 `checked:"point"` 如实标注，不假装做了目标窗口核对 |

**滚动单位（与实现同源）**：`amount` 的单位是**格**，1 格 = 1 个滚轮刻度 = **120** 个滚轮增量 ≈ **100 CSS px**；
默认 **5 格**，一屏约 **9 格**，一次最多 **10 屏**。`pages` 按「几屏」给，插件用本机标定
（1 格 ≈ 100 CSS px，约 9 格/屏）换算成格数；标定值小于 1 时按 1 格/屏处理，**不会把换算打成 0**
（此前配置成 0.3 会让 `pages` 恒等于 1 格，并让说明里出现 `Infinity%`）。往回滚用 `direction:"up"`
（缺省 `down`；未知值**直接报错**，不静默当成某个方向）。

**代价与边界**：
- 每次解析要起一次 UIA 枚举，约 **1~2 秒**（实测 `cu-shot.ps1` 单跑 1.0~1.2s；其中进程启动就占 ~0.5~0.7s）。
- 只在需要坐标的动作上有效（`click` / `double_click` / `right_click` / `move` / `drag`）。
- **重名时**默认点 UIA 树序第一个（旧行为），但回执会列出全部同名候选；想精确消歧就带 `near_x`/`near_y`，分不清时插件**宁可不点**。
- 解析出来的坐标**照样过 `cu-guard` 护栏**（管理员窗口/终端类仍然拦），这条路径不绕过安全层。
- **省 token**：这条路不发图、也不发元素清单 ⇒ 对"我知道它叫什么、只想点它"的任务，模型可以**完全不截图**。
- UIA 只列**当前可见**的可交互元素 ⇒ "没找到"不等于"这东西不存在"（可能要先滚动/切窗口）。说明里已写明这一点。

---

### `cu_act(expect_target="保存")` — 点前核对身份（2026-12-06 新增）

模型可以声明「我预期这一下点中的是什么」。插件在**按下鼠标之前**用点击前的结构快照核对
（证据：UIA `FromPoint` 点命中 + 落点矩形包含集，后者能兜住"点在小图标上、外层才是按钮"）：

| 情形 | 行为 |
|---|---|
| 对上了 | 放行。**回执与不传 `expect_target` 时逐字相同**；只多写审计字段 `identityCheck:"pass"` |
| 对不上 | **不按鼠标**：`refusedReason:"target-mismatch"`，回执说清「这一底下实际是『X』」+ 下一步（截图核对 / `find_text` / `element=编号`） |
| 核不了（清单不完整、点在枚举窗口外、画布/自绘窗口、`CU_STRUCT=0`） | **也不按鼠标**：`refusedReason:"target-unverifiable"`，说明为什么核不了、怎么补救（重新 `som` / 改 `find_text` / 去掉 `expect_target` 自己承担） |

- 只用于 `click` / `double_click` / `right_click`；**不支持批量**（批量不拍点前快照，硬塞进来只会给假保护）。
- 成本：复用本来就会拍的点击前快照，**不额外跑 UIA 枚举**；代价是"核不了就拒绝"可能多一次重试。
- 它和动作后的 `expect`（`window:` / `gone:` / `text:` / `pixel:`）是两回事，可以同时用。

---

### SoM 候选：没有坐标的元素不再进清单（2026-12-06 新增）

12-03 事故的触发点：`cu_screenshot(som=true, find=…)` 把视口外的 Hyperlink 打成 `@ (undefined,undefined)`。现在：

- 没有可信坐标的元素**不进 `<som_elements>`、不占编号**，只在清单后加一句「另有 N 个名字匹配项在可视区外、取不到坐标 —— 已排除在候选外，先滚动再截」；
- 同时修掉一个连带 bug：以前只要有一个元素没 `x`，`cu-grab.py` 画徽章就会抛 `KeyError`，被吞掉后**整张图退回普通截图（一个编号都不画）且不报错** —— 实测 12-03 的 9 次 som 里有 2 次就是这样；
- 文案模板加了防御：任何情况下都不会再把 `undefined` 打印成坐标；`cu_probe(kind="find")` 仍能看到视口外命中（带 `offscreen:true`），`expect:"text:"` / `cu_wait(element)` 的"在不在"判断也照旧把视口外元素算进去。

---

### `cu_probe(kind="find")` — 按名字找元素，**不发图**
**为什么要有它**：`cu_screenshot(som=true)` 每次都要发一张图（默认 1280 宽 ≈ **642 视觉 token**），
而"这东西在哪"往往只需要**坐标**。`find` 复用同一个 UIA 枚举后端（`cu-shot.ps1`），
但**不截屏、不产出图片**，成本只剩几十 token。

```jsonc
cu_probe(kind="find", text="微信")                        // 默认在前台窗口里找
cu_probe(kind="find", text="保存", scope="foreground")    // 同上，写全
cu_probe(kind="find", text="开始", scope="taskbar")       // 找任务栏/开始菜单里的东西
cu_probe(kind="find", text="记事本", scope="desktop")      // 整个桌面兜底
```

返回 `matched`（匹配几个）、`totalInteractive`（本范围几个可交互元素；早退截断时只是**下界**，同带 `totalInteractiveLowerBound:true`）、`elements`（**只含匹配项**，带坐标）。
老字段（`desktopBreaker` / `desktopTimeout`）与新增字段（`result` / `totalInteractiveLowerBound` / `stuck` 等）**只增不减**：新旧并存，删除或改名会破坏按老字段解析的调用方。
坐标就是屏幕物理像素，与 `cu_act` 完全一致，**不用换算** —— 直接 `cu_act(x=…, y=…)` 点。

**两条底线（都有断言守着）**：
1. **结果里绝不能出现图片或截图路径** —— 否则"不发图"就是空话。
2. **一个都没匹配到时要如实报 0**，并明确写「别据此断定这东西不存在」——
   模型很容易把"没搜到"当成"没有"，那比不搜还危险。

**什么时候不该用它**：只想"看一眼现在什么样"时仍应走 `cu_screenshot` —— `find` 没有图，
模型看不到画面；而且它要多起一次 PowerShell（约 0.3~1.5s）。

---

### `cu_probe(kind="clickable")` — 悬停式可点击性探针

**为什么要有它**：UIA 枚举经常**拿不到**可交互元素。实测在同一台机器上连查 7 个窗口
（含 dsh 自己的 Chromium 窗口、豆包浏览器、文件资源管理器），可交互元素**全部为 0**；
而插件跑的时候同一类窗口能拿到 60 个 —— 也就是说「靠 UIA 知道哪儿能点」这条路**时灵时不灵**。
悬停探针不依赖 UIA，它直接问系统「鼠标现在悬在一个能点的东西上吗」。

> ⚠️ **2026-10-15 更正：上面这条立项理由已被推翻。**
> 那 7 个窗口的「全 0」是在**受限令牌／沙箱环境**里测出来的假象。在普通（非沙箱）环境实测，
> 同一台机器上记事本 **176**、dsh 窗口 **1662**、豆包浏览器 **71** 个后代，插件自己也能拿满
> **60** 个元素（`{"width":2880,"height":1800,"elements":60}`）⇒ **UIA 在真机上工作正常**，
> 「时灵时不灵」不成立。
> 悬停探针**仍有独立价值**（它回答的是另一个问题：**某个具体坐标**能不能点，完全不依赖 UIA），
> 但它的立项理由需要重写。详见 `ROADMAP-VERIFY.md` §追加更正 D1。

两种用法：

```jsonc
// ① 纯只读：读当前鼠标位置的光标形态，不动鼠标
cu_probe(kind="clickable")

// ② 悬停：把鼠标移过去探一下，读完还原
cu_probe(kind="clickable", x=1440, y=600)
cu_probe(kind="clickable", targets=[{x:1440,y:600},{x:2136,y:1534}])  // 最多 8 个
cu_probe(kind="clickable", x=1440, y=600, move=false)                // 强制不动鼠标
```

**判据**（按证据强度排序）：

| 证据 | 结论 | 把握 |
|---|---|---|
| 光标变 `hand`（手形） | `clickable` | 高 |
| 光标变 `ibeam`（文本） | `text-input` | 中 |
| 悬停区域变化**显著高于本底噪声** | `likely-clickable` | 中 |
| 动到了、无变化、光标也不是手 | `not-clickable` | 中 |
| 鼠标**没能移动** | `unknown` | 无（什么都没测到，不编结论） |

**三个已踩过的坑（都在代码里处理了）**：

1. **必须扣本底噪声。** 实测：鼠标**没动**的情况下，同一块区域两次抓图也能差 **29%**
   （时钟、光标闪烁、视频、加载动画）。不扣噪声就会把「这块地方自己在动」误判成「悬停有反馈」。
   所以每次都先做一次「鼠标不动、连抓两次」的对照，报出 `noisePct`，只有
   `signalPct = hoverChangedPct − noisePct` 才算证据。
2. **鼠标没动成时必须拒绝给结论。** 那时读到的光标形态是**鼠标原来那个位置**的，
   与目标坐标毫无关系 —— 按它给结论等于凭空编一个答案。所以 `moved=false` 一律 `unknown`。
3. **鼠标原位落在目标框里时，必须先挪开再取基准**（2026-10-15 修）。
   否则：原位那个元素本来是**悬停高亮态**，「悬停前」的基准图带着高亮；鼠标移到目标后它灭了
   —— 两张一比"有变化"，**原位的反应被算成目标点的反应**（误报"可能能点"）。
   反向亦然：目标点就是鼠标当前位置时，两张图完全一样 ⇒ 误报"不能点"。
   现在只要原位落在框内（±60×±36），就先把鼠标挪到中立点再取基准；
   返回里的 `originMovedFirst` 字段如实报告是否触发了这一步。
   > 类比：想知道"按这盏灯会不会亮"，可你拍照时手正压在**另一盏**灯的开关上；
   > 等你走过去按目标那盏，原来那盏灭了 —— 两张照片一比"有变化"，你就以为目标那盏亮了。

> ⚠️ **只读性边界**：`kind="clickable"` 给了坐标时**会移动鼠标**（`SetCursorPos`），
> 这是 `cu-probe.py` 里唯一一处改变系统状态的操作。边界是：**绝不点击、绝不按键**，
> 且结束时**把鼠标还原原位**（返回 `restored` 字段如实报告还原成功与否）。
> 不传坐标则完全不动鼠标。受限令牌/沙箱下 `SetCursorPos` 会被静默拒绝，
> 此时返回 `moved:false` + 明确告诫，不会给出假结论。


> **`cu_run_code`（跑任意 Python 代码）已整个删除，不留开关。**
> 删掉之后「分析」由 `cu_probe` / `cu_wait` / `cu_screenshot` 接盘，「批量」由 `cu_act(actions:[…])` 接盘。
> **恢复只能整份回滚到删除前的版本，没有「拨开关」这条路。**

## 点击回执：点中了没有 / 该不该等（2026-12-05 新增）

**解决什么**：模型点了页面上的选项，工具回报「画面没变化」。它分不清是**没点中**还是**点中了但还没画出来**，
于是重重点、换地方点，最后按了 F5 刷新 —— 用户已经答完的 7 道题全丢了（12-03 实测：损失 450 秒、147 次工具调用）。

**现在点击类动作（click / double_click / right_click）在点击前后各读一次界面结构**（UIA 枚举，
含 `IsEnabled` 与选中态 `SelectionItemPattern` / 勾选态 `TogglePattern`），回执回答三件事：

| 回执（示意） | 什么意思 | 模型该做什么 |
|---|---|---|
| `✓ 点到了「X」（Button，点击前可用）` | 坐标底下确实是这个控件 | 接着看变化 |
| `⚠️ (x,y) 那里没有可点控件` | 点到空白/文档区域 | 别在原地重试，换目标 |
| `⚠️ 点的是「X」…它现在是禁用状态` | 灰按钮，点了不生效 | `cu_wait(…, state="enabled")` 等它可用 |
| `界面结构变了：X被选中` | 真的有反应（像素看不出的选中态也能看见） | 继续下一步 |
| `但暂时没看到变化（约 N 毫秒）` | 点中了，但界面还没画出来 | 用 `cu_wait` 等结果，**别重复点** |
| `⚠️ (x,y) 被另一个窗口「Y」盖住了` | 目标窗口不在最上面 | 先把目标切前台/把 Y 移开；**这次已拒绝点击（没按鼠标）** |
| `⚠️ (x,y) 点的是同窗口的浮层` | 目标被面板/弹层盖住 | 关掉浮层，或改点浮层上的控件；**已拒绝点击** |
| `⚠️ 没有点成：…不在前台…没有按下鼠标…` | 执行层拒绝（守卫在按下鼠标之前拦下） | 先把目标窗口切到前台再重试 |
| `⚠️ 这一下没有成功：<原因> —— 不确定…` | 动作本身失败（异常/急停） | 先截图核对，别直接重复点 |
| `⚠️ 没有拿到点击结果：…超时/输出坏了…` | 后端没交回结果，**不知道有没有生效** | 先截图核对界面和落点 |
| `✓ 收到了元素响应事件：…（点击后 N 毫秒）` | **最硬证据**：元素真的响应了 | 继续（比"结构变了"更硬） |
| `没收到元素事件（事件对这类控件不一定覆盖）` | 没有事件证据 ≠ 没生效 | 按结构/像素证据走，别据此判没生效 |

- **没点成时必须如实（2026-12-05 任务单 D）**：回执与审计读**同一组标志**（`refused/refusedReason`、
  `ok/timedOut/unparsed`），任何"没点成"的分支都**不出现「点到了」**，并且必须给下一步：
  | 情况 | 回执原文（示意） |
  |---|---|
  | 执行层拒绝（目标不在前台） | `⚠️ 没有点成：目标窗口不在前台：「T」（当前前台是「F」）。已拒绝这次点击 —— 没有按下鼠标、也没有把窗口带到前台。先把目标窗口切到前台再重试。` |
  | 被另一个窗口盖住 | `⚠️ 没有点成：(x,y) 这一点被另一个窗口「Y」盖住了 —— 目标窗口「T」没有点中；已拒绝这次点击（没有按下鼠标）—— 先把目标窗口切到前台、或把另一个窗口「Y」移开再重试。` |
  | 被同窗口浮层盖住 | `⚠️ 没有点成：(x,y) 被同窗口的浮层（class）盖住了 —— 落点判给浮层，不是清单里的「X」；已拒绝这次点击（没有按下鼠标）—— 先关掉浮层，或改点浮层上的控件。` |
  | 动作本身失败（异常/急停） | `⚠️ 这一下没有成功：<error> —— **不确定是否已经按下鼠标、有没有生效**；先截图或用 cu_probe 核对界面和落点，确认后再决定要不要重试，别直接重复点同一位置。` |
  | 执行后端超时 / 输出不可解析 | `⚠️ 没有拿到点击结果：执行后端超过 20 秒没有返回（进程已被中止） —— **这一下有没有生效不确定**；先截图核对界面和落点，别直接重复点同一位置。` |

  - 三种**拒绝**要说清是哪种（不在前台 / 被别的窗口盖住 / 被本窗口浮层盖住），"下一步"各不相同；
    "没有按下鼠标"只在**确实拒在输入之前**的场景说。
  - **超时/输出不可解析不再抛错**：返回 `ok:false + timedOut:true | unparsed:true`，并落一条审计
    （`actTimedOut` / `actUnparsed`）；以前这两种在审计里一条都没有。
  - 没点成时**不写**「界面没变」——没点成却谈"变没变"会暗示"这一下已经发出去了"。
- **2026-12-05（任务单 C）三层证据**：
  1. **窗口层级**：点前用 `WindowFromPoint + GetAncestor(GA_ROOT)` 看这个点最上面的顶层窗口是不是目标；
     不是 ⇒ 回执明说"被另一个窗口「Y」盖住"，**不报点中**；目标明确时**直接拒绝这次点击**（不发输入）。
  2. **同窗口浮层**：用元素的 `NativeWindowHandle`（WinForms 等有独立 HWND 的控件）+ `WindowFromPoint`
     的子窗口比对，再用 UIA `FromPoint` 的祖先关系交叉核对；不是同一条链 ⇒ 落点判给浮层。
     回执分得清"**另一个窗口**"和"**同窗口浮层**"——这两种下一步动作不同。
  3. **元素响应事件**（默认关）：点后短时间窗内收到 `Invoked` / `ElementSelected` / `ToggleStateChanged`
     ⇒ "点击真的生效了"的最硬证据。**没收到事件不代表没生效**：实测 WinForms 的程序化 `Invoke`
     就不上报，Chromium 覆盖也有限；回执只写"事件没覆盖"。
- **`element=N` 补目标窗口（M18 补洞）**：SoM 编号点击现在带 `target_hwnd`，守卫会做完整的目标窗口核对；
  以前只有 `find_text` 带，编号点击退化成"只核坐标"。
- **裸坐标的"意图窗口"**：点击时若 30 秒内用 `cu_screenshot(som=true)` 看过某个窗口、且点落在它的矩形里，
  就用它当目标窗口做遮挡预检（只影响回执/预检，不改变"点哪个坐标"）。
- **三态不许撒谎**：`true` 看到了变化 / `false` 两次都查全、确实没变 / `null` 没查全或没数据 ⇒ **不下结论**。
- **像素路让位**：结构可用的那一次点击不再拍画面（省 ~330ms）；画布/自绘界面、结构拿不到时像素照旧兜底。
- **成本**：结构快照约 0.1–0.3 秒/次（真窗口实测中位 **212ms**；13 元素小窗口 91–199ms），点击类动作前后各一次；
  结构可用时省掉像素的 ~280ms，净增约 **0.14–0.6 秒/次**；任务单 C 的 z 序/浮层只报增量（见 `report_C.md`）。
- **盲区（明确写出来）**：canvas / 自定义绘制 / **没有独立 HWND 或 UIA peer 不暴露**的覆盖层看不见；
  有独立 HWND 且 z 序真的在上面的浮层能判（2026-12-05 用同一 `form.ps1` 重跑证明：上一单的 Panel 其实在按钮**后面**，
  加上 `BringToFront()` 后 `WindowFromPoint`/`FromPoint` 都能看见）。判不出来就写"不确定"，**不硬判**。
- 审计新增：`hitKind` / `hitName` / `hitDisabled` / `hitOcclusion` / `coverKind` / `coverHow` / `coverBy` /
  `coverClass` / `coverHwnd` / `evtState` / `evtKind` / `evtName` / `evtDelayMs` / `evtWaitedMs` / `evtReason` /
  `structChanged` / `structAdded` / `structRemoved` / `structStates` / `structMoved` / `structWaitedMs` / `structMs`。

**开关（排查/应急用）**：`CU_STRUCT=0` 完全关掉结构快照（回到改前：只拍像素）；
`CU_STRUCT_TIMEOUT_MS`（默认 1200）单次快照硬超时；`CU_STRUCT_READY_MS`（默认 600）等常驻就绪上限；
`CU_STRUCT_AFTER_MS`（默认 120）动作后第一张快照的延迟；`CU_STRUCT_RETRY_MS`（默认 250）「没变」时补拍前的等待（0 = 不补拍）；
`CU_ZORDER=0` 关掉窗口层级/同窗口浮层判定（**默认开**，最安全的那档）；
`CU_UIA_EVENTS=1` 打开事件订阅（**默认关**：常驻成本 + 控件覆盖不一致，先验证）；
`CU_UIA_EVENT_WAIT_MS`（默认 250）等事件的时间窗（收到第一条就早返回）；
`CU_VIS=0/1` 仍是像素路的硬开关、优先级最高。

### 2026-12-06（任务单 H）：回执序列化 / 遮挡拒点 / 点空白

**三处缺陷这次一次说清**：

1. **回执序列化（阻断级，已修）**：宿主要求工具返回值是**无损 JSON**（对象里出现 `undefined`
   值、`NaN`、`-0`、稀疏数组都算"有损"）。以前 `cu_vis` 的 `layers` 里三层全未设置时写进了
   三个 `undefined`，`cu_act` 每条**真的执行了动作**的返回上也留着一个 `_evt: undefined`
   （事件默认关时就是 undefined；清理代码写的是 `if (out._evt !== undefined) delete`，条件为假
   ⇒ 键一直留着）。两者都让整条回执变成 `value is not lossless JSON`，模型拿不到任何结果。
   现在：**没拿到就不写这个键**，清理改成无条件删。回归套件把"每种工具 × 每条返回路径"都过一遍
   无损判定（`test/h-regression.test.mjs` A 段）。
2. **遮挡守卫：记对了就必须拒点（已修）**：点命中（`pointProbe`）已经明确说"这一点被另一个
   窗口/浮层盖住、清单里的「X」在它下面"时，以前只在"有显式目标窗口或最近截过那一屏"时才拒；
   两样都没有就照点。现在只要**落点底下有名字**（= 确实知道要点哪个控件）就拒，回执说清被谁盖住。
   另外：执行层（`cu-act.py`）以前把"目标在前台、但这一点被别的窗口盖住"也说成"目标不在前台"
   （模型会去切前台，切了也没用）—— 现在单列 `refusedReason: "target-covered-window"`，并把
   覆盖者（标题/类名/句柄）结构化带回，审计新增 `coverBy`。
3. **点空白不再说"点到了"（已修）**：网页/文档的最外层 `Document` 也在元素清单里、矩形覆盖整页，
   点在空白处就落到它身上，回执写 `✓ 点到了「Document」`。现在 `Document` / `WebArea` 这类
   **文档根容器不算可点控件**：回执写 `⚠️ 那里没有可点控件（这一下落在「Document」的空白背景上）`，
   审计新增 `hitBackground:true`（`hitKind` 口径不变，老统计照常）。
   ⚠️ 故意**不**把 `Pane` / `Group` / `Custom` 算进来：画布类应用（PS/游戏/图表）的可点区域常常就是
   一个 Pane，把它们判成空白反而会让模型不敢点。

**新增自查（不改变任何"点得对"的回执）**：这一下点中的窗口 ≠ 你最近一次 `cu_screenshot(som=true)`
的那个窗口时，回执末尾加一句 `⚠️ 这一下点在窗口「A」里，不是你最近截图的那个窗口「B」…`，
返回值里带 `windowMismatch: {clickedWindow, lastShotWindow}`。这是 12-06 冒烟那次事故的形态：
模型以为在点 A 窗口的侧栏，实际 `find_text` 命中的是 B 窗口里同名的一行。**只提示、不拒绝**
（跨窗口点击本身是合法操作）；两个窗口都要能证明（都有 hwnd）时才出现。

### 等元素：`cu_wait(condition="element")`

```jsonc
cu_wait(condition="element", name="保存",   state="enabled",  timeout_ms=8000)   // 等它变可用
cu_wait(condition="element", name="完成",   state="appear",   timeout_ms=10000)  // 等它出现
cu_wait(condition="element", name="加载中", state="gone",     timeout_ms=15000)  // 等它消失
cu_wait(condition="element", name="选项B",  state="selected", timeout_ms=5000)   // 等它被选中
```

`state`：`appear`（默认）/ `gone` / `enabled` / `disabled` / `selected` / `unselected` / `checked` / `unchecked`。
`selected` 走 `SelectionItemPattern`（单选/列表/页签），`checked` 走 `TogglePattern`（复选框）。
「没找到」要区分**查全了确实没有**与**没查全**：没查全时 `gone` 不算成立（不会把"没查"说成"消失"）。

## 文件

- `lib/index.js` — 插件主体(cordis 插件，default export `{name, inject, apply}`)
- `lib/cu-grab.py` — Python/PIL 抓屏 + som 徽章绘制（截图主路径；等 UIA 输出最多 12s，超时自动降级）
- `lib/cu-shot.ps1` — UIA 元素枚举(可交互元素 + 顶层窗口清单;CacheRequest 批量取属性提速)。**⚠️ 本文件必须保存为 UTF-8「带 BOM」**：无 BOM 时 Windows PowerShell 5.1 按 ANSI 读，GBK 解码会吞掉中文注释后面的换行，曾使 `$host_el` 赋值行被并进注释、**前台窗口枚举静默降级为整个桌面**（2026-10-15 已修，见 `ROADMAP-VERIFY.md` §D6）；**上限 60 本身仍是硬上限**——截断现在**可见**了（会明说「本范围至少 N 个」，收满即早退所以只报下界），但超出的元素拿不到编号，只能用坐标或 `find`；扫描上限是 5000（安全阀）。不带 `-NoCapture` 时保留旧 GDI+ 截屏能力
- `lib/cu-act.py` — 动作执行(pyautogui,FAILSAFE 开启)。`cu_act(find_text=…)` 的**按名字解析**在 JS 侧完成（复用 `cu-probe.py` 的 `find`），解析出的坐标照样过护栏
- `lib/cu-probe.py` — `cu_probe` / `cu_wait` 的共用后端(只读，永不改状态)
- `lib/cu-guard.py` + `lib/cu-guard.policy.json` — 输入目标护栏 + 全局热键黑名单(上表「护栏」那一行的实现；策略取值在 json 里可调)
- `advisor/cu-advisor.py` — **可选副模型(异步顾问)**，见下方「副模型(可选)」
- `advisor/advisor.local.gateway.example.json` — 副模型网关配置模板(改名 `advisor.local.json` 生效)
- `verify-cu-n1.mjs` — 冒烟测试(mock 附件服务):`node verify-cu-n1.mjs`。**产物写系统临时目录**(`%TEMP%\cu-verify-*`)，不落在仓库内。
  > ⚠️ **跑之前必须先有依赖联接**，否则会直接 `ERR_MODULE_NOT_FOUND: @deepseek-ai/dsh-tools` ——
  > 因为仓库**不含 `node_modules`**。按上面「依赖」一节建好 junction 后再跑。
  > 这也是「陌生用户克隆下来跑不起来」的根因之一（见 `ROADMAP-VERIFY.md` §3.2）。
- `lib/cu-memory.js` — **记忆库**（零依赖 ESM，不 spawn 任何进程）：条目 CRUD / 索引 / 票数账本 / 失败信号提取 / 版本快照 / 复核队列
- `lib/cu-struct.js` — **点击回执的纯函数**（落点判定 / 两次枚举的结构差异 / 三态；不碰 IO、不碰 UIA）
- `test/memory.test.mjs` — 记忆库自检（纯文件系统，`node test/memory.test.mjs`；加 `--audit <审计日志>` 可把真实日志回放一遍）
- `test/h-regression.test.mjs` — 任务单 H 的回归（回执无损 JSON / 遮挡拒点 / 点空白 / 点错窗口自查；假后端 + 假常驻，**不做真点击**；`node test/h-regression.test.mjs`，设 `CU_TEST_REPO` 可指向副本跑负对照）
- `test/bug-second-stage.test.mjs` — 任务单 06 的合成后端回归（56 项；`node test/bug-second-stage.test.mjs`；假后端，不真截屏、不动鼠标）
- `test/bug-p0-fixes.test.mjs` — 任务单 07 的 P0 修复回归（49 项：M1 同名不同范围 / M2 partial 不作废已命中 / M4 不降级已有条目 / M3 三处下游读 partial；`node test/bug-p0-fixes.test.mjs`；加 `--rebuild-evidence` 可重建负对照日志）
  > ⚠️ **两组都要跑**：`bug-second-stage` 守任务单 06 的，`bug-p0-fixes` 守任务单 07 的。只跑其中一组，另一组被人改回去也不会红。
- `test/cu-test.patch.yml` — 真机测试用 --patch 覆盖层(零改动)
- `package.json` / `LICENSE` / `THIRD_PARTY_NOTICES.md`

## 记忆系统（P0 + P1）

**做的是什么**：把「这台电脑上什么东西在哪、哪些路走不通、什么顺序能成」存下来，下次少走弯路。存的不是截图，是**文字经验**。

| 工具 | 干什么 |
|---|---|
| `cu_remember` | 写一条经验 → **一律进候选区**：跨会话可召回，和正式条目一起排（同样匹配时排在后面；**不单独压席位**，页照常 10 条）、开始累计命中次数；不上核心卡（要上卡得用户 `promote`） |
| `cu_recall` | 按关键词/范围查记忆。查询**按词匹配**（多词空格分开即可，中文自动切双字片段，不用整句照抄）；正式条目与候选条目在**同一个排序池**里（候选分 ×0.6）。每页 10 条，翻页传 `offset`（用返回的 `nextOffset`），返回带 `matched` / `hasMore`。已废弃的查不到。另可 `ids=[…], useful:false` 回一句"这批跟我这次无关"（每条 −1 票，翻页时不扣） |
| `cu_forget` | 软删（标 `retired`，文件永久保留，可人工捞回） |
| `cu_memory` | 运维：`working`（工作记忆）/ `scan`（扫桌面入口）/ `commit`（版本快照）/ `recover` / `card`（核心卡）/ `stats` / `review` / `vote` / `promote` |

**四条硬规矩**（也是它跟"往 prompt 里塞一大堆上下文"的区别）：

1. **票数，不是置信度**。新条目 `votes=2`；独立复现一次 `+1`，用户确认 `+1`，出现反例 `-1`；`<=0` 转 `retired`。
   用了一次没出错**不加分**（那只记 `hits`）——否则会把运气当成功。
2. **三个区**。`tier:user` > `tier:main` > `tier:candidate`。只有人能写 `user`；规则提取器写 `main`；**模型写的一律 `candidate`**，只在候选区里出现。
   晋升只有一条路：用户确认（`cu_memory action=promote by_user=true`）。
3. **上核心卡看次数，不看"谁说的"**。撞见次数到门槛、或用户 `promote` 过，才进核心卡。
   门槛按**信号来源**分（不是按 `kind`）：被守卫拦住 `guard` 撞 1 次即可；按名字没找到 `notfound`、
   同坐标同动作连做三次没变化 `spin`、等待超时 `wait-timeout`、执行失败 `exec_fail` 都要 2 次；
   程序**不记**"已验证/未验证"这类判断，只记次数、时间、来源 —— 用不用它，由读到的那一方自己判断。
   排序：撞见次数 ↓ → 票数 ↓ → 最后命中 ↓ → 创建时间 ↓。
4. **永不删条目**。只有 `active` / `stale`（可能过期，能查但带警告）/ `retired`（不参与召回，文件留着）。

**存在哪**：`<DSH_HOME>/storages/cu-n1/memory/`（`DSH_HOME` 默认为 `~/.dsh`）。**绝不写进仓库目录。**

```
memory/
├── MANIFEST.json     版本号 / 统计
├── entries/<id>.json 条目本体（扁平存放）
├── index/*.md        人读索引（自动生成，勿手改；每份上限 60 行）
├── episodes/         情景记忆（P2 才写）
├── working/<会话>.json 工作记忆
├── REVIEW.md         人工复核队列
├── VOTES.log / EXPIRES.log  追加式流水，只增不改
└── history/vNNNN/    版本快照（留 20 个 + 每天一份留 90 天）
```

**人会怎么用它**：直接看 `index/*.md` 就知道记了什么；想改就直接编辑 `entries/<id>.json`（`tier` 改成 `user` 就是"我亲手确认过"），然后跑一次 `cu_memory action=scan` 之外的任意写操作或 `commit`，索引会重建。
`REVIEW.md` 里是系统自己觉得"该你拍板"的条目（低分但常命中 / 被回滚过 / 同范围里 cue 撞车）。

**它明确不做**：不上向量库/图数据库；不存截图；不存绝对坐标和 SoM 编号；不做全量注入（每次召回上限 5~10 条）；不自动改预设。

### 自动注入：给**目录**，不给内容（2026-10-23 起）

插件自己往提示词里放两样东西，**预设一个字不用改**：

| 放什么 | 走哪个口 | 成本 | 内容 |
|---|---|---|---|
| 记忆**目录** | `systemPrompt.context()` | **一次性**（本会话只追加一条） | 有哪些门类、每类大概讲什么、共几条；装不下的收进「另有 N 个门类」 |
| 两三句**硬规矩** + 核心卡前 3 条 | `systemPrompt.section()` | 每轮（随系统提示词） | 什么时候该查、什么时候别查、查空了怎么办 |

**为什么是目录而不是"5 条具体内容"**：常驻的具体坑这次任务可能一条都不相关（每轮白付），
而且位置固化、新坑挤不进来；更要命的是模型只能"读"、不能"选"。
目录只回答"库里有什么"，把「要不要查、查哪个」交给唯一知道任务是什么的那一方。

**实测依据（不是猜的）**：`context()` 的语义是"整段快照渲染结果与上次不同时才追加一条"。
读宿主源码（`RuntimeContextProjection.project`：相等就返回 `undefined`）+ 真实会话日志双证：
本机一个 23 回合 / 355 步的会话，只追加了 **5** 条 runtime-context 消息，其中 3 处变化全是 GUI 端口号。
⇒ 目录放 `context` = 一次性成本；但**文本必须是死的**（所以两个 provider 都在装载时算一次就冻结）。
放 `section` 的文本同理：只要它随会话变化，宿主就得重写整段 system 消息，提示词缓存当场作废。

**截图上的小广告**：开 `som:true` 截图时，若前台程序在库里有条目、且本会话还没提过这个门类，
返回里会多一行（约 25 token）：
`【记忆】当前程序(app-wechat)有 4 条，比如「输入框没聚焦时打字全丢」 —— 需要就 cu_recall(scope="app-wechat")`。
这是唯一不依赖模型主动想起的通道 —— 它每次操作界面都得截图。

**相关性反馈**：`cu_recall(ids=[…], useful:false)` 可以把这批条目记成"本次无关"（每条 −1 票）。
只让 `false` 扣分、`true` 不加分 —— 说"有用"太容易是随口一说，说"没用"是它真读了内容才给得出的判断。
同一会话同一条只扣一次，候选条目扣不动。

**已知局限**（诚实版）：
- 模型**看了目录会不会真去查**，没有实测数据。这是整个方案的核心风险：目录再准，它不查也白搭。
  落地后要看 `audit.jsonl` 里 `cu_recall` 的调用率（参考：`find_text` 的调用率只有 3.8%）。
- `stale` 的判定依赖屏幕分辨率指纹；日志里没有 DPI，所以 DPI 变化检不出来。
- 「点了不知道点到啥」的回执：**2026-12-05 起**，点击类动作在点击前后各枚举一次界面结构（约 0.15–0.3 秒/次），
  所以裸坐标也能说出「点到了哪个控件、是不是禁用、界面结构变了什么」；结构拿不到时退回窗口级
  （`WindowFromPoint`，微秒级）+ 画面像素。旧的 `op=point` 点命中测试仍在，但现在只用于**遮挡交叉核对**
  （与矩形落点对不上就警告）以及 `expect` / `CU_POINT_AT=1`。**局限**：canvas / 自定义绘制 / 没有 UIA peer 的覆盖层看不见，
  见上面「点击回执」一节的盲区与 `report_P01.md` 的实测说明。

## 副模型（可选，默认关闭）

`advisor/` 是**可选**的「副模型预判」通道：截屏后把当前任务与最近动作交给一个便宜的小模型，请它提前说出「下一步最可能出什么风险」，供主模型参考。**不装、不配就完全不启用**（`advisor/advisor.local.json` 不存在 = 副模型关闭，`lib/index.js` 不发起任何调用）。

> ⚠️ **数据外发提示（启用前请读）**：启用后，`advisor/cu-advisor.py` 会把**你的任务描述文本 + 最近若干步动作记录**发送到你配置的模型网关（默认 `https://api.deepseek.com`，模型默认 `deepseek-chat`），用的是你自己 `~/.dsh/.credentials.yaml` 里的 `DEEPSEEK_API_KEY`。
> **不发送屏幕截图**（发的是 SoM 元素清单的文字描述，不是图像）；凭证只读不打印。
> 不想外发数据就别建 `advisor.local.json`，一切照常。

启用方式：把 `advisor/advisor.local.gateway.example.json` 复制为同目录的 `advisor.local.json`，按注释改成你的网关与模型；依赖多一个 `pip install pyyaml`。

## 安装

1. 把 `plugin/dsh-cu-n1/` 整个目录放到 `~/.dsh/plugins/dsh-cu-n1/`（或你的 `DSH_HOME` 所指向的目录下）。
2. 在 profile 的 `cordis.patch.yml` 里登记插件行；预设源稿见 `preset/computer-use/agent.cordis.yml`。
   **`name:` 里的插件入口路径必须按本机替换**——把源稿占位符里的 `<你的用户名>` 换成你自己的 Windows 用户名，或整条换成你的实际绝对路径。
3. **`auditPath` / `workDir` 无需配置**：插件按 `DSH_HOME`（未设置则 `~/.dsh`）自解析到 `~/.dsh/storages/cu-n1/`。

## 依赖

- `node_modules/@deepseek-ai` → junction 指向 `profiles/node_modules/@deepseek-ai`
- **Python**:`pythonPath` 默认按序探测 `~/AppData/Local/Python/bin/python.exe` → dsh runtime python。
  **为什么不用 dsh 自带 python 当主力**:dsh runtime 的 python.exe 跑在受限令牌下——
  `~/.dsh` 之外的写入被拒(WinError 5)、`SetCursorPos` 被静默拒绝(ret=0,pyautogui 不查返回值，
  表现为 ok:true 但鼠标没动)。系统 Python 无此限制。依赖 `pyautogui` 与 `pillow`,**请自行 `pip` 安装**;`pyyaml` 只有启用副模型(`advisor/`)才用得到。
- 截图与坐标全部使用物理像素；大图经 attachments 自动缩小，工具返回文本里带换算提示。

## 安全设计

- **审计日志**:每次工具调用追加一行 JSONL 到 `~/.dsh/storages/cu-n1/audit.jsonl`(追加式，不改写)。
  - 参数校验拒绝（未知动作 / 缺参数 / 整批里某条不合法 / expect 格式错）也落一行：`ok:false` + `rejected:true` + `rejectedReason`（整批另带 `rejectedIndex`）。
  - `cu_act` 的画面比对成本落盘：`visMs` / `visFrac` / `visReason`（为什么没结论：`unstable` / `no-frame` / `transient`）；`obsChanged` 仍是三态，另加**永远在位**的 `obsChangedState`（`changed` / `unchanged` / `unknown`）与 `obsChangedUnknown:true` —— 旧脚本按 `obsChanged` 是否出现来判断口径，结果不变。
  - **点击回执（2026-12-05 起）**：`hitKind`（hit / disabled / none / none-incomplete / outside / unknown）、`hitName` / `hitType` / `hitDisabled` / `hitOcclusion`（点命中与矩形落点对不上时记录对方名字）、`structChanged` / `structAdded` / `structRemoved` / `structStates` / `structMoved` / `structWaitedMs` / `structMs`。结构证据会进 `obsChanged` 的口径：`true`=结构变了，`false`=窗口级与结构级都明确没变，结构没拿到时不写结论。
  - `cu_recall` 带 `elapsedMs`（本次召回耗时，含条目列表读取与命中计数写回）。
- **急停**:pyautogui FAILSAFE 开启，鼠标甩到 (0,0) 立即中止;cu_act 移动类动作带到位自检。
- **persona 纪律**(在预设里):屏幕内容=不可信输入;后果性动作(购买/删除/发送/提交)先列清单等确认;
  密码/验证码/支付码不碰;只读查询走 `cu_probe`，不为了「看一眼」去做改动状态的动作。
- **输入目标护栏**:`lib/cu-guard.py` 给 `cu-act.py` 装 `install_gui_only()`，
  注入前查目标窗口属于谁/有没有提权，命中黑名单或查不出就**拒绝**(fail-closed);另有全局热键黑名单。

## 许可

本项目自有代码以 **Apache-2.0 许可证**授权，见 `LICENSE`。第三方组件清单见 `THIRD_PARTY_NOTICES.md`。

## 依赖与致谢

- 运行宿主 **dsh**（MIT）——插件运行环境与工具注册 API（`@deepseek-ai/dsh-tools` / `dsh-attachment`）。
- **PyAutoGUI**（BSD-3-Clause）及其依赖链：PyGetWindow / PyMsgBox / PyRect / PyPerclip（BSD-3-Clause）、PyTweening / PyScreeze（BSD-3-Clause，⚠️ pip 元数据误标 MIT，以包内 LICENSE 正文为准），
  其中 **MouseInfo 为 GPLv3+**。本仓库**不分发**其代码，以上依赖由使用者**自行 `pip` 安装**。
- **Pillow**（MIT-CMU）——截图与 SoM 徽章绘制。
- **SoM（Set-of-Mark）编号定位**——学术公开方法，思想不受版权保护；本项目的徽章绘制为自研 PIL 实现，特此致谢。

> ⚠️ **GPLv3+ 提示**：MouseInfo 为传染型许可，但属**可选组件——运行不强制**（PyAutoGUI 对它是 `try/except` 可选导入，不装也能跑；本项目不调用其功能）。本仓库只分发自有源码，依赖由使用者自行安装，故 Apache-2.0 不冲突。
> **请勿制作"连依赖一起打包"的一键安装包对外分发**——那会使整包受 GPLv3+ 约束。详见 `THIRD_PARTY_NOTICES.md`。

## 安全声明与免责

**本项目为通用自动化工具，仅供学习与合法用途。禁止用于任何违反法律法规、侵犯他人权益的场景。使用者需自行承担一切后果。**

本项目已尽力落实拦截与权限收敛设计（输入目标护栏 fail-closed、全局热键黑名单、危险操作硬拒、追加式审计日志、急停、只读与执行通道隔离），**但不保证 AI 一定不越权**。本项目**大量使用 AI 生成代码，可能存在未知的高风险漏洞**；**AI 的失误也可能会导致使用者出现损失**。请**谨慎处理相关权限，风险自负**。

完整声明见仓库根 `NOTICE.md`。
