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
$tray.Text = "Dwell"
$tray.Visible = $true

$menu = New-Object System.Windows.Forms.ContextMenuStrip

$miOpen = $menu.Items.Add("打开控制台")
$miOpen.Add_Click({ Start-Process $Url })

$miLogs = $menu.Items.Add("打开日志目录")
$miLogs.Add_Click({ if (Test-Path $LogDir) { Start-Process explorer.exe $LogDir } })

$menu.Items.Add("-") | Out-Null

function Read-HttpErrorDetail($err) {
  $status = 0
  $message = ''
  try {
    if ($err.Exception.Response) {
      $status = [int]$err.Exception.Response.StatusCode
    }
  } catch {}
  try {
    if ($err.ErrorDetails -and $err.ErrorDetails.Message) {
      $detail = $err.ErrorDetails.Message | ConvertFrom-Json
      if ($detail.error) { $message = [string]$detail.error }
    }
  } catch {}
  if (-not $message) {
    try {
      if ($err.Exception.Response) {
        $stream = $err.Exception.Response.GetResponseStream()
        if ($stream) {
          $reader = New-Object System.IO.StreamReader($stream, [System.Text.Encoding]::UTF8)
          $raw = $reader.ReadToEnd()
          $reader.Dispose()
          if ($raw) {
            $detail = $raw | ConvertFrom-Json
            if ($detail.error) { $message = [string]$detail.error }
          }
        }
      }
    } catch {}
  }
  return @{ status = $status; message = $message }
}

function Invoke-HubShutdown($origin, $scope, [bool]$Force) {
  $confirmBody = if ($Force) { @{ action = 'shutdown'; scope = $scope; force = $true } } else { @{ action = 'shutdown'; scope = $scope } }
  $grant = Invoke-RestMethod -Method Post -Uri "$origin/api/control/confirm" -Headers @{ Origin = $origin; 'X-Dwell-Action' = 'control-confirm' } -ContentType 'application/json' -Body ($confirmBody | ConvertTo-Json -Compress) -TimeoutSec 3
  if (-not $grant.ok -or -not $grant.challenge) { throw '未取得关闭确认凭证' }
  $result = Invoke-RestMethod -Method Post -Uri "$origin/api/shutdown" -Headers @{ Origin = $origin; 'X-Dwell-Action' = 'control-shutdown' } -ContentType 'application/json' -Body (@{ challenge = $grant.challenge } | ConvertTo-Json -Compress) -TimeoutSec 3
  if (-not $result.ok) { throw '中枢未确认关闭' }
}

$miExit = $menu.Items.Add("关闭中枢与桥接")
$miExit.Add_Click({
  $origin = ([Uri]$Url).GetLeftPart([UriPartial]::Authority)
  $scope = $null
  try {
    $cfg = Invoke-RestMethod -Method Get -Uri "$origin/api/config" -TimeoutSec 3
    $scope = @{ ownerQq = [long]$cfg.qq.owner_qq; groupId = [long]$cfg.qq.group_id }
    Invoke-HubShutdown $origin $scope $false
  } catch {
    $info = Read-HttpErrorDetail $_
    if ($scope -and $info.status -eq 409 -and $info.message -ne '中枢正在关闭') {
      $reason = if ($info.message) { $info.message } else { '当前仍有消息、回复或授权正在处理。' }
      $prompt = "$reason`n`n强制退出将中断当前任务并停止中枢与本地桥接。是否仍要强制退出？"
      $ans = [System.Windows.Forms.MessageBox]::Show($prompt, '存在正在进行的任务', [System.Windows.Forms.MessageBoxButtons]::YesNo, [System.Windows.Forms.MessageBoxIcon]::Warning, [System.Windows.Forms.MessageBoxDefaultButton]::Button2)
      if ($ans -ne [System.Windows.Forms.DialogResult]::Yes) { return }
      try {
        Invoke-HubShutdown $origin $scope $true
      } catch {
        $forceInfo = Read-HttpErrorDetail $_
        $message = if ($forceInfo.message) { $forceInfo.message } else { '强制退出失败，请在控制台检查中枢状态。' }
        [System.Windows.Forms.MessageBox]::Show($message, '未关闭中枢', [System.Windows.Forms.MessageBoxButtons]::OK, [System.Windows.Forms.MessageBoxIcon]::Warning) | Out-Null
        return
      }
    } else {
      $message = if ($info.message) { $info.message } else { '中枢未确认关闭，请在控制台检查是否仍有消息或授权正在处理。' }
      [System.Windows.Forms.MessageBox]::Show($message, '未关闭中枢', [System.Windows.Forms.MessageBoxButtons]::OK, [System.Windows.Forms.MessageBoxIcon]::Warning) | Out-Null
      return
    }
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
