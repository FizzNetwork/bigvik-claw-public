# fix-bridges.ps1 -- v8.8.12 bridge hard reset + verify + start
#
# Run this when:
#  - Claude cowork isn't replying to messages in -5172572981
#  - Vik is posting to the wrong TG channel
#  - /bridge/health is showing a stale version
#
# What it does:
#  1. Kills all running node.exe processes (nukes stale bridges + stuck BVC)
#  2. Removes stale pid-files from %APPDATA%\BigVik\vault
#  3. Sanity-checks vik-tg-bridge.json and vik-tg-bridge-claude.json:
#       - both exist
#       - both have bot_token
#       - cowork cfg has claude_channels:[-5172572981]
#       - primary cfg has authorized_chats with Jacob DM 6986798836
#  4. Prints next-step commands to paste (start BVC + start cowork bridge)
#
# Usage:
#   cd "C:\Users\Jacob\Desktop\vikCLAWPROJECT\bigvikclaw\v3-ipc"
#   powershell -ExecutionPolicy Bypass -File scripts\fix-bridges.ps1

$ErrorActionPreference = 'Continue'
$vault = Join-Path $env:APPDATA 'BigVik\vault'
$primaryCfg = Join-Path $vault 'vik-tg-bridge.json'
$coworkCfg  = Join-Path $vault 'vik-tg-bridge-claude.json'
$coworkChat = -5172572981
$jacobDm    = 6986798836

Write-Host ""
Write-Host "=== STEP 1: kill all node processes ===" -ForegroundColor Cyan
Get-Process node -ErrorAction SilentlyContinue | ForEach-Object {
    Write-Host "  killing node pid=$($_.Id)"
    Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue
}
Start-Sleep -Seconds 2
$remaining = (Get-Process node -ErrorAction SilentlyContinue | Measure-Object).Count
Write-Host "  node processes remaining: $remaining"

Write-Host ""
Write-Host "=== STEP 2: clear stale pid-files ===" -ForegroundColor Cyan
Get-ChildItem -Path $vault -Filter 'vik-tg-bridge*.pid' -ErrorAction SilentlyContinue | ForEach-Object {
    Write-Host "  removing $($_.FullName)"
    Remove-Item $_.FullName -Force -ErrorAction SilentlyContinue
}

Write-Host ""
Write-Host "=== STEP 3: config sanity ===" -ForegroundColor Cyan
function Test-Cfg($path, $label, $requireClaude, $requireAuth) {
    if (!(Test-Path $path)) { Write-Host "  [FAIL] $label missing at $path" -ForegroundColor Red; return $false }
    try {
        $c = Get-Content $path -Raw | ConvertFrom-Json
    } catch {
        Write-Host ("  [FAIL] {0}: can't parse JSON ({1})" -f $label, $_) -ForegroundColor Red; return $false
    }
    if (-not $c.bot_token -or $c.bot_token.Length -lt 20) {
        Write-Host ("  [FAIL] {0}: bot_token missing or too short" -f $label) -ForegroundColor Red; return $false
    }
    Write-Host ("  [OK]  {0} bot_token present ({1}...)" -f $label, $c.bot_token.Substring(0,10)) -ForegroundColor Green
    if ($requireClaude) {
        $ok = $false
        if ($c.claude_channels) {
            foreach ($x in $c.claude_channels) { if ([long]$x -eq $coworkChat) { $ok = $true } }
        }
        if ($ok) { Write-Host ("  [OK]  {0} claude_channels contains {1}" -f $label, $coworkChat) -ForegroundColor Green }
        else     { Write-Host ("  [FAIL] {0} claude_channels missing {1} -- FIX: add `"claude_channels`": [{1}] to {2}" -f $label, $coworkChat, $path) -ForegroundColor Red }
    }
    if ($requireAuth) {
        $ok = $false
        if ($c.authorized_chats) {
            foreach ($x in $c.authorized_chats) { if ([long]$x -eq $jacobDm) { $ok = $true } }
        }
        if ($ok) { Write-Host ("  [OK]  {0} authorized_chats contains Jacob DM {1}" -f $label, $jacobDm) -ForegroundColor Green }
        else     { Write-Host ("  [WARN] {0} authorized_chats missing Jacob DM {1}" -f $label, $jacobDm) -ForegroundColor Yellow }
    }
    return $true
}
$primaryOk = Test-Cfg $primaryCfg 'primary (@viksniperbot)' $true  $true
$coworkOk  = Test-Cfg $coworkCfg  'cowork  (@BigVikBot)'    $true  $false

# authorized_chats for cowork cfg should include the cowork group as well
if ($coworkOk) {
    try {
        $c = Get-Content $coworkCfg -Raw | ConvertFrom-Json
        $hasGrp = $false
        if ($c.authorized_chats) { foreach ($x in $c.authorized_chats) { if ([long]$x -eq $coworkChat) { $hasGrp = $true } } }
        if ($hasGrp) { Write-Host "  [OK]  cowork  (@BigVikBot) authorized_chats contains cowork group $coworkChat" -ForegroundColor Green }
        else         { Write-Host "  [FAIL] cowork  (@BigVikBot) authorized_chats missing $coworkChat -- FIX: add to authorized_chats" -ForegroundColor Red }
    } catch {}
}

Write-Host ""
Write-Host "=== STEP 4: next steps -- paste these two commands ===" -ForegroundColor Cyan
Write-Host ""
Write-Host "Terminal A (BVC):" -ForegroundColor Yellow
Write-Host "  cd `"C:\Users\Jacob\Desktop\vikCLAWPROJECT\bigvikclaw\v3-ipc`""
Write-Host "  npm start"
Write-Host ""
Write-Host "  ^ this starts BVC, which auto-spawns the PRIMARY bridge (@viksniperbot)."
Write-Host "    v8.8.12 per-connector pid-file means this no longer blocks the cowork bridge."
Write-Host ""
Write-Host "Terminal B (cowork bridge -- @BigVikBot for Claude cowork group):" -ForegroundColor Yellow
Write-Host "  `$env:VIK_BRIDGE_CONFIG = `"`$env:APPDATA\BigVik\vault\vik-tg-bridge-claude.json`""
Write-Host "  cd C:\Users\Jacob\Desktop\social-vik\bridge"
Write-Host "  node vik-tg-bridge.js"
Write-Host ""
Write-Host "  ^ this starts the cowork bridge. It will tee messages from chat_id $coworkChat"
Write-Host "    to %APPDATA%\BigVik\vault\cowork-inbox.jsonl (skipping Vik's reply loop)."
Write-Host ""
Write-Host "Terminal C (smoke loop -- optional):" -ForegroundColor Yellow
Write-Host "  cd `"C:\Users\Jacob\Desktop\vikCLAWPROJECT\bigvikclaw\v3-ipc`""
Write-Host "  node scripts\bridge-smoke.js"
Write-Host ""
Write-Host "=== STEP 5: verify ==="  -ForegroundColor Cyan
Write-Host "  curl http://localhost:8477/bridge/health    -- should show version <current> (probe with Invoke-RestMethod http://localhost:8477/bridge/health)"
Write-Host "  Send a DM to @BigVikBot in the Claude cowork group -- check for cowork-inbox.jsonl entry:"
Write-Host "  cowork-inbox.jsonl entry would look like:"
Write-Host "    {`"ts`":`"...`",`"chat`":..,`"text`":`"...`"}"
Write-Host ""
Write-Host "Done. If /bridge/health returns the right version + cowork-inbox tees an entry, youre clean." -ForegroundColor Green
