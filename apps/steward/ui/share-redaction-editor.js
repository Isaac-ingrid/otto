import { h } from './dom.js';
import { t } from './i18n.js';

export function maskEditor(artifactId,relKey,sha256,copies,busy,change) {
  const status=h('span',{role:'status'},copies[relKey]?t('maskDone'):t('maskHint'));
  const canvas=h('canvas',{class:'mask-preview','aria-label':t('maskName')+relKey});
  const ctx=canvas.getContext('2d');
  let start;
  function load() {
    const image=new Image();
    image.onload=()=>{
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
  canvas.onpointerdown=e=>{
    if(busy || !canvas.dataset.ready || !e.isPrimary) return;
    canvas.setPointerCapture(e.pointerId);
    start=point(e);
  };
  canvas.onpointercancel=()=>{start=null;};
  canvas.onpointerup=e=>{
    if(!start) return;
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
      status.textContent = t('maskFailed');
      return;
    }
    copies[relKey]={relKey,mimeType,data};
    status.textContent=data && atob(data).length<=262144?t('maskDone')+' · '+mimeType:t('maskLarge');
    change({copies:{...copies}});
  };
  return h('div',null,canvas,status,h('button',{type:'button',class:'button quiet',disabled:busy,onclick:()=>{
    delete copies[relKey];
    delete canvas.dataset.ready;
    change({copies:{...copies}});
    status.textContent=t('maskResetDone');
    load();
  }},t('maskReset')));
}
