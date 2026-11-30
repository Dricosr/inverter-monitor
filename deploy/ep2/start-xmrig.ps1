# start-xmrig.ps1 - inicia o minerador XMRig (Monero/RandomX) no Windows.
#
# Ciclo de vida (mesmo padrao das outras tarefas desta maquina):
#   Tarefa -> wscript (ESPERA) -> este script (fica vivo) -> xmrig.exe
# Ao parar a tarefa o Task Scheduler mata o wscript; este script detecta em ate 5 s
# e encerra o xmrig, para nao deixar o minerador orfao rodando para sempre.
#
# PRIORIDADE BAIXA: o minerador roda em BelowNormal, cedendo CPU para o app do
# Auto History (porta 3030), Redis, controlador de fans e demais servicos.
# Para deixar ainda mais discreto, troque $Prioridade por 'Idle'.
#
# THREADS - fonte de verdade: o arquivo automation-threads.txt (um numero inteiro).
#   - existe e valido (1..40) -> usa aquele valor
#   - ausente/invalido        -> usa $ThreadsPadrao
#   O laco RE-LE o arquivo a cada 5 s: mudar o numero la reinicia o xmrig sozinho, sem
#   editar script e sem tocar na tarefa. Para reduzir a mineracao:
#       '9' | Set-Content D:\Monero\xmrig\automation-threads.txt
#
# ATENCAO: nas versoes do XMRig para Windows a chave cpu.threads do config.json e
# IGNORADA - a contagem real vem do parametro --threads. Editar o config.json NAO
# reduz nada (foi por isso que a reducao de 30/11 falhou); este script le o .txt.
#
# ASCII puro de proposito: o PowerShell 5.1 le arquivo sem BOM como ANSI e os
# acentos quebram o parser.

$ErrorActionPreference = 'Stop'

$Base       = 'D:\Monero\xmrig'
$Exe        = Join-Path $Base 'xmrig.exe'
$Cfg        = Join-Path $Base 'config.json'
$Log        = Join-Path $Base 'logs\starter.log'
$ThreadsPadrao = 30
$ThreadsArq    = Join-Path $Base 'automation-threads.txt'
$ThreadsMin    = 1
$ThreadsMax    = 40
$Prioridade    = 'BelowNormal'

function Log([string]$msg) {
    $linha = '[{0}] {1}' -f (Get-Date -Format s), $msg
    Add-Content -Path $Log -Value $linha -ErrorAction SilentlyContinue
}

# contagem de threads desejada: automation-threads.txt (1 numero) ou o padrao
function Get-ThreadsAlvo {
    if (Test-Path $ThreadsArq) {
        $raw = ''
        try { $raw = Get-Content -Path $ThreadsArq -Raw -ErrorAction Stop } catch { $raw = '' }
        if ($null -ne $raw) { $raw = ([string]$raw).Trim() }
        if ($raw) {
            $n = 0
            if ([int]::TryParse($raw, [ref]$n) -and $n -ge $ThreadsMin -and $n -le $ThreadsMax) {
                return $n
            }
            Log ('automation-threads.txt invalido (''{0}'') - usando padrao {1}' -f $raw, $ThreadsPadrao)
        }
    }
    return $ThreadsPadrao
}

# sobe o xmrig com a contagem pedida, aplicando a prioridade baixa
function Iniciar-Xmrig {
    param([int]$threads)
    $p = Start-Process -FilePath $Exe `
                       -ArgumentList "--config=$Cfg", "--threads=$threads", "--no-color" `
                       -WorkingDirectory $Base -PassThru -WindowStyle Hidden
    try {
        $g = Get-Process -Id $p.Id -ErrorAction Stop
        $g.PriorityClass = $Prioridade
        Log ('xmrig iniciado (PID {0}) threads={1} prioridade={2}' -f $p.Id, $threads, $Prioridade)
    } catch {
        Log ('xmrig iniciado (PID {0}) - FALHA ao aplicar prioridade {1}: {2}' -f $p.Id, $Prioridade, $_.Exception.Message)
    }
    return $p
}

# nao duplica: se ja existe um minerador deste caminho, sai
$ja = Get-CimInstance Win32_Process -Filter "Name='xmrig.exe'" -ErrorAction SilentlyContinue |
      Where-Object { $_.CommandLine -like "*$Base*" }
if ($ja) {
    Log ('xmrig ja esta rodando (PID {0}) - nada a fazer' -f ($ja.ProcessId -join ','))
    exit 0
}

$threadsAtivos = Get-ThreadsAlvo
$proc = Iniciar-Xmrig -threads $threadsAtivos

# --- guarda de ciclo de vida -------------------------------------------------
$paiPid = (Get-CimInstance Win32_Process -Filter "ProcessId=$PID" -ErrorAction SilentlyContinue).ParentProcessId
while ($true) {
    # a reducao pedida pela automacao entra em vigor aqui, sem tocar na tarefa
    $alvo = Get-ThreadsAlvo
    if ($alvo -ne $threadsAtivos) {
        Log ('threads-alvo mudou {0} -> {1} - reiniciando o xmrig' -f $threadsAtivos, $alvo)
        try { Stop-Process -Id $proc.Id -Force -ErrorAction Stop } catch { }
        Start-Sleep -Seconds 2
        $threadsAtivos = $alvo
        $proc = Iniciar-Xmrig -threads $threadsAtivos
        continue
    }
    if (-not (Get-Process -Id $proc.Id -ErrorAction SilentlyContinue)) {
        Log ('xmrig terminou sozinho (PID {0}) - supervisor saindo' -f $proc.Id)
        break
    }
    if ($paiPid -gt 0) {
        $pai = Get-CimInstance Win32_Process -Filter "ProcessId=$paiPid" -ErrorAction SilentlyContinue
        if (-not $pai -or $pai.Name -ne 'wscript.exe') {
            Log ('TAREFA PARADA (supervisor orfao) - encerrando o minerador (PID {0})' -f $proc.Id)
            try { Stop-Process -Id $proc.Id -Force -ErrorAction Stop } catch { }
            break
        }
    }
    Start-Sleep -Seconds 5
}
