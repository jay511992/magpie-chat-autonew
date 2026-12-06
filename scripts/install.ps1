param(
    [string]$Magpie = 'magpie',
    [string]$ConfigDirectory = '',
    [switch]$Disable
)

$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$env:PYTHONIOENCODING = 'utf-8'

$Magpie = (Get-Command -Name $Magpie -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
if (-not $ConfigDirectory) {
    $configRoot = if ($env:XDG_CONFIG_HOME) { $env:XDG_CONFIG_HOME } else { Join-Path $env:USERPROFILE '.config' }
    $ConfigDirectory = Join-Path $configRoot 'magpie'
}
$ConfigDirectory = [System.IO.Path]::GetFullPath($ConfigDirectory)
if ((Split-Path -Leaf $ConfigDirectory) -ne 'magpie') { throw 'ConfigDirectory 必须是名为 magpie 的配置目录。' }
$env:XDG_CONFIG_HOME = Split-Path -Parent $ConfigDirectory
$installDirectory = Join-Path $ConfigDirectory 'local-plugins\magpie-chat-autonew'
$backupFile = Join-Path $installDirectory 'install-backup.json'
$guardTokenFile = Join-Path $installDirectory 'guard-token.txt'
$targetProviders = @('chat', 'xingchiapi', 'omni-gpt')
$sessionHeaders = @('session-id', 'thread-id', 'x-codex-window-id')

function Invoke-MagpieCommand {
    param([string[]]$Arguments)
    $commandResult = & $Magpie @Arguments 2>&1
    $commandExitCode = $LASTEXITCODE
    if ($commandExitCode -ne 0) { throw "Magpie $($Arguments[0]) 操作失败，退出码 $commandExitCode。" }
    return ($commandResult -join [Environment]::NewLine)
}

function Read-InstallBackup {
    $backup = [ordered]@{ version = 2; providers = [ordered]@{} }
    if (-not (Test-Path -LiteralPath $backupFile -PathType Leaf)) { return $backup }
    $saved = Get-Content -LiteralPath $backupFile -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($saved.version -eq 2 -and $saved.providers) {
        foreach ($property in $saved.providers.PSObject.Properties) {
            $backup.providers[$property.Name] = $property.Value
        }
    } elseif ($saved.provider -and $null -ne $saved.headers) {
        $backup.providers[$saved.provider] = [ordered]@{ headers = $saved.headers; savedAt = $saved.savedAt }
    } else {
        throw '安装前配置备份格式无效，请检查 install-backup.json。'
    }
    return $backup
}

$providerFile = Join-Path $ConfigDirectory 'providers.json'
$providerConfig = Get-Content -LiteralPath $providerFile -Raw -Encoding UTF8 | ConvertFrom-Json
$backup = Read-InstallBackup

if ($Disable) {
    $null = Invoke-MagpieCommand -Arguments @('plugin', 'off', $installDirectory)
    foreach ($providerId in $backup.providers.Keys) {
        if (-not @($providerConfig.providers | Where-Object { $_.id -eq $providerId }).Count) { continue }
        $savedHeaders = $backup.providers[$providerId]
        $restoreArguments = @('provider', 'set', $providerId)
        foreach ($header in $sessionHeaders) {
            $property = $savedHeaders.headers.PSObject.Properties[$header]
            $restoreArguments += "header.$header=$($property.Value)"
        }
        $null = Invoke-MagpieCommand -Arguments $restoreArguments
    }
    Write-Output '已停用供应商自动新会话，并恢复已备份供应商安装前的会话 header。'
    exit 0
}

$activeProviders = @()
foreach ($providerId in $targetProviders) {
    $providers = @($providerConfig.providers | Where-Object { $_.id -eq $providerId })
    if ($providers.Count -gt 1) { throw "供应商 ID 不唯一：$providerId" }
    if ($providers.Count -eq 0) { continue }
    if (-not $providers[0].responses) { throw "$providerId 必须已配置 Responses 地址。" }
    $activeProviders += $providerId
    if (-not $backup.providers.Contains($providerId)) {
        $headersToSave = [ordered]@{}
        foreach ($header in $sessionHeaders) {
            if ($null -ne $providers[0].headers) {
                $property = $providers[0].headers.PSObject.Properties[$header]
                if ($property) { $headersToSave[$header] = $property.Value }
            }
        }
        $backup.providers[$providerId] = [ordered]@{ headers = $headersToSave; savedAt = [DateTime]::UtcNow.ToString('o') }
    }
}
if (-not $activeProviders.Count) { throw '本机至少需要 chat、xingchiapi、omni-gpt 中的一个供应商。' }

$sourceDirectory = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$null = New-Item -ItemType Directory -Path $installDirectory -Force
$backup | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $backupFile -Encoding UTF8
if ($sourceDirectory.TrimEnd('\') -ne $installDirectory.TrimEnd('\')) {
    foreach ($name in @('src', 'scripts', 'docs', 'package.json', 'README.md', 'LICENSE', 'THIRD_PARTY_NOTICES.md')) {
        $sourcePath = Join-Path $sourceDirectory $name
        if (-not (Test-Path -LiteralPath $sourcePath)) { throw "安装文件缺失：$sourcePath" }
        Copy-Item -LiteralPath $sourcePath -Destination $installDirectory -Recurse -Force
    }
}
$null = Invoke-MagpieCommand -Arguments @('plugin', 'add', $installDirectory)
$null = Invoke-MagpieCommand -Arguments @('plugin', 'on', $installDirectory)
if (-not (Test-Path -LiteralPath $guardTokenFile -PathType Leaf)) {
    $guardBytes = New-Object byte[] 32
    $guardRandom = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try { $guardRandom.GetBytes($guardBytes) } finally { $guardRandom.Dispose() }
    [BitConverter]::ToString($guardBytes).Replace('-', '').ToLowerInvariant() | Set-Content -LiteralPath $guardTokenFile -Encoding UTF8
}
$guardToken = (Get-Content -LiteralPath $guardTokenFile -Raw -Encoding UTF8).Trim()
if ($guardToken -notmatch '^[a-f0-9]{64}$') { throw '内部执行凭证损坏，请检查 guard-token.txt。' }
$pluginOptions = @{ enabled = $true; providers = @($activeProviders); roundLimit = 90; keepRecent = 4; gatewayTimeoutMs = 10000; guardToken = $guardToken } | ConvertTo-Json -Compress
$null = Invoke-MagpieCommand -Arguments @('plugin', 'options', $installDirectory, $pluginOptions)
foreach ($providerId in $activeProviders) {
    $null = Invoke-MagpieCommand -Arguments @('provider', 'set', $providerId, 'header.session-id=${threadId}', 'header.thread-id=${threadId}', 'header.x-codex-window-id=${threadId}')
}
$null = Invoke-MagpieCommand -Arguments @('healthcheck')
$loaded = (Invoke-MagpieCommand -Arguments @('plugin', 'list', '--json')) | ConvertFrom-Json
$entry = @($loaded.loaded | Where-Object { $_.spec -eq $installDirectory })
$middleware = $loaded.middleware.PSObject.Properties[$installDirectory].Value
if ($entry.Count -ne 1 -or $entry[0].error -or -not $middleware -or $middleware.error) { throw '插件安装后加载检查失败，请查看 Magpie 的插件状态。' }
if ($middleware.hooks -notcontains 'onRequest') { throw '插件请求校验中间件没有加载。' }
@{ installedAt = [DateTime]::UtcNow.ToString('o'); plugin = $installDirectory; providers = @($activeProviders); roundLimit = 90; health = 'passed'; middleware = $middleware.hooks } |
    ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $installDirectory 'install-report.json') -Encoding UTF8
Write-Output "已安装：$installDirectory"
Write-Output "范围：直连 $($activeProviders -join '、') / Responses；阈值：各 90；网关健康及插件加载检查通过。"
exit 0
