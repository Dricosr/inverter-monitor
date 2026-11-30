# install-ep2-launcher.ps1 - instala (ou atualiza) o launcher do XMRig da EP2.
#
# Por que este script existe: o contrato de threads da EP2 atravessa dois repositorios.
# O painel (este repo) escreve `D:\Monero\xmrig\automation-threads.txt`; quem LE esse
# arquivo e o `start-xmrig.ps1`, que vivia apenas em `D:\Monero\xmrig` — fora do git.
# Em 28/11/2026 alguem substituiu aquele arquivo por uma versao com o numero de threads
# FIXO no codigo (30). O painel continuou escrevendo o arquivo, o minerador continuou
# subindo com 30 threads e a reducao por bateria ficou 2 dias sem efeito, com a regra em
# `Falha` e o XMRig sendo reiniciado a cada 2 minutos.
#
# Agora o launcher e versionado em `deploy\ep2` e esta e a unica forma recomendada de
# instala-lo. Rode de novo depois de qualquer atualizacao do repo.
#
#   pwsh -File deploy\install-ep2-launcher.ps1            # instala e reinicia a tarefa
#   pwsh -File deploy\install-ep2-launcher.ps1 -CheckOnly # so compara, nao escreve

[CmdletBinding()]
param(
    [string]$Base = 'D:\Monero\xmrig',
    [string]$TaskName = 'MoneroMining',
    [switch]$CheckOnly
)

$ErrorActionPreference = 'Stop'
$Here = Split-Path -Parent $MyInvocation.MyCommand.Path
$Source = Join-Path $Here 'ep2'

$files = @('start-xmrig.ps1', 'start-xmrig-hidden.vbs')
$changed = @()

foreach ($name in $files) {
    $src = Join-Path $Source $name
    $dst = Join-Path $Base $name
    if (-not (Test-Path $src)) {
        Write-Error "arquivo do repo nao encontrado: $src"
        exit 1
    }
    $srcHash = (Get-FileHash $src -Algorithm SHA256).Hash
    $dstHash = if (Test-Path $dst) { (Get-FileHash $dst -Algorithm SHA256).Hash } else { $null }
    if ($srcHash -eq $dstHash) {
        Write-Output ("ok       {0}" -f $name)
        continue
    }
    $estado = if ($null -eq $dstHash) { 'ausente' } else { 'divergente' }
    Write-Output ("{0} {1} (instalado {2})" -f $estado.PadRight(8), $name, $estado)
    $changed += $name
    if (-not $CheckOnly) {
        Copy-Item -LiteralPath $src -Destination $dst -Force
    }
}

if (-not $changed.Count) {
    Write-Output 'launcher ja esta atualizado'
    exit 0
}

if ($CheckOnly) {
    Write-Output ("{0} arquivo(s) divergente(s): rode sem -CheckOnly para instalar" -f $changed.Count)
    exit 2
}

# O launcher lido pelo Task Scheduler e o que esta em memoria: reinicia a tarefa para o
# novo entrar em vigor. O minerador volta com a contagem de automation-threads.txt.
Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
for ($i = 0; $i -lt 20; $i++) {
    $vivo = Get-CimInstance Win32_Process -Filter "Name='xmrig.exe'" -ErrorAction SilentlyContinue |
            Where-Object { $_.CommandLine -like "*$Base*" }
    if (-not $vivo) { break }
    Start-Sleep -Milliseconds 500
}
Get-CimInstance Win32_Process -Filter "Name='xmrig.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -like "*$Base*" } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }

Start-ScheduledTask -TaskName $TaskName -ErrorAction Stop
Start-Sleep -Seconds 8

$cmd = (Get-CimInstance Win32_Process -Filter "Name='xmrig.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -like "*$Base*" } |
        Select-Object -First 1).CommandLine
Write-Output ("instalado: {0}" -f ($changed -join ', '))
Write-Output ("xmrig: {0}" -f ($(if ($cmd) { $cmd.Trim() } else { 'nao iniciou' })))
if (-not $cmd) { exit 1 }
exit 0
