param(
  [int]$ParentPid,
  [string]$Url,
  [string]$LogDir
)

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

# Draw a crisp 32x32 3-orb icon in memory matching favicon.svg
$bmp = New-Object System.Drawing.Bitmap 32, 32
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$g.Clear([System.Drawing.Color]::Transparent)
$bg = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(245, 13, 15, 22))
$g.FillEllipse($bg, 1, 1, 30, 30)
$b1 = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(235, 236, 72, 153))
$b2 = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(225, 124, 108, 255))
$b3 = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(220, 59, 130, 246))
$g.FillEllipse($b1, 5, 6, 14, 14)
$g.FillEllipse($b2, 13, 6, 14, 14)
$g.FillEllipse($b3, 9, 13, 14, 14)
$g.Dispose()
$icon = [System.Drawing.Icon]::FromHandle($bmp.GetHicon())

$tray = New-Object System.Windows.Forms.NotifyIcon
$tray.Icon = $icon
$tray.Text = "QQ 三人 Agent 小群中枢"
$tray.Visible = $true

$menu = New-Object System.Windows.Forms.ContextMenuStrip

$miOpen = $menu.Items.Add("打开控制台")
$miOpen.Add_Click({ Start-Process $Url })

$miLogs = $menu.Items.Add("打开日志目录")
$miLogs.Add_Click({ if (Test-Path $LogDir) { Start-Process explorer.exe $LogDir } })

$menu.Items.Add("-") | Out-Null

$miExit = $menu.Items.Add("关闭中枢与桥接")
$miExit.Add_Click({
  $choice = [System.Windows.Forms.MessageBox]::Show(
    "确定关闭中枢与本地桥接？这会断开 QQ 连接并停止自动回复，不删除聊天记录。正在处理消息或授权时会拒绝关闭。",
    "确认关闭中枢",
    [System.Windows.Forms.MessageBoxButtons]::YesNo,
    [System.Windows.Forms.MessageBoxIcon]::Warning,
    [System.Windows.Forms.MessageBoxDefaultButton]::Button2)
  if ($choice -ne [System.Windows.Forms.DialogResult]::Yes) { return }
  try {
    $origin = ([Uri]$Url).GetLeftPart([UriPartial]::Authority)
    $cfg = Invoke-RestMethod -Method Get -Uri "$origin/api/config" -TimeoutSec 3
    $scope = @{ ownerQq = [long]$cfg.qq.owner_qq; groupId = [long]$cfg.qq.group_id }
    $grant = Invoke-RestMethod -Method Post -Uri "$origin/api/control/confirm" -Headers @{ Origin = $origin; 'X-Qunxi-Action' = 'control-confirm' } -ContentType 'application/json' -Body (@{ action = 'shutdown'; scope = $scope } | ConvertTo-Json -Compress) -TimeoutSec 3
    if (-not $grant.ok -or -not $grant.challenge) { throw '未取得关闭确认凭证' }
    $result = Invoke-RestMethod -Method Post -Uri "$origin/api/shutdown" -Headers @{ Origin = $origin; 'X-Qunxi-Action' = 'control-shutdown' } -ContentType 'application/json' -Body (@{ challenge = $grant.challenge } | ConvertTo-Json -Compress) -TimeoutSec 3
    if (-not $result.ok) { throw '中枢未确认关闭' }
  } catch {
    $message = '中枢未确认关闭，请在控制台检查是否仍有消息或授权正在处理。'
    try { $detail = $_.ErrorDetails.Message | ConvertFrom-Json; if ($detail.error) { $message = [string]$detail.error } } catch {}
    [System.Windows.Forms.MessageBox]::Show($message, '未关闭中枢', [System.Windows.Forms.MessageBoxButtons]::OK, [System.Windows.Forms.MessageBoxIcon]::Warning) | Out-Null
    return
  }
  $tray.Visible = $false
  $tray.Dispose()
  [System.Windows.Forms.Application]::Exit()
})

$tray.ContextMenuStrip = $menu
$tray.Add_DoubleClick({ Start-Process $Url })

# Exit cleanly if parent Node process terminates
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 2000
$timer.Add_Tick({
  if ($ParentPid -gt 0 -and -not (Get-Process -Id $ParentPid -ErrorAction SilentlyContinue)) {
    $timer.Stop()
    $tray.Visible = $false
    $tray.Dispose()
    [System.Windows.Forms.Application]::Exit()
  }
})
$timer.Start()

[System.Windows.Forms.Application]::Run()
