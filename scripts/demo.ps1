param(
  [string]$BaseUrl = 'http://127.0.0.1:4321'
)
$ErrorActionPreference = 'Stop'

# M9 起纯 Web：演示不再通过 CLI，而是向已启动的面板工作台派发 dry-run 任务。
# 先在一个终端运行 `pnpm panel`（首次需 `pnpm panel:build`），再运行本脚本。
function Invoke-Api {
  param([string]$Method, [string]$Path, [object]$Body)
  $params = @{ Method = $Method; Uri = "$BaseUrl$Path"; TimeoutSec = 30 }
  if ($null -ne $Body) {
    $params.ContentType = 'application/json; charset=utf-8'
    $params.Body = ($Body | ConvertTo-Json -Compress)
  }
  Invoke-RestMethod @params
}

try {
  Invoke-Api GET '/api/tasks' | Out-Null
} catch {
  Write-Host "面板未启动：$BaseUrl" -ForegroundColor Red
  Write-Host '请先在另一个终端运行 pnpm panel（首次需 pnpm panel:build），再执行本脚本。' -ForegroundColor Yellow
  exit 1
}

$scenarios = @(
  @{ Label = '纯问数'; Input = '2025年洗衣凝珠卖了多少钱' },
  @{ Label = '模糊输入澄清'; Input = '洗衣凝珠最近表现怎么样' },
  @{ Label = '越权区域拒绝'; Input = '2025年西南地区洗衣凝珠销量是多少' },
  @{ Label = '超出覆盖区间'; Input = '2026年洗衣凝珠销量是多少' },
  @{ Label = '数据+评论混合调研'; Input = '查出华南洗衣凝珠差评率飙升原因并结合评论输出改进 PRD' }
)
$terminal = @('DONE', 'FAILED', 'CLARIFYING', 'DENIED', 'CANCELLED')
$failed = $false
# 每轮演示用独立会话，避免同命题任务被幂等复用，也让 5 个任务在面板里归到同一段对话。
$sessionId = "demo-$([guid]::NewGuid().ToString('N').Substring(0, 12))"

foreach ($scenario in $scenarios) {
  $dispatch = Invoke-Api POST '/api/dispatch' @{ input = $scenario.Input; dryRun = $true; sessionId = $sessionId }
  $taskId = $dispatch.taskId
  Write-Host ("=== {0} === taskId={1}" -f $scenario.Label, $taskId) -ForegroundColor Cyan

  $deadline = (Get-Date).AddSeconds(120)
  $snapshot = $null
  while ((Get-Date) -lt $deadline) {
    try {
      $snapshot = Invoke-Api GET ("/api/tasks/" + [uri]::EscapeDataString($taskId))
    } catch {
      Start-Sleep -Milliseconds 500
      continue
    }
    if ($terminal -contains $snapshot.state) { break }
    Start-Sleep -Milliseconds 500
  }

  if ($null -eq $snapshot -or -not ($terminal -contains $snapshot.state)) {
    Write-Host '  120s 内未到终态' -ForegroundColor Red
    $failed = $true
    continue
  }
  Write-Host ("  state={0} degraded={1} gaps={2}" -f $snapshot.state, $snapshot.degraded, $snapshot.gaps.Count)
}

if ($failed) { exit 1 }
Write-Host "`n演示会话：$sessionId" -ForegroundColor Green
Write-Host "演示任务已全部落盘，打开 $BaseUrl 在任务列表中查看。" -ForegroundColor Green
