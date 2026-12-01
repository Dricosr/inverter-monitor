import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AutomationService } from '../src/services/automation/automationService.mjs';

class FakeExecutor {
  constructor() {
    this.calls = [];
    this.failNext = false;
    this.state = null;
  }

  async apply(target, intensity, context = {}) {
    this.calls.push({ target, intensity, previous: context.previous ?? null });
    if (this.failNext) {
      this.failNext = false;
      throw new Error('falha simulada');
    }
    // Como os executores reais: `changed` so quando o alvo muda de estado.
    const changed = this.state !== target;
    this.state = target;
    return {
      changed,
      applied: target === 'active',
      owned: target === 'active',
      detail: `${target} ${changed ? 'aplicado' : 'ja estava'}`,
    };
  }
}

async function buildService({ rules, devices, state, executors, now, errorBackoffSeconds, actionHosts, logFile }) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'automation-test-'));
  const stateFile = path.join(directory, 'state.json');
  if (state) await writeFile(stateFile, JSON.stringify(state), 'utf8');
  let currentDevices = devices;
  let currentRules = rules;
  const service = new AutomationService({
    enabled: true,
    stateFile,
    logFile,
    executors,
    actionHosts,
    rulesProvider: async () => currentRules,
    deviceProvider: async () => currentDevices,
    now: now ?? (() => Date.now()),
    errorBackoffSeconds,
  });
  return {
    service,
    directory,
    setDevices: (value) => { currentDevices = value; },
    setRules: (value) => { currentRules = value; },
  };
}

function devicesWith(soc) {
  return [{ id: 'dev-a', soc }];
}

function gateRule(overrides = {}) {
  return {
    id: 'r-gate',
    enabled: true,
    action: 'gate_pause',
    sourceDeviceId: 'dev-a',
    activateBelow: 50,
    resumeAbove: 55,
    ...overrides,
  };
}

test('cada acao usa o inversor e o limiar da propria regra', async () => {
  const gate = new FakeExecutor();
  const ep2 = new FakeExecutor();
  const { service } = await buildService({
    rules: [
      gateRule(),
      gateRule({ id: 'r-ep2', action: 'ep2_mining_reduce', sourceDeviceId: 'dev-b', activateBelow: 70, resumeAbove: 75, desiredIntensity: 20 }),
    ],
    devices: [{ id: 'dev-a', soc: 40 }, { id: 'dev-b', soc: 80 }],
    executors: { gate_pause: gate, ep2_mining_reduce: ep2 },
  });

  await service.tick();

  assert.equal(gate.calls.length, 1);
  assert.equal(gate.calls[0].target, 'active');
  assert.equal(ep2.calls.length, 1);
  assert.equal(ep2.calls[0].target, 'inactive');
  assert.equal(ep2.calls[0].intensity, 20);
});

test('mantem a acao na histerese e libera acima do limite de retomada', async () => {
  const gate = new FakeExecutor();
  const { service, setDevices } = await buildService({
    rules: [gateRule()],
    devices: devicesWith(45),
    executors: { gate_pause: gate },
  });

  await service.tick();
  assert.equal(gate.calls.at(-1).target, 'active');

  setDevices(devicesWith(52));
  await service.tick();
  assert.equal(gate.calls.at(-1).target, 'active', 'SOC na histerese deve manter a pausa');

  setDevices(devicesWith(56));
  await service.tick();
  assert.equal(gate.calls.at(-1).target, 'inactive');

  await service.tick();
  assert.equal(gate.calls.at(-1).target, 'inactive', 'nao deve alternar sozinho');
});

test('SOC indisponivel nao libera a acao aplicada', async () => {
  const gate = new FakeExecutor();
  const { service, setDevices } = await buildService({
    rules: [gateRule()],
    devices: devicesWith(45),
    executors: { gate_pause: gate },
  });

  await service.tick();
  const callsAfterApply = gate.calls.length;

  setDevices([{ id: 'dev-a', soc: Number.NaN }]);
  await service.tick();

  assert.equal(gate.calls.length, callsAfterApply, 'executor nao deve ser chamado sem SOC');
  const status = await service.getStatus();
  assert.equal(status['r-gate'].mode, 'active');
  assert.equal(status['r-gate'].applied, true, 'nada e liberado no escuro');
  assert.equal(status['r-gate'].outcome, 'sem_leitura');
});

test('desabilitar a regra libera o recurso que ela aplicou', async () => {
  const gate = new FakeExecutor();
  const { service, setRules } = await buildService({
    rules: [gateRule()],
    devices: devicesWith(40),
    executors: { gate_pause: gate },
  });

  await service.tick();
  assert.equal(gate.calls.at(-1).target, 'active');

  setRules([gateRule({ enabled: false })]);
  await service.tick();

  assert.equal(gate.calls.at(-1).target, 'inactive');
  const status = await service.getStatus();
  assert.equal(status['r-gate'].mode, 'inactive');
  assert.equal(status['r-gate'].applied, false);
  assert.equal(status['r-gate'].outcome, 'liberada');
});

test('excluir a regra tambem libera o recurso aplicado', async () => {
  const gate = new FakeExecutor();
  const { service, setRules } = await buildService({
    rules: [gateRule()],
    devices: devicesWith(40),
    executors: { gate_pause: gate },
  });

  await service.tick();
  setRules([]);
  await service.tick();

  assert.equal(gate.calls.at(-1).target, 'inactive');
  const status = await service.getStatus();
  assert.equal(status['r-gate'].outcome, 'liberada');
});

test('falha em uma acao nao impede as outras', async () => {
  const gate = new FakeExecutor();
  const ep2 = new FakeExecutor();
  gate.failNext = true;
  const { service } = await buildService({
    rules: [gateRule(), gateRule({ id: 'r-ep2', action: 'ep2_mining_reduce', sourceDeviceId: 'dev-a' })],
    devices: devicesWith(40),
    executors: { gate_pause: gate, ep2_mining_reduce: ep2 },
  });

  await service.tick();

  const status = await service.getStatus();
  assert.equal(status['r-gate'].outcome, 'erro');
  assert.equal(status['r-ep2'].outcome, 'aplicada');
  assert.equal(ep2.calls.length, 1);
});

test('estado persistido alimenta a histerese antes do primeiro ciclo', async () => {
  const gate = new FakeExecutor();
  const { service } = await buildService({
    rules: [gateRule()],
    devices: devicesWith(52),
    executors: { gate_pause: gate },
    state: {
      actions: {
        'r-gate': { ruleId: 'r-gate', action: 'gate_pause', mode: 'active', applied: true, pausedAt: '2026-10-29T23:12:12.605Z' },
      },
    },
  });

  await service.tick();

  assert.equal(gate.calls.at(-1).target, 'active', 'restart nao pode retomar a fila sozinho');
  assert.equal(gate.calls.at(-1).previous.pausedAt, '2026-10-29T23:12:12.605Z');
});

test('pausa de outro operador nao e retomada pela automacao', async () => {
  const gate = new FakeExecutor();
  const { service } = await buildService({
    rules: [gateRule()],
    devices: devicesWith(56),
    executors: { gate_pause: gate },
    state: {
      actions: {
        'r-gate': { ruleId: 'r-gate', action: 'gate_pause', mode: 'inactive', applied: false, pausedAt: null },
      },
    },
  });

  await service.tick();

  assert.equal(gate.calls.length, 1);
  assert.equal(gate.calls[0].previous.pausedAt, null);
});

// --- Leitura confiavel: a automacao nao decide com dado velho -------------------

function deviceWith(soc, extra = {}) {
  return [{ id: 'dev-a', soc, online: true, ...extra }];
}

test('SOC vindo do cache nao dispara nem libera nada', async () => {
  const power = new FakeExecutor();
  const { service } = await buildService({
    rules: [gateRule({ id: 'r-power', action: 'ainode_power_off', activateBelow: 40, resumeAbove: 50 })],
    devices: deviceWith(20, { stale: { whole: false, fields: { 'battery.soc': 95 } } }),
    executors: { ainode_power_off: power },
  });

  await service.tick();

  assert.equal(power.calls.length, 0, 'desligar maquina com SOC de 95 s atras seria irreversivel');
  const status = await service.getStatus();
  assert.equal(status['r-power'].outcome, 'sem_leitura');
  assert.match(status['r-power'].detail.detail, /cache/);
});

test('snapshot velho bloqueia a acao mesmo com o inversor online', async () => {
  const power = new FakeExecutor();
  const { service } = await buildService({
    rules: [gateRule({ id: 'r-power', action: 'ainode_power_off' })],
    devices: deviceWith(20, { snapshotStale: true, stale: { whole: true, ageSeconds: 400, fields: {} } }),
    executors: { ainode_power_off: power },
  });

  await service.tick();

  assert.equal(power.calls.length, 0);
  const status = await service.getStatus();
  assert.match(status['r-power'].detail.detail, /snapshot com 400s/);
});

test('inversor offline nao dispara a acao', async () => {
  const power = new FakeExecutor();
  const { service } = await buildService({
    rules: [gateRule({ id: 'r-power', action: 'ainode_power_off' })],
    devices: deviceWith(20, { online: false }),
    executors: { ainode_power_off: power },
  });

  await service.tick();
  assert.equal(power.calls.length, 0);
  assert.match((await service.getStatus())['r-power'].detail.detail, /sem resposta/);
});

// --- Confirmacao: o gatilho precisa se manter ------------------------------------

test('nao age na primeira leitura do gatilho: abre a janela de confirmacao', async () => {
  let clock = Date.parse('2026-10-30T12:00:00Z');
  const power = new FakeExecutor();
  const { service } = await buildService({
    rules: [gateRule({ id: 'r-power', action: 'ainode_power_off', activateBelow: 40, resumeAbove: 50, confirmSeconds: 120 })],
    devices: deviceWith(35),
    executors: { ainode_power_off: power },
    now: () => clock,
  });

  await service.tick();
  assert.equal(power.calls.length, 0, 'primeira leitura so abre a contagem');
  let status = await service.getStatus();
  assert.equal(status['r-power'].outcome, 'confirmando');
  assert.equal(status['r-power'].pending.target, 'active');

  clock += 60_000;
  await service.tick();
  assert.equal(power.calls.length, 0, 'ainda dentro da janela');
  status = await service.getStatus();
  assert.equal(status['r-power'].outcome, 'confirmando');
  assert.match(status['r-power'].detail.detail, /confirma em 60s/);

  clock += 61_000;
  await service.tick();
  assert.equal(power.calls.length, 1, 'passou da janela: age');
  assert.equal(power.calls[0].target, 'active');
  status = await service.getStatus();
  assert.equal(status['r-power'].outcome, 'aplicada');
  assert.equal(status['r-power'].pending, null, 'confirmado limpa a janela');
});

test('SOC voltando antes do fim da janela cancela a acao', async () => {
  let clock = Date.parse('2026-10-30T12:00:00Z');
  const power = new FakeExecutor();
  const { service, setDevices } = await buildService({
    rules: [gateRule({ id: 'r-power', action: 'ainode_power_off', activateBelow: 40, resumeAbove: 50, confirmSeconds: 120 })],
    devices: deviceWith(35),
    executors: { ainode_power_off: power },
    now: () => clock,
  });

  await service.tick();
  assert.equal(power.calls.length, 0, 'janela aberta, nada aplicado');

  clock += 90_000;
  setDevices(deviceWith(52));
  await service.tick();

  // A nuvem passou: nada e desligado, e o alvo inverte — a janela recomeca do zero.
  assert.equal(power.calls.length, 0, 'nao desliga depois que o SOC voltou');
  const status = await service.getStatus();
  assert.equal(status['r-power'].outcome, 'confirmando');
  assert.equal(status['r-power'].pending.target, 'inactive');

  clock += 121_000;
  await service.tick();
  assert.equal(power.calls.at(-1).target, 'inactive', 'so alinha depois da janela');
});

test('acao ja aplicada nao reabre a janela a cada ciclo', async () => {
  let clock = Date.parse('2026-10-30T12:00:00Z');
  const power = new FakeExecutor();
  const { service } = await buildService({
    rules: [gateRule({ id: 'r-power', action: 'ainode_power_off', activateBelow: 40, resumeAbove: 50, confirmSeconds: 120 })],
    devices: deviceWith(35),
    executors: { ainode_power_off: power },
    now: () => clock,
  });

  await service.tick();
  clock += 121_000;
  await service.tick();
  assert.equal(power.calls.at(-1).target, 'active');
  assert.equal((await service.getStatus())['r-power'].outcome, 'aplicada');

  // SOC continua baixo: o estado ja esta aplicado, entao so realinha (barato).
  clock += 20_000;
  await service.tick();
  let status = await service.getStatus();
  assert.equal(status['r-power'].outcome, 'alinhada');
  assert.equal(status['r-power'].pending, null, 'nao ha nova janela de confirmacao');

  clock += 20_000;
  await service.tick();
  status = await service.getStatus();
  assert.equal(status['r-power'].outcome, 'alinhada');
});

test('religar depois de desligado espera a confirmacao antes de mandar o WOL', async () => {
  let clock = Date.parse('2026-10-30T12:00:00Z');
  const power = new FakeExecutor();
  const { service, setDevices } = await buildService({
    rules: [gateRule({ id: 'r-power', action: 'ainode_power_off', activateBelow: 40, resumeAbove: 50, confirmSeconds: 120 })],
    devices: deviceWith(35),
    executors: { ainode_power_off: power },
    now: () => clock,
  });

  await service.tick();
  clock += 121_000;
  await service.tick();
  assert.equal(power.calls.at(-1).target, 'active', 'desligou depois da janela');

  // SOC recupera: agora ha algo desligado por nos, entao a volta tambem confirma.
  setDevices(deviceWith(60));
  clock += 10_000;
  await service.tick();
  assert.equal(power.calls.at(-1).target, 'active', 'nao liga na primeira leitura alta');
  assert.equal((await service.getStatus())['r-power'].outcome, 'confirmando');

  clock += 121_000;
  await service.tick();
  assert.equal(power.calls.at(-1).target, 'inactive', 'ligou depois da janela');
});

test('leitura ruim no meio da janela zera a contagem', async () => {
  let clock = Date.parse('2026-10-30T12:00:00Z');
  const power = new FakeExecutor();
  const { service, setDevices } = await buildService({
    rules: [gateRule({ id: 'r-power', action: 'ainode_power_off', activateBelow: 40, resumeAbove: 50, confirmSeconds: 120 })],
    devices: deviceWith(35),
    executors: { ainode_power_off: power },
    now: () => clock,
  });

  await service.tick();
  clock += 100_000;
  setDevices(deviceWith(35, { stale: { whole: false, fields: { 'battery.soc': 30 } } }));
  await service.tick();
  assert.equal((await service.getStatus())['r-power'].outcome, 'sem_leitura');

  // SOC volta fresco e baixo: a contagem recomeca, nao completa o que faltava.
  clock += 30_000;
  setDevices(deviceWith(35));
  await service.tick();
  assert.equal(power.calls.length, 0, 'a espera anterior nao vale depois de uma falha');
  assert.equal((await service.getStatus())['r-power'].outcome, 'confirmando');
});

test('acao que falha respeita backoff antes de tentar de novo', async () => {
  let clock = Date.parse('2026-10-30T12:00:00Z');
  const power = new FakeExecutor();
  power.failNext = true;
  const { service } = await buildService({
    rules: [gateRule({ id: 'r-power', action: 'ainode_power_off' })],
    devices: deviceWith(20),
    executors: { ainode_power_off: power },
    now: () => clock,
    errorBackoffSeconds: 120,
  });

  await service.tick();
  assert.equal(power.calls.length, 1);
  assert.equal((await service.getStatus())['r-power'].outcome, 'erro');

  clock += 30_000;
  await service.tick();
  assert.equal(power.calls.length, 1, 'nao martela o alvo a cada ciclo');
  assert.match((await service.getStatus())['r-power'].detail.detail, /nova tentativa em 90s/);

  clock += 95_000;
  await service.tick();
  assert.equal(power.calls.length, 2, 'depois do backoff tenta de novo');
});

test('confirmSeconds ausente mantem o comportamento imediato', async () => {
  const gate = new FakeExecutor();
  const { service } = await buildService({
    rules: [gateRule()],
    devices: deviceWith(40),
    executors: { gate_pause: gate },
  });
  await service.tick();
  assert.equal(gate.calls.length, 1);
});


// --- Host desligado: as regras dependentes ficam bloqueadas, nao em falha ---------

function powerRule(overrides = {}) {
  return {
    id: 'r-power', enabled: true, action: 'ainode_power_off',
    sourceDeviceId: 'dev-a', activateBelow: 40, resumeAbove: 50, confirmSeconds: 0, ...overrides,
  };
}

function miningRule(overrides = {}) {
  return {
    id: 'r-mining', enabled: true, action: 'ainode_mining_reduce',
    sourceDeviceId: 'dev-a', activateBelow: 40, resumeAbove: 50, desiredIntensity: 10, ...overrides,
  };
}

test('regra de outro host fica bloqueada, nao em falha, com o host desligado', async () => {
  const power = new FakeExecutor();
  const mining = new FakeExecutor();
  const { service, setRules } = await buildService({
    rules: [powerRule()],
    devices: deviceWith(35),
    executors: { ainode_power_off: power, ainode_mining_reduce: mining },
    actionHosts: { ainode_power_off: 'ai-node', ainode_mining_reduce: 'ai-node' },
  });

  await service.tick();
  assert.equal(power.calls.at(-1).target, 'active', 'desligou');

  // A mesma inversora de referencia passa a pedir a reducao de mineracao.
  setRules([powerRule(), miningRule()]);
  await service.tick();

  assert.equal(mining.calls.length, 0, 'nao tenta SSH numa maquina desligada');
  const status = await service.getStatus();
  assert.equal(status['r-mining'].outcome, 'bloqueada');
  assert.match(status['r-mining'].detail.detail, /ai-node desligado pela regra/);
  assert.doesNotMatch(status['r-mining'].detail.detail, /falhou/);
});

test('host volta a valer quando a acao de energia e liberada', async () => {
  const power = new FakeExecutor();
  const mining = new FakeExecutor();
  const { service, setRules, setDevices } = await buildService({
    rules: [powerRule()],
    devices: deviceWith(35),
    executors: { ainode_power_off: power, ainode_mining_reduce: mining },
    actionHosts: { ainode_power_off: 'ai-node', ainode_mining_reduce: 'ai-node' },
  });

  await service.tick();
  assert.equal((await service.getStatus())['r-power'].applied, true);

  setRules([powerRule(), miningRule()]);
  await service.tick();
  assert.equal((await service.getStatus())['r-mining'].outcome, 'bloqueada', 'ainda desligado');

  // Desabilitar a regra de energia religa o host (liberacao) e destrava a mineracao.
  setRules([powerRule({ enabled: false }), miningRule()]);
  setDevices(deviceWith(35));
  await service.tick();

  const status = await service.getStatus();
  assert.equal(status['r-power'].outcome, 'liberada');
  assert.notEqual(status['r-mining'].outcome, 'bloqueada', 'host religado, mineracao volta a agir');
});

test('sem actionHosts nada muda (comportamento anterior)', async () => {
  const power = new FakeExecutor();
  const mining = new FakeExecutor();
  const { service, setRules } = await buildService({
    rules: [powerRule()],
    devices: deviceWith(35),
    executors: { ainode_power_off: power, ainode_mining_reduce: mining },
  });

  await service.tick();
  setRules([powerRule(), miningRule()]);
  await service.tick();

  assert.equal(mining.calls.length, 1, 'sem host configurado, a regra executa normalmente');
});



// --- Limiar: a faixa de histerese nao pode iniciar a acao ------------------------

test('faixa de histerese nao inicia a acao: nada desliga acima do limite', async () => {
  const power = new FakeExecutor();
  // Regra do operador: desligar abaixo de 22%, ligar acima de 60%.
  const { service } = await buildService({
    rules: [powerRule({ activateBelow: 22, resumeAbove: 60 })],
    devices: deviceWith(35),
    executors: { ainode_power_off: power },
  });

  await service.tick();

  assert.equal(power.calls.length, 1);
  assert.equal(power.calls[0].target, 'inactive', 'SOC 35% nao pode desligar o ai-node');
});

test('histerese mantem desligado apenas o que a regra ja desligou', async () => {
  const power = new FakeExecutor();
  const { service, setDevices } = await buildService({
    rules: [powerRule({ activateBelow: 22, resumeAbove: 60 })],
    devices: deviceWith(20),
    executors: { ainode_power_off: power },
  });

  await service.tick();
  assert.equal(power.calls.at(-1).target, 'active');

  setDevices(deviceWith(35));
  await service.tick();
  assert.equal(power.calls.at(-1).target, 'active', 'ja desligado: continua ate 60%');

  setDevices(deviceWith(61));
  await service.tick();
  assert.equal(power.calls.at(-1).target, 'inactive', 'religa acima do limite de retomada');
});

test('tentativa que falhou nao deixa a intencao viva acima do limiar', async () => {
  let clock = Date.parse('2026-10-30T12:00:00Z');
  const power = new FakeExecutor();
  power.failNext = true;
  const { service, setDevices } = await buildService({
    rules: [powerRule({ activateBelow: 22, resumeAbove: 60 })],
    devices: deviceWith(20),
    executors: { ainode_power_off: power },
    now: () => clock,
    errorBackoffSeconds: 0,
  });

  await service.tick();
  assert.equal(power.calls.at(-1).target, 'active');
  assert.equal((await service.getStatus())['r-power'].outcome, 'erro');

  // A nuvem passou: o SOC voltou para 35% e o gatilho nao existe mais.
  setDevices(deviceWith(35));
  clock += 20_000;
  await service.tick();

  assert.equal(power.calls.at(-1).target, 'inactive', 'a falha nao autoriza desligar a 35%');
  assert.equal((await service.getStatus())['r-power'].mode, 'inactive');
});

test('janela aberta nao desliga depois que o SOC volta para a faixa', async () => {
  let clock = Date.parse('2026-10-30T12:00:00Z');
  const power = new FakeExecutor();
  const { service, setDevices } = await buildService({
    rules: [powerRule({ activateBelow: 22, resumeAbove: 60, confirmSeconds: 120 })],
    devices: deviceWith(20),
    executors: { ainode_power_off: power },
    now: () => clock,
  });

  await service.tick();
  assert.equal(power.calls.length, 0, 'primeira leitura so abre a janela');
  assert.equal((await service.getStatus())['r-power'].pending.target, 'active');

  // O SOC reage e sobe para 35% — bem acima do limiar de 22%, ainda na faixa.
  setDevices(deviceWith(35));
  clock += 30_000;
  await service.tick();
  clock += 200_000;
  await service.tick();

  assert.ok(
    power.calls.every((call) => call.target === 'inactive'),
    'janela herdada nao pode desligar o ai-node a 35% com a regra em 22%',
  );
  assert.equal((await service.getStatus())['r-power'].mode, 'inactive');
});

test('janela gravada dias atras nao age sem esperar a confirmacao', async () => {
  const power = new FakeExecutor();
  const { service } = await buildService({
    rules: [powerRule({ activateBelow: 22, resumeAbove: 60, confirmSeconds: 120 })],
    devices: deviceWith(20),
    executors: { ainode_power_off: power },
    state: {
      actions: {
        'r-power': {
          ruleId: 'r-power', action: 'ainode_power_off', mode: 'active', applied: false,
          pending: { target: 'active', since: '2026-10-25T12:00:00.000Z' },
          updatedAt: '2026-10-25T12:00:00.000Z',
        },
      },
    },
    now: () => Date.parse('2026-10-30T12:00:00Z'),
  });

  await service.tick();

  assert.equal(power.calls.length, 0, 'janela de 5 dias atras nao desliga na hora');
  assert.equal((await service.getStatus())['r-power'].outcome, 'confirmando');
});

// --- Wake-on-LAN: campanha rastreavel e sem bloquear o ciclo ---------------------

/** Executor que imita o de energia: waking ate o host subir. */
class WakeExecutor {
  constructor({ upAt = Infinity } = {}) {
    this.calls = [];
    this.upAt = upAt;
    this.clocks = [];
  }

  async apply(target, _intensity, context = {}) {
    const previous = context.previous ?? {};
    this.calls.push({ target, previous });
    if (target === 'active') {
      return { changed: true, applied: true, owned: true, detail: 'ai-node desligado' };
    }
    if (this.calls.length >= this.upAt) {
      return {
        changed: Boolean(previous.wakingSince), applied: false, owned: false,
        waking: false, wakingSince: null, wolSentAt: null,
        detail: 'ai-node religou por Wake-on-LAN',
      };
    }
    return {
      changed: false, applied: false, owned: false, waking: true,
      wakingSince: previous.wakingSince ?? new Date(Date.parse('2026-11-19T12:00:00Z')).toISOString(),
      wolSentAt: new Date(Date.parse('2026-11-19T12:00:00Z')).toISOString(),
      detail: 'Wake-on-LAN enviado (3x) · aguardando o host subir',
    };
  }
}

test('campanha de wake fica no registro e nao reabre a confirmacao a cada ciclo', async () => {
  let clock = Date.parse('2026-11-19T12:00:00Z');
  const power = new WakeExecutor({ upAt: 3 });
  const { service } = await buildService({
    rules: [powerRule({ activateBelow: 22, resumeAbove: 60, confirmSeconds: 0 })],
    devices: deviceWith(70),
    executors: { ainode_power_off: power },
    now: () => clock,
  });

  await service.tick();
  let status = (await service.getStatus())['r-power'];
  assert.equal(status.outcome, 'religando');
  assert.ok(status.wakingSince, 'a campanha precisa sobreviver entre ciclos');
  assert.ok(status.wolSentAt);

  // O proximo ciclo volta a chamar o executor direto, sem nova janela de 120s.
  clock += 10_000;
  await service.tick();
  assert.equal(power.calls.length, 2, 'sem reabrir janela de confirmacao');
  assert.equal(power.calls[1].previous.wakingSince, status.wakingSince, 'o executor ve a campanha');

  clock += 10_000;
  await service.tick();
  status = (await service.getStatus())['r-power'];
  assert.equal(status.outcome, 'aplicada');
  assert.equal(status.applied, false);
  assert.equal(status.wakingSince, null, 'campanha encerrada quando o host sobe');
});

test('falha no wake limpa a campanha para o proximo ciclo comecar do zero', async () => {
  let clock = Date.parse('2026-11-19T12:00:00Z');
  const power = new FakeExecutor();
  power.failNext = false;
  const { service } = await buildService({
    rules: [powerRule({ activateBelow: 22, resumeAbove: 60, confirmSeconds: 0 })],
    devices: deviceWith(70),
    executors: { ainode_power_off: power },
    now: () => clock,
  });

  // Primeiro ciclo "religando", segundo explode (host nao voltou a tempo).
  power.apply = async (target, _i, context = {}) => {
    power.calls.push({ target, previous: context.previous ?? null });
    if (power.calls.length === 1) {
      return {
        changed: false, applied: false, waking: true,
        wakingSince: '2026-11-19T12:00:00.000Z', wolSentAt: '2026-11-19T12:00:00.000Z',
        detail: 'Wake-on-LAN enviado',
      };
    }
    throw new Error('Wake-on-LAN enviado mas o ai-node nao voltou em 180s · confira a BIOS/UEFI');
  };

  await service.tick();
  assert.ok((await service.getStatus())['r-power'].wakingSince);

  clock += 10_000;
  await service.tick();
  const status = (await service.getStatus())['r-power'];
  assert.equal(status.outcome, 'erro');
  assert.equal(status.wakingSince, null, 'sem campanha velha pendurada: a proxima tentativa recomeca');
  assert.match(status.detail.detail, /BIOS/);
});

test('log da automacao registra a transicao, inclusive o motivo da falha', async () => {
  const power = new FakeExecutor();
  power.failNext = true;
  const logFile = path.join(os.tmpdir(), `automation-log-${Date.now()}.log`);
  const { service } = await buildService({
    rules: [powerRule()],
    devices: deviceWith(20),
    executors: { ainode_power_off: power },
    logFile,
  });

  await service.tick();
  const lines = (await readFile(logFile, 'utf8')).trim().split('\n');
  assert.ok(lines.some((line) => line.includes('r-power') && line.includes('-> erro')),
    'sem log nao da para responder depois por que a maquina nao voltou');
  assert.ok(lines.some((line) => line.includes('falha simulada')));
  await rm(logFile, { force: true });
});

test('host em campanha de wake continua bloqueando as regras dependentes', async () => {
  const power = new WakeExecutor();
  const mining = new FakeExecutor();
  const { service } = await buildService({
    rules: [powerRule({ activateBelow: 22, resumeAbove: 60, confirmSeconds: 0 }), miningRule()],
    devices: deviceWith(70),
    executors: { ainode_power_off: power, ainode_mining_reduce: mining },
    actionHosts: { ainode_power_off: 'ai-node', ainode_mining_reduce: 'ai-node' },
  });

  await service.tick();

  assert.equal(power.calls.length, 1);
  assert.equal(mining.calls.length, 0, 'a maquina ainda esta desligada durante a campanha');
  const status = await service.getStatus();
  assert.equal(status['r-power'].outcome, 'religando');
  assert.equal(status['r-mining'].outcome, 'bloqueada');
});

// --- Host fora: nao ha o que fazer, e isso nao e "confirmando" -------------------

function hostsDown(extra = {}) {
  return { actions: {}, hosts: { 'ai-node': { down: true, byName: 'Desligar o ai-node com bateria baixa', ...extra } } };
}

test('host desligado nao deixa a regra presa em Confirmando', async () => {
  const mining = new FakeExecutor();
  const { service } = await buildService({
    rules: [miningRule({ activateBelow: 50, resumeAbove: 60, confirmSeconds: 60 })],
    devices: deviceWith(31),
    executors: { ainode_mining_reduce: mining },
    actionHosts: { ainode_mining_reduce: 'ai-node' },
    state: hostsDown(),
  });

  await service.tick();
  await service.tick();

  const status = (await service.getStatus())['r-mining'];
  assert.equal(status.outcome, 'bloqueada', 'maquina fora do ar: nao existe gatilho para confirmar');
  assert.equal(status.pending, null, 'nao guarda janela de confirmacao');
  assert.equal(mining.calls.length, 0, 'nao gasta HTTP no Gate de uma maquina desligada');
  assert.match(status.detail.detail, /nada a fazer ate voltar/);
});

test('pausar a fila do Gate tambem fica bloqueada com o ai-node fora', async () => {
  const gate = new FakeExecutor();
  const { service } = await buildService({
    rules: [gateRule({ activateBelow: 60, resumeAbove: 70, confirmSeconds: 30 })],
    devices: deviceWith(31),
    executors: { gate_pause: gate },
    actionHosts: { gate_pause: 'ai-node' },
    state: hostsDown(),
  });

  await service.tick();

  const status = (await service.getStatus())['r-gate'];
  assert.equal(status.outcome, 'bloqueada', 'o Gate roda no ai-node: sem ele nao ha fila a pausar');
  assert.equal(status.pending, null);
  assert.equal(gate.calls.length, 0);
});

test('campanha de wake e reportada como ainda desligado, nao como acao possivel', async () => {
  const mining = new FakeExecutor();
  const { service } = await buildService({
    rules: [miningRule({ activateBelow: 50, resumeAbove: 60, confirmSeconds: 60 })],
    devices: deviceWith(31),
    executors: { ainode_mining_reduce: mining },
    actionHosts: { ainode_mining_reduce: 'ai-node' },
    state: hostsDown({ waking: true }),
  });

  await service.tick();
  const status = (await service.getStatus())['r-mining'];
  assert.equal(status.outcome, 'bloqueada');
  assert.match(status.detail.detail, /religando/);
});

test('quando o host volta, a regra sai do bloqueio e a confirmacao recomeca', async () => {
  const power = new FakeExecutor();
  const mining = new FakeExecutor();
  const { service, setDevices } = await buildService({
    rules: [
      powerRule({ activateBelow: 35, resumeAbove: 60, confirmSeconds: 0 }),
      miningRule({ activateBelow: 50, resumeAbove: 60, confirmSeconds: 60 }),
    ],
    devices: deviceWith(31),
    executors: { ainode_power_off: power, ainode_mining_reduce: mining },
    actionHosts: { ainode_power_off: 'ai-node', ainode_mining_reduce: 'ai-node' },
    state: hostsDown(),
  });

  await service.tick();
  assert.equal((await service.getStatus())['r-mining'].outcome, 'bloqueada');

  setDevices(deviceWith(70));
  await service.tick();

  const status = (await service.getStatus())['r-mining'];
  assert.notEqual(status.outcome, 'bloqueada', 'host de pe: a regra volta a valer');
  assert.equal(mining.calls.length, 0, 'SOC acima do limiar: so a liberacao entra na janela');
  assert.ok(status.pending, 'a confirmacao da liberacao comeca do zero');
});

test('desabilitar uma regra bloqueada nao tenta falar com o Gate desligado', async () => {
  const mining = new FakeExecutor();
  const { service, setRules } = await buildService({
    rules: [miningRule({ activateBelow: 50, resumeAbove: 60, confirmSeconds: 60 })],
    devices: deviceWith(31),
    executors: { ainode_mining_reduce: mining },
    actionHosts: { ainode_mining_reduce: 'ai-node' },
    state: {
      actions: {
        'r-mining': { ruleId: 'r-mining', action: 'ainode_mining_reduce', mode: 'active', applied: true, outcome: 'bloqueada' },
      },
      hosts: { 'ai-node': { down: true, byName: 'Desligar o ai-node com bateria baixa' } },
    },
  });

  setRules([miningRule({ enabled: false })]);
  await service.tick();

  assert.equal(mining.calls.length, 0, 'o Gate esta dentro da maquina desligada');
  const status = (await service.getStatus())['r-mining'];
  assert.equal(status.outcome, 'liberada');
  assert.equal(status.applied, false);
  assert.match(status.detail.detail, /nada a liberar ate ele voltar/);
});
