# Changelog

Formato baseado em [Keep a Changelog](https://keepachangelog.com/pt-BR/1.1.0/)
e versionamento [SemVer](https://semver.org/lang/pt-BR/).

## [1.6.5] — 2026-11-30

### A regra dependente ficava em `Confirmando` para sempre com o host desligado

Sintoma: com o ai-node desligado, `Parar mineração do ai-node` (e `Pausar a fila do Gate`,
que roda no mesmo host) ficavam em **Confirmando**, renovando a janela a cada ciclo e
nunca saindo disso.

A checagem de host existia — mas vinha **depois** da janela de confirmação:

```
leitura → alvo → janela de confirmacao (return) → executor → host desligado? → ...
```

Com `confirmSeconds: 60`, a janela nunca terminava de forma útil: a cada ciclo o alvo era
`active`, o `pending` era regravado com `since` novo (porque `settled` exige
`outcome` de ação já aplicada) e a regra voltava para `Confirmando`. O `Bloqueada`, quando
aparecia, era sobrescrito no ciclo seguinte. Resultado: uma janela eterna de "vou agir daqui
a 60 s" para uma ação **impossível** — a máquina que hospeda o Gate estava desligada.

### Corrigido

- **Host fora é checado antes da janela de confirmação** (`#hostBlocked`). A regra vai
  direto para `Bloqueada`, com `pending: null` e o texto
  `ai-node desligado pela regra "..." · nada a fazer ate voltar`. Durante a campanha de
  wake o texto diz `religando pela regra "..."` em vez de sugerir que já voltou.
- **Desabilitar/excluir uma regra bloqueada não tenta falar com o Gate morto.** Antes a
  liberação chamava o executor, o HTTP falhava e a regra recém-desativada aparecia em
  `Falha`. Agora ela é liberada localmente (`nada a liberar ate ele voltar`), porque o
  pedido ao Gate morre junto com a máquina.
- **`execution.hosts` exposto no painel** (`getHosts()`), com chip novo
  **`N ações bloqueadas`** e tooltip explicando o host. O contador "N de M regras atuando"
  deixou de contar regra bloqueada como se estivesse atuando.

### Testes

`host desligado nao deixa a regra presa em Confirmando`,
`pausar a fila do Gate tambem fica bloqueada com o ai-node fora`,
`campanha de wake e reportada como ainda desligado`, `quando o host volta, a regra sai do
bloqueio e a confirmacao recomeca`, `desabilitar uma regra bloqueada nao tenta falar com o
Gate desligado`, mais dois do payload do painel.

Verificado revertendo a correção: **7 testes** falham (inclusive os antigos de host
bloqueado, que só passavam porque usavam `confirmSeconds: 0`).

## [1.6.4] — 2026-11-30

### A redução da EP2 não funcionava — e o motivo estava fora do repositório

Sintoma: regra `ep2-mining-low-battery` em `Falha`, SOC em 33 %, e o XMRig reiniciado a
cada ~2 minutos. O erro no painel era só isto:

```
Command failed: powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden
-File D:\inverter-monitor\deploy\set-ep2-mining.ps1 -Threads 9
```

Reproduzido à mão, a causa apareceu: `restarted=true cmdline_ok=false`. A linha de
comando do minerador continuava `--threads=30`, e o `starter.log` confirmava:

```
[2026-11-28T10:29:00] xmrig iniciado (PID 19532) threads=9     <- funcionava
[2026-11-28T12:10:52] xmrig iniciado (PID 16320) threads=30    <- passou a ignorar o arquivo
```

O contrato de threads atravessa dois lugares: o painel **escreve**
`automation-threads.txt`; quem **lê** esse arquivo é o `start-xmrig.ps1`, que vivia apenas
em `D:\Monero\xmrig` — **fora do Git**. Em 28/11 às 12:00 ele foi substituído (junto com
`config.json` e o `.vbs`, todos com o mesmo timestamp) por uma versão com
`$Threads = 30` **fixo no código**. O painel continuou escrevendo o arquivo, o minerador
continuou subindo com 30 threads, e a redução por bateria ficou **2 dias** sem efeito.

O laço de 2 minutos era consequência: o executor detectava a divergência, chamava o
script, o script reiniciava a tarefa e reprovava na verificação; a regra ia para `Falha`
com backoff de 120 s, e o ciclo recomeçava — matando a mineração a cada tentativa.

### Corrigido

- **O launcher agora é versionado** em [`deploy/ep2/`](deploy/ep2): `start-xmrig.ps1` (lê
  `automation-threads.txt`, valida 1..40, padrão 30) e `start-xmrig-hidden.vbs`. O
  `install-ep2-launcher.ps1` instala/atualiza comparando SHA-256 e aceita `-CheckOnly`
  (exit 2 = divergente), então drift deixa de ser invisível.
- **`set-ep2-mining.ps1` não reinicia a tarefa quando não precisa.** O launcher relê o
  arquivo a cada 5 s e reinicia o XMRig sozinho (~6 s); matar a tarefa custava ~10 s de
  mineração e provocava `TAREFA PARADA (supervisor orfao)` matando o minerador novo. O
  reinício da tarefa virou **fallback**, só quando o arquivo não converge em 20 s.
- **O erro do script deixou de ser engolido.** `execFile` joga a causa em `stderr` e o
  executor mostrava só `Command failed`. Agora `describeScriptError()` filtra o ruído do
  PowerShell (`+ CategoryInfo`, `FullyQualifiedErrorId`) e leva a mensagem real ao painel
  e ao `automation.log`: `launcher nao aplica --threads=9 (atual: 30). O start-xmrig.ps1
  instalado e antigo: rode deploy\install-ep2-launcher.ps1`.
- **API fora do ar não reinicia mais o minerador no escuro.** Durante a subida do XMRig a
  API `:18092` fica fora; o executor esperava nada e chamava o script, reiniciando o
  minerador em cima da própria subida. Agora espera até 15 s pela API e falha com
  `XMRig nao responde na API ...:18092` se não voltar. A confirmação de threads subiu de
  20 s para 45 s (o launcher tem janela de 5 s + init do XMRig).

### Validado no hardware

| Medida | Resultado |
| --- | --- |
| `set-ep2-mining.ps1 -Threads 30` com o launcher novo | `restarted=false cmdline_ok=true source=file`, **6,3 s**, sem reiniciar a tarefa |
| Automação reduzindo por SOC (33 % < 40 %) | `aplicada · 9 threads aplicadas`; `starter.log`: `threads-alvo mudou 30 -> 9` |
| Estado final | `outcome=alinhada applied=True · 9 threads confirmadas`, `xmrig --threads=9` |

101 testes Node + 84 Python verdes.

## [1.6.3] — 2026-11-19

### A causa raiz do "não religa": era a placa de rede errada

Medido na máquina, com o host de pé:

| Interface | Carrier | Endereço | MAC | `Wake-on` |
| --- | --- | --- | --- | --- |
| `enp7s0` | **1 (cabo)** | **192.168.18.150** | **00:e0:27:42:70:5a** | `d` → armado para `g` |
| `enp8s0` | 0 (sem cabo) | — | 00:e0:27:42:70:5b | `g` |

O código armava o WOL e mandava o pacote em **`enp8s0` / `…70:5b`** — a placa **sem
cabo**. `ethtool` respondia `Wake-on: g`, a confirmação passava, o desligamento era
liberado… e nenhum pacote podia chegar: o PHY daquela placa não tem link. Trocado o cabo
para a outra placa em algum momento, o `AINODE_IFACE`/`AINODE_MAC` fixos viraram uma
armadilha silenciosa.

**Provado nos dois sentidos:** com o MAC `…70:5a` e o armamento em `enp7s0` a máquina
subiu **62 s** depois do pacote; e o ciclo completo pela automação (desligar pela regra →
religar pela regra) subiu **57 s** depois do `Wake-on-LAN enviado (3x para 00:e0:27:42:70:5a)`.

### Corrigido

- **A placa e o MAC são descobertos, não configurados.** Antes de armar, o executor lê em
  qual interface está o endereço que o painel usa (`ip -o addr show`, casando o IP), cai
  para a rota default se preciso, lê o MAC em `/sys/class/net/<dev>/address`, arma o WOL
  nela e confirma `Wake-on: g` **com carrier**. `AINODE_IFACE`/`AINODE_MAC` passam a ser
  apenas fallback (painel reiniciado com a máquina já desligada) e o default foi corrigido
  para `enp7s0` / `…70:5a`.
  - Armadilha registrada: `ip route get <próprio IP>` responde `dev lo` (tabela local) —
    por isso o casamento é pelo endereço, não pela rota.
- **Placa sem carrier não conta como armada.** `Wake-on: g` com `carrier=0` é justamente o
  estado que escondeu o bug por dias; agora reprova e o card avisa.
- **A placa/MAC descobertos ficam no registro** (`wolIface`/`wolMac`), então religar
  funciona sem SSH e sobrevive a um restart do painel com a máquina desligada.
- **Desligamento feito pela própria regra não se disfarça de externo.** No ciclo seguinte
  o texto era `ai-node ja estava desligado (fora da automacao)` logo depois de a regra ter
  desligado — informação falsa. Com `owned` no registro, agora diz
  `ai-node desligado por esta regra`.
- `automation.log` passa a registrar a descoberta e cada pacote:
  `ai-node: WOL armado em enp7s0 (00:e0:27:42:70:5a) · carrier=1 · wake=g` e
  `ai-node: Wake-on-LAN enviado (3x) para 00:e0:27:42:70:5a em 192.168.18.255:9`.

### Validado no hardware

- `enp8s0` mantém `Wake-on: g` ao ser derrubada e levantada (`ip link set down/up`) — logo
  o driver `r8169` não limpa o armamento no shutdown: **não** é preciso hook de poweroff.
- desligar pela regra (`activateBelow` forçado) → máquina caiu em ~20 s;
- religar pela regra → `WOL enviado` e host de pé em 57 s, com as regras dependentes
  (`gate`, mineração do ai-node) em `Bloqueada` durante a campanha, como esperado.

## [1.6.2] — 2026-11-19

### Corrigido

- **A automação não religava o ai-node — e o motivo estava no código.** Três defeitos
  encadeados, todos medidos em produção:

  1. **Desligamento de fora era adotado como se fosse nosso, sem armar o WOL.** Quando o
     executor encontrava a máquina já desligada, voltava `applied: true, owned: true` na
     primeira linha, **antes** do `ethtool -s enp8s0 wol g`. Resultado: a regra passava a
     achar que tinha um desligamento sob controle cujo caminho de volta nunca foi armado.
     Agora devolve `owned: false` + `adopted: true` e o detalhe diz
     `ai-node ja estava desligado (fora da automacao) · Wake-on-LAN nao foi armado por mim`.
  2. **O WOL só era armado dentro do `poweroff`.** Uma máquina desligada por botão, queda
     de energia ou outro operador perdia o armamento e ficava surda — e a regra seguia
     mandando pacotes. Agora, **enquanto o host está de pé**, o armamento é refeito a cada
     10 min (2 `ssh`), e a falha aparece no card
     (`ATENCAO: Wake-on-LAN nao confirmado em enp8s0`).
  3. **Religar travava o ciclo inteiro por até 180 s.** `apply('inactive')` esperava o host
     subir dentro do `tick`; nesse intervalo **nenhuma outra regra era avaliada** e o
     painel exibia `confirma em 10s` congelado por minutos — foi exatamente o que apareceu
     na investigação (`automation-state.json` sem escrita por 5 min e 10 s). Agora `apply`
     **envia e volta**, e a subida é uma campanha com estado persistido.

- **A campanha de wake agora é rastreável.** O registro guarda `wakingSince` e `wolSentAt`;
  o card mostra o chip **Religando** com o tempo decorrido; o pacote é reenviado a cada
  60 s (em vez de depender de uma nova janela de confirmação de 2 min) e a campanha
  termina em erro explícito depois de 180 s, limpando o estado para a próxima tentativa.
  Uma nova janela de confirmação **não** é aberta a cada ciclo enquanto a campanha corre.
- **`data/automation.log`**: histórico de cada mudança de estado e de cada falha da
  automação. Antes o painel só escrevia em `console` — e ele roda como tarefa agendada, com
  a saída descartada. Sem isso não há como responder *depois* por que a máquina não subiu.

### Não resolvido por software

- **O Wake-on-LAN não acorda esta máquina.** Medido em 19/11/2026: pacotes de 102 bytes
  enviados sem erro de socket a partir da interface certa (`192.168.18.131`), em 6 rodadas,
  para **dois** MACs candidatos (`…70:5b` configurado e `…70:5a`, visto no ARP em `.159`),
  nas portas **9 e 7**, e para o broadcast dirigido (`192.168.18.255`) **e** o limitado
  (`255.255.255.255`). A máquina não apareceu em nenhum momento; varredura da `/24` mostrou
  9 hosts vivos, sem `.150` nem `.159`; sem ARP; o BMC de `.200` também não responde. O
  firewall do Windows está no padrão (saída não bloqueada) e não há firewall de terceiros.
  Conclusão: o NIC não está acordando — armamento perdido por desligamento externo, ou
  ausência de 5VSB. **Requer ação física** (botão de power) e, para não repetir, conferir
  na BIOS/UEFI: *Wake on LAN* habilitado e *ErP/EuP* desabilitado.

## [1.6.1] — 2026-11-14

### Corrigido

- **A regra de energia desligava o ai-node acima do limite configurado.** Sintoma
  relatado: regra em `activateBelow: 22`, `resumeAbove: 60`, e o desligamento acontecendo
  bem antes dos 22 %. A causa era a faixa de histerese:

  ```js
  // antes: reaproveitava o `mode` do ciclo anterior mesmo sem nada aplicado
  else target = hold === 'active' ? 'active' : 'inactive';
  ```

  `mode` é a **intenção** gravada no ciclo anterior, não o estado em vigor. Duas
  situações deixavam "desligar" vivo por toda a faixa de 22 % a 60 %: a janela de
  confirmação aberta por uma passada curta abaixo do limite (registrada como
  `mode: active`, `applied: false`) e uma tentativa de desligar que falhou. Bastava o SOC
  voltar para 35 % e a janela terminar para o `systemctl poweroff` sair. Agora a faixa só
  **mantém** o que já está aplicado:

  ```js
  else target = previous.mode === 'active' && previous.applied === true ? 'active' : 'inactive';
  ```

  Consequência: nenhuma ação **começa** dentro da faixa. Quem já foi desligado continua
  desligado até `resumeAbove` (histerese preservada).
- **Rótulos invertidos no formulário de regra.** Os campos tinham texto fixo
  (`Ligar abaixo de` / `Desligar acima de`), que é o sentido das regras de mineração mas o
  **oposto** da regra de energia — com 22 %/60 % o painel escrevia "abaixo de 22 % liga ·
  a partir de 60 % desliga", exatamente ao contrário do que o executor faz. Os rótulos, a
  prévia e a linha do card agora seguem a ação escolhida (`Desligar abaixo de` /
  `Ligar acima de` para `ainode_power_off`).
- **Janela de confirmação gravada podia agir sem esperar.** `pending: { target, since }`
  fica em `data/automation-state.json` para sobreviver a um restart, mas nada checava se a
  regra vinha sendo avaliada. Uma regra desativada com a janela aberta voltava dias depois
  e, no primeiro ciclo, o `since` antigo já satisfazia `confirmSeconds` — o desligamento
  saía sem os 120 s de confirmação. Agora a janela só vale se `updatedAt` for recente
  (≤ 180 s); caso contrário a contagem recomeça.
- **`owned` sumia quando o executor lançava.** O registro de erro zerava `owned`/`pausedAt`
  e a regra perdia a posse da pausa que ela mesma criou; agora o registro preserva os
  campos, como os demais caminhos.
- **`-> equipamentos: LIGAR/DESLIGAR` no log do coletor parecia uma ordem.** Aquele
  booleano vem de `soc_on`/`soc_off` do `devices.json` (60/45), não das regras do painel,
  e nada age sobre ele — mas era a leitura natural de "a automação desligou a máquina a
  35 % com a regra em 22 %". O log passou a imprimir a origem e o aviso:
  `-> soc_on/off 60/45 -> DESLIGAR (sugestao, nao age)`.
- **O vigia não reiniciava o coletor por código novo.** `scripts/watchdog.ps1` comparava o
  código no disco apenas para o painel; para o coletor checava só porta e idade do
  snapshot. Um `inverter_monitor.py` novo continuava fora do ar até o próximo reinício por
  falha — foi assim que a correção do log acima ficou presa numa versão de 6 h antes.
  Agora vale a mesma regra (`inverter_monitor.py`/`devices.json` mais novos que o
  processo → reinicia).

### Testes

- `faixa de histerese nao inicia a acao: nada desliga acima do limite`
- `janela aberta nao desliga depois que o SOC volta para a faixa` (reproduz o relato)
- `tentativa que falhou nao deixa a intencao viva acima do limiar`
- `histerese mantem desligado apenas o que a regra ja desligou`
- `janela gravada dias atras nao age sem esperar a confirmacao`

Verificado revertendo cada correção: os testes do relato e o da janela velha falham na
lógica anterior.

## [1.6.0] — 2026-11-07


### Corrigido

- **O `.106` falhava em ~70 % dos ciclos e o painel ficava defasado.** Investigação
  medida no próprio hardware (não por suposição):
  - **`Dongle._open` aceitava o dongle errado.** Os três dongles aprendem o endereço local
    no primeiro `set>server=` e passam a reconectar **para sempre** na porta 8899 — a
    varredura flagrou 11 conexões em 30 s vindas de `.33`, `.59` e `.106`. Como o código
    fazia um único `accept()` e só *avisava* se o IP fosse outro, a sessão pedida para o
    `.106` podia ser entregue ao dongle do `.33`: as respostas vinham `(NAKss` ou lixo e o
    inversor aparecia offline. Agora só é aceita a conexão cujo IP é o pedido; as demais
    são fechadas e contadas no log.
  - **Bytes residuais da sessão anterior.** Ao reconectar, o dongle pode entregar o resto
    de um frame antigo; `ask` descartava esse frame por `tid` e perdia a resposta boa.
    `Dongle._drain()` limpa o socket logo após o `accept`.
  - **`_modbus_block_le` não conferia a contagem.** Um bloco truncado virava lista curta e
    silenciosa, e o parser devolvia `None` para tudo — o painel publicava "MPPT não
    exposto" como se fosse leitura. Agora levanta `bloco 4501+64 veio truncado (N de 64)` e
    repete, igual ao caminho big-endian.
  - **Insistir na mesma sessão não funcionava.** Medido: a partir de uma sessão nova o
    dongle entrega tudo (`QPIGS` em 860 ms, `QMOD`, `QID` e o bloco de 64 registradores);
    na sessão contaminada são 10/10 falhas, mesmo com 3 tentativas de comando. `read_device`
    passou a **trocar de sessão** (fechar, assentar 0,5 s / 1 s, reabrir) em vez de repetir
    o comando.
  - **`QMOD`/`QID` a cada ciclo** gastavam duas idas ao dongle e duas chances de colisão
    por nada — são quase estáticos. Entraram num cache de 10 min.

### Adicionado

- **Backoff por inversor**: depois de uma falha o dispositivo é pulado por 15 s, 30 s e
  então 60 s (teto), em vez de ser martelado a cada ciclo. Medido antes/depois: **30 % →
  94 %** de ciclos completos em produção.
- **Estado `backoff` no snapshot/dashboard** e chip **`<nome> recuperando`** no painel. Um
  dongle em recuperação não é mais mostrado como falha vermelha: o card mantém os últimos
  valores, em cinza com a idade, e o aviso diz `Recuperando a leitura do dongle (nova
  tentativa em Ns)`.

### Diagnóstico (para repetir a investigação)

O `.106` respondeu **NAK em ~430 ms em todos os `dev` de 0 a 4** (tempo fixo demais para
ser o inversor) e frame **vazio em 8,13 s** em todos os comandos, ASCII e Modbus, inclusive
**numa sessão mantida aberta por 120 s e após 6 min de repouso**. Ao mesmo tempo o dongle
conectava em 0,1 s (livre, não ocupado) e o `.33`/`.59` liam 5/5. Ou seja: nesses períodos
o **canal RS485 entre dongle e inversor não responde**, e em janelas boas ele entrega
tudo — o que aponta para o enlace físico (cabo/conector RS485 ou UART do dongle), não para
o software. As correções acima são o máximo que o software pode garantir: ler certo quando
o enlace responde, e não insistir quando ele está mudo.

## [1.5.0] — 2026-11-06

### Alterado

- **A mineração do ai-node deixou de ser comando remoto e virou pedido ao Gate.** O
  executor não abre mais SSH: ele publica `POST /v1/mining/intent` com
  `{ allow:false, stop:true }` (segurar) ou `{ allow:true }` (liberar) e lê o estado por
  `GET /v1/mining`. Quem decide continua sendo o Gate — a IA sempre vence.
  - Motivo: `sudo -n ainode-mining-mode normal` derrubava em segundos o limite que o Gate
    aplicava para ceder CPU ao Strata, e a mineração voltava aos 28 threads no meio de uma
    inferência. **Medido no nó em 06/11/2026**: mesmo com 1 núcleo de CPUQuota o decode do
    Strata cai ~50 % (17 → 9,3 tok/s) — a disputa é por **banda de memória**, não só CPU.
    Por isso o pedido passou a ser **parar**, não reduzir.
  - O pedido tem TTL no Gate e é renovado a cada avaliação: se o monitor morrer, a
    mineração volta ao padrão em vez de ficar travada.
  - `desiredIntensity` deixou de ter efeito nesta ação (só a EP2 usa).
- **UI**: a opção virou `Parar mineração do ai-node (pedido ao Gate)`, o campo de
  intensidade só aparece para a EP2, e o card de integração mostra o motivo do governador
  (`mineração parada — Strata gerando (thinking)`). Chip da regra passa a `Parada`.

### Corrigido

- **`applied` na liberação**: o novo executor devolvia `applied: true` sempre, então a
  regra nunca ficava alinhada ao liberar e reabria a janela de confirmação a cada ciclo
  (com `confirmSeconds > 0` ficaria em `Confirmando` para sempre). Agora `applied` reflete
  "a automação está segurando o recurso".
- **CHANGELOG fora de ordem**: as seções 1.4.1 a 1.4.4 estavam com a 1.4.1 no topo.
- **O vigia agora cobre o painel, não só o coletor.** `Stop-ScheduledTask` não mata o
  processo filho: o node do painel ficou **órfão segurando a 3071 por cinco dias** (tarefa
  `Running`, código de 01/11 em memória) e `install-ui.ps1` "reiniciava" sem efeito. O
  vigia passou a: (a) encerrar o **PID dono da porta** antes de subir nova instância;
  (b) reiniciar a UI quando `src/`, `public/` ou `package.json` estiverem mais novos que o
  processo; (c) detectar porta 3071 fora do ar. Verificado: tocar um arquivo fez o painel
  ser reiniciado em ~20 s, com o órfão elevado encerrado corretamente.

### Repositório

- `.gitignore` passou a cobrir os logs rotativos (`*.log.*`) — `data/collector.log.1` e
  companhia apareciam como não rastreados.
- `tests/aiNodeMining.test.mjs` cobre o contrato novo: corpo do pedido, leitura prévia do
  estado, `applied` na liberação, erro HTTP do Gate e Gate fora do ar.

## [1.4.4] — 2026-11-01

### Corrigido

- **O MPPT1 do `.106` aparecia "sem atualização há 19 h" com o inversor lendo normalmente.**
  Em 31/10 às 15:55 o canal ASCII do `.106` respondeu `(NAKss` e a leitura saiu apenas do
  mapa 0925 — e esse caminho **anota** a origem do valor (`pv.power_source`,
  `pv.inputs[0].power_source`, `pv.inputs[0].current_source`, `battery.current_partial`,
  `modbus_smg`). Essas chaves não existem no regime normal, então o cache de "último valor
  válido" as repunha em **todo** ciclo com o carimbo de 15:56: a idade só crescia (19 h) e
  o normalizador marcava o MPPT inteiro como velho, porque `pv.inputs.0.*` casava com o
  prefixo da entrada.
- Correção em duas camadas: o coletor **não cacheia anotações** (elas dizem *como* o valor
  foi obtido, não *o que* foi lido) e o normalizador só deixa `voltage`/`current`/`power`
  envelhecer um MPPT — uma anotação reaproveitada nunca mais pinta o visor de cinza.

### Adicionado

- `tests/test_poll.py::TestUltimoValorValido::test_anotacao_nao_vira_valor_velho` reproduz
  a sequência exata (leitura só pelo 0925 e depois completa) e garante que nada sobra no
  cache nem no histórico.
- `tests/statusNormalizer.test.mjs` cobre o mesmo caso no lado do painel.

## [1.4.3] — 2026-10-31

### Corrigido

- **A janela do `pwsh.exe` ficava visível.** As tarefas `InverterMonitorCollector` e
  `InverterMonitorWatchdog` estavam registradas com `LogonType = Interactive`: o processo
  de console roda na sessão do usuário e o `conhost` abre a janela, mesmo com
  `-WindowStyle Hidden`. As três tarefas voltaram a rodar com
  `-Principal -LogonType S4U -RunLevel Highest` (sessão 0, não interativa) — foi uma
  re-registração manual sem `-Principal` que introduziu o problema.
- O vigia agora avisa no `data/watchdog.log` quando detecta que está rodando em sessão
  interativa, para o motivo não virar mistério outra vez.

### Documentado

- README: seção explicando **por que `-WindowStyle Hidden` não basta** e como conferir a
  sessão dos processos e o `LogonType` das tarefas; nova linha na solução de problemas.

## [1.4.2] — 2026-10-31

### Alterado

- O log do coletor passou a imprimir `-> equipamentos: LIGAR/DESLIGAR` em vez de
  `-> LIGAR/DESLIGAR`. Era a maior fonte de confusão com as regras do painel: aquele
  sufixo vem de `soc_on`/`soc_off` do `devices.json` e não tem relação com a automação do
  painel (que desliga o ai-node, o Gate e a mineração). A documentação do `devices.json`
  agora diz isso explicitamente.

## [1.4.1] — 2026-10-31

### Corrigido

- **O botão `Cancelar` não fechava os diálogos.** Ele era um `button` sem `type`, logo um
  `submit`; como o formulário tem campos `required` vazios, a validação barrava o submit e
  o `method="dialog"` nunca fechava — a janela só saía com `Esc`. Agora `Cancelar` é
  `type="button"` e fecha explicitamente (regra **e** renomear inversor).
- **Regra bloqueada não é regra com falha.** Com o ai-node desligado de propósito pela
  regra de energia, `gate_pause` e `ainode_mining_reduce` tentavam SSH/HTTP e a tela
  mostrava `Falha` + `2 ações falharam`. O host agora é rastreado
  (`state.hosts`): as ações que dependem dele ficam `Bloqueada · ai-node desligado pela
  regra "..."`, sem tentativa e sem vermelho. O Gate entra como dependente do ai-node
  automaticamente quando `GATE_BASE_URL` aponta para `AINODE_ADDRESS`.
- **Liberação antes da aplicação no mesmo ciclo**: ao religar o host, as regras
  dependentes já podem agir no mesmo tick (antes perdiam um ciclo).

## [1.4.0] — 2026-10-31

### Adicionado

- **Nova ação `ainode_power_off`: desligar o ai-node pelo SOC** e religá-lo por
  **Wake-on-LAN**. É a única ação sem volta pelo próprio canal — com a máquina desligada
  não há SSH — então é a mais conservadora de todas:
  - antes de desligar, arma o WOL (`ethtool -s <iface> wol g`) e **lê de volta**; se não
    confirmar `Wake-on: g`, **não desliga nada** (falhar sem desligar é aceitável,
    desligar sem poder religar não é);
  - confirma que o host realmente caiu (porta 22 fecha) antes de dar a ação como aplicada;
  - ao religar, envia 3 pacotes mágicos em broadcast e espera o host voltar (até 240 s).
  - `src/domain/wakeOnLan.mjs` (pacote mágico + envio, sem dependência),
    `src/services/automation/aiNodePowerActionExecutor.mjs`.
- **Janela de confirmação por regra (`confirmSeconds`)**: o gatilho precisa se manter para
  agir. Qualquer leitura falha, velha ou do cache **zera** a contagem; alvo invertido
  recomeça; a janela fica em `data/automation-state.json` e sobrevive a restart.
  Confirmar só acontece em transição — com a ação já aplicada a regra apenas realinha.
- **Leitura confiável obrigatória**: a automação passou a usar `device.online`, a idade do
  snapshot e o carimbo de cada campo. SOC do cache **nunca** decide nada (novo outcome
  `sem_leitura`, chip `Sem leitura confiável`).
- **Backoff de erro** (`errorBackoffSeconds`, 120 s): comando que falhou não é repetido a
  cada ciclo de 10 s.
- Campo **Confirmar por (segundos)** e a nova opção no formulário de regra; chip
  `Confirmando` com contagem no detalhe.
- `src/domain/confirmationGate.mjs` (lógica pura, testável) e
  `src/services/automation/aiNodeSsh.mjs` (runner SSH compartilhado com o executor de
  mineração — as mensagens de erro agora são as mesmas nos dois).
- Config: `AINODE_HOST/ADDRESS/MAC/IFACE/BROADCAST/WOL_PORT` e
  `INVERTER_STALE_AFTER_SECONDS`.

### Validado no hardware real

- ciclo completo: desligou em 7 s, ficou fora 62 s e voltou por WOL (o `gate.service`
  voltou sozinho, com a pausa preservada no Redis);
- pela regra: gatilho forçado, 120 s de confirmação, `aplicada` com
  `ai-node desligado (Wake-on-LAN armado em enp8s0)`; ao desabilitar a regra, a liberação
  religou a máquina por WOL;
- com o `.106` piscando (dongle em timeout) a regra ficou `Sem leitura confiável` e não
  agiu — que é exatamente o comportamento desejado.

### Corrigido

- Laço de confirmação: com a ação já aplicada a regra reabria a janela a cada 2 minutos.

## [1.3.4] — 2026-10-31

### Corrigido

- **A leitura travou por 6 minutos e o painel não avisou direito.** Em 30/10 às 18:49 o
  processo do coletor morreu no meio de uma gravação (`latest.json.16228.tmp` ficou para
  trás) e nada o reiniciou: a tarefa agendada não tinha "reiniciar em caso de falha"
  útil, o console dele é oculto e não havia log. O painel mostrou `Leitura atrasada` no
  topo — mas os cards seguiam com números de cara fresca.
- **Snapshot velho agora invalida tudo.** A idade do snapshot entra na normalização: com
  o coletor parado há mais que `staleAfterSeconds`, **todo** valor da tela (métricas,
  MPPTs, totais e resumos) passa a ser marcado como desatualizado, com a idade do
  arquivo, e cada card ganha o aviso `Leitura de 30/10/2026, 18:56 · há 6 min sem
  atualizar`. Antes só o que faltava no último ciclo era marcado.
- Novo chip **`Coletor fora do ar`** — `Leitura atrasada` dizia o sintoma, não a causa.
  O dashboard passou a publicar `collector.reachable`.

### Adicionado

- **`scripts/watchdog.ps1` + tarefa `InverterMonitorWatchdog`** (a cada 2 minutos):
  reinicia o coletor se a porta 8080 não responder **ou** se o snapshot parar de
  atualizar por mais de 180 s. Cobre o caso que o Agendador não cobre — processo que
  morre com código 0 — e o caso de processo vivo mas travado. Medido: recuperação em
  ~15 s, e um disparo real às 19:02 devolveu o serviço sozinho.
- **Log rotativo em `data/collector.log`** (1 MB × 3): início com versão e pid,
  encerramento, traceback de erro inesperado e aviso de **encerramento sujo** (`.tmp`
  órfão), que é o único rastro quando não há console.
- **Reiniciar não apaga o painel**: `history_from_snapshot()` recarrega `last_ok` e a
  última leitura boa do `latest.json` para o cache inicial, então o painel volta com os
  valores em cinza em vez de vazio.
- `.tmp` de gravações abortadas são removidos no início (`cleanup_tmp_files`).
- Tarefa do coletor regravada com `--log` implícito, `AllowStartIfOnBatteries`/
  `DontStopIfGoingOnBatteries` e `RestartCount 3`.

### Testes

- 75 Python + 43 Node (novos: snapshot velho invalida tudo, snapshot recente não marca
  nada, recuperação de estado no reinício, `.tmp` órfão, JSON corrompido).

## [1.3.3] — 2026-10-31

### Adicionado

- **Valor desatualizado não vira mais `não exposto`.** Quando um ciclo não trazia uma
  informação, a UI trocava o número por `não exposto` — mentira quando o dado existia e
  só não tinha sido atualizado agora. Agora o **último valor válido continua na tela, em
  cinza**, com uma nota `sem atualização há N s` logo abaixo. Vale para todas as
  métricas, todos os MPPTs e todos os inversores.
- **`cache` no snapshot** (`cache.at` + `cache.fields`): o coletor guarda a última
  leitura boa por inversor e, no ciclo seguinte, completa o que faltou — cada folha com
  o instante real em que foi lida (`fields_at`). A idade mostrada é a do **dado**, não a
  do ciclo: um campo que parou de ser lido continua envelhecendo em vez de rejuvenescer.
- **`stale` no dashboard** (`whole`, `since`, `ageSeconds`, `fields`), consumido pelo
  painel e por qualquer outro cliente da API.
- Card inteiro vindo do cache (`whole: true`) fica todo apagado, com uma nota única no
  aviso do topo: `Sem resposta há 4 min · os valores são da última leitura, às 14:27:49`.
- Resumos avisam quando somam leitura antiga (`inclui MPS 10.2 com a última leitura`) e
  ficam com borda tracejada.
- Regras mostram `Leitura velha` quando o SOC vem do cache.

### Corrigido

- **Automação podia agir sobre SOC antigo.** O `RuleEngine` não checava `online`; com o
  cache preenchendo o SOC de um inversor sem resposta, uma regra passaria a decidir com
  dado velho. Agora SOC vindo do cache (ou de inversor offline) resulta em
  `indeterminate` / `sourceStale: true` e nenhuma ação é aplicada.
- **Total do bloco PV acompanha o que está na tela:** com uma entrada do cache, o total
  do ciclo somaria só as entradas frescas e contradiria os visores.
- **Bloco Modbus truncado agora falha com mensagem clara.** O dongle às vezes devolve
  menos registradores do que o pedido sem erro de protocolo, e o `IndexError` que isso
  causava (`list index out of range` no `.59`) não dizia nada sobre a causa. O
  `_required_block` valida a contagem (`bloco 277+29 veio truncado (2 de 29
  registradores)`) e repete uma vez antes de derrubar a leitura; `modbus_a` passou a usar
  o mesmo caminho.
- `None` no cache não é mais tratado como valor válido: campo nunca lido continua `—` e
  não ganha idade.
- `_revive_pv_inputs` comparava a chave errada (`"pv.mppt_unreadable"`) e a entrada do
  cache continuava listada como ilegível.
- README: comando de teste que não funcionava (`unittest discover` sem pacote) e bloco
  duplicado no roadmap.

## [1.3.2] — 2026-10-31

### Corrigido

- **O `.106` aparecia como offline em cerca de metade dos ciclos, com o Modbus
  respondendo.** O canal ASCII desse modelo devolve `(NAKss` ou resposta vazia quando o
  dongle atende a nuvem no meio da leitura. Isso chega ao transporte como **sucesso**, e
  o `_pi30_ask` só repetia em erro de transporte — a repetição documentada nunca
  acontecia de fato. Agora a checagem é no **conteúdo** (`_pi30_usable`): resposta vazia
  ou em NAK conta como tentativa perdida, com espera crescente (0,3 s → 0,6 s).
- **Leitura degradada em vez de offline.** Se o ASCII falhar mesmo depois das
  repetições, o `pi30_smg` monta a leitura **só com o mapa 0925** (PV1/PV2, bateria,
  saída, carga e códigos de erro). O painel continua com dados vivos; apenas modo,
  temperatura e tensão de barramento aparecem como `—`, porque só existem no ASCII.
  Medido depois da correção: **8 ciclos seguidos online** (antes, ~50% falhavam).

### Adicionado

- `_pi30_usable()`, `_smg_base()` e `_smg_only()` no coletor, com testes de repetição em
  NAK/vazio e de queda para o 0925 (`tests/test_parsers.py`).

## [1.3.1] — 2026-10-31

### Corrigido

- **O tempo "Há N s" parecia dobrar a cada atualização.** O carimbo `timestamp` era
  gravado no **início** do ciclo, mas o snapshot só é publicado no fim: com três
  inversores o ciclo leva ~14 s, então uma leitura recém-feita já aparecia como "Há 14 s"
  e, uma atualização depois, como "Há 28 s". Agora o carimbo marca o **fim** do ciclo —
  quando o dado passa a existir — e o contador começa em zero.
- O `last_ok` de cada inversor passou a ser o instante da leitura daquele inversor, em vez
  do carimbo do ciclo.

### Adicionado

- **O botão Atualizar agora força uma leitura de verdade.** `POST /api/refresh` (painel)
  chama `POST /refresh` no coletor, que executa um ciclo na hora e devolve o snapshot
  novo; só então a tela é redesenhada. Antes ele relia o que já estava em memória, então
  o tempo não zerava — o que dava a impressão de botão quebrado.
- O botão mostra `Atualizando…` e fica desabilitado durante o ciclo (5 a 30 s, conforme
  quantos inversores respondem), para não empilhar requisições.
- `run_cycle()` com trava: um refresh manual nunca roda ao mesmo tempo que o ciclo
  agendado, senão os dois brigariam pela porta 8899 do dongle.

## [1.3.0] — 2026-10-31

### Adicionado

- **`docs/REGISTER-MAPS.md`** — referência dos mapas feita para quem vai reimplementar a
  leitura em outra linguagem. Traz o transporte (gatilho UDP, frame Eybond, canal `fc=4`),
  as tabelas completas dos quatro mapas e o **nível de evidência** de cada campo:
  `medido`, `documentado`, `inferido` ou `descartado`.
- **`docs/maps/`** — os mesmos mapas como **JSON legível por máquina**
  (`modbus_a_eg4`, `modbus_b_anenji`, `modbus_0925_smg`, `pi30_ascii`), para uso direto em
  outras ferramentas. É a fonte da verdade; as tabelas do documento saem deles.
- **`examples/dump_map.py`** — lê um mapa JSON e imprime os valores do inversor informado.
  Serve para conferir os mapas contra o próprio equipamento, sem nenhum endereço embutido
  no código.
- Seção **"Como descobrir um mapa novo"** com o método que funcionou, na ordem: PI30
  primeiro, depois o mapa Modbus que o dongle usa para a nuvem, varredura em blocos
  alinhados, os dois sentidos de byte, slaves 1 a 8, e o fechamento por balanço de energia.

### Registrado por ser armadilha

- O registrador **4527** (nominal de saída em Hz) vale `500` = 50,0 Hz **mesmo com a saída
  em 60 Hz**: é ajuste nominal, não medição. Use o 4511.
- Os enums de prioridade (4536/4537) e de tipo de bateria (4539) vêm de esquema aberto e
  **não** foram conferidos contra a nuvem deste modelo.

## [1.2.1] — 2026-10-31

### Alterado

- **O total de PV do `.59` passou a ser lido, não somado.** O registrador **302** é a
  potência PV total medida pelo inversor (confere com 353+391 em todas as amostras) e
  agora é a fonte de `pv.power`; a soma fica só de reserva. `pv.power_source` diz de
  onde veio o número.
- **`pv.charging_power` (303) e `pv.charging_current` (304)** passaram a ser publicados:
  são a potência e a corrente de carga vindas do PV, medidas pelo aparelho.
- **Rede do `.106` vem do mapa 0925** (4502/4503) em vez do PI30.

### Adicionado

- **SN lido do `.33`**: os registradores 186–192 guardam o serial em ASCII
  (`9253123456789B`, o mesmo da nuvem) e o cartão passou a exibir.
- **Visor de MPPT no `.33`**: o mapa A tem uma entrada PV só; antes o cartão caía no
  aviso "não informa quantas entradas PV tem".
- **Corrente do MPPT2 do `.106`**: o mapa 0925 não tem esse registrador (termina em
  4564), então a corrente é derivada de `W ÷ V` e aparece como **`≈`**, com o motivo no
  tooltip. É a única grandeza calculada do painel.

### Investigado e descartado

- Registrador **750** do `.59` (≈3810): parecia energia diária, mas **oscila para cima e
  para baixo** (3814 → 3806 → 3813), então não é contador. Ficou fora do payload; a
  energia diária da nuvem (3,89 kWh) continua sem registrador identificado.

## [1.2.0] — 2026-10-31

### Adicionado

- **O MPPT2 do `.106` agora é lido do próprio aparelho.** O caminho não estava no PI30:
  o mesmo dongle fala **Modbus RTU** com o inversor para alimentar a nuvem, no mapa
  **0925** — slave **5**, endereços **4501+** e registradores com **bytes trocados**.
  Dele saem `4563` (tensão PV2 ÷10) e `4564` (potência PV2 em W), além da corrente real
  da bateria. Novo leitor **`pi30_smg`** (PI30 + 0925) usado pelo `.106`.
- **As correntes da bateria deixaram de ser parciais.** Leitura simultânea (30/10, 11:22)
  mostrou `QPIGS` dizendo 2 A de carga enquanto o 0925 dizia 7 A, com o balanço de
  energia (869 W de PV2 − 417 W de saída) ÷ 53,4 V pedindo 8,5 A: quem estava certo era
  o 0925. Soc, tensão da bateria, correntes, saída e carga do inversor passam a vir dele;
  temperatura, barramento e modo continuam vindo do PI30.
- `pv.inputs`, `pv.voltage2`, `pv.power2` e `pv.mppt_power` ficam completos para os dois
  MPPTs, e o cartão de resumo deixa de mostrar "Geração solar (parcial)".

### Corrigido

- **Fallback silencioso**: se o mapa 0925 não responder num ciclo, o leitor volta ao PI30
  puro e o MPPT2 aparece como `não exposto` em vez de derrubar a leitura.

### Documentação

- `docs/PROTOCOL.md` ganhou a seção **7**, com o mapa 0925 completo, a pegadinha dos
  bytes trocados e o passo a passo da validação (12 campos idênticos aos da nuvem,
  balanço de energia fechando e a série de potências acompanhando o sol).
- Registrado que a nuvem **não** serve de referência de instante: o dongle atende um
  cliente por vez, então a nuvem fica com a última amostra enquanto o coletor lê.

## [1.1.5] — 2026-10-31

### Adicionado

- **PN visível em cada cartão.** O PN é informado em `devices.json` (`"pn"`) e aparece
  na identificação do inversor, com o mesmo valor que o app do fabricante mostra.
  Nenhum comando local devolve o PN: o `fc=1` do dongle, que já respondeu
  `Q0045529822108`, hoje só devolve timeout, e o `fc=2` é a varredura de redes WiFi.
- **SN lido do próprio aparelho no mapa B.** Os registradores 186–192 do `.59` guardam
  o serial em ASCII (`92B32504103913`) — idêntico ao SN da nuvem. O cartão passa a
  mostrar `PN … · SN …`.

### Corrigido

- **O serial do `.106` não é exibido como se fosse verdadeiro.** O `QID` devolve
  `55355535553555`, que não corresponde ao SN do fabricante (`Q0045529822108191005`).
  A API marca `serial_trusted: false` e o cartão omite o SN desses aparelhos.
- **Leituras curtas de Modbus voltam zeradas nesse dongle**: `186+7` e `180+13` retornam
  tudo zero e só `180+20` (alinhado) devolve o bloco do serial. Registrado no código e
  no `PROTOCOL.md`.

## [1.1.4] — 2026-10-31

### Corrigido

- **A UI mostrava um único "Tensão PV", e esse número era do MPPT1.** No `.106` ele
  aparecia como `45,1 V` enquanto o MPPT2 estava com ~302 V — o cartão escondia que
  existia uma segunda entrada gerando. Agora cada entrada PV tem seu próprio visor.
- **O total de geração passou a somar as entradas, não a herdar a primeira.** O `.59`
  mostra `MPPT1 765 W · MPPT2 863 W → 1.628 W`; o resumo do topo usa a mesma soma.

### Adicionado

- **`pv.inputs`: uma entrada por MPPT**, com `mppt`, `voltage`, `current`, `power` e
  `readable`. Entrada que o firmware esconde vem com `readable: false`, os valores em
  `null` e um `reason` — nunca com o número da entrada vizinha.
- **Bloco "Entradas PV" em cada cartão**, com um visor por MPPT (`MPPT1 758 W · 217,7 V ·
  3,4 A`) e o somatório no cabeçalho. Quando falta uma entrada, o cabeçalho marca
  `1/2` e o cartão mostra `não exposto` com o motivo.
- O cartão de resumo virou **"Geração solar (parcial)"** quando algum inversor esconde
  uma entrada, com o tooltip dizendo quantas ficaram de fora.

### Não suportado (documentado)

- **O MPPT2 do `.106` não é legível pela LAN.** Além de `QPIGS2`, foram testadas 25
  variantes (`QPIGS0/1/4/A/B`, `QPIG2`, `QPGS2/3/4`, `QPV2`, `QPIRI0/3`, `QMOD2`,
  `PE0/1/2`, `PD0/1`…) e **todas** responderam `NAK`. O valor de ~302 V só existe no
  canal da nuvem.

## [1.1.3] — 2026-10-31

### Corrigido

- **A temperatura do `.59` estava no registrador errado.** O campo `temperature.inverter`
  lia o registrador 343 (47–49 °C), mas o valor que o fabricante publica é o do
  registrador **231** — com o app do fabricante aberto no mesmo minuto, 43 °C na nuvem
  contra 44 °C no 231 e 48 °C no 343. Agora o coletor lê o 231.
- **A corrente da bateria do `.106` é parcial e agora está rotulada como tal.** Com
  1083 W no MPPT2 e 331 W de saída, o `QPIGS` reportou 5 A de carga enquanto a nuvem
  mostrava 12 A (outra amostra: `000` A contra 2 A). O parser publica
  `battery.current_partial = true`; o card mostra "Carga da bateria (parcial)" e o
  balanço DC passou a ser apresentado como piso (`≥`), porque é calculado com essa
  corrente subnotificada.

### Adicionado

- **Temperatura do módulo PV** (`temperature.pv`, registrador 305) e do módulo DC
  (`temperature.dcdc`, registrador 281), ambas conferidas contra a nuvem. O card ganhou
  a métrica "Temp. PV"; antes essa informação só existia no display do inversor.
- **Potência por MPPT** (`pv.mppt_power`): o coletor passou a ler os registradores de
  potência medidos (353 e 391 em vez de `V × I`) e o card mostra
  "MPPT1 534 W · MPPT2 642 W". As correntes 352/390 deixaram de ser "inferidas": as
  potências confirmam a escala, e o total bate com o registrador 302 (PV total).
- `docs/PROTOCOL.md` ganhou a tabela de conferência local × nuvem do mapa B.

### Documentação

- **`README.md` reescrito** com a estrutura atual: o que cada protocolo entrega (tabela
  honesta por grandeza), o caso do MPS 10.2, o painel, a automação por SOC, o formato do
  JSON e as limitações reais.
- **Matriz real de comandos PI30** no `PROTOCOL.md`. `QPIRI`, `QPIWS`, `QDI`, `QPI`,
  `QFLAG`, `QFS`, `QMCHGCR` e `QMUCHCR` **respondem** — antes o documento os listava como
  `NAK`. A lista de não suportados ficou explícita (19 comandos).
- Registrado que o **`QID` do `.106` não devolve o serial real** (`553…` contra
  `Q0045529822108191005` na nuvem; o PN vem de `fc=1`).
- Registrado que o `QPIRI` é a fonte dos limites de carga (bulk 56,5 V, float 56,0 V,
  corte 48,0 V, 70 A máx.) e que os campos de potência nominal dele vêm zerados nesse
  clone — o nominal de 10 200 VA/W está na nuvem.
- `pyproject.toml` estava em `1.0.0`; alinhado com o resto do projeto.

### Alterado

- **Uma requisição a menos por ciclo no `.59`**: o mapa B passou de seis blocos pequenos
  para cinco maiores (`200+37`, `277+29`, `252+4`, `342+12`, `389+3`).
- `battery.temperature` saiu do payload do mapa B: o registrador 281 é a temperatura do
  módulo DC (nome que o fabricante usa) e publicá-lo com dois nomes era ambíguo.

## [1.1.2] — 2026-10-31

### Corrigido

- **A geração do `.106` não estava errada, o rótulo estava.** Comparando o painel com o
  app do fabricante no mesmo minuto, o `QPIGS` desse modelo reporta **apenas o MPPT1**
  (47 V, sem painéis, 0 W) enquanto a geração real está no **MPPT2** (~256 V, 512 W) — e
  o firmware responde **NAK** ao `QPIGS2`, então a segunda entrada não é legível por
  PI30. O parser agora publica `pv.mppt = 1`, `pv.mppt_count = 2` e
  `pv.mppt_unreadable = [2]`; o card mostra `0 W` com o aviso "apenas o MPPT1 é exposto"
  em vez de sugerir que o inversor não gera.
- **A estimativa por balanço de energia foi removida.** Com os números da nuvem, o
  cálculo dava 573 W contra 512 W reais (9% acima), porque a carga da bateria entra na
  conta mas não sai toda como potência. O balanço continua disponível como diagnóstico
  (`pv.dc_balance`), nunca como geração.
- `pv.power` passou a ser sempre medido. Ausência de corrente PV não vira mais um número
  inventado.

### Adicionado

- Card do inversor com 8 métricas para diagnóstico: potência de saída, geração solar,
  carga no inversor, temperatura, tensão da bateria, corrente de carga, corrente de
  descarga e tensão PV.
- `battery.charge_current`, `battery.discharge_current`, `battery.charge_power` e
  `battery.discharge_power` no payload (campos 10 e 11 do `QPIGS`).
- Linha de balanço DC no card quando a geração não é medida, para comparar com o display.
- Seção "O `QPIGS` do `.106` só traz o MPPT1" em [docs/PROTOCOL.md](docs/PROTOCOL.md)
  com a tabela local × nuvem e as respostas NAK registradas.
- 6 testes cobrindo o schema MPPT e o balanço.

## [1.1.1] — 2026-10-30

### Corrigido

- **`.106` mostrava `0 W` de geração com o inversor gerando.** O `QPIGS` desse modelo
  deixa o campo de corrente PV (12) travado em `00.0`, então `V × I` dava zero. Agora
  `pv.power` fica `null` (não um falso zero). *(Substituído em 1.1.2: o `0 W` é real —
  o `QPIGS` só lê o MPPT1, que está sem painéis.)*
- **Campos ausentes viravam zero no painel.** `Number(null) === 0` fazia `pv.power`,
  `grid.voltage` e `output.current` aparecerem como `0` quando o coletor informava
  `null`. Agora ausente continua ausente e o card mostra `—`.
- Mensagem do ai-node vazava o comando SSH cru (`Command failed: ssh -o ...`) na tela;
  agora é `ai-node nao respondeu a tempo (timeout)`.
- **Inversor offline derrubava o painel.** `automation-state.json` corrompido (todo em
  bytes NUL, resíduo de processo encerrado no meio da escrita) fazia `/api/dashboard`
  responder 500 e a UI ficar vazia. O `JsonStore` agora detecta o arquivo ilegível,
  guarda uma cópia `*.corrupt-<data>` e recomeça do padrão; o snapshot lido em disco
  também passa por um parse tolerante.
- **Um dongle morto atrasava todo o ciclo.** O timeout de conexão era de 25 s fixos,
  então com 1 de 3 inversores offline o ciclo ia de 15 s para 32 s e os outros dois
  apareciam atrasados. Agora o padrão é 10 s, configurável por `--connect-timeout` ou
  por `connect_timeout` em `devices.json`.
- **Snapshot podia ser lido pela metade.** `data/latest.json` passou a ser gravado em
  arquivo temporário com `fsync` + `os.replace`.
- **Card da EP2 mentia quando a automação não sabia do estado.** Ele dizia "Máxima"
  enquanto o minerador rodava reduzido, porque só olhava o registro da automação. Agora
  a contagem real de threads vem de `/2/backends` e o card mostra "Reduzida · 3 de 30".
- Mensagens de rede em inglês (`The operation was aborted due to timeout`) trocadas por
  texto claro em português para Gate, ai-node e XMRig da EP2.
- Ícone decorativo da barra lateral interceptava cliques nos botões de navegação.

### Adicionado

- `last_ok` por inversor no snapshot: quando o aparelho não responde, o painel mostra
  desde quando não há leitura.
- Estados de regra `Sem leitura` e `Mantida` para o caso de o inversor de referência
  estar offline: a ação aplicada continua aplicada e nada é decidido sem SOC.
- Chips de cabeçalho `2/3 online` e `<nome> sem resposta`, com o motivo no tooltip.
- 5 testes Python do ciclo com inversor morto e 6 testes do `JsonStore`/`parseJsonSafe`.

## [1.1.0] — 2026-10-29

### Adicionado

- **Painel web Node.js** na porta 3071: cartões por inversor, integrações ao vivo
  (Gate, EP2 e ai-node) e automação por SOC, com chips de estado em todos os painéis
  e ajuda contextual no formulário de regras.
- **Automação física** com três ações independentes, cada uma com o seu próprio
  inversor de referência, limites de ligar/desligar e intensidade: pausar a fila do
  Gate, reduzir a mineração da EP2 e reduzir a mineração do ai-node.
- Estado persistido por ação (`data/automation-state.json`): último resultado, histerese
  que sobrevive a restart e liberação automática ao desabilitar ou excluir a regra.
- Executores isolados por ação: falha em uma não interrompe as outras.
- Posse da pausa do Gate por `pausedAt`: a automação nunca retoma uma pausa criada por
  outra pessoa ou sistema; registra `conflito` e deixa a fila como está.
- Ícone próprio do aplicativo (`public/inverter-icon.svg`).
- Instalação como tarefa agendada oculta, no boot e no logon
  (`deploy/install-collector.ps1`, `deploy/install-ui.ps1`).
- Testes do painel (16) cobrindo independência das ações, histerese, liberação ao
  desabilitar/excluir, isolamento de falhas, hidratação do estado e conflito de pausa.

### Corrigido

- **`.59` sem modo, carga, temperatura e PV.** O mapa B só lia tensões. Foram descobertos
  e documentados os registradores 201 (modo), 343 (temperatura), 350 (carga),
  351/352 e 389/390 (tensão/corrente PV) e 691 (potência nominal).
- **Potência solar no `.106`.** O PI30 informa tensão e corrente separadas; a potência
  agora é calculada (`V × I`), assim como a potência da bateria pela corrente líquida.
- Leitura do mapa B agrupada em 6 blocos vizinhos, com respiro de 50 ms e retentativa,
  para o dongle não descartar respostas.
- A automação retomava a pausa do Gate a cada ciclo quando a regra estava em histerese.
- Ações aplicadas não eram liberadas ao desabilitar ou excluir a regra.
- A histerese era esquecida quando o serviço reiniciava ou o SOC ficava indisponível,
  podendo liberar recursos sozinha.
- EP2: `--threads=3` casava com `--threads=30` por prefixo e a redução podia não aplicar.
- **Coletores duplicados.** No Windows `SO_REUSEADDR` permite vários binds na mesma
  porta, então três instâncias subiam juntas e disputavam o mesmo dongle, causando
  timeouts intermitentes. A segunda instância agora falha ao abrir a porta e encerra.
- **EP2 voltava ao máximo sozinha.** O XMRig tinha `"watch": true` e recarregava o
  `config.json` a cada hora, trocando o perfil de 3 threads pelo automático (20) mesmo
  com `--threads=3` na linha de comando — e a automação só olhava a linha de comando,
  então reportava "alinhada". O hot reload foi desligado e a verificação passou a usar
  `/2/backends` (threads reais), com correção automática de qualquer deriva.
- Textos da UI com jargão interno, idioma misturado e uma frase incorreta ("nenhuma ação
  é enviada"), além de elementos colados e grids espremidos no celular.

### Alterado

- A automação física deixou de ser bloqueada (`execution.enabled = false`) e passou a
  executar as regras habilitadas.
- README e `docs/PROTOCOL.md` atualizados; `examples/sample-output.json` regravado com
  uma leitura real dos três inversores.

### Notas

- A corrente PV do mapa B (registradores 352/390) foi inferida por adjacência: à noite
  ela vale zero. A potência solar deve ser conferida contra o display do inversor na
  primeira leitura com geração.
- Nenhuma alteração foi feita no código do Gate; a automação usa apenas
  `POST /v1/admin/pausar` e `POST /v1/admin/retomar`.

## [1.0.0] — 2026-10-23

### Adicionado

- Leitura local dos inversores via gatilho UDP (`set>server=`) e callback TCP na
  porta 8899, com framing Eybond e `fc=4` transparente.
- Três leitores: `modbus_a` (mapa EG4 3000EHV, regs 200–344), `modbus_b`
  (mapa Anenji, bateria 277–281) e `pi30` (`QPIGS`/`QMOD`/`QID`).
- Detecção automática de protocolo com validação de plausibilidade — evita aceitar
  um mapa que responde apenas com zeros.
- API HTTP: `/status`, `/status/<nome>` e `/health`.
- Gravação de `data/latest.json` a cada ciclo.
- Histerese opcional de SOC (`soc_on` / `soc_off`) exposta em `automation.should_run`;
  o programa não aciona nada por conta própria.
- Reenvio periódico do comando UDP até o dongle conectar de volta.
- 18 testes offline (CRC, framing e os três parsers) com bytes capturados de campo.
- Documentação do protocolo em `docs/PROTOCOL.md`.

### Notas

- Sem dependências externas; apenas a biblioteca padrão do Python 3.10+.
- Somente leitura: nenhum registrador de configuração é escrito.
