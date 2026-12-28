import { h } from './dom.js';
import { t } from './i18n.js';

const size = n => n >= 1024 ? +(n / 1024).toFixed(1) + ' GB' : Math.round(n) + ' MB';
const cpu = n => +n.toFixed(1) + '%';

function meter(label, value, max, text) {
  return h('label', { class: 'resource-meter' },
    h('span', null, label), h('code', null, text), h('progress', { value, max }));
}

function snapshot(data) {
  const { sampledAt, cpuPercent, memory, disks, workers } = data;
  const date = new Date(sampledAt);
  const time = date.toTimeString().slice(0, 8);
  return [
    h('time', { datetime: date.toISOString() }, t('resourceTime', { time })),
    meter('CPU', cpuPercent, 100, cpu(cpuPercent)),
    meter(t('resourceMemory'), memory.availableMB, memory.totalMB, size(memory.availableMB) + ' / ' + size(memory.totalMB)),
    disks.map(d => meter(t('resourceDisk') + (disks.length > 1 ? ' · ' + d.scope : ''),
      d.freeMB, d.totalMB, size(d.freeMB) + ' / ' + size(d.totalMB))),
    workers.length ? h('table', { class: 'resource-workers' },
      h('thead', null, h('tr', null, [t('resourceWorker'), 'CPU', 'RSS'].map(name => h('th', { scope: 'col' }, name)))),
      h('tbody', null, workers.map(w => h('tr', null, h('th', { scope: 'row' }, w.workerId),
        h('td', null, cpu(w.cpuPercent)), h('td', null, size(w.rssMB)))))) : null,
  ];
}

// One sample per machine for the lifetime of this drawer. Dialog redraws
// (e.g. account status updates) must neither restart nor lose a pending read.
export function createFleet(request, redraw) {
  const entries = new Map();
  function close() {
    for (const entry of entries.values()) entry.controller?.abort();
    entries.clear();
  }
  function cancel() {
    let changed = false;
    for (const entry of entries.values()) {
      if (!entry.controller) continue;
      entry.controller.abort();
      entry.controller = null;
      changed = true;
    }
    if (changed) redraw();
  }
  async function sample(id, entry) {
    if (entry !== entries.get(id) || entry.controller || document.hidden || !navigator.onLine) return;
    const controller = new AbortController();
    entry.controller = controller;
    entry.failed = false;
    redraw();
    try {
      const { status, data } = await request('/app/api/machine-stats?deviceId=' + encodeURIComponent(id),
        undefined, 'GET', controller.signal);
      if (status !== 200 || !data) throw new Error();
      if (!controller.signal.aborted) entry.data = data;
    } catch {
      if (!controller.signal.aborted) entry.failed = true;
    } finally {
      if (!controller.signal.aborted) {
        entry.controller = null;
        redraw();
      }
    }
  }
  function panel(machine) {
    const { id, name, online, draining, slots } = machine;
    const entry = entries.get(id) ?? {};
    if (online) entries.set(id, entry);
    const pressure = online ? machine.pressure : 'unknown';
    const level = ({ normal: 'pressureNormal', high: 'pressureHigh', critical: 'pressureCritical' })[pressure] ?? 'pressureUnknown';
    const status = !online ? 'offline' : draining ? 'draining' : 'online';
    return h('section', { class: 'fleet-card', dataset: { device: id } },
      h('header', null, h('span', { class: 'status-dot ' + (!online ? 'gray' : draining ? 'amber' : 'green') }),
        h('strong', null, name), t(status)),
      h('div', { class: 'resource-state' },
        h('span', { class: 'pressure', dataset: { level: pressure } }, t(level)),
        t('resourceSlots', { used: slots?.running ?? '—', max: slots?.max ?? '—' })),
      h('div', { class: 'resource-report', role: 'status' },
        entry.failed ? h('p', { class: 'dialog-error' }, t('resourceOffline')) : null,
        entry.data ? snapshot(entry.data) : h('span', null, t('resourceEmpty'))),
      h('button', { type: 'button', class: 'button', dataset: { focus: 'sample:' + id },
        disabled: !online || !!entry.controller, onclick: () => sample(id, entry) },
      t(entry.controller ? 'resourceSampling' : entry.data ? 'resourceRefresh' : 'resourceShow')));
  }
  function panels(machines) {
    const visible = machines.filter(m => !m.revoked);
    const online = new Set(visible.filter(m => m.online).map(m => m.id));
    for (const [id, entry] of entries) {
      if (online.has(id)) continue;
      entry.controller?.abort();
      entries.delete(id);
    }
    return visible.sort((a, b) => Number(b.online) - Number(a.online)).map(panel);
  }
  return { panels, close, cancel };
}
