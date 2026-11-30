import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const execute = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));

export function parseCpuThreads(payload) {
  const backends = Array.isArray(payload) ? payload : [];
  const cpu = backends.find((backend) => backend?.type === 'cpu');
  // Durante a inicializacao o XMRig publica o array de threads incompleto e sem
  // perfil; nesse estado a contagem nao serve para decidir nada.
  if (!cpu || !cpu.profile || !Array.isArray(cpu.threads)) return null;
  return cpu.threads.length;
}

/**
 * Traduz o erro do `set-ep2-mining.ps1` em uma linha util.
 *
 * `execFile` devolve `Command failed: powershell.exe ...` em `message` e deixa a causa
 * em `stderr`. Descartar o `stderr` foi o que transformou "o launcher ignora o arquivo
 * de threads" em um erro sem informacao nenhuma no painel.
 */
export function describeScriptError(error) {
  const stderr = String(error?.stderr ?? '').trim();
  const stdout = String(error?.stdout ?? '').trim();
  // `Write-Error` do PowerShell 5.1 termina o stderr com "+ CategoryInfo ..." e
  // "FullyQualifiedErrorId", e prefixa a mensagem com "C:\...\script.ps1 : ". Ficar com
  // a ULTIMA linha crua devolveria justamente o ruido.
  const ruido = /^(\+\s|At line:|At C:|CategoryInfo|FullyQualifiedErrorId|FullyQualifiedErrorCategory)/i;
  const limpar = (line) => line
    .replace(/^.*?([A-Za-z]:\\[^\s]*\.ps1)\s*:\s*/, '')
    .trim();
  const uteis = (texto) => texto
    .split('\n')
    .map(limpar)
    .filter((line) => line && line.length > 3 && !ruido.test(line));
  const linhas = uteis(stderr);
  if (linhas.length) return linhas[linhas.length - 1];
  const saida = uteis(stdout);
  if (saida.length) return saida[saida.length - 1];
  if (error?.killed) return 'tempo esgotado ao reiniciar o minerador (180s)';
  return String(error?.message ?? error).split('\n')[0];
}

export class Ep2MiningActionExecutor {
  constructor(baseThreads = 30, options = {}) {
    this.baseThreads = baseThreads;
    this.apiUrl = (options.apiUrl ?? 'http://127.0.0.1:18092').replace(/\/$/, '');
    this.configPath = options.configPath ?? String.raw`D:\Monero\xmrig\config.json`;
    this.token = options.token ?? '';
    this.script = path.resolve(here, '..', '..', '..', 'deploy', 'set-ep2-mining.ps1');
    this.reachableWaitMs = options.reachableWaitMs ?? 15_000;
    this.confirmThreadsMs = options.confirmThreadsMs ?? 45_000;
  }

  async apply(target, desiredIntensity) {
    const threads = target === 'active' ? this.#reducedThreads(desiredIntensity) : this.baseThreads;
    const active = target === 'active';

    let probe = await this.#probe();
    // XMRig acabou de (re)iniciar: a API fica fora por alguns segundos e isso NAO e
    // falha. Sem esta espera a automacao chamava o script de deploy a cada ciclo,
    // reiniciando o minerador no meio da subida.
    if (!probe.reachable) probe = await this.#waitForReachable(this.reachableWaitMs);
    if (!probe.reachable) {
      throw new Error(`XMRig nao responde na API ${this.apiUrl} (porta 18092): nao da para confirmar as threads`);
    }
    if (probe.threads === null && probe.uptime < 20) {
      return { changed: false, applied: active, owned: active, detail: 'XMRig iniciando' };
    }
    if (probe.threads === threads) {
      return { changed: false, applied: active, owned: active, detail: `${threads} threads confirmadas` };
    }

    // O script falhava com "Command failed: powershell.exe ..." e o stderr era
    // descartado: sem a mensagem dele nao havia como saber que o launcher ignorava o
    // automation-threads.txt. Agora a causa vai para o painel e para automation.log.
    try {
      await execute(
        'powershell.exe',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', this.script, '-Threads', String(threads)],
        { windowsHide: true, timeout: 180_000 },
      );
    } catch (error) {
      throw new Error(`set-ep2-mining.ps1 (${threads} threads) falhou: ${describeScriptError(error)}`);
    }

    const current = await this.#waitForThreads(threads, this.confirmThreadsMs);
    if (current !== threads) {
      throw new Error(`XMRig nao confirmou ${threads} threads (atual: ${current ?? 'sem resposta'})`);
    }
    return { changed: true, applied: active, owned: active, detail: `${threads} threads aplicadas` };
  }

  async #waitForReachable(timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    let probe = await this.#probe();
    while (!probe.reachable && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      probe = await this.#probe();
    }
    return probe;
  }

  async #probe() {
    try {
      const token = await this.#token();
      const headers = token ? { Authorization: `Bearer ${token}` } : {};
      const [summary, backends] = await Promise.all([
        this.#json('/2/summary', headers),
        this.#json('/2/backends', headers),
      ]);
      return {
        reachable: true,
        uptime: Number(summary?.uptime ?? 0),
        threads: parseCpuThreads(backends),
      };
    } catch {
      return { reachable: false, uptime: 0, threads: null };
    }
  }

  async #json(path, headers) {
    const response = await fetch(`${this.apiUrl}${path}`, {
      headers,
      signal: AbortSignal.timeout(2500),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.json();
  }

  async #token() {
    if (this.token) return this.token;
    try {
      const config = JSON.parse(await readFile(this.configPath, 'utf8'));
      return config?.http?.['access-token'] ?? '';
    } catch {
      return '';
    }
  }

  async #waitForThreads(threads, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    let current = (await this.#probe()).threads;
    while (current !== threads && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      current = (await this.#probe()).threads;
    }
    return current;
  }

  #reducedThreads(desiredIntensity) {
    const percentage = Math.min(100, Math.max(1, Number(desiredIntensity) || 25));
    return Math.max(1, Math.min(this.baseThreads, Math.ceil(this.baseThreads * percentage / 100)));
  }
}
