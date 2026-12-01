# ⚡ Monitor local dos inversores híbridos (LAN)

![Python](https://img.shields.io/badge/python-3.10%2B-blue)
![Node.js](https://img.shields.io/badge/node.js-20%2B-5FA04E)
![Dependências](https://img.shields.io/badge/depend%C3%AAncias-nenhuma-brightgreen)
![Testes](https://img.shields.io/badge/testes-95%20passando-brightgreen)
![Licença](https://img.shields.io/badge/licen%C3%A7a-MIT-green)
![Plataforma](https://img.shields.io/badge/plataforma-windows%20%7C%20linux%20%7C%20macos-lightgrey)

Leitura **direta pela rede local**, sem nuvem, de inversores híbridos com dongle WiFi da
família **Eybond / DessMonitor** — a mesma dos apps *SmartESS*, *DESS Monitor* e
*Wi-Fi Pro*. Entrega SOC da bateria, tensões, correntes, potências, PV e temperaturas em
JSON, com API HTTP pronta para automação, além de um painel web que executa ações por SOC.

O coletor **não tem dependências externas** (só a biblioteca padrão do Python 3.10+); o
painel depende apenas de `express`.

```text
inversor-59    Off-Grid  SOC 73 %   53,4 V   PV 2.338 W  (MPPT1 1.120 · MPPT2 1.218)
inversor-106   Battery   SOC 52 %   53,4 V   PV 876 W  (MPPT1 0 · MPPT2 876 · 308,6 V)
anenji-6k2     —         sem resposta (fora da LAN)
```

## Começando em dois comandos

```powershell
python inverter_monitor.py --interval 15 --http 8080   # coletor + API em :8080
npm install; npm start                                 # painel em http://127.0.0.1:3071
```

Para deixar os dois invisíveis e subindo com o sistema, use [`deploy/`](deploy) — veja
[Rodar como serviço](#rodar-como-serviço).

---

## Sumário

- [Por que existe](#por-que-existe)
- [Como funciona](#como-funciona)
- [Os três inversores](#os-três-inversores)
- [O que cada protocolo entrega](#o-que-cada-protocolo-entrega)
- [Painel web](#painel-web)
- [Leitura velha não apaga o painel](#leitura-velha-não-apaga-o-painel)
- [Automação por SOC](#automação-por-soc)
- [Quando um inversor fica offline](#quando-um-inversor-fica-offline)
- [Instalação](#instalação)
- [Linha de comando](#linha-de-comando)
- [API HTTP](#api-http)
- [Formato do JSON](#formato-do-json)
- [Integração com outros sistemas](#integração-com-outros-sistemas)
- [Rodar como serviço](#rodar-como-serviço)
- [Estrutura do repositório](#estrutura-do-repositório)
- [Testes](#testes)
- [Solução de problemas](#solução-de-problemas)
- [Limitações e efeitos colaterais](#limitações-e-efeitos-colaterais)
- [Roadmap](#roadmap)
- [Referências](#referências)
- [Licença](#licença)

---

## Por que existe

Esses inversores só publicam dados na nuvem do fabricante. Não há documentação de API
local, e os projetos prontos ([`powmr-eybond-proxy`], [`anenji-local-modbus`],
`mpp-solar`…) assumem **um** modelo específico de inversor.

A abordagem aqui foi empírica: varrer a rede, descobrir que **nenhum** dos três dongles
expõe telemetria por TCP em repouso (o `.59` só tem uma página de configuração na porta
80), achar o gatilho UDP que os reverte para a LAN e, a partir daí, identificar **três
protocolos diferentes** atrás de dongles aparentemente iguais.

O objetivo prático era ler o SOC da bateria para decidir quando ligar equipamentos do
escritório — sem depender de latência de nuvem nem de cota de API.

## Como funciona

```text
┌──────────────┐   1. UDP :58899  "set>server=<ip>:8899;"   ┌─────────────────┐
│  este PC     │ ─────────────────────────────────────────▶ │  dongle WiFi    │
│              │ ◀───────────────────────────────────────── │  (Eybond)       │
│  TCP :8899   │        2. "rsp>server=1;"                  │                 │
│  (servidor)  │                                            └────────┬────────┘
│              │ ◀──────── 3. o dongle conecta de volta ────────────┘
│              │                                                    │
│              │  4. frames Eybond  fc=4 (transparente)             ▼ RS485
│              │ ◀──────────────────────────────────────────▶ ┌─────────────┐
└──────────────┘   tid dev len addr fc payload               │  inversor   │
       │                                                     └─────────────┘
       ▼
  GET /status (HTTP)  ·  data/latest.json  ·  painel Node.js (:3071)
```

1. O dongle é convencido a trocar o servidor de destino por este PC (comando UDP).
2. Ele abre uma conexão TCP **para nós** na porta 8899 (fixa no firmware).
3. Nessa conexão trafegam frames no formato Eybond:

   ```text
   tid:u16   dev:u16   len:u16   addr:u8   fc:u8   payload
   (big-endian; len conta addr + fc + payload)
   ```

4. Com `fc=4` o payload é repassado **cru** ao inversor. É assim que lemos `QPIGS`
   (ASCII) ou frames Modbus RTU.

Detalhamento completo — armadilhas do CRC, significado dos `fc`, mapas de registradores e
a conferência contra a nuvem do fabricante — em **[docs/PROTOCOL.md](docs/PROTOCOL.md)**.

Para **reimplementar a leitura em outra linguagem**, use
**[docs/REGISTER-MAPS.md](docs/REGISTER-MAPS.md)**: os mapas completos ficam em
[`docs/maps/`](docs/maps) como JSON legível por máquina, com o nível de evidência de cada
campo (medido, documentado, inferido ou descartado) e o passo a passo de como descobrir um
mapa novo. Para conferir tudo contra o seu próprio equipamento:

```bash
python examples/dump_map.py --ip 192.168.18.59  --map docs/maps/modbus_b_anenji.json
python examples/dump_map.py --ip 192.168.18.106 --map docs/maps/modbus_0925_smg.json
```

## Os três inversores

| Nome | IP | Dongle | Protocolo | Identificação |
| --- | --- | --- | --- | --- |
| `anenji-6k2` | 192.168.18.33 | Espressif | Modbus RTU — mapa **EG4 3000EHV** (200–244) | reg. 643 = **6200 W** nominal |
| `inversor-59` | 192.168.18.59 | Quectel | Modbus RTU — mapa **Anenji/Megarevo** | reg. 691 = **11000 W** nominal |
| `inversor-106` | 192.168.18.106 | Espressif | **PI30 + Modbus 0925** (`QPIGS` + slave 5, 4501+) | `QMN` = `VMII-NXPW5KW`, CPU `00152.02`, nominal 10 200 VA/W |

> O `.106` responde ao `QID` com `55355535553555`, que **não** é o serial real: o
> fabricante o identifica por `Q0045529822108191005` (PN `Q0045529822108`, obtido via
> `fc=1`). Não use o `QID` como chave.

Varredura de `192.168.18.0/24` (ping + ARP + TCP 1–65535 + UDP discovery): dez
dispositivos na rede, três deles os dongles. Outros equipamentos vistos, que **não** são
inversores: `.1` roteador Huawei, `.5` PC Gigabyte, `.41` e `.66` dispositivos Tuya,
`.150` DUX, `.200` BMC ASRock.

> Nenhum dongle expõe telemetria por TCP em repouso: o `.59` responde na porta 80 apenas
> com a UI de configuração do próprio dongle, e `.33`/`.106` não abrem porta alguma. É
> exatamente por isso que `nmap`, Modbus TCP e as integrações tradicionais falham.

## O que cada protocolo entrega

Este é o ponto mais importante do projeto: **o que não é medido não é inventado**. Cada
card do painel diz de qual entrada o número veio.

| Grandeza | `modbus_a` (.33) | `modbus_b` (.59) | `pi30_smg` (.106) |
| --- | --- | --- | --- |
| SOC | ✅ | ✅ | ✅ |
| Tensão da bateria | ✅ | ✅ | ✅ |
| Corrente / potência da bateria | ✅ | ✅ | ✅ |
| PV — tensão por MPPT | 1 entrada | ✅ **MPPT1 e MPPT2** | ✅ **MPPT1 e MPPT2** |
| PV — corrente por MPPT | 1 entrada | ✅ **MPPT1 e MPPT2** | MPPT1 direto; MPPT2 derivada |
| PV — potência por MPPT | 1 entrada | ✅ **medida por MPPT** | ✅ **medida por MPPT** |
| Temperatura do inversor | ✅ | ✅ (reg 231) | ✅ |
| Temperatura do painel / módulo DC | ✅ DC | ✅ ambos | — |
| Rede (tensão/frequência) | ✅ | — | ✅ (0925) |
| Serial (SN) lido do aparelho | ✅ | ✅ | — (o `QID` mente) |

Cada entrada PV vira um objeto em **`pv.inputs`** e o painel desenha **um visor por
MPPT**, com o somatório no cabeçalho do bloco. Entrada que o firmware não expõe aparece
como `não exposto` — nunca herda o número da entrada vizinha.

### O caso do MPS 10.2 (`.106`) — dois MPPTs, os dois lidos

Esse inversor tem **dois MPPTs**. O `QPIGS` do PI30 carrega **apenas o MPPT1** e o
firmware responde **NAK** ao `QPIGS2` (idem outras 25 variantes testadas). Durante um
tempo o painel mostrou `MPPT2 não exposto` — corretamente, mas incompleto.

O caminho estava em outro protocolo: **o mesmo dongle fala Modbus RTU com o inversor**
para alimentar a nuvem, no mapa **0925** (slave 5, endereços 4501+, registradores com os
bytes trocados). Dele saem o **PV2** (registrador 4563 = tensão ÷10, 4564 = potência) e
também a corrente real da bateria.

| Fonte | PV1 | PV2 | Total | Corrente de carga |
| --- | --- | --- | --- | --- |
| `QPIGS` puro | 45,3 V / 0 W | não exposto | 0 W | 2 A (subnotifica) |
| `QPIGS` + mapa 0925 | 45,3 V / 0 W | **305–323 V / 570–920 W** | **~880 W** | **7–9 A** |

A energia fecha: 876 W de PV2 − 348 W de saída = 528 W para a bateria ⇒ 9,9 A a 53,4 V,
contra 9 A medidos. O mesmo cálculo com o `QPIGS` dava 3 A — errado.

O painel mostra os dois visores com valores reais e o total soma as duas entradas.

**O canal ASCII deste modelo falha em parte dos ciclos** — o dongle atende a nuvem no
meio da leitura e o inversor responde `(NAKss` ou vazio. Duas defesas:

1. o comando é repetido quando a resposta vem vazia ou em NAK (o transporte entrega isso
   como sucesso, então a checagem é no conteúdo);
2. se ainda assim o ASCII falhar, a leitura segue **só com o mapa 0925** — PV, bateria e
   saída continuam no painel, apenas sem modo, temperatura e barramento. Antes dessas
   duas correções o `.106` aparecia como *offline* em cerca de metade dos ciclos mesmo
   com o Modbus respondendo.

Se o 0925 também não responder, aí sim o leitor volta ao PI30 puro e o MPPT2 aparece como
`não exposto` — nada quebra.

> A nuvem do fabricante **não** serve de referência de instante: o dongle atende um
> cliente por vez, então enquanto o coletor local lê, a nuvem mostra a amostra anterior.
> A descoberta foi validada por estrutura (12 campos idênticos) e por balanço de energia.

## Painel web

`http://127.0.0.1:3071` — Node.js + Express, sem framework de front-end.

O painel é **passivo em relação aos inversores**: não envia UDP aos dongles, não abre a
porta 8899 e não mexe na nuvem. Ele consulta o coletor ao vivo em
`http://127.0.0.1:8080/status` e usa `data/latest.json` apenas como *fallback*, então
nunca se torna um segundo coletor concorrente.

O botão **Atualizar** não relê o que já está em memória: ele pede ao coletor
(`POST /api/refresh` → `POST /refresh` no coletor) que execute um ciclo **agora** e só
então desenha a tela, então o tempo volta a `Há 0 s`. Durante a espera — o ciclo leva de
5 a 30 segundos, dependendo de quantos inversores respondem — o botão mostra
`Atualizando…` e fica desabilitado, para não empilhar requisições no dongle.

> O carimbo `timestamp` marca o **fim** do ciclo, que é quando o dado passa a existir.
> Carimbar o início fazia o painel mostrar "Há 14 s" logo depois de uma leitura
> recém-feita — e, como o ciclo dura quase o mesmo que o intervalo, o número parecia
> dobrar entre uma atualização e a seguinte.

**Visão geral**

- chips no topo: leitura ao vivo/atrasada, tempo desde a última leitura, `2/3 online`,
  inversores sem resposta e falhas de ação — cada um com detalhe no tooltip;
- cartões de resumo (SOC médio, geração solar, potência entregue) somando **apenas**
  quem respondeu;
- um card por inversor com as métricas de operação (potência de saída, carga no
  inversor, temperatura do inversor, temperatura do painel, tensão da bateria, corrente
  de carga, corrente de descarga);
- identificação com **IP, protocolo, PN e SN** (o SN só aparece quando o aparelho o
  informa de verdade);
- **bloco "Entradas PV" com um visor por MPPT** — `MPPT1 765 W · 211,0 V · 3,6 A` e
  `MPPT2 863 W · 214,5 V · 4,0 A` — mais o somatório no cabeçalho do bloco;
- entrada que o firmware esconde aparece tracejada como `não exposto`, com o motivo e o
  balanço DC como piso (`≥`), para o número nunca mentir;
- **valor que não veio neste ciclo fica na tela, em cinza**, com uma nota
  `sem atualização há N s` logo abaixo — ver [leitura velha não apaga o
  painel](#leitura-velha-não-apaga-o-painel);
- barra de bateria colorida por faixa, aviso de bateria baixa abaixo de 30 % e nome
  amigável persistido em `data/dashboard.json`;
- nada é arredondado para "0": ausência de leitura aparece como `—` com o motivo no
  tooltip, e não como zero.

**Ações automáticas**

- regras por ação, cada uma com seu inversor de referência e sua faixa de SOC;
- chip por regra (`Normal`, `Pausado`, `Reduzido`, `Desligado`, `Liberada`, `Conflito`,
  `Falha`, `Desligada`, `Sem leitura`, `Mantida`, `Confirmando`, `Sem leitura confiável`);
- campo **Confirmar por (segundos)** no formulário: `0` age na hora, `120` exige que o
  gatilho se mantenha por 2 minutos;
- estado real dos alvos (fila do Gate, threads do XMRig da EP2, governador de mineração do
  ai-node) e hash rate de agora, 1 min e 15 min;
- último resultado de cada regra visível na linha, com o detalhe técnico no tooltip.

### Leitura velha não apaga o painel

Quando um ciclo não traz uma informação, o painel **não troca o número por
`não exposto`** — isso era mentira quando o dado existia e só não foi atualizado agora.
O comportamento padrão, para todas as métricas, todos os MPPTs e todos os inversores:

1. o coletor guarda a última leitura boa de cada inversor (valores **e** o instante de
   cada folha, em `fields_at`);
2. no ciclo seguinte, o que faltou é completado com esse valor e publicado em
   `cache: { at, fields }` — cada folha com o instante real em que foi lida;
3. o painel mostra o valor **em cinza**, com uma nota `sem atualização há N s` logo
   abaixo.

Exemplos reais desse mecanismo:

| Situação | O painel mostra |
| --- | --- |
| `.106` sem resposta | Card inteiro em cinza, `Sem resposta há 4 min · os valores são da última leitura, às 14:27:49`, e uma nota por MPPT |
| `.106` respondeu, mas o mapa 0925 não | MPPT1 branco (leu agora) e MPPT2 cinza com `sem atualização há 40 s` |
| `.59` com o PV2 vindo do cache | `MPPT2` tracejado, valor cinza, idade embaixo; o total do bloco acompanha |

Duas regras para o número não mentir:

- **o total do bloco PV acompanha o que está na tela** — com uma entrada do cache, o
  total do ciclo somaria só as entradas frescas e contradiria os visores, então ele passa
  a ser a soma do que está sendo exibido, marcado como velho junto;
- **os resumos avisam quando incluem leitura antiga** (`inclui MPS 10.2 com a última
  leitura`) e a automação **ignora** SOC vindo do cache: a regra fica em `Leitura velha`
  e nenhuma ação é aplicada com base em dado antigo.

`não exposto` continua existindo, mas só quando é verdade: quando o aparelho nunca
informou aquele campo.

> **Anotação não é leitura.** Campos que dizem *como* o valor foi obtido —
> `power_source`, `current_source`, `current_partial`, `modbus_smg`, `reason` — **não**
> entram no cache: eles existem ou não existem conforme a fonte do ciclo e nunca devem
> ganhar idade. Em 31/10 um deles (`pv.inputs.0.power_source`, de um ciclo em que só o
> 0925 respondeu) ficou sendo reposto por 19 h e pintou o MPPT1 do `.106` como se o
> inversor estivesse mudo, embora ele estivesse lendo normalmente.

## Automação por SOC

Quatro ações independentes, todas disparadas pelo SOC de **um** inversor escolhido em cada
regra:

| Ação | Aplicada quando o SOC cai | Liberada quando o SOC sobe |
| --- | --- | --- |
| `gate_pause` | `POST /v1/admin/pausar` no Gate (fila de jobs) | `POST /v1/admin/retomar` |
| `ep2_mining_reduce` | XMRig da EP2 reiniciado com menos threads | restaura as threads do perfil |
| `ainode_mining_reduce` | **pede** ao Gate para parar a mineração (`POST /v1/mining/intent`) | pede para liberar (`allow: true`) |
| `ainode_power_off` | `systemctl poweroff` no ai-node | religa por **Wake-on-LAN** |

Cada regra tem `activateBelow`, `resumeAbove` e `confirmSeconds` próprios, mais
`desiredIntensity` — que hoje **só a EP2 usa** (threads do XMRig). Todos configuráveis
pela interface (validação: 0–100 e `resumeAbove > activateBelow`).

> **Os dois limites têm sentido oposto conforme a ação.** No formulário os rótulos mudam
> junto com a ação escolhida, porque `activateBelow` é o limite que **liga** a ação:
>
> | Ação | `activateBelow` | `resumeAbove` |
> | --- | --- | --- |
> | `gate_pause` | pausar abaixo de | retomar acima de |
> | `ep2_mining_reduce` | reduzir abaixo de | voltar ao máximo acima de |
> | `ainode_mining_reduce` | parar abaixo de | liberar acima de |
> | `ainode_power_off` | **desligar** abaixo de | **ligar** acima de |
>
> Na regra de energia, `activateBelow` **não** é o limite de religar: com 22 % / 60 % o
> ai-node desliga abaixo de 22 % e só volta com 60 % ou mais. Entre os dois valores não
> acontece nada (histerese).


> A regra da EP2 tem alcance diferente das demais: `ep2_mining_reduce` é a única que
> **executa** um comando (reinicia o XMRig com `--threads=N`). No ai-node o monitor apenas
> **pede** — quem decide a cota é o Gate.

### Mineração do ai-node: pedido, não comando

O monitor **não** mexe mais na mineração do ai-node por SSH. Ele publica um **pedido** e o
Gate decide:

```jsonc
// POST /v1/mining/intent
{ "allow": false, "stop": true, "reason": "energia: sem excedente para minerar",
  "source": "inverter-monitor" }        // segurar
{ "allow": true, "reason": "energia: excedente liberado",
  "source": "inverter-monitor" }        // liberar
```

Por que mudou: comando remoto (`ainode-mining-mode ai 20`) derrubava em segundos o limite
que o Gate tinha aplicado para ceder a CPU ao Strata — a mineração voltava aos 28 threads no
meio de uma inferência. E a redução por cota não resolvia: **medido no nó em 06/11/2026**,
mesmo com 1 núcleo de CPUQuota o decode do Strata cai ~50 % (17 → 9,3 tok/s), porque a
mineração disputa **banda de memória**, não só CPU. Por isso o pedido passou a ser
**parar**.

Consequências visíveis no painel:

| Situação | O painel mostra |
| --- | --- |
| Pedido de parada aceito, IA parada | `mineracao PARADA pelo Gate` |
| IA rodando | `mineração parada — Strata gerando (thinking)` (a IA vence) |
| Pedido enviado, Gate ainda segurando por conta da IA | `pedido ao Gate: parar a mineração (ela segue rodando: …)` |
| SOC subiu | `pedido ao Gate: liberar (mineracao: …)` |

O pedido tem **TTL no Gate** e é renovado a cada avaliação do monitor: se este app morrer,
a mineração volta ao padrão sozinha em vez de ficar travada.

### Desligar o ai-node (energia)

A única ação que **não** tem volta pelo próprio canal: com a máquina desligada não há SSH.
Por isso ela é a mais conservadora das quatro.

| Peça | Como funciona |
| --- | --- |
| Gatilho | SOC abaixo de `activateBelow` por `confirmSeconds` **seguidos** |
| Antes de desligar | descobre a placa pelo endereço, roda `ethtool -s <placa> wol g` e **lê de volta**; sem `Wake-on: g` **e** carrier, **não desliga nada** |
| Desligar | `systemctl poweroff` via SSH; o fim da conexão é o esperado |
| Confirmar | espera a porta 22 fechar (até 120 s) antes de dar a ação como aplicada |
| Religar | 3 pacotes mágicos UDP em broadcast para o MAC **da placa com cabo**, **sem bloquear o ciclo** (ver abaixo) |
| Se não voltar | depois de 180 s de campanha: `confira o Wake-on-LAN na BIOS/UEFI e se a maquina recebeu energia` |

**O WOL é rearmado enquanto a máquina está de pé** (a cada 10 min, custa dois `ssh`). Isso
não é zelo: o armamento antigo só acontecia dentro do `poweroff`, então uma máquina
desligada **por fora** da automação (botão, queda de energia, outro operador) ficava com o
NIC surdo — e a regra continuava mandando pacotes para o vazio. Se o rearmamento falhar, o
card mostra `ATENCAO: Wake-on-LAN nao confirmado`.

#### A placa certa é descoberta, não configurada

Antes de armar, o painel descobre **em qual interface está o endereço que ele usa**
(`ip -o addr show`, casando o IP) e lê o MAC em `/sys/class/net/<dev>/address`. Isso não é
preciosismo: em 19/11/2026 a máquina tinha duas placas e o código estava fixo na errada.

| Interface | Carrier | Endereço | MAC | `Wake-on` |
| --- | --- | --- | --- | --- |
| `enp7s0` | **cabo** | **192.168.18.150** | **00:e0:27:42:70:5a** | armado → `g` |
| `enp8s0` | sem cabo | — | 00:e0:27:42:70:5b | `g` (inútil) |

`ethtool` confirmava `Wake-on: g`, o desligamento era liberado e nenhum pacote podia
chegar — o PHY daquela placa não tem link. Depois da correção: máquina de pé **62 s** após
o pacote, e o ciclo desligar+religar pela própria regra em **57 s**.

> Armadilha: `ip route get <próprio IP>` responde `dev lo` (tabela local), então a
> descoberta casa pelo endereço, não pela rota. E placa **sem carrier** não conta como
> armada, mesmo com `Wake-on: g`.

`AINODE_IFACE` e `AINODE_MAC` são apenas fallback (painel reiniciado com a máquina já
desligada); o par descoberto fica no registro (`wolIface`/`wolMac`).


> Desligar pelo botão **não** é a mesma coisa que desligar pela regra: quem desliga por
> fora pode deixar a placa sem WOL, e aí só um toque no botão traz a máquina de volta. É
> por isso que o rearmamento periódico existe.

### A subida não segura o ciclo

`apply('inactive')` **envia o pacote e volta**. Antes ele esperava até 180 s dentro do
ciclo, e nesse tempo nenhuma outra regra era avaliada: o painel congelava em
`confirma em 10s` e o Gate, a EP2 e a mineração ficavam sem decisão. Agora a campanha é
um estado:

| Campo do registro | Significado |
| --- | --- |
| `wakingSince` | quando a campanha começou (sobrevive a restart do painel) |
| `wolSentAt` | último pacote enviado |
| `outcome: religando` | chip **Religando** no card, com o tempo decorrido |

O pacote é reenviado a cada **60 s** enquanto a campanha durar (sem inundar a rede) e a
campanha é encerrada — com erro explícito — quando passa de **180 s** sem a porta 22
responder. Depois do erro a próxima tentativa recomeça do zero.


> O ai-node também hospeda o Gate. Desligá-lo derruba `/v1/status` e `/v1/mining` junto —
> o painel mostra o Gate como `Sem resposta` enquanto a máquina estiver fora. O
> `gate.service` é `enabled` neste host, então volta sozinho no boot; ele trouxe inclusive
> o estado de pausa (Redis) que estava antes do desligamento.

O armamento do WOL pede `sudo -n ethtool` no host; o desligamento pede `sudo -n
systemctl poweroff`. Confirme que o `ai-node` aceita essas chamadas sem senha antes de
habilitar a regra.

### Janela de confirmação (`confirmSeconds`)

O gatilho não age na primeira leitura. Uma nuvem que passa, um pico de consumo ou um
inversor que pisca não podem desligar uma máquina.

| Fase | Comportamento |
| --- | --- |
| Primeira leitura no gatilho | abre a janela (`pending`) e espera |
| Condição se mantém | conta até `confirmSeconds` e então age |
| Leitura falha ou fica velha no meio | **zera** a contagem; nada é decidido no escuro |
| Condição volta ao normal antes do fim | cancela (a janela do alvo oposto começa do zero) |
| Alvo muda (ligar ↔ desligar) | recomeça a contagem |
| Ação já está no estado pedido | não confirma de novo: apenas realinha (`alinhada`) |
| Comando falhou | espera `errorBackoffSeconds` (120 s) antes de tentar outra vez |
| Regra ficou fora do ar (desativada, painel parado) | a janela antiga é descartada e a contagem recomeça |

A janela fica em `data/automation-state.json` (`pending: { target, since }`), então um
restart do painel no meio da espera não reinicia a contagem nem a antecipa. Ela só é
aceita se o registro da regra tiver sido atualizado nos últimos 180 s — um `since` de
dias atrás dispararia a ação no primeiro ciclo, sem confirmação nenhuma.

### Ciclo de vida

O executor roda a cada 10 s (`DASHBOARD_POLL_MS`) e segue sempre o mesmo contrato:

| Situação | O que acontece |
| --- | --- |
| SOC abaixo de `activateBelow` | aplica a ação (pausa/reduz/desliga) |
| SOC entre os dois limites | **mantém** o alvo só se a ação já estiver aplicada; se nada foi aplicado, não começa nada |
| SOC acima de `resumeAbove` | libera (retoma/restaura o máximo/religa) |
| SOC indisponível, **do cache** ou de snapshot velho | não mexe em nada, cancela a confirmação e mantém o estado aplicado |
| host desligado por outra regra (ex.: ai-node) | fica `Bloqueada` **antes** de qualquer janela de confirmação — consequência, não falha: nada é tentado e o chip não conta como erro |
| regra desabilitada ou excluída | libera o recurso que ela havia aplicado |
| ação já está no estado desejado | não repete o comando (idempotente) |
| o comando falhou | registra `Falha` naquela regra, com backoff, sem interromper as outras |

O estado fica em `data/automation-state.json` e é hidratado no restart: uma ação aplicada
antes de reiniciar o serviço continua aplicada e é liberada no momento certo.

O **histórico** fica em `data/automation.log` (uma linha por mudança de estado ou falha):
o painel roda como tarefa agendada e o `console` dele não vai para lugar nenhum, então sem
esse arquivo não há como responder depois *por que a máquina não religou*.

```powershell
Get-Content data\automation.log -Tail 20
# 2026-11-19T13:13:42Z ainode-power-low-battery [ainode_power_off] religando -> erro · inactive · 64% · Wake-on-LAN enviado mas o ai-node nao voltou em 180s
```

> **Somente leitura confiável decide.** A automação usa `device.online`, o snapshot do
> coletor (máximo 120 s) e o carimbo de cada campo: um SOC que veio do cache **nunca**
> dispara nada — o painel mostra `Sem leitura confiável` e a regra espera a próxima
> leitura de verdade. Foi essa trava que impediu uma ação com o `.106` piscando em 30/10.

### Pausa do Gate: posse e conflito

A pausa é identificada por `pausedAt` em `GET /v1/status`. A automação só retoma uma
pausa **que ela mesma criou**:

- ao pausar, guarda o `pausedAt` devolvido pelo Gate;
- ao liberar, compara o `pausedAt` atual com o guardado — se mudou, registra `Conflito` e
  **não retoma** (a pausa é de outra pessoa ou sistema);
- pausa feita manualmente no painel do Gate nunca é desfeita pela automação.

Sem essa checagem, automação e operador desfazem um ao outro: a regra em histerese
reaplicava `retomar` logo depois de uma pausa manual.

### EP2: threads reais, não linha de comando

A redução **escreve o alvo** em `D:\Monero\xmrig\automation-threads.txt` e depois
**confirma** o resultado em `GET /2/backends` (o `/2/summary` traz `threads: null`). Se
outro ator mudar o perfil, a diferença é corrigida no ciclo seguinte.

O contrato atravessa dois repositórios e é fácil de quebrar:

| Peça | Onde vive | Papel |
| --- | --- | --- |
| `deploy\set-ep2-mining.ps1` | **este repo** | escreve o número em `automation-threads.txt` e espera convergir |
| `deploy\ep2\start-xmrig.ps1` | **este repo** (instalado em `D:\Monero\xmrig`) | **lê** o arquivo e mantém `--threads=N` |
| `automation-threads.txt` | `D:\Monero\xmrig` | fonte de verdade entre os dois |

```powershell
pwsh -File deploy\install-ep2-launcher.ps1             # instala/atualiza o launcher
pwsh -File deploy\install-ep2-launcher.ps1 -CheckOnly  # só compara (exit 2 = divergente)
```

> ⚠️ **Armadilha real (28/11/2026).** O `start-xmrig.ps1` vivia **só** em `D:\Monero\xmrig`
> e foi substituído por uma versão com `$Threads = 30` **fixo no código**. O painel
> continuou escrevendo `automation-threads.txt`, o minerador continuou subindo com 30
> threads, e a redução por bateria ficou **2 dias sem efeito** — com a regra em `Falha` e o
> XMRig sendo reiniciado a cada 2 minutos. Por isso o launcher agora é versionado em
> `deploy\ep2` e `set-ep2-mining.ps1` **falha com mensagem explícita** (nomeando o
> instalador) quando o arquivo não é respeitado.

Detalhes que importam:

- **Reiniciar a tarefa não é preciso.** O launcher relê o arquivo a cada 5 s e reinicia o
  XMRig sozinho (~6 s). Matar a tarefa custa ~10 s de mineração e deixa o supervisor
  anterior matando o minerador novo (`TAREFA PARADA (supervisor orfao)`). O script só
  reinicia a tarefa como **fallback**, quando o arquivo não converge em 20 s.
- O `config.json` do XMRig da EP2 precisa de **`"watch": false`**. Com `watch: true` ele
  recarregava o arquivo sozinho e voltava ao perfil automático (30 threads), anulando a
  redução mesmo com `--threads=3`.
- Durante a inicialização o backend publica threads parciais e sem `profile`, e o executor
  ignora essa leitura. Se a API estiver fora do ar (XMRig subindo), o executor espera até
  15 s antes de agir — antes ele chamava o script de deploy no escuro e reiniciava o
  minerador no meio da subida.
- Erro do script aparece no painel com a causa real (`launcher nao aplica --threads=9
  (atual: 30) ...`), não com `Command failed: powershell.exe ...`.


### Verificação manual

```powershell
# estado real dos alvos
Invoke-RestMethod http://192.168.18.150:3070/v1/status | Select-Object -ExpandProperty gate
Invoke-RestMethod http://127.0.0.1:18092/2/backends | ConvertTo-Json -Depth 4   # threads reais
Invoke-RestMethod http://192.168.18.150:3070/v1/mining | Select-Object -ExpandProperty governor
ssh ai-node 'ip -o addr show | grep 192.168.18.150'                            # qual placa tem o IP?
ssh ai-node 'sudo -n ethtool enp7s0 | grep Wake-on'                           # WOL armado?

# o que a automação decidiu/aplicou
Invoke-RestMethod http://127.0.0.1:3071/api/dashboard | Select-Object -ExpandProperty execution
```

Testar o pedido de mineração sem esperar o SOC cair:

```powershell
# segurar (o Gate decide; com IA rodando ele mantém parado)
Invoke-RestMethod http://192.168.18.150:3070/v1/mining/intent -Method Post -ContentType application/json `
  -Body '{"allow":false,"stop":true,"reason":"teste","source":"manual"}'

# liberar
Invoke-RestMethod http://192.168.18.150:3070/v1/mining/intent -Method Post -ContentType application/json `
  -Body '{"allow":true,"reason":"teste","source":"manual"}'
```

Testar o desligamento/religamento sem esperar o SOC cair (o `ai-node` vai desligar de
verdade, e o Gate cai junto):

```powershell
# desliga agora, sem passar pela regra
ssh ai-node 'sudo -n ethtool -s enp7s0 wol g; sudo -n ethtool enp7s0 | grep Wake-on; sudo -n systemctl poweroff'

# e religa de outro terminal
$mac = '00-e0-27-42-70-5a'   # 3 pacotes magicos em broadcast (MAC da placa com cabo)
0..2 | ForEach-Object {
  $b = [byte[]](,0xFF * 6) + (([byte[]]($mac -split '-')) * 16)
  (New-Object System.Net.Sockets.UdpClient).Send($b, $b.Length, '192.168.18.255', 9) | Out-Null
}
```

## Quando um inversor fica offline

Um dongle pode sumir da rede (sem energia, DHCP novo, Wi-Fi caído). O sistema continua
útil nesse cenário:

| Camada | Comportamento |
| --- | --- |
| Coleta | Timeout curto (`--connect-timeout`, padrão **10 s**) por dongle: um aparelho morto não trava o ciclo |
| Coleta | Os demais inversores são lidos normalmente no mesmo ciclo |
| Snapshot | `online: false`, `error` com o motivo em português e `last_ok` com a hora da última leitura boa |
| Snapshot | `cache: { at, fields }` devolve o último valor bom de cada campo, com o instante em que foi lido |
| Snapshot | Gravação atômica (`arquivo.tmp` + `os.replace`): a UI nunca lê JSON pela metade |
| Painel | O card continua preenchido, **em cinza**, com `Sem resposta há N s · os valores são da última leitura, às HH:MM:SS` |
| Painel | Chips `2/3 online` e `<nome> sem resposta`, com o motivo no tooltip |
| Resumo | SOC médio e potências incluem o último valor conhecido e o tooltip avisa isso |
| Painel | Snapshot com mais de 120 s marca **todos** os valores como desatualizados e ganha o chip `Coletor fora do ar` |
| Serviço | `InverterMonitorWatchdog` (2 min) reinicia o coletor se a porta 8080 cair ou o snapshot parar |
| Serviço | Ao subir, o coletor recupera o último estado do disco: o painel volta preenchido, em cinza |
| Automação | Sem SOC fresco, nenhuma decisão é tomada: a regra fica `Sem leitura` e nada é liberado nem intensificado às cegas |
| Automação | Se a ação já estava aplicada, ela **continua** aplicada e a regra mostra `Mantida` |
| Integrações | Gate, XMRig e ai-node offline aparecem como `Sem resposta` com o motivo |

`data/automation-state.json` e `data/dashboard.json` passam pelo `JsonStore`: se o
arquivo vier corrompido (encerramento forçado no meio da escrita deixa bytes `NUL`), ele é
movido para `*.corrupt-<data>` e o painel recomeça do padrão em vez de falhar.

### Quando o dongle fica mudo (o caso do `.106`)

Houve um período em que o `.106` falhava em ~70 % dos ciclos. O que a medição mostrou:

| Sintoma medido | O que significa |
| --- | --- |
| `(NAKss` em **~430 ms**, igual em `dev` 0 a 4 | tempo fixo demais para ser o inversor: é o **dongle** recusando a transação |
| frame **vazio após 8,13 s** | o dongle esperou o inversor no RS485 e desistiu |
| falha em **todos** os comandos, ASCII e Modbus | não é comando nem protocolo: é o enlace inteiro |
| falha **na mesma sessão mantida por 120 s** e após **6 min de repouso** | não é contenção nossa nem da nuvem |
| dongle conecta em **0,1 s**, e `.33`/`.59` leem 5/5 | rede e máquina estão bem; o problema é entre dongle e inversor |
| em janelas boas: `QPIGS` 860 ms + 64 registradores em 1 s | o aparelho sabe responder — é intermitente |

Conclusão: **enlace RS485** (cabo, conector ou UART do dongle), não software. O que o
software garante: ler certo quando o enlace responde e **não insistir** quando está mudo.

Procedimento quando isso acontecer:

1. `python inverter_monitor.py --probe 192.168.18.106` — se vier `nenhum protocolo
   conhecido respondeu`, confirme o padrão acima;
2. **desligue o dongle da tomada por 5 s** e reconecte (reinicia a UART; resolveu em todos
   os casos observados);
3. se voltar a falhar em minutos, mexa no conector RS485 do inversor e no cabo;
4. o painel mostra `recuperando` enquanto o coletor espera — os valores ficam em cinza com
   a idade, nunca em branco.

## Instalação

Requisitos: **Python 3.10+** na mesma rede dos dongles; **Node.js 20+** apenas para o
painel.

```bash
git clone https://github.com/Dricosr/inverter-monitor.git
cd inverter-monitor
```

O coletor não precisa de `pip install`: não há dependências. O painel precisa de
`npm install` (só `express`).

Ajuste [`devices.json`](devices.json) se os IPs forem outros:

```json
[
  { "name": "anenji-6k2",   "ip": "192.168.18.33",  "protocol": "modbus_a", "pn": "Q0048085649157",    "soc_on": 60, "soc_off": 45 },
  { "name": "inversor-59",  "ip": "192.168.18.59",  "protocol": "modbus_b", "pn": "I30000251546403679", "soc_on": 60, "soc_off": 45 },
  { "name": "inversor-106", "ip": "192.168.18.106", "protocol": "pi30_smg", "pn": "Q0045529822108",    "soc_on": 60, "soc_off": 45 }
]
```

`"protocol"` pode ser omitido — nesse caso a detecção automática testa os três (mais
lenta). Os valores em `"name"` viram as chaves do JSON e as rotas da API. Reservar IP
fixo no roteador evita ter de editar o arquivo.

`soc_on`/`soc_off` são **opcionais e independentes das regras do painel**: eles só
publicam um booleano de conveniência (`automation.should_run`) e aparecem no log do
coletor como `-> soc_on/off 60/45 -> LIGAR | DESLIGAR (sugestao, nao age)`. Servem para
quem consome `/status` direto (ex.: um script que liga/desliga as cargas do escritório).
**Nenhuma ação do painel usa esses valores** — as regras do painel vivem em
`data/dashboard.json` e são editáveis na interface. Se não usar esse gancho, pode apagar
as duas chaves.

> O rótulo antigo era `-> equipamentos: DESLIGAR`, que parecia uma ordem de desligamento e
> usava 60/45 enquanto a regra do painel dizia 22 %. Se o log mostrar `DESLIGAR` com o SOC
> em 35 %, é **este** booleano herdado do `devices.json` — não a regra do painel.


`"pn"` é opcional e serve apenas para exibição: **nenhum comando local devolve o PN**,
então ele é informado aqui com o mesmo valor que o app do fabricante mostra. O SN, quando
o próprio aparelho o informa, é lido automaticamente (registradores 186–192 no mapa B).

Variáveis de ambiente do painel: `PORT` (3071), `HOST`, `INVERTER_COLLECTOR_URL`,
`INVERTER_SNAPSHOT_FILE`, `INVERTER_DASHBOARD_FILE`, `INVERTER_DEVICES_FILE`,
`INVERTER_COLLECTOR_REFRESH_URL` (padrão: derivado da URL de status),
`INVERTER_STALE_AFTER_SECONDS` (120 — acima disso o snapshot inteiro é "velho"),
`DASHBOARD_POLL_MS` (10000), `GATE_BASE_URL`, `EP2_XMRIG_URL`, `EP2_XMRIG_CONFIG`,
`EP2_XMRIG_TOKEN`, `EP2_MINING_BASE_THREADS` (30), `AUTOMATION_ENABLED` (true),
`AUTOMATION_STATE_FILE`, `AUTOMATION_LOG` (`data/automation.log` — o histórico que o
`console` da tarefa agendada não guarda).

Variáveis do ai-node (usadas pela ação `ainode_power_off`):

| Variável | Padrão | Para quê |
| --- | --- | --- |
| `AINODE_HOST` | `ai-node` | alias SSH usado nos comandos |
| `AINODE_ADDRESS` | `192.168.18.150` | usado para saber se a máquina está de pé (porta 22) |
| `AINODE_MAC` | `00:e0:27:42:70:5a` | MAC do Wake-on-LAN — **fallback**: o painel descobre o MAC da placa com cabo |
| `AINODE_IFACE` | `enp7s0` | interface onde o WOL é armado — **fallback**: a placa é descoberta pelo endereço |
| `AINODE_BROADCAST` | `192.168.18.255` | endereço do pacote mágico |
| `AINODE_WOL_PORT` | `9` | porta UDP do pacote mágico |

## Linha de comando

| Comando | O que faz |
| --- | --- |
| `python inverter_monitor.py --probe 192.168.18.33` | Testa um dongle e mostra o que responde (detecção automática) |
| `python inverter_monitor.py --once` | Um ciclo, imprime o JSON e grava `data/latest.json` |
| `python inverter_monitor.py` | Serviço contínuo + API HTTP em `:8080` |
| `python inverter_monitor.py --interval 15 --http 8080` | Ciclo a cada 15 s (padrão: 10 s) |
| `python inverter_monitor.py --http 0` | Sem HTTP, só grava o arquivo |
| `python inverter_monitor.py -v --once` | Log detalhado, mostrando por que cada protocolo falhou |
| `python inverter_monitor.py --connect-timeout 15` | Timeout por dongle (padrão: 10 s) |
| `python inverter_monitor.py --version` | Versão |

Código de saída: `0` se todos os inversores responderam, `1` se algum falhou (útil em
cron/agendador).

## API HTTP

### Coletor (porta 8080)

| Rota | Retorno |
| --- | --- |
| `GET /status` | JSON completo, com todos os inversores |
| `GET /status/<nome>` | JSON de um inversor (ex.: `/status/inversor-106`) |
| `POST /refresh` | Executa um ciclo **agora** e devolve o snapshot novo (leva o ciclo inteiro; `GET` também aceito, para conferir no `curl`) |
| `GET /health` | `{"ok": true}`, `200` se o último ciclo rodou há menos de 120 s; senão `503` |

```powershell
$s = Invoke-RestMethod http://localhost:8080/status
$s.devices.'inversor-59'.battery.soc            # 70
$s.devices.'inversor-59'.pv.inputs | Select-Object mppt, voltage, current, power
$s.devices.'inversor-106'.pv.inputs[1].power        # 876
```

```bash
curl -s http://localhost:8080/status/inversor-59 | jq .pv
```

### Painel (porta 3071)

| Rota | Método | Retorno |
| --- | --- | --- |
| `/api/dashboard` | GET | Inversores normalizados, integrações, regras e estado de execução |
| `/api/refresh` | POST | Pede um ciclo novo ao coletor e devolve o dashboard atualizado |
| `/api/devices/<id>` | PUT | Salva o nome exibido (`{ "displayName": "..." }`) |
| `/api/rules` | POST | Cria regra (`id`, `name`, `action`, `sourceDeviceId`, `activateBelow`, `resumeAbove`, `desiredIntensity`, `enabled`) |
| `/api/rules/<id>` | PUT / DELETE | Atualiza ou exclui uma regra |
| `/health` | GET | `{"ok": true, "port": 3071, "automationEnabled": true}` |

`action` aceita `gate_pause`, `ep2_mining_reduce`, `ainode_mining_reduce` ou
`ainode_power_off`. `desiredIntensity` só tem efeito em `ep2_mining_reduce`;
`confirmSeconds` vale para todas (ver [janela de confirmação](#janela-de-confirmação-confirmseconds)).

Do `/api/dashboard`, além de `devices`, `rules`, `intentions` e `integrations`:

| Campo | Significado |
| --- | --- |
| `snapshotTimestamp` | quando o snapshot foi lido (fim do ciclo do coletor) |
| `snapshotAgeSeconds` | idade do snapshot agora |
| `collectorSource` | `collector_api` (ao vivo) ou `snapshot_file` (coletor fora do ar) |
| `collector.reachable` | `false` quando o painel caiu para o arquivo |
| `collector.staleAfterSeconds` | acima disso o snapshot inteiro é considerado velho (**120 s**) |
| `devices[].snapshotStale` | `true` quando o arquivo todo está velho: **todo** valor é antigo |
| `devices[].stale` | `whole`, `since`, `ageSeconds` e `fields` (caminho → idade em segundos) |

## Formato do JSON

Cada dispositivo é um objeto. Campos com `*` dependem do protocolo.

| Campo | Tipo | Descrição |
| --- | --- | --- |
| `ip` | string | IP do dongle |
| `protocol` | `modbus_a` \| `modbus_b` \| `pi30` | Protocolo detectado/configurado |
| `pn`* | string | PN do aparelho, vindo do `devices.json` (o inversor não o expõe pela LAN) |
| `serial`* | string | SN informado pelo aparelho (`modbus_b`: registradores 186–192; `pi30`: `QID`) |
| `serial_trusted`* | bool | `false` quando o firmware devolve um placeholder (caso do `QID` no `pi30`) |
| `online` | bool | `true` se o ciclo conseguiu ler |
| `error` | string | Presente apenas quando `online = false` |
| `last_ok` | string \| null | ISO-8601 da última leitura boa (também quando `online = true`) |
| `cache` | objeto | Presente quando parte da leitura veio do cache — ver abaixo |
| `cache.at` | string | ISO-8601 da leitura boa de onde os valores vieram |
| `cache.fields` | objeto | `caminho → ISO-8601` de **cada folha** reaproveitada (`battery.soc`, `pv.inputs.1.power`…) |
| `mode` | string \| null | Modo de operação (`Off-Grid`, `Battery`, `Line`, `Standby`…) |
| `status_code`* | int | Código bruto do modo (`modbus_b`), útil para diagnóstico |
| `serial`* | string | Serial informado pelo `QID` (`pi30`) — ver `serial_trusted` |
| `battery.soc` | int | **SOC em %** |
| `battery.voltage` | float | Tensão da bateria (V) |
| `battery.current`* | float | Corrente (A); negativo = descarregando (`modbus_a`/`modbus_b`) |
| `battery.power`* | float | Potência (W); negativo = descarregando |
| `battery.current_charge`* | float | Corrente de carga (A) — só `pi30` |
| `battery.current_discharge`* | float | Corrente de descarga (A) — só `pi30` |
| `battery.current_partial`* | bool | `true` quando o protocolo subnotifica as correntes (não ocorre mais no `.106`) |
| `battery.voltage_scc`* | float | Tensão vista pelo SCC (V) — só `pi30` |
| `battery.temperature`* | int | Temperatura informada pelo protocolo (mapa A); no mapa B use `temperature.dcdc` |
| `pv.voltage` | float \| null | Tensão PV do **MPPT1** (V) |
| `pv.voltage2`* | float | Tensão do **MPPT2** (`modbus_b` e `pi30_smg`) |
| `pv.current`* | float | Corrente PV (A) |
| `pv.power`* | float \| null | Potência PV (W) — medida; no `.59` vem do reg 302, no `.106` é a soma dos MPPTs |
| `pv.power_source`* | string | De onde veio o total (`reg 302 (medido)`, `soma dos MPPT`…) |
| `pv.charging_power`* | float | Potência de carga vinda do PV (W) — reg 303 (`modbus_b`) |
| `pv.charging_current`* | float | Corrente de carga vinda do PV (A) — reg 304 (`modbus_b`) |
| `pv.inputs`* | objeto[] | **Uma entrada por MPPT** com `mppt`, `voltage`, `current`, `power` e `readable` |
| `pv.inputs[].current_source`* | string \| null | Preenchido quando a corrente é derivada (só o MPPT2 do `.106`) |
| `pv.mppt_power`* | float[] \| null | Potência de cada entrada PV em W (`modbus_b`) |
| `pv.mppt`* | int | Entrada que os campos acima descrevem (`pi30`: sempre `1`) |
| `pv.mppt_count`* | int | Quantas entradas o modelo tem (`pi30`: `2`) |
| `pv.mppt_unreadable`* | int[] | Entradas que o firmware não expõe (`pi30`: `[2]`) |
| `pv.dc_balance`* | float | Balanço medido no lado DC: saída + carga − descarga (W) |
| `grid.voltage` | float \| null | Tensão da rede (V); `null` se não exposta |
| `grid.frequency` | float \| null | Frequência da rede (Hz) |
| `output.voltage` | float | Tensão de saída (V) |
| `output.current` | float | Corrente de saída (A) |
| `output.frequency` | float | Frequência de saída (Hz) |
| `output.active_power` | int | Potência ativa (W) |
| `output.apparent_power` | int | Potência aparente (VA) |
| `load_percent`* | int | Carga em % do nominal |
| `bus_voltage`* | int | Tensão do barramento DC (só `pi30`) |
| `temperature.inverter`* | int | Temperatura do inversor (°C) — os três protocolos |
| `temperature.dcdc`* | int | Temperatura do módulo DC (°C) — `modbus_a` (226) e `modbus_b` (281) |
| `temperature.pv`* | int | Temperatura do painel (°C) — `modbus_b` (305) |
| `automation` | objeto | Presente quando há `soc_on`/`soc_off` — ver [automação](#automação-por-soc) |

`cache` só aparece quando alguma folha veio de uma leitura anterior — leitura parcial
(uma entrada PV sem resposta) ou inversor inteiro offline. Exemplo de `.106` com o mapa
0925 mudo:

```json
"cache": {
  "at": "2026-10-30T14:30:08-03:00",
  "fields": {
    "pv.inputs.1.voltage": "2026-10-30T14:30:08-03:00",
    "pv.inputs.1.current": "2026-10-30T14:30:08-03:00",
    "pv.inputs.1.power":   "2026-10-30T14:30:08-03:00"
  }
}
```

No painel (`/api/dashboard`) o normalizador transforma isso em idades:

```json
"stale": {
  "whole": false,
  "since": "2026-10-30T14:30:08-03:00",
  "ageSeconds": 40,
  "fields": { "pv.inputs.1.power": 40, "pv.power": 40 }
}
```

`whole: true` significa que o card inteiro veio do cache (inversor sem resposta) **ou**
que o snapshot está velho (`snapshotStale`): quando o coletor para, tudo na tela envelhece
junto e a idade é a do arquivo.

Um exemplo real e completo está em
[`examples/sample-output.json`](examples/sample-output.json).

## Integração com outros sistemas

**PowerShell** — [`examples/powershell.ps1`](examples/powershell.ps1)

```powershell
$s = Invoke-RestMethod http://localhost:8080/status
if ($s.devices.'inversor-106'.automation.should_run) { Start-Servidor } else { Stop-Servidor }
```

**Python (uso como biblioteca)** — [`examples/library_usage.py`](examples/library_usage.py)

```python
import inverter_monitor as im

link = im.Dongle("192.168.18.106")
try:
    dados = im.read_pi30(link)
finally:
    link.close()

print(dados["battery"]["soc"], "%")
```

**Home Assistant** — `rest` sensor apontando para `/status/<nome>`:

```yaml
sensor:
  - platform: rest
    name: "Inversor 59 SOC"
    resource: http://192.168.18.131:8080/status/inversor-59
    value_template: "{{ value_json.battery.soc }}"
    unit_of_measurement: "%"
    scan_interval: 30
```

**cron** (Linux, a cada minuto):

```cron
* * * * * cd /opt/inverter-monitor && python3 inverter_monitor.py --once --http 0 >/dev/null
```

## Rodar como serviço

**Windows (recomendado)** — os scripts de [`deploy/`](deploy) registram tarefas
**ocultas**, com gatilho de boot **e** de logon, reinício automático e sem limite de tempo:

```powershell
pwsh -File deploy\install-collector.ps1   # coletor Python -> tarefa InverterMonitorCollector
pwsh -File deploy\install-ui.ps1          # painel Node.js -> tarefa InverterMonitorUI
```

As tarefas aparecem como `InverterMonitorCollector` e `InverterMonitorUI`; os scripts
liberam as portas 8080 e 3071 no firewall e encerram a instância anterior antes de subir
a nova, para não deixar processo órfão segurando a porta.

> **Por que não aparece janela:** as três tarefas rodam com
> `-Principal … -LogonType S4U -RunLevel Highest`, ou seja, na **sessão 0**
> (não interativa). `-WindowStyle Hidden` **não basta**: um processo de console iniciado
> em sessão interativa abre a janela do `conhost` de qualquer jeito, e a janela do
> `pwsh.exe` fica visível. Se precisar re-registrar uma tarefa, **passe o `-Principal`** —
> sem ele o Agendador assume `Interactive` e a janela volta.

```powershell
# conferir em que sessão cada processo está (0 = invisível)
Get-CimInstance Win32_Process -Filter "Name='pwsh.exe' OR Name='python.exe' OR Name='node.exe'" |
  Where-Object { $_.CommandLine -match 'inverter|server\.mjs|watchdog' } |
  ForEach-Object { "{0} sessao={1}" -f $_.ProcessId, (Get-Process -Id $_.ProcessId).SessionId }

Get-ScheduledTask -TaskName 'InverterMonitor*' |
  Select-Object TaskName, @{n='LogonType';e={$_.Principal.LogonType}}
```

```powershell
Start-ScheduledTask -TaskName InverterMonitorCollector   # reiniciar após mudança de código
Get-ScheduledTaskInfo -TaskName InverterMonitorCollector | Select-Object LastRunTime, LastTaskResult
```

### Vigia do coletor e do painel (`InverterMonitorWatchdog`)

O Agendador só reinicia uma tarefa em caso de **falha** — um processo que morre com
código 0 fica morto — e `Stop-ScheduledTask` não mata o processo filho, que pode ficar
órfão segurando a porta. Em 30/10 o coletor sumiu às 18:49 e a leitura parou por 6
minutos; em 06/11 o painel estava havia cinco dias rodando o código de 01/11. O vigia
cobre os dois casos:

```powershell
pwsh -File scripts\watchdog.ps1              # roda uma vez (silencioso se estiver tudo bem)
pwsh -File scripts\watchdog.ps1 -MaxAgeSeconds 300
```

Registrado a cada **2 minutos**, ele vigia **coletor e painel**:

| Sintoma | Alvo | Significado |
| --- | --- | --- |
| porta 8080 não escuta | coletor | o processo morreu (inclusive com código 0) |
| snapshot parado há mais de 180 s | coletor | o processo vive, mas travou num ciclo (dongle mudo) |
| `inverter_monitor.py` ou `devices.json` mais novos que o processo | coletor | está rodando **código anterior ao do disco** |
| porta 3071 não escuta | painel | o node do painel morreu |
| `src/`, `public/` ou `package.json` mais novos que o processo | painel | está rodando **código anterior ao do disco** |

Os dois últimos casos existem por um motivo concreto: `Stop-ScheduledTask` **não mata o
processo filho**. O node do painel ficou órfão segurando a 3071 por cinco dias, com a
tarefa marcada como `Running`, e `deploy\install-ui.ps1` "reiniciava" sem efeito — o
painel seguia com o código de 01/11. O vigia resolve os dois: encerra o **PID dono da
porta** antes de subir a nova instância e reinicia quando o código no disco é mais novo que
o processo.

> A checagem de código do **coletor** entrou na 1.6.1: até então só o painel era
> comparado, e um `inverter_monitor.py` novo podia ficar dias sem entrar no ar (foi o que
> aconteceu ao corrigir a regra de energia — a versão em execução era de 6 h antes).


O que aconteceu fica em `data/watchdog.log`; o que o coletor fez fica em
`data/collector.log` (rotativo, 1 MB × 3). Nada é registrado enquanto está tudo bem.

```powershell
Get-Content data\watchdog.log -Tail 10      # reinícios automáticos
Get-Content data\collector.log -Tail 20     # ciclos, erros e encerramentos
Get-Content data\automation.log -Tail 20    # por que a automação agiu (ou não)
```

> Ao mexer no código, não é preciso reiniciar nada à mão: em até 2 minutos o vigia percebe
> o arquivo novo e reinicia o painel. Para ver na hora, rode `pwsh -File scripts\watchdog.ps1`.

O coletor também recupera o estado anterior ao subir: `history_from_snapshot()` lê o
`latest.json` e o que estava na tela volta **em cinza**, com a idade, em vez de sumir
enquanto o primeiro ciclo não termina.

**Linux** — equivalente com `systemd` (`Restart=always` já cobre o caso da porta cair; o
`ExecStart` não precisa de vigia):

```ini
# /etc/systemd/system/inverter-monitor.service
[Unit]
Description=Monitor local dos inversores
After=network-online.target

[Service]
Type=simple
WorkingDirectory=/opt/inverter-monitor
ExecStart=/usr/bin/python3 inverter_monitor.py --interval 30 --http 8080
Restart=always
RestartSec=10

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl enable --now inverter-monitor
```

## Estrutura do repositório

```text
inverter-monitor/
├─ inverter_monitor.py   coletor, parsers e API HTTP (somente stdlib)
├─ devices.json          nome, IP, protocolo e histerese de SOC de cada inversor
├─ docs/PROTOCOL.md      engenharia reversa: framing, campos fc e mapas de registradores
├─ docs/REGISTER-MAPS.md referência dos mapas para reuso em outras linguagens
├─ docs/maps/            os mapas em JSON legível por máquina (fonte da verdade)
├─ src/                  painel Node.js
│  ├─ server.mjs         Express, /health e inicialização da automação
│  ├─ config.mjs         configuração por variáveis de ambiente
│  ├─ domain/            normalização do status, avaliação das regras, helpers
│  ├─ services/          integrações e executores de ação (services/automation/)
│  └─ routes/            API do painel
├─ public/               HTML, CSS, JS e ícone do painel
├─ deploy/               tarefas agendadas, script de threads do XMRig
│  └─ ep2/               launcher do XMRig (fonte de verdade de --threads)
├─ scripts/watchdog.ps1  reinicia o coletor se a porta 8080 cair ou o snapshot parar
├─ examples/             saída real, uso como biblioteca, PowerShell e dump de mapas
├─ tests/                parsers e poll (Python) e automação (Node)
└─ data/                 estado em tempo de execução (ignorado pelo Git)
```

## Testes

```bash
# parsers, CRC, framing, poll, cache do valor valido e reinicio (75 testes, sem rede)
python tests/test_parsers.py
python tests/test_poll.py

# automacao, integracoes e normalizacao do painel (43 testes)
npm test
```

Os testes em Python usam bytes capturados de equipamentos reais; os do painel usam
executores falsos, sem tocar no Gate, no SSH ou no XMRig.

## Solução de problemas

| Sintoma | Causa provável | O que fazer |
| --- | --- | --- |
| `porta 8899 ocupada` | Outra instância rodando | Feche a outra instância — a porta é fixa no firmware |
| `porta 8080 ja esta em uso` | Segundo coletor iniciado por engano | O processo novo encerra sozinho; mantenha um só (`Get-NetTCPConnection -LocalPort 8080`) |
| `nao conectou de volta em 10s` | Dongle offline, IP mudou ou já conectado a outro servidor | `ping` no IP; confira `devices.json`; rode com `-v` |
| `nenhum protocolo conhecido respondeu` | Mapa diferente do esperado | `--probe` com `-v` e ajuste o `"protocol"` |
| `resposta Modbus invalida` | Registrador fora da faixa ou dongle atropelado | Só leitura; o coletor já repete uma vez e espaça as requisições em 50 ms |
| Inversor com `online: false` | Dongle sem energia, fora do Wi-Fi ou IP novo | `ping <ip>`; se o ARP não resolver, é o aparelho. Confira `last_ok` |
| Ciclo lento | Dongle morto gastando todo o timeout | Ajuste `--connect-timeout` ou confira `devices.json` |
| Painel em 500 | Arquivo de estado corrompido | O `JsonStore` já se recupera e guarda `*.corrupt-<data>` |
| SOC `0` com todos os campos zerados | Mapa errado respondendo com zeros | A validação de plausibilidade já rejeita isso na detecção |
| `Geração solar 0 W` no `.106` de dia | PV1 sem painéis e o MPPT2 zerado | Confira o visor do MPPT2; se ele disser `não exposto`, o mapa 0925 não respondeu |
| `Corrente de carga (parcial)` | Um inversor PI30 sem o mapa 0925 | Esperado nesse caso; com o 0925 o rótulo desaparece |
| `MPPT2 não exposto` no `.106` | Os dois canais falharam e não há leitura anterior | Rode com `-v`; quando existe leitura anterior o painel mostra o valor em cinza com a idade |
| `Leitura atrasada` + `Coletor fora do ar` | O processo do coletor não está respondendo na 8080 | O `InverterMonitorWatchdog` reinicia em até 2 min; se persistir, veja `data/watchdog.log` e `data/collector.log` |
| Card inteiro cinza com `Leitura de ... há N min sem atualizar` | O snapshot está velho: nada foi lido desde aquele horário | Confira o coletor; os valores são os últimos conhecidos, não leituras de agora |
| `encerramento sujo anterior` no `collector.log` | O processo morreu no meio de uma gravação (`.tmp` órfão) | O `.tmp` é removido e o `latest.json` anterior continua válido; o vigia já recolocou o serviço |
| `.106` marcado `offline` sem motivo | NAK ou resposta vazia no ASCII eram tratados como falha | Corrigido na 1.3.2: NAK/vazio são repetidos e o 0925 sozinho mantém o inversor online |
| Valor em cinza com `sem atualização há N s` | O campo não veio neste ciclo e está sendo reaproveitado | Esperado — é o último valor válido; a próxima leitura boa volta a deixá-lo branco |
| Nota com idade grande que não diminui | O campo não volta a ser lido (registrador instável) | Veja `cache.fields` em `/status`; a idade é contada desde a última leitura real daquele campo |
| Regra em `Bloqueada` | O host da ação foi desligado por outra regra | Esperado — nada é tentado e a regra volta a agir quando o host religar |
| Regra ficou em **`Confirmando`** com o ai-node desligado | A checagem de host vinha *depois* da janela de confirmação: com `confirmSeconds > 0` a janela reabria a cada ciclo e nunca agia nem era cancelada | Corrigido na 1.6.5: o host é checado antes da confirmação. Hoje mostra `Bloqueada · nada a fazer ate voltar` |
| Regra em **`Religando`** por minutos | A campanha de WOL está ativa: pacote a cada 60 s, desiste em 180 s | Se repetir, o NIC não está acordando — veja os dois itens abaixo |
| `Wake-on-LAN enviado mas o ai-node nao voltou em 180s` | O pacote sai (medido: 6 rodadas, 2 MACs, portas 9 e 7, broadcast dirigido e limitado, sem erro de socket) mas o host não aparece | A placa perdeu o armamento — típico de desligamento **por fora** da automação ou de falta de energia. Ligue no botão e confira na BIOS: *Wake on LAN* / *ErP* desligado |
| `ai-node ja estava desligado (fora da automacao)` | A máquina já estava fora quando a regra mandou desligar | A automação **não assume a posse** desse desligamento e não consegue garantir o WOL dele |
| `ATENCAO: Wake-on-LAN nao confirmado` | `ethtool` não confirmou `Wake-on: g` **ou** a placa está sem carrier | Enquanto durar, o próximo desligamento é sem volta. Confira a placa que tem o IP |
| Regra de energia agiu **acima** do limite (desligou a 35 % com a regra em 22 %) | Faixa de histerese herdava a intenção "desligar" de um ciclo anterior, mesmo sem nada aplicado — uma passada rápida abaixo do limiar (ou uma tentativa que falhou) deixava a ordem viva até `resumeAbove` | Corrigido na 1.6.1: a faixa só **mantém** o que já está aplicado. Se voltar, veja `mode`/`applied` da regra em `data/automation-state.json` |
| `DESLIGAR` no `collector.log` com o SOC acima da regra | É o booleano herdado `automation.should_run` (`soc_on`/`soc_off` do `devices.json`), que não age | Ignore ou apague as chaves `soc_on`/`soc_off`; a regra do painel vive em `data/dashboard.json` |
| **Janela do `pwsh.exe` visível** | A tarefa foi registrada como `Interactive` (sessão 1); `-WindowStyle Hidden` não resolve | Re-registre com `-Principal … -LogonType S4U` (ou rode `deploy\install-collector.ps1` de novo) |
| Diálogo não fecha ao clicar `Cancelar` | Corrigido na 1.4.1 (era `submit`, barrado pela validação) | Recarregue com `Ctrl+F5` para pegar o `app.js` novo |
| `bloco 277+29 veio truncado` | O dongle devolveu menos registradores que o pedido | Passageiro na maioria dos casos; a leitura é repetida e, se persistir, o card mostra o último valor em cinza |
| Tempo desde a leitura parecia dobrar | Era o carimbo do início do ciclo | Corrigido na 1.3.1: o `timestamp` marca o fim do ciclo |
| Temperatura `—` | Modelo não expõe aquele sensor | Esperado; o tooltip da métrica explica |
| EP2 volta às threads máximas sozinha | `"watch": true` no `config.json` do XMRig | Use `"watch": false` |
| Regra da EP2 em `Falha` com `launcher nao aplica --threads=N (atual: 30)` | O `start-xmrig.ps1` instalado é antigo e ignora `automation-threads.txt` | `pwsh -File deploy\install-ep2-launcher.ps1` (instala a versão versionada no repo) |
| EP2 em `Falha` com `XMRig nao responde na API ...:18092` | O minerador está parado ou a porta está ocupada | `Get-ScheduledTask MoneroMining` e `Invoke-RestMethod http://127.0.0.1:18092/2/summary` |
| XMRig reiniciado a cada ~2 min sem motivo | Era a automação tentando reduzir e falhando em laço (backoff de 120 s) | Corrigido na 1.6.4; veja `data\automation.log` e `D:\Monero\xmrig\logs\starter.log` |
| Regra em `Conflito` | A pausa do Gate foi criada por outra origem | A automação não desfaz pausa alheia; libere manualmente |
| Firewall do Windows pedindo liberação | Conexão de **entrada** na 8899 | Permita para rede privada |
| `NAK` / valores de `QPIGS` deslocados | CRC errado | Use `pi30()` do módulo — o init do CRC é `0x0000` |
| **`.106` falhando em ~70 % dos ciclos** | `accept` pegava o dongle errado + insistir na sessão contaminada | Corrigido na 1.6.0 (aceite por IP, troca de sessão, backoff). Se voltar: veja o diagnóstico abaixo |
| `(NAKss` em **todos** os comandos, ASCII e Modbus, com o dongle conectando em 0,1 s | o dongle está livre, mas o inversor não responde no RS485 | Enlace físico: confira o cabo/conector RS485 e **desligue o dongle da tomada por 5 s** |
| Frame vazio após **8,1 s** | o dongle esperou o inversor no RS485 e desistiu | Mesma causa do item acima |
| Chip `recuperando` com os valores em cinza | o coletor deu tempo ao dongle (backoff 15/30/60 s) | Esperado; a leitura volta sozinha quando o enlace responde |

## Limitações e efeitos colaterais

- **Os dongles ficam apontados para esta máquina.** O primeiro `set>server=` ensina o
  endereço local a cada dongle, e ele passa a reconectar nele para sempre — inclusive
  quando o coletor está parado. Por isso os **três** dongles batem na porta 8899 o tempo
  todo, e o aceite filtra por IP: só a conexão do inversor pedido é usada, as outras são
  fechadas (e contadas no log com `-v`). Enquanto estiverem apontados para cá, a nuvem do
  fabricante fica sem dados.
- **A porta 8899 é exclusiva.** Só um processo pode usá-la, e o coletor também exige a
  porta HTTP livre: se outra instância já estiver na 8080, a nova encerra em vez de rodar
  em paralelo.
- **O `.106` mistura dois protocolos.** O `QPIGS` só carrega o MPPT1 e subnotifica as
  correntes da bateria; o mapa Modbus **0925** (slave 5, 4501+) traz o MPPT2 e as
  correntes reais. O leitor `pi30_smg` usa os dois e tolera o canal ASCII intermitente:
  NAK e resposta vazia são repetidos e, se persistirem, a leitura segue só com o 0925 —
  modo, temperatura e barramento vêm do cache, em cinza com a idade (ou `—` se nunca
  foram lidos).
- `inversor-59` publica modo, carga, temperaturas e PV, mas **não** tensão de rede — os
  registradores 202/203 respondem zero nesse modelo.
- Em `pi30`, `current_charge` tem 1 decimal e `current_discharge` é inteiro.
- O registrador 343 do mapa B varia com a carga (~47–49 °C) mas **não** é a temperatura
  que o fabricante publica; ele é lido e descartado.
- Se o dongle trocar de IP (DHCP), ajuste `devices.json`. Recomendado: reserva de IP no
  roteador.
- O caminho de coleta é **somente leitura**. Nenhum registrador de configuração do
  inversor é escrito. As únicas escritas acontecem nas ações de automação, e apenas nos
  alvos externos (Gate, XMRig, ai-node).

## Roadmap

- [ ] Expor tensão/frequência de rede no `.59` caso o firmware passe a responder os
      registradores 202/203.
- [ ] Achar o contador de energia do `.59`: a nuvem mostra 3,89 kWh do dia e 5596 kWh
      acumulados, mas o registrador 750 não serve (varia para cima e para baixo).
- [ ] Publicar os alarmes do `.106`: o `QPIWS` responde e o mapa 0925 tem código de erro
      (4529) e de alarme (4530); falta validar o significado de cada bit.
- [ ] Modo *proxy*: manter nuvem **e** local simultâneos, redirecionando
      `ess.eybond.com` no DNS do roteador e repassando para o servidor real
      (ideia de [`powmr-eybond-proxy`]).
- [ ] Publicação opcional em MQTT com *discovery* para Home Assistant.

## Referências

- [`powmr-eybond-proxy`] — proxy DNS para dongles Eybond.
- [`anenji-local-modbus`] — mapa de registradores de um Anenji específico.
- [`ha-eybond-local`] — integração Home Assistant para estes dongles; o catálogo interno
  de protocolos foi o que revelou o mapa **0925** (slave 5, base 4501) usado no `.106`.
- `mpp-solar` — implementação de referência do PI30 (Voltronic/Axpert).
- Protocolo PI30: comandos `QPIGS`, `QPIRI`, `QMOD` e o CRC-16/XMODEM com correção dos
  bytes `0x28`, `0x0D` e `0x0A`.
- Evidência local × nuvem deste projeto: [docs/PROTOCOL.md](docs/PROTOCOL.md).

[`powmr-eybond-proxy`]: https://github.com/leodeslf/powmr-eybond-proxy
[`anenji-local-modbus`]: https://github.com/leodeslf/anenji-local-modbus
[`ha-eybond-local`]: https://github.com/groove-max/ha-eybond-local

## Licença

MIT — veja [LICENSE](LICENSE).






