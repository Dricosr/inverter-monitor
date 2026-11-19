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
    this.lastArmedAt = 0;
  }

  /**
   * `active` = desligar (SOC baixo), `inactive` = religar (SOC recuperado).
   *
   * `context.previous` e o registro persistido da regra: a campanha de wake usa
   * `wakingSince`/`wolSentAt` de la, entao ela sobrevive a um restart do painel.
   */
  async apply(target, _desiredIntensity, context = {}) {
    if (target === 'active') return this.#powerOff();
    return this.#powerOn(context?.previous ?? {});
  }

  async #powerOff() {
    if (!this.mac || !this.broadcast) {
      throw new Error('Wake-on-LAN nao configurado: nao desligo o ai-node sem poder religa-lo');
    }
    if (!(await this.isReachable())) {
      // Desligado fora da automacao (botao, queda de energia, outro operador). Marcar
      // como "applied" e correto — a maquina esta desligada —, mas assumir a POSSE nao:
      // nao armamos o WOL, entao nao ha garantia de que ela volte. Era exatamente isto
      // que deixava a regra achando que podia religar uma maquina que perdeu o WOL.
      return {
        changed: false, applied: true, owned: false, adopted: true,
        detail: 'ai-node ja estava desligado (fora da automacao) · Wake-on-LAN nao foi armado por mim',
      };
    }

    const armed = await this.#armWakeOnLan();
    if (!armed) {
      throw new Error(
        `Wake-on-LAN nao confirmado em ${this.iface}: desligar deixaria o ai-node sem volta`);
    }

    // O comando derruba a propria conexao: a queda do SSH aqui e o esperado.
    await this.ssh('sudo -n systemctl poweroff', { allowFailure: true, timeout: 15_000 });

    const down = await this.#waitFor(async () => !(await this.isReachable()), this.poweroffTimeoutMs);
    if (!down) {
      throw new Error(`ai-node nao desligou em ${Math.round(this.poweroffTimeoutMs / 1000)}s`);
    }
    return {
      changed: true, applied: true, owned: true,
      detail: `ai-node desligado (Wake-on-LAN armado em ${this.iface})`,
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
        ? ` · ATENCAO: Wake-on-LAN nao confirmado em ${this.iface} (a maquina nao podera ser religada sozinha)`
        : '';
      let detail;
      if (wasWaking) detail = `ai-node religou por Wake-on-LAN${arm.armed ? ` (WOL rearmado em ${this.iface})` : ''}${warning}`;
      else if (arm.armed) detail = `ai-node ja estava ligado (WOL rearmado em ${this.iface})`;
      else detail = `ai-node ja estava ligado${warning}`;
      return {
        changed: wasWaking, applied: false, owned: false, waking: false,
        wakingSince: null, wolSentAt: null,
        wolArmed: arm.armed ? true : previous.wolArmed ?? null,
        detail,
      };
    }

    const now = this.now();
    const since = Date.parse(previous.wakingSince ?? '');
    const sentAt = Date.parse(previous.wolSentAt ?? '');
    if (Number.isFinite(since) && now - since >= this.bootTimeoutMs) {
      throw new Error(
        `Wake-on-LAN enviado mas o ai-node nao voltou em `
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
        detail: `aguardando o ai-node subir (${waited}s de ${Math.round(this.bootTimeoutMs / 1000)}s)`,
      };
    }

    const result = await this.sendWol({
      mac: this.mac, address: this.broadcast, port: this.wolPort, repeat: 3,
    });
    if (!result?.sent) {
      throw new Error('nao foi possivel enviar o pacote do Wake-on-LAN');
    }

    return {
      changed: false, applied: false, owned: false, waking: true,
      wakingSince: new Date(Number.isFinite(since) ? since : now).toISOString(),
      wolSentAt: new Date(now).toISOString(),
      detail: `Wake-on-LAN enviado (${result.sent}x) · aguardando o host subir`,
    };
  }

  /** Rearma o WOL no maximo a cada `armEveryMs` (cada armamento custa 2 SSH). */
  async #ensureArmed() {
    if (this.now() - this.lastArmedAt < this.armEveryMs) return { attempted: false, armed: false };
    const armed = await this.#armWakeOnLan();
    if (armed) this.lastArmedAt = this.now();
    return { attempted: true, armed };
  }

  /** Liga o WOL na placa e **le de volta** para confirmar. */
  async #armWakeOnLan() {
    await this.ssh(`sudo -n ethtool -s ${this.iface} wol g`, { allowFailure: true, timeout: 15_000 });
    const status = await this.ssh(`sudo -n ethtool ${this.iface}`, { allowFailure: true, timeout: 15_000 });
    return /^\s*Wake-on:\s*g\s*$/im.test(status);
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
