const MODES = new Set(['all','text','image']);
const SENDERS = new Set(['all','owner','muse','gemini','other']);
const PAGE_SIZE=40;
const MEDIA_URL=/^\/api\/media\/[A-Za-z0-9_-]+\.(?:png|jpg|gif|webp)$/i;

export function normalizeHistoryScope(raw){
  if(!raw||!/^\d+$/.test(String(raw.ownerQq??''))||!/^\d+$/.test(String(raw.groupId??''))||!Number.isSafeInteger(raw.historyVersion)||raw.historyVersion<0)return null;
  return {ownerQq:String(raw.ownerQq),groupId:String(raw.groupId),historyVersion:raw.historyVersion,senders:Array.isArray(raw.senders)?raw.senders:[]};
}
const scopeKey=scope=>scope?JSON.stringify([scope.ownerQq,scope.groupId,scope.historyVersion]):'';
function localDate(value,dayOffset=0){
  if(!value)return null;
  const match=/^(\d{4})-(\d{2})-(\d{2})$/.exec(value);if(!match)return NaN;
  const [,y,m,d]=match.map(Number);const checked=new Date(y,m-1,d);
  if(checked.getFullYear()!==y||checked.getMonth()!==m-1||checked.getDate()!==d)return NaN;
  return new Date(y,m-1,d+dayOffset).getTime();
}
export function makeHistorySearchQuery(scope,filters,before=null){
  const from=localDate(filters.from),to=localDate(filters.to,1);
  if(Number.isNaN(from)||Number.isNaN(to)||(from!==null&&to!==null&&from>=to))throw new Error('起始日期不能晚于结束日期。');
  const query=new URLSearchParams({ownerQq:scope.ownerQq,groupId:scope.groupId,q:String(filters.q??'').trim().slice(0,200),mode:MODES.has(filters.mode)?filters.mode:'all',sender:SENDERS.has(filters.sender)?filters.sender:'all',historyVersion:String(scope.historyVersion),limit:String(PAGE_SIZE)});
  if(from!==null)query.set('from',String(from));if(to!==null)query.set('to',String(to));
  if(Number.isSafeInteger(before)&&before>0)query.set('before',String(before));
  return query;
}
export function safeHistoryMediaUrl(descriptor){
  return typeof descriptor?.url==='string'&&MEDIA_URL.test(descriptor.url)?descriptor.url:null;
}
export function appendSearchHighlight(el,text,query){
  const doc=el.ownerDocument;const value=String(text??'');const needle=String(query??'').trim();
  if(!needle){el.append(doc.createTextNode(value));return;}
  const escaped=needle.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');let pos=0;
  for(const match of value.matchAll(new RegExp(escaped,'giu'))){
    if(match.index>pos)el.append(doc.createTextNode(value.slice(pos,match.index)));
    const mark=doc.createElement('mark');mark.textContent=match[0];el.append(mark);pos=match.index+match[0].length;
  }
  if(pos<value.length)el.append(doc.createTextNode(value.slice(pos)));
}

export function createHistorySearch({panel,trigger,getScope,onLocate,renderAvatar,formatTime,onOpenChange,fetcher=globalThis.fetch,debounceMs=240}={}){
  const doc=panel.ownerDocument;
  const el=id=>panel.querySelector('#'+id);
  const input=el('historySearchInput'),sender=el('historySearchSender'),from=el('historySearchFrom'),to=el('historySearchTo');
  const scroll=el('historySearchScroll'),results=el('historySearchResults'),status=el('historySearchStatus'),more=el('historySearchMore'),retry=el('historySearchRetry'),refresh=el('historySearchRefresh');
  const tabs=Array.from(panel.querySelectorAll('[data-mode]'));
  const backdrop=doc.getElementById('historySearchBackdrop'),app=panel.closest('.app');
  let mode='all',opened=false,scope=null,scopeIdentity='',senderIdentity='',epoch=0,controller=null,timer=null;
  let rows=[],before=null,hasMore=false,loaded=false,dirty=false,loading=false,locating=false,failedKind=null,dirtySerial=0,needsReset=false;
  const filters=()=>({q:input.value,mode,sender:sender.value||'all',from:from.value,to:to.value});
  function cancelRequest(){epoch++;controller?.abort();controller=null;clearTimeout(timer);timer=null;loading=false;}
  function syncControls(){more.hidden=!hasMore;more.disabled=loading||locating;more.textContent=loading?'正在加载…':'加载更多结果';retry.hidden=!failedKind;retry.disabled=loading||locating;if(refresh){refresh.disabled=loading||locating;refresh.textContent=dirty?'刷新 ·':'刷新';refresh.setAttribute('aria-label',dirty?'有新消息或图片，刷新搜索结果':'刷新搜索结果');}}
  function clearResults(){rows=[];before=null;hasMore=false;loaded=false;failedKind=null;needsReset=false;results.replaceChildren();scroll.scrollTop=0;syncControls();}
  function setStatus(message){status.textContent=message;}
  function saveScroll(){
    const host=scroll.getBoundingClientRect();const first=Array.from(results.children).find(row=>row.getBoundingClientRect().bottom>host.top);
    return {top:scroll.scrollTop,seq:first?.dataset.seq,offset:first?first.getBoundingClientRect().top-host.top:0};
  }
  function restoreScroll(saved){
    if(!saved)return;scroll.scrollTop=saved.top;
    const row=saved.seq&&Array.from(results.children).find(node=>node.dataset.seq===saved.seq);
    if(row)scroll.scrollTop+=row.getBoundingClientRect().top-scroll.getBoundingClientRect().top-saved.offset;
  }
  function node(tag,cls,text){const item=doc.createElement(tag);if(cls)item.className=cls;if(text!==undefined)item.textContent=text;return item;}
  function renderRows(keepPosition=false){
    results.className='history-search-results'+(mode==='image'?' is-gallery':'');
    const saved=keepPosition?saveScroll():null;const nodes=[];
    for(const item of rows){
      const wrap=node('div');wrap.dataset.seq=String(item.historySeq);wrap.setAttribute('role','listitem');
      const button=node('button','history-search-row');button.type='button';button.dataset.seq=wrap.dataset.seq;button.title='定位到原消息';
      const name=String(item.senderName||item.role||'未知成员');const avatar=node('span','history-search-avatar');avatar.setAttribute('aria-hidden','true');
      try{const rendered=renderAvatar?.(item.role,name);if(rendered?.nodeType===1)avatar.append(rendered);else avatar.textContent=Array.from(name)[0]||'？';}catch{avatar.textContent=Array.from(name)[0]||'？';}
      const body=node('span','history-search-body'),meta=node('span','history-search-meta');
      meta.append(node('span','history-search-name',name));
      let time='';try{time=formatTime?.(item.timestamp)||new Date(item.timestamp).toLocaleString();}catch{}
      meta.append(node('time','history-search-time',String(time||'')));body.append(meta);
      if(item.text){const snippet=node('span','history-search-snippet');appendSearchHighlight(snippet,item.text,input.value);body.append(snippet);}
      const images=Array.isArray(item.images)?item.images.map(im=>({im,url:safeHistoryMediaUrl(im)})).filter(x=>x.url).slice(0,4):[];
      if(images.length){const grid=node('span','history-search-images');for(const {im,url} of images){const image=node('img');image.src=url;image.alt=String(im.filename||'聊天图片');image.loading='lazy';image.decoding='async';grid.append(image);}body.append(grid);}
      if(!item.text&&!images.length)body.append(node('span','history-search-snippet','[消息]'));
      button.append(avatar,body);wrap.append(button);nodes.push(wrap);
      button.addEventListener('click',()=>locate(item,button));
    }
    results.replaceChildren(...nodes);if(saved)restoreScroll(saved);else scroll.scrollTop=0;
  }
  function updateSenders(){
    const options=[{key:'all',label:'所有成员'},...(scope?.senders||[]).filter(x=>x?.key!=='all'&&SENDERS.has(x?.key)).map(x=>({key:x.key,label:String(x.label||x.key)}))];
    const key=JSON.stringify(options);if(key===senderIdentity)return;senderIdentity=key;
    const current=sender.value||'all',seen=new Set();const nodes=[];
    for(const option of options){if(seen.has(option.key))continue;seen.add(option.key);const entry=node('option',null,option.label);entry.value=option.key;nodes.push(entry);}
    sender.replaceChildren(...nodes);sender.value=seen.has(current)?current:'all';
  }
  function refreshScope({reload=true}={}){
    const next=normalizeHistoryScope(getScope());const nextKey=scopeKey(next);const changed=nextKey!==scopeIdentity;
    if(changed){cancelRequest();scope=next;scopeIdentity=nextKey;dirty=false;clearResults();}else scope=next;
    updateSenders();
    if(!scope){setStatus('正在等待当前会话连接。');return false;}
    if(changed&&opened&&reload)void request('first');
    return Boolean(scope);
  }
  function invalidate(){cancelRequest();scope=null;scopeIdentity='';dirty=false;clearResults();setStatus('会话记录已更新，请重新搜索。');}
  function scheduleQuery(immediate=false){
    cancelRequest();clearResults();dirty=false;
    if(!opened)return;
    if(!refreshScope({reload:false}))return;
    setStatus('正在搜索…');
    if(immediate)void request('first');else timer=setTimeout(()=>{timer=null;void request('first');},debounceMs);
  }
  function pageItems(data){return (Array.isArray(data.items)?data.items:[]).filter(item=>item&&Number.isSafeInteger(item.historySeq)&&item.historySeq>0);}
  async function request(kind){
    if(!opened||!refreshScope({reload:false})||loading)return;
    const originScope=scope,identity=scopeIdentity,currentFilters=filters(),requestDirtySerial=dirtySerial,cursor=kind==='more'?before:null;
    if(kind==='more'&&(!hasMore||!Number.isSafeInteger(cursor)))return;
    let query;try{query=makeHistorySearchQuery(originScope,currentFilters,cursor);}catch(err){setStatus(err.message);failedKind=null;syncControls();return;}
    cancelRequest();const currentEpoch=epoch;const reqController=new AbortController();controller=reqController;loading=true;failedKind=null;
    setStatus(kind==='more'?'正在加载更多…':kind==='refresh'?'正在更新结果…':'正在搜索…');syncControls();
    try{
      const response=await fetcher('/api/history/search?'+query,{method:'GET',headers:{'X-Dwell-Action':'history-search'},signal:reqController.signal});
      const data=await response.json();
      if(reqController.signal.aborted||currentEpoch!==epoch||identity!==scopeKey(normalizeHistoryScope(getScope()))||!opened)return;
      if(!response.ok||!data.ok||data.historyVersion!==originScope.historyVersion)throw new Error('搜索失败或会话已更新。');
      const list=pageItems(data),oldBefore=before,oldRows=rows;
      // Refreshing a distant new first page must not splice it onto an old
      // cached window across a gap that the next cursor could never reach.
      const replace=kind==='first'||(kind==='refresh'&&oldRows.length>0&&!list.some(item=>oldRows.some(old=>old.historySeq===item.historySeq)));
      const merged=new Map((replace?[]:rows).map(item=>[item.historySeq,item]));for(const item of list)merged.set(item.historySeq,item);
      rows=[...merged.values()].sort((a,b)=>b.historySeq-a.historySeq);
      if(kind!=='refresh'||oldRows.length===0||replace){
        const next=data.before;
        hasMore=Boolean(data.hasMore&&Number.isSafeInteger(next)&&next>0&&(kind!=='more'||next<cursor));
        before=hasMore?next:null;
      }else {before=oldBefore;}
      loaded=true;dirty=dirtySerial!==requestDirtySerial;renderRows(!replace);
      setStatus(rows.length?`已显示 ${rows.length} 条结果${hasMore?'，可以继续加载。':'。'}`:'没有找到符合条件的消息。');
    }catch(err){
      if(reqController.signal.aborted||currentEpoch!==epoch||identity!==scopeKey(normalizeHistoryScope(getScope()))||!opened)return;
      failedKind=kind;setStatus('搜索暂时失败，请重试。');
    }finally{if(currentEpoch===epoch){loading=false;controller=null;syncControls();if(dirty&&!needsReset&&opened&&!locating&&!failedKind)void request(loaded?'refresh':'first');}}
  }
  async function locate(item,button){
    if(locating||!opened||!scope||!rows.some(x=>x.historySeq===item.historySeq))return;
    const key=scopeIdentity,currentEpoch=epoch;locating=true;button.setAttribute('aria-busy','true');syncControls();
    try{
      const stillCurrent=()=>opened&&currentEpoch===epoch&&key===scopeKey(normalizeHistoryScope(getScope()));
      const ok=await onLocate(item.historySeq,scope.historyVersion,stillCurrent);
      if(key!==scopeKey(normalizeHistoryScope(getScope()))||currentEpoch!==epoch||!opened)return;
      if(ok)close({preserve:true,restoreFocus:false});else setStatus('无法定位该条消息，请重试或重新搜索。');
    }catch{if(opened&&currentEpoch===epoch)setStatus('无法定位该条消息，请重试。');}
    finally{locating=false;button.removeAttribute('aria-busy');syncControls();}
  }
  function open(){
    if(opened){input.focus();return;}opened=true;panel.hidden=false;if(backdrop)backdrop.hidden=false;app?.classList.add('history-search-open');trigger?.setAttribute('aria-expanded','true');
    trigger?.setAttribute('title','搜索聊天记录 (Ctrl+K)');onOpenChange?.(true);
    if(refreshScope({reload:false})){if(!loaded)void request('first');else if(dirty&&!needsReset)void request('refresh');}
    input.focus();
  }
  function close({preserve=true,restoreFocus=true}={}){
    if(!opened)return;const wasLoading=loading;cancelRequest();opened=false;panel.hidden=true;if(backdrop)backdrop.hidden=true;app?.classList.remove('history-search-open');trigger?.setAttribute('aria-expanded','false');
    if(!preserve){clearResults();dirty=false;input.value='';sender.value='all';from.value='';to.value='';mode='all';updateTabs();}
    else if(wasLoading)dirty=true;
    trigger?.setAttribute('title',preserve&&loaded?'返回搜索结果 (Ctrl+K)':'搜索聊天记录 (Ctrl+K)');
    onOpenChange?.(false);if(restoreFocus)trigger?.focus();
  }
  function refreshIfOpen(){dirty=true;dirtySerial++;syncControls();if(opened&&!needsReset&&!loading&&!locating&&refreshScope({reload:false}))void request(loaded?'refresh':'first');}
  function markMedia(update){
    if(!update||!Number.isSafeInteger(update.historySeq)||!Array.isArray(update.images))return;
    const current=normalizeHistoryScope(getScope());if(!current||scopeKey(current)!==scopeIdentity){refreshScope();return;}
    if(update.historyVersion!==undefined&&update.historyVersion!==current.historyVersion)return;
    if(update.historyScope&&(String(update.historyScope.ownerQq)!==current.ownerQq||String(update.historyScope.groupId)!==current.groupId))return;
    const item=rows.find(x=>x.historySeq===update.historySeq);
    if(item){const images=new Map((item.images||[]).filter(im=>safeHistoryMediaUrl(im)).map(im=>[im.url,im]));for(const im of update.images)if(safeHistoryMediaUrl(im))images.set(im.url,im);item.images=[...images.values()];if(opened)renderRows(true);}
    // An image may newly qualify inside an already paged range. Re-read the
    // query instead of silently skipping that row or jumping a reader's scroll.
    if(!item&&rows.length&&update.historySeq>=rows.at(-1).historySeq&&update.historySeq<=rows[0].historySeq){needsReset=true;markNewMessage();return;}
    refreshIfOpen();
  }
  function updateTabs(){for(const tab of tabs)tab.setAttribute('aria-pressed',String(tab.dataset.mode===mode));}
  let composing=false;
  input.addEventListener('compositionstart',()=>{composing=true;cancelRequest();});
  input.addEventListener('compositionend',()=>{composing=false;scheduleQuery(true);});
  input.addEventListener('input',()=>{if(!composing)scheduleQuery();});input.addEventListener('keydown',event=>{if(event.key==='Enter'&&!event.isComposing&&!composing){event.preventDefault();scheduleQuery(true);}});
  for(const tab of tabs)tab.addEventListener('click',()=>{if(MODES.has(tab.dataset.mode)&&tab.dataset.mode!==mode){mode=tab.dataset.mode;updateTabs();scheduleQuery(true);}});
  for(const control of [sender,from,to])control.addEventListener('change',()=>scheduleQuery(true));
  el('historySearchReset').addEventListener('click',()=>{input.value='';sender.value='all';from.value='';to.value='';mode='all';updateTabs();scheduleQuery(true);input.focus();});
  el('historySearchClose').addEventListener('click',()=>close());backdrop?.addEventListener('click',()=>close());
  panel.addEventListener('keydown',event=>{
    if(event.key==='Escape'&&!event.isComposing){event.preventDefault();event.stopPropagation();close();return;}
    if(event.key==='Tab'&&globalThis.matchMedia?.('(max-width: 1139px)').matches){
      const controls=Array.from(panel.querySelectorAll('button:not([disabled]),input:not([disabled]),select:not([disabled]),[tabindex="0"]')).filter(node=>!node.hidden&&node.getClientRects?.().length);
      const first=controls[0],last=controls.at(-1);
      if(event.shiftKey&&doc.activeElement===first){event.preventDefault();last?.focus();}else if(!event.shiftKey&&doc.activeElement===last){event.preventDefault();first?.focus();}
    }
  });
  more.addEventListener('click',()=>void request('more'));retry.addEventListener('click',()=>void request(failedKind||'first'));
  function markNewMessage(){dirty=true;dirtySerial++;syncControls();}
  refresh?.addEventListener('click',()=>scheduleQuery(true));
  return {open,close,toggle:()=>opened?close():open(),invalidate,refreshScope,refreshIfOpen,markMedia,markNewMessage,isOpen:()=>opened};
}
