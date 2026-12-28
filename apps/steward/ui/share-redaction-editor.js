import { h } from './dom.js';
import { t } from './i18n.js';

export function maskEditor(artifactId,relKey,sha256,copies,busy,change) {
  const limit = 262144;
  const status = h('span', { role: 'status' });
  const size = h('small');
  function update() {
    const copy = copies[relKey];
    const bytes = copy ? atob(copy.data).length : 0;
    status.textContent = !copy ? t('maskOriginal') : bytes > limit ? t('maskLarge') : t('maskDone') + ' · ' + copy.mimeType;
    size.textContent = (copy ? bytes : '—') + ' / ' + limit + ' B';
    size.classList.toggle('diff-error', bytes > limit);
  }
  update();
  const canvas=h('canvas',{class:'mask-preview','aria-label':t('maskName')+relKey});
  const ctx=canvas.getContext('2d');
  let start, source;
  function load() {
    const image=new Image();
    source = image;
    image.onerror = () => { if (source === image) status.textContent = t('maskFailed'); };
    image.onload=()=>{
      if (source !== image) return;
      const ratio = image.naturalWidth / image.naturalHeight;
      if (Number.isFinite(ratio) && ratio > 0) canvas.style.setProperty('--frame-ratio', String(ratio));
      canvas.width=image.naturalWidth;
      canvas.height=image.naturalHeight;
      ctx.drawImage(image,0,0);
      canvas.dataset.ready='true';
    };
    image.src=copies[relKey]?'data:'+copies[relKey].mimeType+';base64,'+copies[relKey].data:
      '/app/api/artifacts?'+new URLSearchParams({artifactId,relKey,sha256});
  }
  load();
  function point(e) {
    const r=canvas.getBoundingClientRect();
    return [(e.clientX-r.left)*canvas.width/r.width,(e.clientY-r.top)*canvas.height/r.height];
  }
  // Replace transparent pixels too, so a cancelled drag never leaves a phantom mask.
  function restore() {
    ctx.clearRect(0,0,canvas.width,canvas.height);
    ctx.drawImage(source,0,0);
  }
  canvas.onpointerdown=e=>{
    if(busy || !canvas.dataset.ready || !e.isPrimary) return;
    canvas.setPointerCapture(e.pointerId);
    start=point(e);
  };
  canvas.onpointermove = e => {
    if (!start || !e.isPrimary) return;
    const [x,y] = point(e);
    restore();
    ctx.fillStyle = 'rgba(0,0,0,.75)';
    ctx.fillRect(...start,x-start[0],y-start[1]);
  };
  canvas.onpointercancel=()=>{if(start) restore();start=null;};
  canvas.onpointerup=e=>{
    if(!start || !e.isPrimary) return;
    restore();
    const [x,y]=start;
    start=null;
    const [u,v]=point(e);
    const left = Math.max(0, Math.min(x,u));
    const top = Math.max(0, Math.min(y,v));
    const right = Math.min(canvas.width, Math.max(x,u));
    const bottom = Math.min(canvas.height, Math.max(y,v));
    if (!(right-left >= 4 && bottom-top >= 4)) {
      status.textContent = t('maskTooSmall');
      return;
    }
    ctx.fillStyle='#000';
    ctx.fillRect(Math.floor(left),Math.floor(top),Math.ceil(right)-Math.floor(left),Math.ceil(bottom)-Math.floor(top));
    let encoded=canvas.toDataURL('image/png');
    if(encoded.length>349550) encoded=canvas.toDataURL('image/webp',.9);
    const data=encoded.split(',')[1]??'';
    const mimeType=encoded.startsWith('data:image/webp;')?'image/webp':'image/png';
    if (!data) {
      restore();
      status.textContent = t('maskFailed');
      return;
    }
    copies[relKey]={relKey,mimeType,data};
    update();
    delete canvas.dataset.ready;
    load();
    change({copies:{...copies}});
  };
  return h('div',{class:'mask-editor'},h('small',null,t('maskHint')),canvas,
    h('div',{class:'mask-state'},status,size,h('button',{type:'button',class:'button quiet',disabled:busy,onclick:()=>{
    delete copies[relKey];
    delete canvas.dataset.ready;
    change({copies:{...copies}});
    update();
    status.textContent=t('maskResetDone');
    load();
  }},t('maskReset'))));
}
