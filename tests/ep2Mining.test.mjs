import test from 'node:test';
import assert from 'node:assert/strict';
import { describeScriptError, Ep2MiningActionExecutor, parseCpuThreads } from '../src/services/automation/ep2MiningActionExecutor.mjs';

test('conta as threads reais do backend de CPU', () => {
  const payload = [
    { type: 'opencl', threads: [1, 2] },
    { type: 'cpu', profile: 'rx', threads: [{ affinity: 0 }, { affinity: 2 }, { affinity: 4 }] },
  ];
  assert.equal(parseCpuThreads(payload), 3);
});

test('backend de CPU sem threads retorna null', () => {
  assert.equal(parseCpuThreads([{ type: 'cpu', profile: 'rx' }]), null);
});

test('inicializacao em andamento nao informa contagem', () => {
  // durante o start o XMRig publica threads parcialmente e sem perfil
  assert.equal(parseCpuThreads([{ type: 'cpu', profile: '', threads: [{ affinity: 0 }] }]), null);
  assert.equal(parseCpuThreads([{ type: 'cpu', threads: [{ affinity: 0 }] }]), null);
});

test('resposta inesperada nao quebra', () => {
  assert.equal(parseCpuThreads(null), null);
  assert.equal(parseCpuThreads({ error: 'unauthorized' }), null);
});

// --- Erro do script de deploy precisa ser legivel -------------------------------

test('erro do script expoe a mensagem do stderr, nao "Command failed"', () => {
  const error = Object.assign(new Error('Command failed: powershell.exe -File ...'), {
    stderr: 'D:\\inverter-monitor\\deploy\\set-ep2-mining.ps1 : launcher nao aplica --threads=9 (atual: 30). '
      + 'O start-xmrig.ps1 instalado e antigo\r\n    + CategoryInfo : NotSpecified',
  });
  const detail = describeScriptError(error);
  assert.match(detail, /launcher nao aplica --threads=9/);
  assert.doesNotMatch(detail, /Command failed/);
  assert.doesNotMatch(detail, /CategoryInfo/);
});

test('erro sem stderr cai para o stdout e depois para a mensagem', () => {
  const comStdout = Object.assign(new Error('Command failed'), { stdout: 'restarted=true cmdline_ok=false\n' });
  assert.equal(describeScriptError(comStdout), 'restarted=true cmdline_ok=false');
  assert.match(describeScriptError(new Error('Command failed: x')), /Command failed/);
});

test('timeout do script vira texto acionavel', () => {
  const killed = Object.assign(new Error('Command failed'), { killed: true });
  assert.match(describeScriptError(killed), /tempo esgotado/);
});

test('API fora do ar nao reinicia o minerador: falha com mensagem clara', async () => {
  const executor = new Ep2MiningActionExecutor(30, {
    apiUrl: 'http://127.0.0.1:1',
    configPath: 'nao-existe.json',
    reachableWaitMs: 300,
  });
  // Sem XMRig respondendo, chamar o script de deploy causaria um reinicio no escuro.
  await assert.rejects(() => executor.apply('active', 30), /nao responde na API/);
});

// --- Executor contra uma API XMRig falsa ---------------------------------------

import { createServer } from 'node:http';

async function fakeXmrig({ uptime = 500, threads = 9, profile = 'rx' } = {}) {
  const server = createServer((request, response) => {
    const payload = request.url === '/2/summary'
      ? { uptime }
      : [{ type: 'cpu', profile, threads: threads ? Array.from({ length: threads }, (_, i) => ({ affinity: i })) : [] }];
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(payload));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('ja no alvo: nao chama o script de deploy', async () => {
  const api = await fakeXmrig({ threads: 9 });
  try {
    const executor = new Ep2MiningActionExecutor(30, { apiUrl: api.url, configPath: 'nao-existe.json' });
    const result = await executor.apply('active', 30); // 30% de 30 = 9
    assert.equal(result.applied, true);
    assert.equal(result.changed, false);
    assert.match(result.detail, /9 threads confirmadas/);
  } finally {
    await api.close();
  }
});

test('liberar volta para as threads maximas do perfil base', async () => {
  const api = await fakeXmrig({ threads: 30 });
  try {
    const executor = new Ep2MiningActionExecutor(30, { apiUrl: api.url, configPath: 'nao-existe.json' });
    const result = await executor.apply('inactive', 30);
    assert.equal(result.applied, false);
    assert.match(result.detail, /30 threads confirmadas/);
  } finally {
    await api.close();
  }
});

test('backend sem perfil durante o start nao vira divergencia', async () => {
  const api = await fakeXmrig({ uptime: 5, threads: 4, profile: '' });
  try {
    const executor = new Ep2MiningActionExecutor(30, { apiUrl: api.url, configPath: 'nao-existe.json' });
    const result = await executor.apply('active', 30);
    assert.match(result.detail, /iniciando/i);
    assert.equal(result.changed, false);
  } finally {
    await api.close();
  }
});
