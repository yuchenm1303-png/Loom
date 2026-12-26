# Turns on automatic publishing of the phone app: gives the repository's Actions the key this computer signs it with,
# so that a published update installs over the app already on a phone. Run it once, on the computer that built that app.
# The key goes to an encrypted GitHub secret; anyone who holds it could make an update your phone accepts.
$ErrorActionPreference = "Stop"

$keystore = if ($env:LOOM_ANDROID_KEYSTORE) { $env:LOOM_ANDROID_KEYSTORE } else { Join-Path $env:USERPROFILE ".android\debug.keystore" }
if (-not (Test-Path -LiteralPath $keystore)) { throw "No keystore at $keystore." }
if (-not (Get-Command gh -ErrorAction SilentlyContinue)) { throw "GitHub CLI (gh) is needed, signed in to the account that owns the repository." }

[Convert]::ToBase64String([IO.File]::ReadAllBytes($keystore)) | gh secret set LOOM_ANDROID_KEYSTORE_BASE64 --repo yuchenm1303-png/Loom
if ($LASTEXITCODE -ne 0) { throw "gh could not set the secret." }

Write-Host "Done. The next green push to main that changes the phone app publishes it; to publish now:"
Write-Host "  gh workflow run android-release.yml --repo yuchenm1303-png/Loom"
