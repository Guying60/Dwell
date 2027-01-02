param(
  [int]$ParentPid,
  [string]$Url,
  [string]$LogDir
)

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

# Select the tray size from the multi-resolution Dwell icon.
$icon = [System.Drawing.Icon]::new((Join-Path $PSScriptRoot 'dwell.ico'), [System.Windows.Forms.SystemInformation]::SmallIconSize)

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

try {
  [System.Windows.Forms.Application]::Run()
} finally {
  $icon.Dispose()
}
