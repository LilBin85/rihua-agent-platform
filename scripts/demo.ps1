$ErrorActionPreference = 'Stop'

function Invoke-Checked {
  param([string]$Label, [string[]]$Command)
  Write-Host "`n=== $Label ===" -ForegroundColor Cyan
  $arguments = @($Command | Select-Object -Skip 1)
  & $Command[0] @arguments
  if ($LASTEXITCODE -ne 0) {
    throw "Command failed ($LASTEXITCODE): $($Command -join ' ')"
  }
}

$runId = [guid]::NewGuid().ToString('N').Substring(0, 12)
$session = "demo-$runId"
$tasks = @(
  @{ Label = '路由到 ChatBI'; Id = "demo-$runId-route"; Args = @('ask', '--dry-run', '--input', '2025年各品类销量是多少') },
  @{ Label = '模糊输入澄清'; Id = "demo-$runId-clarify"; Args = @('ask', '--dry-run', '--input', '帮我看看这个') },
  @{ Label = 'ChatBI 口径与证据'; Id = "demo-$runId-answer"; Args = @('chatbi', '--ask', '2025年洗衣凝珠卖了多少钱', '--dry-run') },
  @{ Label = '权限越界拒绝'; Id = "demo-$runId-denied"; Args = @('chatbi', '--ask', '2025年西南地区洗衣凝珠销量是多少', '--dry-run') },
  @{ Label = '超出日期范围'; Id = "demo-$runId-out-of-range"; Args = @('chatbi', '--ask', '2026年洗衣凝珠销量是多少', '--dry-run') },
  @{ Label = '会话首轮'; Id = "demo-$runId-turn1"; Args = @('ask', '--dry-run', '--input', '2025年销量是多少', '--session', $session) },
  @{ Label = '会话追问'; Id = "demo-$runId-turn2"; Args = @('ask', '--dry-run', '--input', '那华南呢', '--session', $session) }
)

Invoke-Checked '构建固定种子的模拟数仓' @('pnpm', 'dw:build')
foreach ($task in $tasks) {
  Invoke-Checked $task.Label (@('pnpm') + $task.Args + @('--task-id', $task.Id))
}

Write-Host "`n演示完成。会话 ID：$session" -ForegroundColor Green
Write-Host '运行 pnpm panel 后访问 http://127.0.0.1:4321 查看运行记录与产物。'
