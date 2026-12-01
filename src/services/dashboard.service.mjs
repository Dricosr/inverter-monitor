import { readFile } from 'node:fs/promises';
import { StatusNormalizer } from '../domain/statusNormalizer.mjs';
import { JsonStore } from './jsonStore.service.mjs';
import { RuleEngine } from '../domain/ruleEngine.mjs';
import { createIntegrationStatusService } from './integrationStatus.service.mjs';
import { parseJsonSafe } from '../domain/jsonSafe.mjs';

export class DashboardService {
  constructor({ devicesFile, snapshotFile, collectorUrl, collectorRefreshUrl, dashboardFile, gateUrl, ep2XmrigUrl, ep2XmrigConfig, ep2XmrigToken, ep2BaseThreads = null, automationEnabled = false, automationService = null }) {
    this.devicesFile = devicesFile;
    this.snapshotFile = snapshotFile;
    this.collectorUrl = collectorUrl;
    this.refreshUrl = collectorRefreshUrl
      ?? `${String(collectorUrl).replace(/\/status\/?$/, '')}/refresh`;
    this.refreshTimeoutMs = 45_000;
    this.normalizer = new StatusNormalizer();
    this.ruleEngine = new RuleEngine();
    this.store = new JsonStore(dashboardFile, this.#defaultDashboard());
    this.automationEnabled = automationEnabled;
    this.automationService = automationService;
    this.integrations = createIntegrationStatusService({
      gateUrl, ep2XmrigUrl, ep2XmrigConfig, ep2XmrigToken,
      ep2MaxThreads: ep2BaseThreads ?? null,
    });
  }

  async getDashboard() {
    const [devicesFile, snapshot, userSettings, integrations] = await Promise.all([
      readFile(this.devicesFile, 'utf8').catch(() => '[]'),
      readFile(this.snapshotFile, 'utf8').catch(() => '{}'),
      this.store.read(),
      this.integrations.getStatus(),
    ]);
    const devicesConfig = JSON.parse(devicesFile).map((device) => {
      const saved = userSettings.devices?.find((item) => item.id === device.name);
      return saved ? { ...device, displayName: saved.displayName } : device;
    });
    let snapshotJson;
    let collectorSource = 'snapshot_file';
    try {
      const response = await fetch(this.collectorUrl, { signal: AbortSignal.timeout(3000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      snapshotJson = await response.json();
      collectorSource = 'collector_api';
    } catch (error) {
      // Ultimo recurso: o arquivo gravado pelo coletor pode estar pela metade se o
      // processo foi encerrado no meio da escrita. Nunca derruba o painel por isso.
      snapshotJson = parseJsonSafe(snapshot, {});
      collectorSource = 'snapshot_file';
    }
    const snapshotAgeSeconds = this.#age(snapshotJson.timestamp);
    const staleAfterSeconds = 120;
    // A idade do snapshot entra na normalizacao: com o coletor parado, todos os
    // valores da tela estao velhos, nao so os que faltaram no ultimo ciclo.
    const devices = this.normalizer.normalize(snapshotJson, devicesConfig, {
      snapshotAgeSeconds,
      staleAfterSeconds,
    });
    const rules = Array.isArray(userSettings.rules) ? userSettings.rules : [];
    const intentions = this.ruleEngine.evaluateAll(rules, devices, this.automationEnabled);

    return {
      snapshotTimestamp: snapshotJson.timestamp ?? null,
      snapshotAgeSeconds,
      collectorSource,
      collector: {
        configuredSnapshot: this.snapshotFile,
        staleAfterSeconds,
        reachable: collectorSource === 'collector_api',
      },
      execution: {
        enabled: this.automationEnabled,
        reason: this.automationEnabled ? 'Automacao fisica habilitada' : 'Automacao fisica desativada',
        actions: await this.#executionActions(rules),
        hosts: await this.#executionHosts(),
      },
      devices,
      rules,
      intentions,
      integrations,
    };
  }

  async refresh() {
    // Pede ao coletor um ciclo novo e so entao le o painel: e o que faz o botao
    // "Atualizar" mostrar segundos em vez de repetir a leitura anterior.
    try {
      const response = await fetch(this.refreshUrl, {
        method: 'POST',
        signal: AbortSignal.timeout(this.refreshTimeoutMs),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
    } catch {
      // Coletor fora do ar: cai no getDashboard, que mostra o snapshot em disco.
    }
    return this.getDashboard();
  }

  async updateDevice(id, displayName) {
    const settings = await this.store.read();
    const devices = settings.devices ?? [];
    const index = devices.findIndex((device) => device.id === id);
    if (index >= 0) {
      devices[index].displayName = displayName;
    } else {
      devices.push({ id, displayName });
    }
    settings.devices = devices;
    await this.store.write(settings);
  }

  async saveRule(rule) {
    const settings = await this.store.read();
    settings.rules ??= [];
    const index = settings.rules.findIndex((item) => item.id === rule.id);
    if (index >= 0) settings.rules[index] = rule;
    else settings.rules.push(rule);
    await this.store.write(settings);
  }

  async deleteRule(id) {
    const settings = await this.store.read();
    settings.rules = (settings.rules ?? []).filter((rule) => rule.id !== id);
    await this.store.write(settings);
  }

  async #executionActions(rules) {
    if (!this.automationService) return {};
    const status = await this.automationService.getStatus();
    return Object.fromEntries(rules.map((rule) => [
      rule.id,
      status[rule.id] ?? { state: rule.enabled ? 'aguardando' : 'desabilitada' },
    ]));
  }

  async #executionHosts() {
    if (!this.automationService?.getHosts) return {};
    return this.automationService.getHosts();
  }

  #age(timestamp) {
    if (!timestamp) return null;
    const parsed = Date.parse(timestamp);
    return Number.isFinite(parsed) ? Math.max(0, Math.floor((Date.now() - parsed) / 1000)) : null;
  }

  #defaultDashboard() {
    return { devices: [], rules: this.#defaultRules() };
  }

  #defaultRules() {
    return [
      {
        id: 'gate-low-battery',
        name: 'Pausar a fila do Gate com bateria baixa',
        enabled: false,
        action: 'gate_pause',
        sourceDeviceId: 'anenji-6k2',
        activateBelow: 69,
        resumeAbove: 70,
        desiredIntensity: null,
      },
      {
        id: 'ep2-mining-low-battery',
        name: 'Reduzir mineração da EP2',
        enabled: false,
        action: 'ep2_mining_reduce',
        sourceDeviceId: 'anenji-6k2',
        activateBelow: 69,
        resumeAbove: 70,
        desiredIntensity: 25,
      },
      {
        id: 'ainode-mining-low-battery',
        name: 'Parar mineração do ai-node',
        enabled: false,
        action: 'ainode_mining_reduce',
        sourceDeviceId: 'anenji-6k2',
        activateBelow: 50,
        resumeAbove: 55,
        desiredIntensity: null,
      },
      {
        id: 'ainode-power-low-battery',
        name: 'Desligar o ai-node com bateria baixa',
        enabled: false,
        action: 'ainode_power_off',
        sourceDeviceId: 'anenji-6k2',
        activateBelow: 30,
        resumeAbove: 45,
        // Desligar e irreversivel sem Wake-on-LAN: o gatilho precisa se manter.
        confirmSeconds: 120,
        desiredIntensity: null,
      },
    ];
  }
}
