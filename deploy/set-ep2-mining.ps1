param(
    [Parameter(Mandatory = $true)]
    [ValidateRange(1, 40)]
    [int]$Threads
)

$ErrorActionPreference = 'Stop'
$Base = 'D:\Monero\xmrig'
$Exe = Join-Path $Base 'xmrig.exe'
$ThreadsFile = Join-Path $Base 'automation-threads.txt'
$TaskName = 'MoneroMining'

function Get-Miner {
    Get-CimInstance Win32_Process -Filter "Name='xmrig.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -like "*$Base*" }
}

function Get-MinerThreads {
    $cmd = (Get-Miner | Select-Object -First 1).CommandLine
    if (-not $cmd) { return $null }
    if ($cmd -match '--threads=(\d+)') { return [int]$Matches[1] }
    return $null
}

# Espera o minerador rodar com a contagem pedida. Devolve $true quando converge.
function Wait-MinerThreads([int]$wanted, [int]$seconds) {
    for ($i = 0; $i -lt ($seconds * 2); $i++) {
        if ((Get-MinerThreads) -eq $wanted) { return $true }
        Start-Sleep -Milliseconds 500
    }
    return ((Get-MinerThreads) -eq $wanted)
}

if (-not (Test-Path $Exe)) {
    Write-Error "xmrig.exe nao encontrado em $Exe"
    exit 1
}

Set-Content -Path $ThreadsFile -Value $Threads -NoNewline

# O launcher (start-xmrig.ps1) tem o arquivo como fonte de verdade e rele a cada 5 s:
# nao e preciso reiniciar a tarefa — reiniciar custa ~10 s de mineracao perdida e deixa
# o supervisor anterior matando o minerador novo ("TAREFA PARADA (supervisor orfao)").
if (Wait-MinerThreads $Threads 20) {
    Write-Output 'restarted=false cmdline_ok=true source=file'
    exit 0
}

# Nao convergiu. Duas causas possiveis: a tarefa esta parada, ou o launcher instalado e
# antigo (tinha o numero de threads fixo no codigo e ignorava este arquivo — foi
# exatamente o que quebrou a reducao em 28/11). Reinicia a tarefa uma vez e verifica.
$antes = Get-MinerThreads
if ($null -eq $antes) { $antes = 'nenhum minerador' }
Write-Output ("launcher nao reagiu ao arquivo (threads atuais: {0}) - reiniciando a tarefa" -f $antes)

Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
for ($i = 0; $i -lt 20; $i++) {
    if (-not (Get-Miner)) { break }
    Start-Sleep -Milliseconds 500
}
foreach ($process in (Get-Miner)) {
    Stop-Process -Id $process.ProcessId -Force -ErrorAction SilentlyContinue
}
Start-ScheduledTask -TaskName $TaskName -ErrorAction Stop

# XMRig aparece na lista de processos poucos segundos depois do start; 25 s cobre um
# boot lento sem esticar o caminho de falha (cada segundo aqui e mineracao parada).
if (Wait-MinerThreads $Threads 25) {
    Write-Output 'restarted=true cmdline_ok=true source=task'
    exit 0
}

$atual = Get-MinerThreads
if ($null -eq $atual) {
    $msg = 'xmrig nao esta rodando apos reiniciar a tarefa {0} (esperado --threads={1})' -f $TaskName, $Threads
} else {
    $msg = ('launcher nao aplica --threads={0} (atual: {1}). O start-xmrig.ps1 instalado e antigo: ' +
        'rode deploy\install-ep2-launcher.ps1 para instalar a versao que le automation-threads.txt') -f $Threads, $atual
}
Write-Error $msg
exit 1
