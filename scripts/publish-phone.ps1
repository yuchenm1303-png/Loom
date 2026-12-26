# 发布手机版：让 GitHub 用 main 上的最新代码打包，手机在应用内更新。双击仓库根目录的“发布手机版.cmd”即可。
$ErrorActionPreference = "Stop"
$repo = "yuchenm1303-png/Loom"

# 本机代理开着就走代理。
if (-not $env:HTTPS_PROXY -and (Get-NetTCPConnection -LocalPort 7890 -State Listen -ErrorAction SilentlyContinue)) {
    $env:HTTPS_PROXY = $env:HTTP_PROXY = "http://127.0.0.1:7890"
}
if (-not (Get-Command gh -ErrorAction SilentlyContinue)) { throw "需要先安装并登录 GitHub CLI (gh)。" }

$secrets = gh secret list --repo $repo
if ($LASTEXITCODE -ne 0) { throw "连不上 GitHub，检查网络或代理，以及 gh 是否已登录。" }
if (-not ($secrets -match "LOOM_ANDROID_KEYSTORE_BASE64")) {
    Write-Host ""
    Write-Host "第一次发布，需要把这台电脑的应用签名钥匙存进仓库的加密 Secret。之后不用再做。"
    Write-Host "  - 拿到这把钥匙的人，能做出你手机会接受的更新包。"
    Write-Host "  - 存好以后，每次代码通过检查且手机端有改动，会自动公开发布新版。"
    if ((Read-Host "继续吗？输入 y 回车") -ne "y") { Write-Host "已取消，什么都没做。"; return }
    & (Join-Path $PSScriptRoot "setup-android-signing.ps1")
}

gh workflow run android-release.yml --repo $repo
if ($LASTEXITCODE -ne 0) { throw "没能启动发布。" }
Write-Host "已开始，在 GitHub 上打包。可以关掉窗口，不影响发布。"
Start-Sleep -Seconds 8
$id = gh run list --workflow android-release.yml --repo $repo --event workflow_dispatch --limit 1 --json databaseId --jq ".[0].databaseId"
gh run watch $id --repo $repo --exit-status
if ($LASTEXITCODE -ne 0) { throw "发布失败。详情：https://github.com/$repo/actions/runs/$id" }
Write-Host ""
Write-Host "完成。手机上打开 Loom：更多 → 版本与更新。"
