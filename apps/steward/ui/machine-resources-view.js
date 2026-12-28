import { h } from './dom.js';
import { t } from './i18n.js';

export function resourcePanel(machine, request) {
  const report=h('div',{role:'status'});
  const button=h('button',{type:'button',class:'button quiet',onclick:async()=>{
    if (document.hidden || button.disabled) return;
    button.disabled=true;
    report.replaceChildren(t('resourceSampling'));
    try {
      const {status,data}=await request('/app/api/machine-stats?deviceId='+encodeURIComponent(machine.id));
      if (status!==200) throw new Error();
      const mb=n=>Math.round(n).toLocaleString()+' MB';
      report.replaceChildren(h('p',null,new Date(data.sampledAt).toLocaleString(),' · CPU ',data.cpuPercent,'%'),
        h('p',null,t('resourceMemory'),mb(data.memory.availableMB),' / ',mb(data.memory.totalMB)),
        ...data.disks.map(d=>h('p',null,d.scope,t('resourceDisk'),mb(d.freeMB),' / ',mb(d.totalMB))),
        ...data.workers.map(w=>h('p',null,w.workerId,' · CPU ',w.cpuPercent,'% · RSS ',mb(w.rssMB))));
    } catch { report.replaceChildren(t('resourceOffline')); }
    finally { button.disabled=false; }
  }},t('resourceShow'));
  return h('div',null,h('span',{class:'badge'},t('resourcePressure'),({normal:t('pressureNormal'),high:t('pressureHigh'),critical:t('pressureCritical')})[machine.pressure] ?? t('pressureUnknown')),button,report);
}
