import { connect } from 'node:net';
import { createSshRunner } from './aiNodeSsh.mjs';
import { sendMagicPacket } from '../../domain/wakeOnLan.mjs';

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Porta SSH aberta = maquina ligada. Mais leve e rapido que disparar um `ssh`. */
function tcpReachable(address, port = 22, timeoutMs = 2_500) {
  return new Promise((resolve) => {
    const socket = connect({ host: address, port });
    const finish = (result) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

/**
 * Liga e desliga o ai-node, com o caminho de volta garantido.
 *
 * Desligar e uma via de mao unica: se o Wake-on-LAN nao estiver armado na placa, a
 * maquina so volta com alguem apertando o botao. Por isso `desligar` **confirma o
 * armamento do WOL antes** e, se nao conseguir confirmar, nao desliga nada — falhar
 * sem desligar e aceitavel, desligar sem poder religar nao e.
 *
 * Religar nao bloqueia: o pacote e enviado e o metodo volta na hora. Quem acompanha a
 * subida sao os ciclos seguintes, que releem a porta 22. Antes `apply` segurava o ciclo
 * inteiro por ate 180 s, e nesse tempo **nenhuma outra regra era avaliada** — o painel
 * congelava mostrando "confirma em 10s" para sempre.
 */
export class AiNodePowerActionExecutor {
  constructor({
    host = 'ai-node',
    address = '192.168.18.150',
    mac = null,
    iface = 'enp8s0',
    broadcast = '192.168.18.255',
    wolPort = 9,
    ssh = createSshRunner(host),
    sendWol = sendMagicPacket,
    isReachable = () => tcpReachable(address),
    sleep = wait,
    now = () => Date.now(),
    poweroffTimeoutMs = 90_000,
    bootTimeoutMs = 180_000,
    wolRetryMs = 60_000,
    armEveryMs = 600_000,
    pollMs = 3_000,
    log = null,
  } = {}) {
    this.host = host;
    this.address = address;
    this.mac = mac;
    this.iface = iface;
    this.broadcast = broadcast;
    this.wolPort = wolPort;
    this.ssh = ssh;
    this.sendWol = sendWol;
    this.isReachable = isReachable;
    this.sleep = sleep;
    this.now = now;
    this.poweroffTimeoutMs = poweroffTimeoutMs;
    this.bootTimeoutMs = bootTimeoutMs;
    this.wolRetryMs = wolRetryMs;
    this.armEveryMs = armEveryMs;
    this.pollMs = pollMs;
    this.log = log;
    this.lastArmedAt = 0;
  }

  /**
   * `active` = desligar (SOC baixo), `inactive` = religar (SOC recuperado).
   *
   * `context.previous` e o registro persistido da regra: a campanha de wake usa
   * `wakingSince`/`wolSentAt` de la, entao ela sobrevive a um restart do painel.
   */
  async apply(target, _desiredIntensity, context = {}) {
    if (target === 'active') return this.#powerOff(context?.previous ?? {});
    return this.#powerOn(context?.previous ?? {});
  }

  async #powerOff(previous = {}) {
    if (!this.broadcast) {
      throw new Error('Wake-on-LAN nao configurado: nao desligo o ai-node sem poder religa-lo');
    }
    if (!(await this.isReachable())) {
      // Ja esta desligado. Se fomos nos que desligamos (posse no registro), isto e apenas
      // o estado desejado ja cumprido. Caso contrario — botao, queda de energia, outro
      // operador — `applied` continua correto (a maquina esta desligada), mas assumir a
      // POSSE nao: nao armamos o WOL, entao nao ha garantia de que ela volte. Era
      // exatamente isto que deixava a regra achando que podia religar um NIC surdo.
      const weOwnIt = previous.owned === true && previous.mode === 'active';
      return {
        changed: false, applied: true, owned: weOwnIt, adopted: !weOwnIt,
        wolIface: previous.wolIface ?? null,
        wolMac: previous.wolMac ?? null,
        detail: weOwnIt
          ? 'ai-node desligado por esta regra (Wake-on-LAN armado antes de desligar)'
          : 'ai-node ja estava desligado (fora da automacao) · Wake-on-LAN nao foi armado por mim',
      };
    }

    const arm = await this.#armWakeOnLan();
    if (!arm.armed) {
      throw new Error(
        `Wake-on-LAN nao confirmado em ${arm.iface ?? this.iface}: desligar deixaria o ai-node sem volta`);
    }

    // O comando derruba a propria conexao: a queda do SSH aqui e o esperado.
    await this.ssh('sudo -n systemctl poweroff', { allowFailure: true, timeout: 15_000 });

    const down = await this.#waitFor(async () => !(await this.isReachable()), this.poweroffTimeoutMs);
    if (!down) {
      throw new Error(`ai-node nao desligou em ${Math.round(this.poweroffTimeoutMs / 1000)}s`);
    }
    return {
      changed: true, applied: true, owned: true,
      wolIface: arm.iface, wolMac: arm.mac,
      detail: `ai-node desligado (Wake-on-LAN armado em ${arm.iface} · ${arm.mac})`,
    };
  }

  async #powerOn(previous = {}) {
    if (await this.isReachable()) {
      const wasWaking = Boolean(previous.wakingSince);
      // O host esta de pe: e a hora de (re)armar o WOL. Sem isto o armamento so existia
      // dentro do `poweroff` — uma maquina desligada por fora (botao, queda de energia)
      // ficava sem caminho de volta, e a regra seguia tentando acordar um NIC surdo.
      const arm = await this.#ensureArmed();
      const warning = arm.attempted && !arm.armed
        ? ` · ATENCAO: Wake-on-LAN nao confirmado (a maquina nao podera ser religada sozinha)`
        : '';
      const where = arm.iface ? ` em ${arm.iface}` : '';
      let detail;
      if (wasWaking) {
        detail = `ai-node religou por Wake-on-LAN${arm.armed ? ` (WOL rearmado${where})` : ''}${warning}`;
      } else if (arm.armed) {
        detail = `ai-node ja estava ligado (WOL rearmado${where})`;
      } else {
        detail = `ai-node ja estava ligado${warning}`;
      }
      return {
        changed: wasWaking, applied: false, owned: false, waking: false,
        wakingSince: null, wolSentAt: null,
        wolIface: arm.iface ?? previous.wolIface ?? null,
        wolMac: arm.mac ?? previous.wolMac ?? null,
        detail,
      };
    }

    const now = this.now();
    const since = Date.parse(previous.wakingSince ?? '');
    const sentAt = Date.parse(previous.wolSentAt ?? '');
    // MAC descoberto enquanto o host estava de pe (fica no registro e sobrevive a um
    // restart do painel); o configurado e o ultimo recurso.
    const mac = previous.wolMac || this.mac;
    if (Number.isFinite(since) && now - since >= this.bootTimeoutMs) {
      throw new Error(
        `Wake-on-LAN enviado${mac ? ` para ${mac}` : ''} mas o ai-node nao voltou em `
        + `${Math.round(this.bootTimeoutMs / 1000)}s · confira o Wake-on-LAN na BIOS/UEFI `
        + 'e se a maquina recebeu energia');
    }

    // A campanha ja esta em andamento: nao inunda a rede, so acompanha.
    if (Number.isFinite(sentAt) && now - sentAt < this.wolRetryMs) {
      const waited = Math.round((now - (Number.isFinite(since) ? since : now)) / 1000);
      return {
        changed: false, applied: false, owned: false, waking: true,
        wakingSince: new Date(Number.isFinite(since) ? since : now).toISOString(),
        wolSentAt: previous.wolSentAt ?? null,
        wolIface: previous.wolIface ?? null,
        wolMac: previous.wolMac ?? null,
        detail: `aguardando o ai-node subir (${waited}s de ${Math.round(this.bootTimeoutMs / 1000)}s)`,
      };
    }

    if (!mac) {
      throw new Error('MAC do Wake-on-LAN desconhecido: ligue a maquina uma vez para o painel descobrir a placa');
    }
    const result = await this.sendWol({
      mac, address: this.broadcast, port: this.wolPort, repeat: 3,
    });
    if (!result?.sent) {
      throw new Error('nao foi possivel enviar o pacote do Wake-on-LAN');
    }
    this.log?.(`ai-node: Wake-on-LAN enviado (${result.sent}x) para ${mac} em ${this.broadcast}:${this.wolPort}`);

    return {
      changed: false, applied: false, owned: false, waking: true,
      wakingSince: new Date(Number.isFinite(since) ? since : now).toISOString(),
      wolSentAt: new Date(now).toISOString(),
      wolIface: previous.wolIface ?? null,
      wolMac: mac,
      detail: `Wake-on-LAN enviado (${result.sent}x para ${mac}) · aguardando o host subir`,
    };
  }

  /** Rearma o WOL no maximo a cada `armEveryMs` (cada armamento custa 2 SSH). */
  async #ensureArmed() {
    if (this.now() - this.lastArmedAt < this.armEveryMs) return { attempted: false, armed: false };
    const arm = await this.#armWakeOnLan();
    if (arm.armed) this.lastArmedAt = this.now();
    return { ...arm, attempted: true };
  }

  /**
   * Descobre a placa de rede **que realmente tem cabo** e arma o WOL nela.
   *
   * Antes isto era fixo em `enp8s0`. Quando o cabo foi para a outra placa da maquina,
   * `ethtool -s enp8s0 wol g` continuava dizendo `Wake-on: g` — a confirmacao passava —
   * e todos os pacotes iam para um NIC sem link. O sintoma foi a maquina nunca mais
   * acordar (medido em 19/11/2026: `enp7s0` UP com `.150`, `enp8s0` DOWN sem carrier).
   *
   * A placa certa e a que **carrega o endereco** que o painel usa. `ip route get` nao
   * serve aqui: consultando o proprio IP ele responde `dev lo` (tabela local).
   */
  async #armWakeOnLan() {
    const script = [
      `addr="${this.address}"`,
      'dev=$(ip -o addr show 2>/dev/null | awk -v a="$addr" \'{split($4, p, "/"); if (p[1] == a) {print $2; exit}}\')',
      '[ -n "$dev" ] || dev=$(ip route show default 2>/dev/null | sed -n "s/.*dev \\([^ ]*\\).*/\\1/p" | head -1)',
      '[ -n "$dev" ] || dev=$(ip route get 1.1.1.1 2>/dev/null | sed -n "s/.*dev \\([^ ]*\\).*/\\1/p" | head -1)',
      'dev=${dev:-}',
      'mac=""; wake=""; carrier=""',
      'if [ -n "$dev" ] && [ "$dev" != "lo" ]; then',
      '  mac=$(cat "/sys/class/net/$dev/address" 2>/dev/null)',
      '  carrier=$(cat "/sys/class/net/$dev/carrier" 2>/dev/null)',
      '  sudo -n ethtool -s "$dev" wol g >/dev/null 2>&1',
      '  wake=$(sudo -n ethtool "$dev" 2>/dev/null | sed -n "s/^[[:space:]]*Wake-on:[[:space:]]*//p" | head -1)',
      'fi',
      'echo "NIC dev=$dev mac=$mac wake=$wake carrier=$carrier"',
    ].join('\n');
    const out = await this.ssh(script, { allowFailure: true, timeout: 20_000 });
    const match = /NIC dev=(\S*) mac=(\S*) wake=(\S*) carrier=(\S*)/.exec(out ?? '');
    if (!match) {
      return { armed: false, iface: this.iface, mac: this.mac };
    }
    const [, dev, mac, wake, carrier] = match;
    const iface = dev || this.iface;
    const resolvedMac = mac || this.mac;
    if (!dev || dev === 'lo') {
      return { armed: false, iface: this.iface, mac: this.mac, carrier: false };
    }
    if (iface !== this.iface || resolvedMac !== this.mac) {
      this.log?.(`ai-node: placa ${iface} (${resolvedMac}) detectada; configurada era ${this.iface} (${this.mac})`);
    }
    const armed = wake === 'g' && carrier !== '0';
    this.log?.(`ai-node: WOL ${armed ? 'armado' : 'NAO confirmado'} em ${iface} (${resolvedMac}) · carrier=${carrier || '?'} · wake=${wake || '?'}`);
    return { armed, iface, mac: resolvedMac, carrier: carrier === '1' };
  }

  async #waitFor(predicate, timeoutMs) {
    const deadline = this.now() + timeoutMs;
    while (this.now() < deadline) {
      if (await predicate()) return true;
      await this.sleep(this.pollMs);
    }
    return predicate();
  }
}
