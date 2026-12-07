# cu-shot.ps1 - (optional) capture the primary screen to a PNG and/or enumerate
# interactive UI elements of the foreground window (UIA) to a JSON file.
# All output is via files; stdout only carries a one-line status.
#
# Screen capture moved to cu-grab.py (PIL, faster cold start) for
# the dsh-cu-n1 default path. Pass -NoCapture to skip GDI+ here and only run
# the UIA enumeration (that is what index.js does for som:true, in parallel
# with cu-grab.py). Legacy mode (no -NoCapture) still captures, so the old
# invocation keeps working.
#
# 2026-10-16: 枚举实现搬进 cu-uia.ps1（点源加载），本文件只留参数解析 + 截屏 + 调用。
#   原因：常驻服务 cu-uia-serve.ps1 要用**同一份**枚举逻辑，复制一份必然走偏。
#
# !!! MUST stay UTF-8 WITH BOM !!! Windows PowerShell 5.1 reads BOM-less files as ANSI;
#     the GBK decoder then swallows the LF after some CJK chars and turns the next
#     CODE line into part of a comment -- that silently killed the $host_el assignment
#     and made this script enumerate the WHOLE DESKTOP instead of the foreground window.
param(
    [string]$OutPath = "",
    [string]$ElementsPath = "",
    [switch]$NoCapture,
    [string]$Scope = "foreground",
    [string]$Find = "",
    # desktop 专用预算（见 cu-uia.ps1 里 Invoke-CuUiaEnumeration 的说明）；
    # foreground / taskbar 不看这两个参数，行为与以前一致。
    [int]$BudgetMs = 0,
    [int]$WindowBudgetMs = 3000,
    # 进度落盘（每个窗口开始枚举前追加一行）与"已知会卡"的窗口
    # 任务单 09 · M8：跳过以**窗口**为单位（hwnd + pid + 标题），不再按进程整组跳。
    [string]$ProgressPath = "",
    [string]$SkipWindows = "",
    [string]$SkipPids = "",
    # 2026-12-01 UIA loop：网页正文（Text）与 offscreen 元素的可配置放行
    [string]$OffscreenMode = "mark",
    [int]$TextQuota = 20,
    [int64]$WindowHwnd = 0,
    [string]$StopOnMatch = "clickable",
    # ★ P3 · M17 测试钩子（默认关）：模拟"取不到前台/任务栏根窗口"的退化路径，
    #   用来验证退化后确实套上 desktop 的预算与按窗口跳过。产品路径不会传它。
    [switch]$DegradeForTest
)
$ErrorActionPreference = "Stop"

if (-not $NoCapture -and $OutPath -eq "") {
    throw "cu-shot.ps1: -OutPath is required unless -NoCapture is given"
}

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
. (Join-Path $here "cu-uia.ps1")
Init-CuUia

$bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds

$meta = [ordered]@{
    width  = $bounds.Width
    height = $bounds.Height
}

if (-not $NoCapture) {
    Add-Type -AssemblyName System.Drawing
    $bmp = New-Object System.Drawing.Bitmap $bounds.Width, $bounds.Height
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size)
    $g.Dispose()
    $bmp.Save($OutPath, [System.Drawing.Imaging.ImageFormat]::Png)
    $bmp.Dispose()
    $meta.path = $OutPath
}

if ($ElementsPath -ne "") {
    $enumMeta = Invoke-CuUiaEnumeration -ElementsPath $ElementsPath -Scope $Scope -Find $Find -BudgetMs $BudgetMs -WindowBudgetMs $WindowBudgetMs -ProgressPath $ProgressPath -SkipWindows $SkipWindows -SkipPids $SkipPids -OffscreenMode $OffscreenMode -TextQuota $TextQuota -WindowHwnd $WindowHwnd -StopOnMatch $StopOnMatch -DegradeForTest:$DegradeForTest
    foreach ($k in $enumMeta.Keys) { $meta[$k] = $enumMeta[$k] }
}

# 深度提到 5：windowsNotScanned 是 [{name,pid,exe,why}] 的数组（任务单 06 · BUG-003），
# Depth 3 会把数组里的元素压成字符串。
Write-Output ($meta | ConvertTo-Json -Compress -Depth 5)
