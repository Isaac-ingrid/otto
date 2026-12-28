import { h } from './dom.js';
import { getLocale, t } from './i18n.js';

export function feedbackInbox(share,request,inboxes) {
  // A live snapshot can refresh the outer dialog in the middle of a moderation edit.
  const cached=inboxes.get(share.shareId);
  if(cached?.active===share.active && cached.locale===getLocale()) return cached.node;
  const panel=h('div');
  const status=h('p',{role:'status'});
  const button=(label,onclick)=>h('button',{type:'button',class:'button quiet',onclick},label);
  const password=h('input',{type:'password',placeholder:t('feedbackSecret'),maxlength:128,autocomplete:'new-password'});
  const ttl=h('select',{'aria-label':t('feedbackExpiry')},...['24h','1h','7d','30d'].map(t=>h('option',{value:t},t)));
  const manage=async(action,fields={})=>{
    try {
      const {status:code,data}=await request('/app/api/artifacts/feedback',{action,shareId:share.shareId,...fields});
      if(code!==200) throw new Error();
      password.value='';
      panel.replaceChildren(...data.links.map(link=>{
        const merge=new Set();
        return h('section',{class:'feedback-link'},h('p',null,link.url?
          (link.protected?t('feedbackProtected'):'')+new Date(link.expiresAt).toLocaleString():t('feedbackExpired')),
          link.url?h('code',{class:'pairing-command'},link.url):null,
          link.url?button(t('feedbackRevoke'),()=>manage('revoke',{linkId:link.linkId})):null,
          ...link.items.map(item=>{
            const {itemId}=item;
            const edit=fields=>manage('edit',{itemId,...fields});
            const summary=h('textarea',{maxlength:1500,placeholder:t('feedbackSummary')},item.publicSummary??'');
            const draft=h('div');
            return h('article',null,h('small',null,(item.nickname||t('feedbackAnonymous'))+' · '+t('feedbackUnverified')+' · '+
              [item.reviewStatus,item.visibility,item.repairStatus].map(key=>t(`feedbackState_${key}`)).join(' / ')),
              h('p',null,item.note),item.markJson?h('code',null,item.markJson):null,
              button(t('feedbackAccept'),()=>edit({reviewStatus:'accepted'})),button(t('feedbackReject'),()=>edit({reviewStatus:'rejected'})),
              button(t('feedbackResolve'),()=>edit({repairStatus:'resolved'})),
              h('label',null,h('input',{type:'checkbox',onchange:e=>e.target.checked?merge.add(itemId):merge.delete(itemId)}),t('feedbackMerge')),
              summary,button(t('feedbackPublish'),()=>edit({visibility:'published',publicSummary:summary.value.trim()||null,
                merge:[...merge].filter(id=>id!==itemId)})),
              button(t('feedbackWithdraw'),()=>edit({visibility:'withdrawn'})),
              button(t('feedbackDraft'),()=>{
                const instruction=h('textarea',{placeholder:t('feedbackInstruction'),maxlength:1500},t('feedbackDefault'));
                const requestId=crypto.randomUUID();
                draft.replaceChildren(instruction,h('pre',null,t('feedbackUntrusted')+'\n'+item.note),
                  button(t('reviewSend'),async()=>{
                    const res=await request('/app/api/artifacts/evidence-review',{requestId,itemId,instruction:instruction.value});
                    if(res.status===200) await manage('list');
                    status.textContent=res.status===200?t('feedbackSent'):t('feedbackUnavailable');
                  }));
              }),draft);
          }));
      }));
      status.textContent=data.links.length?'':t('feedbackEmpty');
    } catch {status.textContent=t('feedbackFailed');}
  };
  const node=h('details',{class:'feedback-inbox',ontoggle:e=>{if(e.target.open) manage('list');}},
    h('summary',null,t('feedbackInboxTitle')),share.active?[ttl,password,button(t('feedbackCreate'),()=>manage('create',
      {ttl:ttl.value,...(password.value?{password:password.value}:{})}))]:null,button(t('feedbackRefresh'),()=>manage('list')),status,panel);
  inboxes.set(share.shareId,{node,active:share.active,locale:getLocale()});
  return node;
}
