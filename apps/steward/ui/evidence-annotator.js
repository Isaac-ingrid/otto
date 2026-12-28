import { t } from './i18n.js';
import { svg } from './dom.js';

export function screenshotMark(kind, start, end, bounds) {
  const ratio=(value,origin,span)=>Math.max(0,Math.min(1,(value-origin)/span));
  const point=p=>[ratio(p.clientX,bounds.left,bounds.width),ratio(p.clientY,bounds.top,bounds.height)];
  const [x,y]=point(start);
  const [u,v]=kind==='pin' ? [x,y] : point(end);
  const region=[Math.min(x,u),Math.min(y,v),Math.abs(x-u),Math.abs(y-v)].map(n=>Math.round(n*1e6)/1e6);
  return {kind,region,fromRight:u<x,fromBottom:v<y};
}

export function screenshotPanel(h,artifactId,request,icon,report) {
  const button=(label,onclick)=>h('button',{type:'button',class:'button quiet',onclick},label);
  const pane=h('div',{class:'shot-panel'});
  const load=button(t('reviewMedia'),async()=>{
    load.disabled=true;
    try {
      const {data}=await request('/app/api/artifacts?artifactId='+encodeURIComponent(artifactId));
      const assets=data.assets.filter(a=>['image/png','image/webp','image/jpeg'].includes(a.mimeType));
      const sources = [...(data.media ?? []), ...assets];
      if (!sources.length) return pane.replaceChildren(t('reviewEmpty'));
      const editors = sources.map(editor);
      const tabs = sources.map((asset, i) => button(asset.relKey || t('reviewVideo') + ' ' + (i+1), () => show(i)));
      function show(index) {
        editors.forEach((node, i) => {
          if (index !== i) node.querySelector('video')?.pause();
          node.hidden = index !== i;
          tabs[i].setAttribute('aria-pressed', String(index === i));
        });
      }
      show(0);
      pane.replaceChildren(...(tabs.length > 1 ? [h('div', { class: 'shot-tools' }, tabs)] : []), ...editors);
      if (report) {
        report.hidden = true;
        const toggle = button(t('showEvidenceReport'), () => {
          report.hidden = !report.hidden;
          toggle.textContent = report.hidden ? t('showEvidenceReport') : t('hideEvidenceReport');
          if (!report.hidden) report.scrollIntoView({ block: 'nearest' });
        });
        pane.prepend(toggle);
      }
      pane.scrollIntoView({ block: 'nearest' });
    } catch { pane.replaceChildren(t('reviewFailed'),load); load.disabled=false; }
  });
  pane.append(load);
  return pane;

  function editor({relKey,sha256,mediaId,url,durationMs,timestampMs,annotations=[]}) {
    let kind='pin', start, requestId, signature;
    const marks=annotations.map(({kind,geometry,fromRight,fromBottom,timestampMs,note})=>
      ({kind,region:geometry,fromRight,fromBottom,timestampMs,note}));
    const img=mediaId?h('video',{src:url,preload:'metadata',playsinline:true}):h('img',{alt:relKey,draggable:false,
      src:'/app/api/artifacts?'+new URLSearchParams({artifactId,relKey,sha256})});
    const overlay=svg('svg',{'aria-label':mediaId?t('reviewVideo'):t('reviewScreen'),viewBox:'0 0 1000 1000',preserveAspectRatio:'none'});
    const canvas = h('div', { class: 'shot-canvas' }, img, overlay);
    img.addEventListener(mediaId ? 'loadedmetadata' : 'load', () => {
      const ratio = mediaId ? img.videoWidth / img.videoHeight : img.naturalWidth / img.naturalHeight;
      if (Number.isFinite(ratio) && ratio > 0) canvas.style.setProperty('--frame-ratio', String(ratio));
    });
    const comment=h('textarea',{'aria-label':t('reviewChange'),placeholder:t('reviewChange'),maxlength:1500,required:true});
    const preview=h('pre',{class:'shot-draft'});
    const status=h('p',{role:'status'});
    const timeline=h('div',{class:'media-timeline'});
    const seek=h('input',{type:'range',min:0,max:durationMs,step:1,value:0,'aria-label':t('reviewSeek')});
    const time=h('output');
    const tools = { pin: t('reviewPin'), rect: t('reviewBox'), arrow: t('reviewArrow') };
    const modes = Object.entries(tools).map(([value, label]) => button(label, () => {
      kind = value;
      syncTools();
    }));
    const undo = button(t('reviewUndo'), () => {
      marks.pop();
      if (selected >= marks.length) { selected = -1; comment.value = ''; }
      draw();
    });
    const clear = button(t('evidenceClear'), () => {
      marks.length = 0;
      if (mediaId) { selected = -1; comment.value = ''; }
      draw();
    });
    function syncTools() {
      modes.forEach((mode, i) => mode.setAttribute('aria-pressed', String(Object.keys(tools)[i] === kind)));
      undo.disabled = clear.disabled = !marks.length;
    }
    const play=button(t('reviewPlay'),()=>img.paused?img.play():img.pause());
    const stamp=()=>Math.min(durationMs,Math.round(img.currentTime*1000));
    let selected=-1;
    const jump=(ms,i=-1)=>{
      img.pause();
      img.currentTime=ms/1000;
      selected=i;
      comment.value=marks[i]?.note??'';
      draw();
    };
    const payload=()=>mediaId?{mediaId,sha256,marks:marks.map(({timestampMs,note,...shape})=>
      ({timestampMs,shape,note}))}:{artifactId,assetSha256:sha256,relKey,width:img.naturalWidth,height:img.naturalHeight,
      marks,comment:comment.value.trim()};
    let timelineKey;
    const draw=()=>{
      if(mediaId) {
        time.textContent=(img.paused ? t('evidencePaused') + ' · ' : '') + stamp()+' ms / '+durationMs+' ms';
        seek.value=String(stamp());
        overlay.toggleAttribute('hidden',!img.paused);
        play.textContent=img.paused?t('reviewPlay'):t('reviewPause');
      }
      syncTools();
      const key = mediaId && JSON.stringify([marks, selected]);
      if (mediaId && key !== timelineKey) {
        timelineKey = key;
        const top = timeline.scrollTop;
        timeline.replaceChildren(...marks.map((m,i) => {
          const row = button((i+1)+' · '+m.timestampMs+' ms · '+tools[m.kind]+'\n'+(m.note || t('reviewChange')),
            () => jump(m.timestampMs,i));
          row.setAttribute('aria-pressed', String(selected === i));
          return row;
        }));
        timeline.scrollTop = top;
      }
      overlay.replaceChildren(...marks.flatMap(({kind,region,fromRight,fromBottom,timestampMs},i)=>{
        if(mediaId && Math.abs(timestampMs-stamp())>1) return [];
        const [x,y,w,height]=region.map(v=>v*1000);
        const [a,b,c,d]=[fromRight?x+w:x,fromBottom?y+height:y,fromRight?x:x+w,fromBottom?y:y+height];
        const angle=Math.atan2(d-b,c-a);
        const tip=n=>[c-32*Math.cos(angle+n),d-32*Math.sin(angle+n)].join(',');
        const shape=kind==='pin' ? svg('circle',{cx:x,cy:y,r:23,fill:'#bc234f'}) :
          kind==='rect' ? svg('rect',{x,y,width:w,height,fill:'none'}) :
          svg('polyline',{points:[a+','+b,c+','+d,tip(.5),c+','+d,tip(-.5)].join(' '),fill:'none'});
        return svg('g',{stroke:'#ef265b','stroke-width':6},shape,
          svg('text',{x:a,y:b+10,fill:'white',stroke:'#471323','stroke-width':1,'font-size':34,'text-anchor':'middle'},i+1));
      }));
      preview.textContent=marks.length?JSON.stringify(payload(),null,2):'';
      if (!controls.disabled && !mediaId) status.replaceChildren();
      send.disabled=!marks.length || (mediaId ? marks.some(m=>!m.note) : !comment.value.trim());
    };
    overlay.addEventListener('pointerdown',e=>{
      if (controls.disabled || (mediaId ? !img.paused || img.seeking || !img.videoWidth : !img.naturalWidth) || marks.length>=32 || !e.isPrimary) return;
      overlay.setPointerCapture(e.pointerId);
      start=e;
    });
    overlay.addEventListener('pointercancel',()=>{start=null;});
    overlay.addEventListener('pointerup',e=>{
      if (controls.disabled || !start || start.pointerId!==e.pointerId) return;
      const mark=screenshotMark(kind,start,e,overlay.getBoundingClientRect());
      start=null;
      const [, ,w,height]=mark.region;
      if (kind==='rect' ? !w||!height : kind==='arrow' && !w&&!height) return;
      if(mediaId) {
        if(!img.paused || img.seeking) return;
        mark.timestampMs=stamp();
        mark.note=selected<0?comment.value.trim():'';
        selected=marks.length;
        comment.value=mark.note;
      }
      marks.push(mark);
      draw();
    });
    comment.addEventListener('input',()=>{
      if(mediaId && marks[selected]) marks[selected].note=comment.value.trim();
      draw();
    });
    const send=button(t('reviewSend'),async()=>{
      if(mediaId) img.pause();
      const input=payload();
      const next=JSON.stringify(input);
      if (signature!==next) { signature=next; requestId=crypto.randomUUID(); }
      controls.disabled=true;
      status.replaceChildren();
      try {
        const {status:code}=await request(mediaId?'/app/api/artifacts/evidence-review':'/app/api/screenshot-review',{...input,requestId});
        if (code!==200) throw new Error();
        status.textContent=t('reviewSubmitted');
      } catch { controls.disabled=false; status.textContent=t('reviewPending'); }
    });
    if(mediaId) {
      seek.oninput=()=>jump(Number(seek.value));
      for(const event of ['loadedmetadata','play','pause','seeked','timeupdate']) img.addEventListener(event,draw);
    }
    send.className = 'button primary';
    const controls = h('fieldset', null,
      h('legend', null, mediaId ? t('reviewVideo') : relKey + (timestampMs == null ? '' : ' · ' + timestampMs + ' ms')),
      h('div', { class: 'shot-privacy' }, icon('shield'), mediaId ? t('evidenceLock') : t('evidenceLocal')),
      h('div', { class: 'shot-layout' },
        h('div', { class: 'shot-stage' },
          h('div', { class: 'shot-tools', role: 'group', 'aria-label': t('reviewTool') }, modes, undo, clear),
          canvas,
          mediaId ? h('div', { class: 'shot-transport' }, play, time, seek) : null),
        h('div', { class: 'shot-notes' },
          mediaId ? [h('strong', null, t('evidenceTimeline')), timeline] : null,
          h('label', null, t('evidenceDraft'), comment),
          h('details', null, h('summary', null, t('reviewPreview')), preview), send)));
    draw();
    return h('div',null,controls,status);
  }
}
