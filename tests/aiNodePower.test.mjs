import test from 'node:test';
import assert from 'node:assert/strict';
import { magicPacket, sendMagicPacket } from '../src/domain/wakeOnLan.mjs';
import { AiNodePowerActionExecutor } from '../src/services/automation/aiNodePowerActionExecutor.mjs';

const MAC = '00:e0:27:42:70:5b';

test('pacote magico do Wake-on-LAN', () => {
  const packet = magicPacket(MAC);
  assert.equal(packet.length, 102, '6 de cabecalho + 16 x 6 do MAC');
  assert.deepEqual([...packet.subarray(0, 6)], [0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
  const mac = Buffer.from('00e02742705b', 'hex');
  for (let index = 0; index < 16; index += 1) {
    assert.deepEqual([...packet.subarray(6 + index * 6, 12 + index * 6)], [...mac]);
  }
});

test('MAC invalido nao vira pacote', () => {
  assert.throws(() => magicPacket('00:e0:27'), /MAC invalido/);
  assert.throws(() => magicPacket(null), /MAC invalido/);
});

test('envia varias vezes e nao explode se o socket falhar', async () => {
  const enviados = [];
  const fakeSocket = () => ({
    once() {},
    bind(cb) { cb(); },
    setBroadcast() {},
    send(packet, offset, length, port, address, cb) {
      enviados.push({ length, port, address });
      cb(null);
    },
    close() {},
  });

  const result = await sendMagicPacket({
    mac: MAC, address: '192.168.18.255', port: 9, repeat: 3,
    createSocketImpl: fakeSocket, intervalMs: 0,
  });
  assert.equal(result.sent, 3, 'um pacote perdido nao pode custar a maquina');
  assert.equal(enviados.length, 3);
  assert.equal(enviados[0].port, 9);
  assert.equal(enviados[0].address, '192.168.18.255');

  const failing = await sendMagicPacket({
    mac: MAC, address: '192.168.18.255', repeat: 2, intervalMs: 0,
    createSocketImpl: () => ({
      once(event, handler) { if (event === 'error') handler(new Error('sem rede')); },
      bind() {}, setBroadcast() {}, send() {}, close() {},
    }),
  });
  assert.equal(failing.sent, 0);
});

function executor({ up = false, wolStatus = 'Wake-on: g', reachableSequence = null, now = null, previous = null, bootTimeoutMs = 50, iface = 'enp7s0', mac = MAC, carrier = '1' } = {}) {
  const calls = [];
  const reachability = reachableSequence ? [...reachableSequence] : null;
  const instance = new AiNodePowerActionExecutor({
    host: 'ai-node',
    address: '192.168.18.150',
    mac,
    iface: 'enp8s0',
    broadcast: '192.168.18.255',
    ssh: async (command) => {
      calls.push(command);
      // O executor descobre a placa pela rota ate o proprio endereco e arma nela.
      if (command.includes('ip -o addr show')) {
        return `NIC dev=${iface} mac=${mac} wake=${wolStatus.replace('Wake-on: ', '')} carrier=${carrier}\n`;
      }
      return '';
    },
    sendWol: async () => ({ sent: 3 }),
    isReachable: async () => {
      if (reachability) return reachability.length ? reachability.shift() : up;
      return up;
    },
    sleep: async () => {},
    now: now ?? (() => Date.now()),
    pollMs: 1,
    poweroffTimeoutMs: 50,
    bootTimeoutMs,
  });
  instance.context = { previous };
  return { instance, calls };
}

test('desligar arma o Wake-on-LAN e confirma que o host caiu', async () => {
  const { instance, calls } = executor({ reachableSequence: [true, true, false, false, false, false] });
  const result = await instance.apply('active');
  assert.equal(result.changed, true);
  assert.equal(result.applied, true);
  assert.match(result.detail, /Wake-on-LAN armado/);
  assert.ok(calls.some((command) => command.includes('ip -o addr show')),
    'descobriu a placa pela rota antes de armar');
  assert.ok(calls.some((command) => command.includes('ethtool -s "$dev" wol g')), 'armou antes de desligar');
  assert.ok(calls.some((command) => command.includes('systemctl poweroff')));
});

test('sem Wake-on-LAN confirmado, nao desliga nada', async () => {
  const { instance, calls } = executor({ up: true, wolStatus: 'Wake-on: d' });
  await assert.rejects(() => instance.apply('active'), /Wake-on-LAN nao confirmado/);
  assert.ok(!calls.some((command) => command.includes('poweroff')),
    'desligar sem volta garantida nao pode acontecer');
});

test('desligar quando ja esta desligado nao assume a posse do desligamento', async () => {
  const { instance, calls } = executor({ up: false });
  const result = await instance.apply('active');
  assert.equal(result.changed, false);
  assert.equal(result.applied, true);
  assert.equal(result.owned, false, 'nao fui eu que desliguei: o WOL nao foi armado por mim');
  assert.equal(result.adopted, true);
  assert.match(result.detail, /fora da automacao/);
  assert.equal(calls.length, 0, 'nem chega a rodar SSH');
});

test('religar manda o pacote e devolve na hora, sem segurar o ciclo', async () => {
  const { instance } = executor({ up: false });
  const started = Date.now();
  const result = await instance.apply('inactive');
  assert.ok(Date.now() - started < 1000, 'apply nao pode bloquear esperando o boot');
  assert.equal(result.applied, false);
  assert.equal(result.waking, true);
  assert.match(result.detail, /Wake-on-LAN enviado/);
  assert.ok(result.wakingSince, 'a campanha precisa ser rastreavel entre ciclos');
  assert.ok(result.wolSentAt);
});

test('religar quando ja esta ligado nao manda pacote, mas rearma o WOL', async () => {
  const { instance, calls } = executor({ up: true });
  const result = await instance.apply('inactive', null, { previous: {} });
  assert.equal(result.changed, false);
  assert.equal(result.waking, false);
  assert.match(result.detail, /ja estava ligado/);
  assert.ok(calls.some((command) => command.includes('ethtool -s "$dev" wol g')),
    'armar so no poweroff deixava a maquina sem volta quando desligada por fora');
});

test('wake em andamento nao inunda a rede: respeita o intervalo entre pacotes', async () => {
  let clock = Date.parse('2026-11-19T12:00:00Z');
  const { instance } = executor({ up: false, now: () => clock, bootTimeoutMs: 180_000 });
  const first = await instance.apply('inactive', null, { previous: {} });
  assert.equal(first.waking, true);

  clock += 10_000;
  const second = await instance.apply('inactive', null, {
    previous: { wakingSince: first.wakingSince, wolSentAt: first.wolSentAt },
  });
  assert.equal(second.waking, true);
  assert.equal(second.wolSentAt, first.wolSentAt, 'nao reenvia antes de 60s');
  assert.match(second.detail, /aguardando o ai-node subir/);

  clock += 60_000;
  const third = await instance.apply('inactive', null, {
    previous: { wakingSince: first.wakingSince, wolSentAt: second.wolSentAt },
  });
  assert.notEqual(third.wolSentAt, second.wolSentAt, 'depois do intervalo reenvia');
});

test('host que nao volta avisa que o WOL pode estar desligado na BIOS', async () => {
  let clock = Date.parse('2026-11-19T12:00:00Z');
  const { instance } = executor({ up: false, now: () => clock });
  const previous = { wakingSince: '2026-11-19T11:55:00.000Z', wolSentAt: '2026-11-19T11:56:00.000Z' };
  await assert.rejects(() => instance.apply('inactive', null, { previous }), /BIOS\/UEFI/);
});

test('host que sobe durante a campanha conta como religado', async () => {
  let clock = Date.parse('2026-11-19T12:00:00Z');
  const { instance } = executor({ up: true, now: () => clock });
  const result = await instance.apply('inactive', null, {
    previous: { wakingSince: '2026-11-19T11:59:00.000Z', wolSentAt: '2026-11-19T11:59:00.000Z' },
  });
  assert.equal(result.changed, true, 'estava em campanha e apareceu: religou');
  assert.equal(result.waking, false);
  assert.equal(result.wakingSince, null, 'campanha encerrada');
  assert.match(result.detail, /religou por Wake-on-LAN/);
});

test('armamento do WOL que falha aparece no painel em vez de passar em silencio', async () => {
  const { instance } = executor({ up: true, wolStatus: 'Wake-on: d' });
  const result = await instance.apply('inactive', null, { previous: {} });
  assert.equal(result.waking, false);
  assert.match(result.detail, /Wake-on-LAN nao confirmado/,
    'maquina ligada sem WOL armado e uma armadilha: o proximo desligamento nao volta');
});

test('armamento bem-sucedido nao polui o texto', async () => {
  const { instance } = executor({ up: true });
  const result = await instance.apply('inactive', null, { previous: {} });
  assert.doesNotMatch(result.detail, /ATENCAO/);
  assert.match(result.detail, /WOL rearmado/);
});

test('descobre a placa com cabo e usa o MAC dela, nao o configurado', async () => {
  const { instance, calls } = executor({ up: true, iface: 'enp7s0', mac: '00:e0:27:42:70:5a' });
  const arm = await instance.apply('inactive', null, { previous: {} });
  assert.equal(arm.wolIface, 'enp7s0');
  assert.equal(arm.wolMac, '00:e0:27:42:70:5a', 'o MAC vem do NIC com link, nao do arquivo de config');
  const script = calls.find((command) => command.includes('ip -o addr show'));
  assert.ok(script, 'descobriu a placa pela rota ate o proprio endereco');
  assert.ok(!script.includes("'enp7s0'"), 'a placa nao e chumbada no comando');
  assert.match(arm.detail, /enp7s0/);
});

test('MAC descoberto sobrevive no registro e dispensa SSH para religar', async () => {
  const { instance, calls } = executor({ up: false, iface: 'enp7s0', mac: '00:e0:27:42:70:5a' });
  const result = await instance.apply('inactive', null, {
    previous: { wolMac: '00:e0:27:42:70:5a', wolIface: 'enp7s0' },
  });
  assert.equal(result.wolMac, '00:e0:27:42:70:5a');
  assert.match(result.detail, /00:e0:27:42:70:5a/);
  assert.equal(calls.length, 0, 'maquina desligada: nenhum SSH, so o pacote');
});

test('placa sem carrier nao conta como WOL armado', async () => {
  const { instance } = executor({ up: true, wolStatus: 'Wake-on: g', carrier: '0' });
  const result = await instance.apply('inactive', null, { previous: {} });
  assert.match(result.detail, /Wake-on-LAN nao confirmado/,
    'Wake-on: g num NIC sem cabo foi exatamente o que escondeu o bug');
});

test('desligamento feito pela propria regra nao se disfarca de desligamento externo', async () => {
  const { instance } = executor({ up: false });
  const result = await instance.apply('active', null, {
    previous: { owned: true, mode: 'active', wolIface: 'enp7s0', wolMac: '00:e0:27:42:70:5a' },
  });
  assert.equal(result.owned, true);
  assert.equal(result.adopted, false);
  assert.match(result.detail, /desligado por esta regra/);
  assert.doesNotMatch(result.detail, /fora da automacao/);
});

test('desligamento externo continua sendo reportado como externo', async () => {
  const { instance } = executor({ up: false });
  const result = await instance.apply('active', null, { previous: { owned: false, mode: 'inactive' } });
  assert.equal(result.owned, false);
  assert.equal(result.adopted, true);
  assert.match(result.detail, /fora da automacao/);
});
