$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$projectDirectory = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$distributionDirectory = Join-Path $projectDirectory 'dist'
$null = New-Item -ItemType Directory -Path $distributionDirectory -Force
Push-Location -LiteralPath $projectDirectory
try {
    $packResult = & npm.cmd pack --ignore-scripts --json --pack-destination $distributionDirectory 2> (Join-Path $distributionDirectory 'pack-stderr.log')
    if ($LASTEXITCODE -ne 0) { throw "npm pack 失败，退出码 $LASTEXITCODE。" }
    $packed = ($packResult -join [Environment]::NewLine) | ConvertFrom-Json
    $archive = Join-Path $distributionDirectory $packed[0].filename
    & tar.exe -xzf $archive -C $distributionDirectory
    if ($LASTEXITCODE -ne 0) { throw "解包 smoke 候选失败，退出码 $LASTEXITCODE。" }
    $packageDirectory = Join-Path $distributionDirectory 'package'
    $manifest = Get-Content -LiteralPath (Join-Path $projectDirectory 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    $zip = Join-Path $distributionDirectory "$($manifest.name)-$($manifest.version).zip"
    Compress-Archive -LiteralPath $packageDirectory -DestinationPath $zip -Force
    Write-Output $archive
    Write-Output $zip
} finally {
    Pop-Location
}
exit 0
