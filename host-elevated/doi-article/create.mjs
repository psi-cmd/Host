import { setTimeout as delay } from "node:timers/promises";

const SIGN_IN_HINT='A person can sign in once in the shared Camoufox profile: await doi.openSignIn(url) shows that page in a visible window; after signing in, await doi.setHeadless(true) and fetch again with {refresh:true}.';
const VERIFY_HINT='The publisher is showing a bot check. A person can complete it in a visible window: await doi.openSignIn(url), then await doi.setHeadless(true) and fetch again with {refresh:true}.';

// A page that stands in front of the article: a bot check or an institutional
// sign-in redirect. state: { url, title, text, challenge } read from the page.
export function classifyArticleGate(state={}){
  const url=String(state.url||''), title=String(state.title||''), text=String(state.text||'');
  if(state.challenge||/^(Just a moment|请稍候|Attention Required|Access Denied|Verifying you are human)/i.test(title.trim())||/verify (that )?you are (a )?human|确认您是真人/i.test(text))return {status:'verification-required',resolvedUrl:url,title,hint:VERIFY_HINT};
  let where='';
  try{const u=new URL(url); where=u.host+u.pathname;}catch{}
  if(/(^|\.)(idp|sso|shibboleth|wayf)\.|openathens|shibboleth\.sso|\/wayf\b|\/saml2?\b|\/idp\/profile\//i.test(where))return {status:'sign-in-required',resolvedUrl:url,title,hint:SIGN_IN_HINT};
  return null;
}

// Mark results whose full text is missing and that are not open access: the
// usual cause is that the shared profile lacks subscription or institutional
// access, though a parser gap looks the same.
export function annotateAccess(result){
  if(!result||typeof result!=='object'||result.status==='ok'||result.status==='pending')return result;
  const a=result.access||{};
  if(a.fullAccess===false&&!a.openAccess&&(result.title||result.abstract)){result.fullTextMissing=true; result.accessHint='No full text and not open access. If the profile should have institutional access, sign in to the publisher or institution. '+SIGN_IN_HINT;}
  return result;
}

export default async ({ host, cacheDir, background }) => {
  const web = await host.browser.launch({ engine: 'camoufox' });
  const CACHE_SCHEMA=1;
  if(!String(cacheDir||'').trim())throw new Error('doi-article cacheDir missing');
  const CACHE_ROOT=String(cacheDir).replace(/\\/g, '/')+'/cache';
  let SOURCE_VERSION='parser-v1';
  try { const self=host.elevated.source('doi-article')?.source||''; const a=self.indexOf('const parseHtml'); const b=self.indexOf('const jobs=new Map()',a); const parserSlice=(a>=0&&b>a)?self.slice(a,b):self; let h=2166136261; for(let i=0;i<parserSlice.length;i++){h^=parserSlice.charCodeAt(i); h=Math.imul(h,16777619);} SOURCE_VERSION='parser-'+(h>>>0).toString(16); } catch {}
  const cacheKey=(doi)=>encodeURIComponent(String(doi||'').toLowerCase());
  const cachePath=(lane,doi,suffix='json')=>CACHE_ROOT+'/'+lane+'/'+cacheKey(doi)+'.'+suffix;
  const rawChunkPath=(doi,i)=>CACHE_ROOT+'/raw/'+cacheKey(doi)+'.'+i+'.html';
  const readJson=async(path)=>{try{const t=(await host.read(path)).text;return JSON.parse(t);}catch{return null;}};
  const writeJson=async(path,obj)=>host.write(path,JSON.stringify(obj));
  const loadCanonical=async(doi)=>{const x=await readJson(cachePath('canonical',doi));return x?.url||'';};
  const saveCanonical=async(doi,url,publisher)=>{if(!url)return;await writeJson(cachePath('canonical',doi),{schema:CACHE_SCHEMA,doi,url,publisher,savedAt:new Date().toISOString()});};
  const cleanDoi = (x) => {
    let d=String(x||'').trim().replace(/^https?:\/\/(?:dx\.)?doi\.org\//i,'');
    d=decodeURIComponent(d).replace(/[?#].*$/,'').trim();
    if(!/^10\.\d{4,9}\/.+/.test(d)) throw new Error('invalid DOI: '+x);
    return d;
  };
  const apsDirectUrl = (doi) => {
    const m=String(doi||'').match(/^10\.1103\/([^./]+)\./i); const key=(m?.[1]||'').toLowerCase();
    const map={physreva:'pra',physrevb:'prb',physrevc:'prc',physrevd:'prd',physreve:'pre',physrevlett:'prl',physrevx:'prx',physrevresearch:'prresearch',revmodphys:'rmp',physrevapplied:'prapplied',physrevmaterials:'prmaterials',physrevfluids:'prfluids',physrevaccelbeams:'prab',physrevphyseducres:'prper',physrevstab:'prab',prxquantum:'prxquantum',prxenergy:'prxenergy',prxlife:'prxlife'};
    const slug=map[key]; return slug?'https://journals.aps.org/'+slug+'/abstract/'+doi:'';
  };
  const publisherOf = (url) => {
    const h=String(url||'').replace(/^https?:\/\//i,'').split('/')[0].split(':')[0].toLowerCase();
    if(h==='ieeexplore.ieee.org') return 'ieee';
    if(h==='dl.acm.org') return 'acm';
    if(h==='link.springer.com') return 'springer';
    if(h==='www.nature.com' || h==='nature.com') return 'nature';
    if(h.endsWith('.onlinelibrary.wiley.com') || h==='onlinelibrary.wiley.com') return 'wiley';
    if(h.includes('sciencedirect.com')) return 'sciencedirect';
    if(h==='pubs.acs.org') return 'acs';
    if(h==='pubs.rsc.org' || h==='sso.rsc.org' || h==='xlink.rsc.org') return 'rsc';
    if(h==='pubs.aip.org') return 'aip';
    if(h==='iopscience.iop.org') return 'iop';
    if(h==='www.science.org' || h==='science.org') return 'aaas';
    if(h==='journals.plos.org') return 'plos';
    if(h==='www.frontiersin.org' || h==='frontiersin.org') return 'frontiers';
    if(h==='www.cambridge.org' || h==='cambridge.org') return 'cambridge';
    if(h==='journals.aps.org' || h==='link.aps.org') return 'aps';
    if(h==='academic.oup.com') return 'oup';
    if(h==='www.mdpi.com' || h==='mdpi.com') return 'mdpi';
    return h;
  };
  const waitSemanticReady = async (page,spec={}) => {
    const timeoutMs=Math.max(0,Math.min(spec.timeoutMs??8000,20000));
    const pollMs=Math.max(50,Math.min(spec.pollMs??150,1000));
    const minText=spec.minText??1; const start=Date.now(); const trace=[];
    while(Date.now()-start<=timeoutMs){
      let state;
      try {
        state=await page.evaluate(({urlIncludes,selector,minText})=>{
          const url=location.href;
          const urlOk=!urlIncludes||(Array.isArray(urlIncludes)?urlIncludes.some(x=>url.includes(x)):url.includes(urlIncludes));
          const el=selector?document.querySelector(selector):document.body; const chars=(el?.innerText||'').trim().length;
          return {url,title:document.title,urlOk,selectorOk:!!el,chars,ready:urlOk&&!!el&&chars>=minText};
        },{urlIncludes:spec.urlIncludes,selector:spec.selector,minText});
      } catch(e){ state={url:page.url(),ready:false,navigating:true,error:String(e)}; }
      const last=trace[trace.length-1]; if(!last||last.url!==state.url||last.ready!==state.ready||last.chars!==state.chars) trace.push({at:Date.now()-start,...state});
      if(state.ready) return {status:'ready',ms:Date.now()-start,state,trace:trace.slice(-8)};
      await page.waitForTimeout(pollMs).catch(()=>{});
    }
    return {status:'timeout',ms:Date.now()-start,state:trace[trace.length-1]||{url:page.url()},trace:trace.slice(-8)};
  };
  const parseHtml = async (page, kind, doi) => page.evaluate(({kind,doi}) => {
    const clean=(s)=>String(s||'').replace(/\u00a0/g,' ').replace(/\r/g,'').replace(/[ \t]+\n/g,'\n').replace(/\n[ \t]+/g,'\n').replace(/\n{3,}/g,'\n\n').replace(/[ \t]{2,}/g,' ').trim();
    const meta=(n)=>document.querySelector('meta[name="'+n+'" i]')?.content||'';
    const metas=(n)=>[...document.querySelectorAll('meta[name="'+n+'" i]')].map(m=>clean(m.content)).filter(Boolean);
    const abs=(u)=>{try{return u?new URL(u,location.href).href:''}catch{return u||''}};
    const textWithout=(el,selector)=>{ if(!el)return''; const c=el.cloneNode(true); c.querySelectorAll(selector).forEach(x=>x.remove()); return clean(c.innerText); };
    const sliceSections=(root,selector,stopRe)=>{
      if(!root)return[]; let hs=[...root.querySelectorAll(selector)].filter(h=>clean(h.textContent)); let stopNode=null;
      if(stopRe){const k=hs.findIndex(h=>stopRe.test(clean(h.textContent))); if(k>=0){stopNode=hs[k]; hs=hs.slice(0,k);}}
      return hs.map((h,i)=>{const r=document.createRange(); r.setStartAfter(h); if(hs[i+1])r.setEndBefore(hs[i+1]); else if(stopNode)r.setEndBefore(stopNode); else r.setEndAfter(root.lastChild||root); const box=document.createElement('div'); box.append(r.cloneContents()); box.querySelectorAll('figure,table,.figure,.fig,.table-wrap,.ArticleFigure,.ArticleTable,.article-section__inline-figure,.article-table-content,.c-article-section__figure,.c-article-table,.figures,.references,script,style,nav,aside').forEach(x=>x.remove()); return {level:Math.max(1,(Number(h.tagName.slice(1))||2)-1),title:clean(h.textContent),text:clean(box.innerText)};}).filter(s=>s.text||s.title);
    };
    const bodyText=clean(document.body?.innerText||'');
    const access={openAccess:/\bOpen access\b/i.test(bodyText),fullAccess:/\bFull Access\b|You have full access|\bOpen access\b/i.test(bodyText),institutional:''};
    const inst=(document.body?.innerText||'').match(/Access provided by:\s*([^\n]+)/i); if(inst)access.institutional=clean(inst[1]);
    let title='',authors=[],abstract='',sections=[],figures=[],tables=[],references=[],pdfUrl='';
    if(kind==='aps'){
      title=meta('citation_title')||clean(document.querySelector('#article-content h1.article-title-main,#article-content h1')?.textContent); authors=metas('citation_author');
      pdfUrl=meta('citation_pdf_url')||[...document.querySelectorAll('a[href]')].find(a=>/\/pdf\/10\.1103\//i.test(a.href)||/^PDF$/i.test(clean(a.textContent)))?.href||'';
      abstract=textWithout(document.querySelector('#abstract-section-content'),'h1,h2,h3,h4');
      const root=document.querySelector('#fulltext-content'); sections=sliceSections(root,'h3.article-fulltext-h3,h4.article-fulltext-h4,h5.article-fulltext-h5',/^References$/i).map(s=>({...s,level:Math.max(1,s.level-1)}));
      figures=root?[...root.querySelectorAll('figure.article-fulltext-figure')].map((f,i)=>({id:f.id||'',label:f.id&&/^f\d+$/i.test(f.id)?'Figure '+f.id.slice(1):'Figure '+(i+1),caption:clean(f.querySelector('figcaption')?.innerText||f.innerText),url:abs(f.querySelector('img')?.src)})):[];
      tables=[]; references=[...document.querySelectorAll('section.references li,[data-magellan-destination=\"references\"] li')].map((r,i)=>{const text=clean(r.innerText); const dm=(text.match(/10\.\d{4,9}\/\S+/)||[])[0]?.replace(/[.,;)]$/,'')||''; return {index:i+1,text,doi:dm,url:abs(r.querySelector('a[href*=\"doi.org\"]')?.href||r.querySelector('a[href]')?.href)};});
      const at=clean(document.querySelector('.access-provided-by')?.innerText||''); const im=at.match(/Access Provided by\s*(.+)/i); access.institutional=clean(im?.[1]||''); access.openAccess=/open access/i.test(clean(document.querySelector('.labels,.article-feature-tag')?.innerText||'')); access.fullAccess=sections.length>0;
    } else if(kind==='oup'){
      title=meta('citation_title')||clean(document.querySelector('h1.article-title-main')?.textContent); authors=metas('citation_author'); pdfUrl=meta('citation_pdf_url')||[...document.querySelectorAll('a[href]')].find(a=>/article-pdf/i.test(a.href)&&/^PDF$/i.test(clean(a.textContent)))?.href||'';
      abstract=textWithout(document.querySelector('.article-body .abstract'),'h1,h2,h3,h4,.title'); const root=document.querySelector('.article-body .widget-items[data-widgetname=\"ArticleFulltext\"]')||document.querySelector('.article-body');
      sections=sliceSections(root,'h2.section-title,h3.section-title,h4.section-title',/^(Supplementary data|Conflict of interest|Funding|Data availability|References)$/i);
      figures=root?[...root.querySelectorAll('.fig.fig-section')].map((f,i)=>({id:f.getAttribute('data-id')||'',label:clean(f.querySelector('.fig-label')?.textContent)||'Figure '+(i+1),caption:clean(f.querySelector('.fig-caption')?.innerText),url:abs(f.querySelector('img.content-image,img')?.src)})):[];
      tables=root?[...root.querySelectorAll('.table-wrap.standard-table')].map((w,i)=>{const raw=clean(w.innerText); const m=raw.match(/^(Table\s+(?:\d+|[IVXLC]+)\.?)/i); return {id:w.getAttribute('data-id')||'',label:m?.[1]||'Table '+(i+1),caption:clean(w.querySelector('.caption,.table-caption')?.innerText),text:clean(w.querySelector('.table-overflow table,table')?.innerText),url:''};}):[];
      references=[...document.querySelectorAll('.ref-list .ref')].map((r,i)=>{const text=clean(r.innerText); const dm=(text.match(/10\.\d{4,9}\/\S+/)||[])[0]?.replace(/[.,;)]$/,'')||''; return {index:i+1,text,doi:dm,url:abs(r.querySelector('a[href*=\"doi.org\"]')?.href||r.querySelector('a[href]')?.href)};}); const lic=clean(document.querySelector('.license-info,.copyright-statement')?.innerText||''); access.openAccess=/open access|creative commons/i.test(lic); access.fullAccess=sections.length>0;
    } else if(kind==='mdpi'){
      title=meta('citation_title')||clean(document.querySelector('h1.title')?.textContent); authors=metas('citation_author'); pdfUrl=meta('citation_pdf_url')||document.querySelector('a.UD_ArticlePDF[href]')?.href||''; abstract=textWithout(document.querySelector('.art-abstract'),'h1,h2,h3,h4');
      const root=document.querySelector('.html-body'); sections=sliceSections(root,'h2,h3,h4',/^(References|Share and Cite|Article Metrics)$/i).filter(s=>!/^Abstract$/i.test(s.title));
      figures=root?[...root.querySelectorAll('.html-fig-wrap')].map((f,i)=>{const raw=clean(f.innerText); const m=raw.match(/^(Figure\s+\d+\.?)/i); return {id:f.id||'',label:m?.[1]||'Figure '+(i+1),caption:m?raw.slice(m[0].length).trim():raw,url:abs(f.querySelector('.html-fig_img img,img')?.src)};}):[];
      tables=[...document.querySelectorAll('.html-table-wrap')].map((w,i)=>{const desc=clean(w.querySelector('.html-table_wrap_discription')?.innerText||w.innerText); const m=desc.match(/^(Table\s+(?:\d+|[A-Z]\d+)\.?)/i); const target=w.id?document.querySelector('#table_body_display_'+CSS.escape(w.id)):null; const text=clean(target?.querySelector('table')?.innerText||''); return {id:w.id||'',label:m?.[1]||'Table '+(i+1),caption:m?desc.slice(m[0].length).trim():desc,text,url:''};});
      references=[...document.querySelectorAll('li[id^=\"B\"][class*=\"html-x\"]')].map((r,i)=>{const text=clean(r.innerText); const dm=(text.match(/10\.\d{4,9}\/\S+/)||[])[0]?.replace(/[.,;)]$/,'')||''; return {index:i+1,text,doi:dm,url:abs(r.querySelector('a[href*=\"doi.org\"]')?.href||r.querySelector('a[href]')?.href)};}); access.openAccess=true; access.fullAccess=sections.length>0;
    } else if(kind==='wiley'){
      title=meta('citation_title')||clean(document.querySelector('h1.citation__title')?.textContent);
      authors=metas('citation_author'); pdfUrl=meta('citation_pdf_url');
      const absSec=document.querySelector('section.article-section__abstract:not(#abstract-graphical-en)'); abstract=textWithout(absSec,'h1,h2,h3,h4');
      const root=document.querySelector('section.article-section__full')?.closest('article')||document.querySelector('article');
      sections=sliceSections(root,'.article-section__title,.article-section__sub-title',/^References$/i).filter(s=>!/^Graphical Abstract|^ABSTRACT$/i.test(s.title));
      figures=[...document.querySelectorAll('.article-section__inline-figure figure.figure')].map(f=>{const cap=f.querySelector('figcaption')?.cloneNode(true); cap?.querySelectorAll('.figure-extra,.figure__title').forEach(x=>x.remove()); return {id:f.id||'',label:clean(f.querySelector('.figure__title')?.textContent),caption:clean(cap?.innerText),url:abs(f.querySelector('img[data-lg-src]')?.getAttribute('data-lg-src')||f.querySelector('img')?.src)};});
      tables=[...document.querySelectorAll('.article-table-content')].map(t=>{const c=t.querySelector('.article-table-caption')?.cloneNode(true); c?.querySelector('.table-caption__label')?.remove(); return {id:t.id||'',label:clean(t.querySelector('.table-caption__label')?.textContent),caption:clean(c?.innerText),text:clean(t.querySelector('table')?.innerText)};});
      references=[...document.querySelectorAll('.article-section__references li,.references li')].map((r,i)=>({index:i+1,text:clean(r.innerText),doi:(r.innerText.match(/10\.\d{4,9}\/\S+/)||[])[0]?.replace(/[.,;)]$/,'')||'',url:abs(r.querySelector('a[href]')?.href)}));
    } else if(kind==='springer'||kind==='nature'){
      title=meta('citation_title')||clean(document.querySelector('h1.c-article-title')?.textContent); authors=metas('citation_author'); pdfUrl=meta('citation_pdf_url');
      const ah=[...document.querySelectorAll('h2.c-article-section__title')].find(h=>/^Abstract$/i.test(clean(h.textContent))); abstract=textWithout(ah?.closest('section')||ah?.parentElement,'h1,h2,h3,h4');
      const root=document.querySelector('article#main')||document.querySelector('article'); sections=sliceSections(root,'h2.c-article-section__title,h3.c-article__sub-heading,h4.c-article__sub-heading',/^References$/i).filter(s=>!/^Abstract$/i.test(s.title));
      const figureSelector=kind==='nature'?'.c-article-section__figure > figure':'figure'; for(const f of document.querySelectorAll(figureSelector)){const lab=clean(f.querySelector('figcaption b')?.textContent); const cap=clean(f.innerText).replace(/Full size (?:image|table)/ig,'').trim(); if(/^Table/i.test(lab)){tables.push({id:f.querySelector('figcaption b')?.id||'',label:lab,caption:cap.replace(lab,'').trim(),text:clean(f.querySelector('table')?.innerText),url:abs(f.querySelector('a[data-test="table-link"]')?.href)});} else if(/^Fig/i.test(lab)){figures.push({id:f.querySelector('figcaption b')?.id||'',label:lab,caption:cap.replace(lab,'').trim(),url:abs(f.querySelector('img')?.src)});} }
      references=[...document.querySelectorAll('ol.c-article-references > li,ul.c-article-references > li')].map((r,i)=>({index:i+1,text:clean(r.innerText),doi:(r.innerText.match(/10\.\d{4,9}\/\S+/)||[])[0]?.replace(/[.,;)]$/,'')||'',url:abs(r.querySelector('a[href*="doi.org"]')?.href||r.querySelector('a[href]')?.href)}));
      const articleOA=!!document.querySelector('.c-article-identifiers a.u-color-open-access,.c-article-identifiers .u-color-open-access'); const accessText=clean(document.querySelector('.app-article-masthead__access')?.innerText); access.openAccess=articleOA; access.fullAccess=sections.length>0 && (articleOA||/full access/i.test(accessText));
    } else if(kind==='ieee'){
      title=clean(document.querySelector('h1.document-title')?.textContent); authors=[...document.querySelectorAll('.authors-info')].map(x=>clean(x.textContent).replace(/;$/,'')).filter(Boolean); pdfUrl=[...document.querySelectorAll('a[href]')].find(a=>/^PDF$|Download PDF/i.test(clean(a.textContent)))?.href||'';
      const absEl=document.querySelector('.abstract-desktop-div .abstract-text-content')||document.querySelector('.abstract-text .abstract-text-content')||document.querySelector('.document-abstract'); abstract=clean(absEl?.innerText||'').replace(/^Abstract:\s*/i,'');
      const root=document.querySelector('#full-text-section'); sections=sliceSections(root,'.section .article-hdr h2,.section .article-hdr h3,.section h2,.section h3',null);
      figures=[...document.querySelectorAll('#full-text-section .figure:not(.table)')].map(f=>({id:f.id||'',label:clean(f.querySelector('.title')?.textContent)||clean(f.innerText).split('\n')[0],caption:clean(f.querySelector('.figcaption')?.innerText||f.innerText).replace(/Show All$/i,'').trim(),url:abs(f.querySelector('.img-wrap a')?.href||f.querySelector('img')?.src)}));
      tables=[...document.querySelectorAll('#full-text-section .figure.table')].map(t=>({id:t.id||'',label:clean(t.querySelector('.title')?.textContent)||clean(t.innerText).split('\n')[0],caption:clean(t.querySelector('.figcaption')?.innerText||t.innerText),text:'',url:abs(t.querySelector('.img-wrap a')?.href||t.querySelector('img')?.src)}));
      references=[...document.querySelectorAll('#references-anchor .reference,#references-anchor li')].map((r,i)=>({index:i+1,text:clean(r.innerText),doi:(r.innerText.match(/10\.\d{4,9}\/\S+/)||[])[0]?.replace(/[.,;)]$/,'')||'',url:abs(r.querySelector('a[href]')?.href)}));
    } else if(kind==='acs'||kind==='rsc'||kind==='aip'){
      title=clean(meta('citation_title'))||clean(document.querySelector('h1.wi-article-title,h1.article-title-main')?.textContent); authors=metas('citation_author');
      pdfUrl=[...document.querySelectorAll('a[href]')].find(a=>/\/article-pdf\//i.test(a.href))?.href||meta('citation_pdf_url')||'';
      const absSec=document.querySelector('section.abstract:not(.graphicalAbstract),.article-section-wrapper section.abstract'); abstract=textWithout(absSec,'h1,h2,h3,h4');
      const root=document.querySelector('.article-body')||document.querySelector('.widget-ArticleFulltext');
      const headingSel='h2.section-title.jumplink-heading,h3.section-title.jumplink-heading,h4.section-title,h2.dataavailabilitystatement-title,h2.backnotes-title,h2.backacknowledgements-title,h2.backreferences-title';
      sections=sliceSections(root,headingSel,/^References$/i).filter(s=>!/^Visual Abstract$/i.test(s.title));
      if(kind==='acs'&&root){
        const first=root.querySelector(headingSel); const lead=[];
        if(first){for(const w of root.querySelectorAll('.article-section-wrapper')){if(!(w.compareDocumentPosition(first)&Node.DOCUMENT_POSITION_FOLLOWING))continue; if(w.querySelector('section.abstract,.graphical-abstract')||/Visual Abstract/i.test(clean(w.innerText)))continue; const c=w.cloneNode(true); c.querySelectorAll('.fig,.table-wrap,figure,table,script,style').forEach(x=>x.remove()); const t=clean(c.innerText); if(t.length>80)lead.push(t);} }
        const leadText=clean(lead.join('\n\n')); if(leadText)sections.unshift({level:1,title:'Main text',text:leadText});
      }
      figures=[...document.querySelectorAll('.article-body .fig.fig-section')].map(f=>{const label=clean(f.querySelector('.fig-label')?.textContent); const cap=clean(f.querySelector('.caption')?.innerText||f.innerText).replace(/^(?:Figure|Fig\.)\s*\d+\s*/i,'').replace(/View (?:Large|large)\s*Download (?:to )?Slide\s*/ig,'').trim(); const img=f.querySelector('img'); return {id:f.getAttribute('data-id')||f.id||'',label,caption:cap,url:abs(img?.getAttribute('data-src')||img?.getAttribute('data-original')||img?.src||f.querySelector('.fig-link')?.href)};}).filter(x=>x.label);
      tables=[...document.querySelectorAll('.article-body .table-wrap')].map(t=>{const label=clean(t.querySelector('.label.title-label,.table-wrap-title .label')?.textContent); const cap=clean(t.querySelector('.caption')?.innerText); return {id:t.getAttribute('content-id')||t.id||'',label,caption:cap,text:clean(t.querySelector('table')?.innerText),url:''};}).filter(x=>x.label);
      const seen=new Set(); references=[...document.querySelectorAll('.article-body .citation.mixed-citation')].map(r=>{const text=clean(r.innerText); if(!text||seen.has(text))return null; seen.add(text); const dm=text.match(/10\.\d{4,9}\/\S+/); const da=[...r.querySelectorAll('a[href]')].find(a=>/doi\.org/i.test(a.href)); return {index:seen.size,text,doi:dm?.[0]?.replace(/[.,;)]$/,'')||'',url:abs(da?.href||'')};}).filter(Boolean);
      const refMeta=metas('citation_reference'); if(refMeta.length>references.length) references=refMeta.map((text,i)=>({index:i+1,text:clean(text),doi:(text.match(/10\.\d{4,9}\/\S+/)||[])[0]?.replace(/[.,;)]$/,'')||'',url:''}));
      const accessBadge=clean(document.querySelector('.js-access-icon-placeholder[title]')?.getAttribute('title')||document.querySelector('.article-access-icons')?.textContent);
      access.openAccess=/^Open Access$/i.test(accessBadge);
      access.fullAccess=!!(root&&clean(root.innerText).length>1000&&(/Subscribed|Open Access|Available/i.test(accessBadge)||kind==='rsc'));
      if(kind==='rsc'||kind==='aip'){const instName=clean(document.querySelector('button.institution.at-institution,.dropdown-institution-item')?.textContent); if(instName)access.institutional=instName;}
    } else if(kind==='iop'){
      title=clean(meta('citation_title'))||clean(document.querySelector('h1.wd-jnl-art-title')?.textContent); authors=metas('citation_author'); pdfUrl=meta('citation_pdf_url');
      abstract=textWithout(document.querySelector('.article-abstract'),'h1,h2,h3,h4');
      const root=document.querySelector('.wd-jnl-art-full-text.article-text');
      sections=sliceSections(root,'h2.header-anchor,h3[id^=\"mlst\"],h4[id^=\"mlst\"]',/^References$/i);
      figures=root?[...root.querySelectorAll('figure.boxout[data-toolbar-type=\"figure\"]')].map(f=>{const raw=clean(f.innerText).replace(/^Zoom InZoom OutReset image size\s*/i,'').replace(/Download figure:.*$/i,'').trim(); const label=clean(f.getAttribute('data-toolbar-title'))||((raw.match(/^(Figure\s+\d+\.)/i)||[])[1]||''); const cap=raw.replace(/^(?:Figure|Fig\.)\s*\d+\.\s*/i,'').trim(); const img=f.querySelector('img'); return {id:f.id||'',label,caption:cap,url:abs(img?.getAttribute('data-src')||img?.src||f.getAttribute('data-toolbar-img'))};}):[];
      tables=root?[...root.querySelectorAll('.boxout')].filter(b=>b.querySelector('table')).map(b=>{const raw=clean(b.innerText); const lm=raw.match(/^(Table\s+\d+\.)/i); const label=lm?.[1]||''; const clone=b.cloneNode(true); clone.querySelectorAll('table,button,a,svg').forEach(x=>x.remove()); const cap=clean(clone.innerText).replace(/^Table\s+\d+\.\s*/i,''); return {id:b.id||'',label,caption:cap,text:clean(b.querySelector('table')?.innerText),url:''};}):[];
      references=metas('citation_reference').map((text,i)=>({index:i+1,text:clean(text),doi:((text.match(/citation_doi=([^;]+)/i)||[])[1]||'').trim(),url:((text.match(/citation_doi=([^;]+)/i)||[])[1]||'')?'https://doi.org/'+((text.match(/citation_doi=([^;]+)/i)||[])[1]||'').trim():''}));
      access.openAccess=/THE FOLLOWING ARTICLE IS\s*OPEN ACCESS/i.test(bodyText); access.fullAccess=sections.length>0;
    } else if(kind==='aaas'){
      title=clean(document.querySelector('h1')?.textContent); authors=[...document.querySelectorAll('article .core-author-link')].map(x=>clean(x.textContent).replace(/^View all articles by\s*/i,'')).filter(Boolean); pdfUrl=[...document.querySelectorAll('a[href]')].find(a=>/Download PDF/i.test(clean(a.textContent))||/\/doi\/pdf\//i.test(a.href))?.href||'';
      abstract=textWithout(document.querySelector('section#abstract'),'h1,h2,h3,h4');
      const root=document.querySelector('section#bodymatter'); const core=root?.querySelector(':scope > .core-container')||root; sections=[];
      if(core){const lead=core.cloneNode(true); lead.querySelectorAll('section,figure,table,script,style').forEach(x=>x.remove()); const leadText=clean(lead.innerText); if(leadText)sections.push({level:1,title:'Main text',text:leadText}); const hs=[...core.querySelectorAll('section[id^=\"sec-\"] > h2,section[id^=\"sec-\"] > h3,section[id^=\"sec-\"] > h4')]; for(const h of hs){const sec=h.parentElement; const cc=sec.cloneNode(true); cc.querySelectorAll('h1,h2,h3,h4,figure,table,script,style').forEach(x=>x.remove()); sections.push({level:Math.max(1,(Number(h.tagName.slice(1))||2)-1),title:clean(h.textContent),text:clean(cc.innerText)});} }
      figures=[...document.querySelectorAll('#bodymatter figure.graphic')].map(f=>{const label=clean(f.querySelector('.caption .heading')?.textContent)||clean(f.querySelector('figcaption .heading')?.textContent); const raw=clean(f.querySelector('figcaption')?.innerText||f.innerText); const caption=label&&raw.startsWith(label)?raw.slice(label.length).replace(/^\.\s*/,'').trim():raw; return {id:f.id||'',label,caption,url:abs(f.querySelector('img')?.src)};});
      tables=[...document.querySelectorAll('#bodymatter figure.table')].map(t=>{const label=clean(t.querySelector('.caption .heading,.heading')?.textContent); const raw=clean(t.querySelector('figcaption')?.innerText||t.innerText); const caption=label&&raw.startsWith(label)?raw.slice(label.length).replace(/^\.\s*/,'').trim():raw; return {id:t.id||'',label,caption,text:clean(t.querySelector('table')?.innerText),url:''};});
      references=[...document.querySelectorAll('#bibliography .biblioentry')].map((r,i)=>{const text=clean(r.querySelector('.citation-content')?.innerText||r.innerText); const cross=[...r.querySelectorAll('a[href]')].find(a=>/Crossref/i.test(clean(a.textContent))); let rd=''; try{rd=new URL(cross?.href||'',location.href).searchParams.get('key')||'';}catch{} return {index:i+1,text,doi:rd,url:rd?'https://doi.org/'+rd:''};});
      const at=clean(document.querySelector('.meta-panel__access')?.innerText); access.openAccess=/open access/i.test(at); access.fullAccess=sections.length>0&&/(full access|open access)/i.test(at); const im=(document.body?.innerText||'').match(/brought to you by\s*\n?([^\n]+)/i); if(im)access.institutional=clean(im[1]);
    } else if(kind==='plos'){
      title=meta('citation_title')||clean(document.querySelector('#artTitle')?.textContent); authors=metas('citation_author'); pdfUrl=meta('citation_pdf_url'); abstract=textWithout(document.querySelector('#artText .abstract.toc-section'),'h1,h2,h3,h4'); const root=document.querySelector('#artText'); sections=sliceSections(root,'h2,h3:not(.siTitle),h4',/^(Supporting information|References)$/i).filter(s=>!/^Abstract$|^Figures$/i.test(s.title));
      const visual=root?[...root.querySelectorAll('.figure[data-doi]')]:[]; figures=visual.filter(f=>/\.g\d+$/i.test(f.getAttribute('data-doi')||'')).map(f=>{const cap=clean(f.querySelector('.figcaption')?.innerText); const label=clean(f.querySelector('.figcaption span')?.textContent); return {id:f.getAttribute('data-doi')||'',label,caption:label&&cap.startsWith(label)?cap.slice(label.length).trim():cap,url:abs(f.querySelector('img')?.src)};}); tables=visual.filter(f=>/\.t\d+$/i.test(f.getAttribute('data-doi')||'')).map(f=>{const cap=clean(f.querySelector('.figcaption')?.innerText); const label=clean(f.querySelector('.figcaption span')?.textContent); return {id:f.getAttribute('data-doi')||'',label,caption:label&&cap.startsWith(label)?cap.slice(label.length).trim():cap,text:clean(f.querySelector('table')?.innerText),url:abs(f.querySelector('img')?.src)};}); references=metas('citation_reference').map((text,i)=>({index:i+1,text:clean(text),doi:((text.match(/citation_doi=([^;]+)/i)||[])[1]||'').trim(),url:((text.match(/citation_doi=([^;]+)/i)||[])[1]||'')?'https://doi.org/'+((text.match(/citation_doi=([^;]+)/i)||[])[1]||'').trim():''})); access.openAccess=/\bOPEN ACCESS\b/i.test(bodyText); access.fullAccess=sections.length>0;
    } else if(kind==='sciencedirect'){
      title=meta('citation_title')||clean(document.querySelector('#screen-reader-main-title')?.textContent);
      authors=[...document.querySelectorAll('#author-group .react-xocs-alternative-link')].map(x=>clean(x.textContent)).filter(Boolean); if(!authors.length)authors=metas('citation_author');
      pdfUrl=[...document.querySelectorAll('a[href*="/pdfft"]')].find(a=>/^View PDF$/i.test(clean(a.textContent)))?.href||[...document.querySelectorAll('a[href*="/pdfft"]')][0]?.href||'';
      abstract=textWithout(document.querySelector('#abstracts .abstract.author'),'h1,h2,h3,h4');
      const root=document.querySelector('#body.Body')||document.querySelector('#body'); sections=sliceSections(root,'h2[id^="sect"],h3[id^="sect"],h4[id^="sect"]',null);
      figures=root?[...root.querySelectorAll('figure.figure')].map(f=>{const label=clean(f.querySelector('.captions .label')?.textContent||f.querySelector('img[alt]')?.getAttribute('alt')); const raw=clean(f.querySelector('.captions')?.innerText||''); const caption=label&&raw.startsWith(label)?raw.slice(label.length).replace(/^\.?\s*/,'').trim():raw; const img=f.querySelector('img'); return {id:f.id||'',label,caption,url:abs(img?.src)};}):[];
      tables=[];
      references=[...document.querySelectorAll('ol.references > li')].map((r,i)=>{const ref=r.querySelector('span.reference')||r; const text=clean(ref.innerText); const da=[...ref.querySelectorAll('a[href]')].find(a=>/doi\.org/i.test(a.href)); const dm=((da?.href||'').match(/doi\.org\/(10\.\d{4,9}\/.+)/i)||[])[1]||((text.match(/10\.\d{4,9}\/[-._;()/:A-Z0-9]+/i)||[])[0]||''); const rd=decodeURIComponent(dm).replace(/[.,;)]$/,''); return {index:i+1,text,doi:rd,url:rd?'https://doi.org/'+rd:abs(da?.href||'')};});
      const badge=clean(document.querySelector('.AccessLabel')?.innerText||document.querySelector('.LicenseInfo')?.innerText); access.openAccess=/open access/i.test(badge); access.fullAccess=sections.length>0;
    } else if(kind==='frontiers'){
      title=meta('citation_title')||clean(document.querySelector('h1.ArticleDetailsV4__main__title')?.textContent); authors=metas('citation_author'); pdfUrl=meta('citation_pdf_url'); abstract=textWithout(document.querySelector('.ArticleContent #h1'),'h1,h2,h3,h4'); const root=document.querySelector('.ArticleContent'); sections=sliceSections(root,'div[id^=\"s\"] > h2,div[id^=\"s\"] > h3,div[id^=\"s\"] > h4',/^(Statements|References)$/i); figures=root?[...root.querySelectorAll('.ArticleFigure')].map(f=>{const label=clean(f.querySelector('.ArticleFigure__title')?.textContent); const raw=clean(f.innerText); const caption=label&&raw.startsWith(label)?raw.slice(label.length).trim():raw; return {id:f.id||'',label,caption,url:abs(f.querySelector('img')?.src)};}):[]; tables=root?[...root.querySelectorAll('.ArticleTable')].map(t=>{const label=clean(t.querySelector('.ArticleTable__title')?.textContent); const raw=clean(t.innerText); return {id:t.id||'',label,caption:label&&raw.startsWith(label)?raw.slice(label.length).trim():raw,text:clean(t.querySelector('table')?.innerText),url:''};}):[]; references=[...document.querySelectorAll('ul.References > li')].map((r,i)=>{const text=clean(r.querySelector('.References__content')?.innerText||r.innerText); const dm=((text.match(/10\.\d{4,9}\/[-._;()/:A-Z0-9]+/i)||[])[0]||'').replace(/[.,;)]$/,''); const da=[...r.querySelectorAll('a[href]')].find(a=>/crossref|doi\.org/i.test(clean(a.textContent)+' '+a.href)); return {index:i+1,text,doi:dm,url:dm?'https://doi.org/'+dm:abs(da?.href||'')};}); access.openAccess=true; access.fullAccess=sections.length>0;
    } else if(kind==='cambridge'){
      title=clean(meta('citation_title'))||clean(document.querySelector('h1')?.textContent); authors=metas('citation_author'); pdfUrl=meta('citation_pdf_url');
      abstract=clean(document.querySelector('.article-abstract .abstract,.article-abstract .abstract-graphical__text,#sec0 .abstract')?.innerText||'').replace(/^Abstract\s*/i,'');
      const root=document.querySelector('#content-container .body')||document.querySelector('#content-container');
      sections=root?[...root.querySelectorAll(':scope > .sec')].map(sec=>{const h=sec.querySelector(':scope > h1,:scope > h2,:scope > h3,:scope > h4')||sec.querySelector('h1,h2,h3,h4'); if(!h)return null; const c=sec.cloneNode(true); c.querySelectorAll('h1,h2,h3,h4,figure,table,.figure,.figures__item,script,style').forEach(x=>x.remove()); return {level:Math.max(1,(Number(h.tagName.slice(1))||2)-1),title:clean(h.textContent),text:clean(c.innerText)};}).filter(Boolean):[];
      const items=[...document.querySelectorAll('#figures-tab .figures__item')]; figures=items.filter(x=>/\bFigure\s+\d+/i.test(clean(x.innerText))).map(x=>{const text=clean(x.innerText).replace(/^View in content\s*/i,''); const m=text.match(/^(Figure\s+\d+\.?)/i); const img=x.querySelector('img'); return {id:'',label:m?.[1]||'',caption:m?text.slice(m[0].length).trim():text,url:abs(img?.getAttribute('data-src')||img?.getAttribute('data-original')||img?.src)};});
      tables=items.filter(x=>/\bTable\s+(?:\d+|[IVXLC]+)\b/i.test(clean(x.innerText))).map(x=>{const text=clean(x.innerText).replace(/^View in content\s*/i,''); const m=text.match(/^(Table\s+(?:\d+|[IVXLC]+)\.?)/i); return {id:'',label:m?.[1]||'',caption:m?text.slice(m[0].length).trim():text,text:'',url:''};});
      const refMeta=metas('citation_reference'); references=[...document.querySelectorAll('#references-list .circle-list__item__grouped__content')].map((r,i)=>{const text=clean(r.innerText).replace(/Google Scholar\s*$/i,'').trim(); const rm=refMeta[i]||''; const dm=rm.match(/citation_doi=([^;]+)/i)||text.match(/10\.\d{4,9}\/\S+/); return {index:i+1,text,doi:(dm?.[1]||dm?.[0]||'').replace(/[.,;)]$/,''),url:abs(r.querySelector('a[href*=\"doi.org\"]')?.href||'')};});
      access.openAccess=!!document.querySelector('.open-access');
      access.fullAccess=sections.length>0 && (!!document.querySelector('#content-container.content-link-accessible,.content-container.content-link-accessible') || access.openAccess);

    } else if(kind==='acm'){
      title=clean(document.querySelector('h1')?.textContent)||meta('dc.Title'); authors=metas('dc.Creator'); if(!authors.length)authors=[...document.querySelectorAll('meta[name="dc.Creator" i]')].map(m=>clean(m.content)); const a=document.querySelector('#abstract'); abstract=textWithout(a,'h1,h2,h3,h4'); pdfUrl=[...document.querySelectorAll('a[href*="/doi/pdf/"]')].map(a=>a.href)[0]||('https://dl.acm.org/doi/pdf/'+doi); references=[...document.querySelectorAll('#bibliography .biblioentry')].map((r,i)=>{const text=clean(r.querySelector('.citation-content')?.innerText||r.innerText); const da=[...r.querySelectorAll('a[href]')].find(a=>/doi\.org/i.test(a.href)); return {index:i+1,text,doi:(text.match(/10\.\d{4,9}\/\S+/)||[])[0]?.replace(/[.,;)]$/,'')||'',url:abs(da?.href||r.querySelector('a[href]')?.href)};});
    }
    title=String(title||'').replace(/\s+/g,' ').trim(); authors=(authors||[]).map(a=>String(a||'').replace(/\s+/g,' ').trim()).filter(Boolean);
    return {doi,resolvedUrl:location.href,publisher:kind,title,authors,abstract,sections,figures,tables,references,pdfUrl,access};
  },{kind,doi});
  const parseAcmPdf = async (page) => page.evaluate(async() => {
    const app=globalThis.PDFViewerApplication; if(!app?.pdfDocument) return {ok:false,error:'PDF.js document unavailable'}; const doc=app.pdfDocument;
    const pages=await Promise.all(Array.from({length:doc.numPages},async(_,i)=>{const pg=await doc.getPage(i+1); const tc=await pg.getTextContent(); return tc.items.map(x=>x.str).join(' ').replace(/\s+/g,' ').trim();}));
    const outline=await doc.getOutline()||[]; const flat=[];
    const walk=async(items,level)=>{for(const it of items){let dest=it.dest; if(typeof dest==='string')dest=await doc.getDestination(dest); let pageIndex=null; if(Array.isArray(dest)&&dest[0]){try{pageIndex=await doc.getPageIndex(dest[0]);}catch{}} flat.push({title:String(it.title||'').replace(/\s+/g,' ').trim(),level,pageIndex}); if(it.items?.length)await walk(it.items,level+1);}}; await walk(outline,1);
    const useful=flat.filter(x=>x.title && x.pageIndex!=null && !/^(Additional Layers|General|Watermark)$/i.test(x.title)); const sections=[];
    for(let i=0;i<useful.length;i++){const cur=useful[i],next=useful[i+1]; if(/^Abstract$/i.test(cur.title)||/^References$/i.test(cur.title))continue; const endPage=next?.pageIndex ?? (pages.length-1); let chunk=pages.slice(cur.pageIndex,endPage+1).join('\n'); const start=chunk.indexOf(cur.title); if(start>=0)chunk=chunk.slice(start+cur.title.length); if(next&&next.pageIndex===cur.pageIndex){const k=chunk.indexOf(next.title); if(k>=0)chunk=chunk.slice(0,k);} sections.push({level:cur.level,title:cur.title,text:chunk.replace(/\s+/g,' ').trim()}); }
    return {ok:true,pageCount:doc.numPages,sections};
  });
  const inspectGate=async(page)=>{const state=await page.evaluate(()=>({url:location.href,title:document.title,text:(document.body?.innerText||'').slice(0,1500),challenge:!!document.querySelector('#challenge-form,#challenge-running,#cf-challenge-running,iframe[src*="challenges.cloudflare.com"],#px-captcha')})).catch(()=>null); return state?classifyArticleGate(state):null;};
  const jobs=new Map(); const cache=new Map();
  const finish=(article)=>{article.sectionCount=article.sections?.length||0; article.figureCount=article.figures?.length||0; article.tableCount=article.tables?.length||0; article.referenceCount=article.references?.length||0; return article;};
  const coreFilled=(article)=>!!String(article?.title||'').trim() && (article?.authors?.length||0)>0 && !!String(article?.abstract||'').trim() && (article?.sections?.length||0)>0 && (article?.references?.length||0)>0;
  const parseHtmlSettled=async(page,kind,doi)=>{
    const waits=[0,500,1500,3000]; let article=null;
    for(let i=0;i<waits.length;i++){
      if(waits[i])await page.waitForTimeout(waits[i]).catch(()=>{});
      article=await parseHtml(page,kind,doi); finish(article);
      if(coreFilled(article)){article.status='ok';return article;}
    }
    article.status=(article.sections?.length||0)>0?'ok':'partial'; return article;
  };
  const loadNormalized=async(doi)=>{const env=await readJson(cachePath('normalized',doi)); if(!env||env.schema!==CACHE_SCHEMA||env.sourceVersion!==SOURCE_VERSION||!env.article)return null; const a=finish(env.article); cache.set(doi,a); return a;};
  const saveNormalized=async(article)=>{if(!article?.doi||article.status!=='ok')return; await writeJson(cachePath('normalized',article.doi),{schema:CACHE_SCHEMA,sourceVersion:SOURCE_VERSION,savedAt:new Date().toISOString(),article});};
  const saveRawSnapshot=async(page,article)=>{if(!article?.doi||article.publisher==='acm'||!article.title||(!(article.sections?.length)&&String(article.abstract||'').length<200))return; let html=''; try{html=await page.content();}catch{return;} if(html.length<1000)return; const chunkSize=80000; let chunks=0; for(let i=0;i<html.length;i+=chunkSize){let end=Math.min(html.length,i+chunkSize); if(end<html.length){const c=html.charCodeAt(end-1); if(c>=0xD800&&c<=0xDBFF)end++;} await host.write(rawChunkPath(article.doi,chunks),html.slice(i,end)); chunks++; i=end-chunkSize;} await writeJson(cachePath('raw-meta',article.doi),{schema:CACHE_SCHEMA,doi:article.doi,publisher:article.publisher,resolvedUrl:article.resolvedUrl,representation:article.representation||'publisher-html',savedAt:new Date().toISOString(),chunks});};
  const loadRawArticle=async(doi)=>{const meta=await readJson(cachePath('raw-meta',doi)); if(!meta||meta.schema!==CACHE_SCHEMA||!meta.publisher||meta.publisher==='acm'||!meta.chunks)return null; let html=''; for(let i=0;i<meta.chunks;i++){try{html+=(await host.read(rawChunkPath(doi,i))).text;}catch{return null;}} if(html.length<1000)return null; const page=await web.newPage(); try{await page.route('**/*',r=>r.abort()).catch(()=>{}); const safe=html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi,'').replace(/<meta\b[^>]*http-equiv=["']?refresh["']?[^>]*>/gi,''); await page.setContent(safe,{waitUntil:'domcontentloaded',timeout:10000}); if(meta.resolvedUrl)await page.evaluate(base=>{let b=document.querySelector('base');if(!b){b=document.createElement('base');document.head?.prepend(b);}if(b)b.href=base;},meta.resolvedUrl).catch(()=>{}); const article=await parseHtml(page,meta.publisher,doi); article.status=(article.sections?.length||0)>0?'ok':'partial'; article.representation=meta.representation||'publisher-html'; finish(article); if(article.status!=='ok')return null; cache.set(doi,article); await saveNormalized(article); return article;}finally{await page.close().catch(()=>{});}};
  const pending=(job)=>{const a=job.article||{}; return {...finish(a),status:'pending',doi:job.doi,publisher:'acm',representation:'publisher-pdf-text',ticket:job.doi,phase:job.phase,readerUrl:a.readerUrl||('https://dl.acm.org/doi/epdf/'+job.doi)};};
  const startAcm=async(doi, jobs)=>{ if(jobs.has(doi))return pending(jobs.get(doi)); const page=await web.newPage(); const job={doi,phase:'html',page,reader:null,article:null,navError:''}; jobs.set(doi,job); job.nav=page.evaluate((u)=>{location.href=u;},'https://dl.acm.org/doi/'+doi).catch(e=>{job.navError=String(e);}); return pending(job);};
  const advanceAcm=async(doi, jobs)=>{ const job=jobs.get(doi); if(!job)return {status:'not-started',doi};
    // A browser restart (for example a switch to headed sign-in) closes the job's pages: start the job again.
    if((job.phase==='html'&&job.page?.isClosed?.())||(job.phase==='reader'&&job.reader?.isClosed?.())){jobs.delete(doi); return startAcm(doi,jobs);}
    if(job.phase==='html'){
      const page=job.page; if(page.url()==='about:blank')return pending(job); const ready=await page.evaluate(()=>!!document.querySelector('h1')).catch(()=>false); if(!ready)return pending(job); const article=await parseHtml(page,'acm',doi); article.status='pending'; article.representation='publisher-pdf-text'; article.readerUrl='https://dl.acm.org/doi/epdf/'+doi; job.article=article; const reader=await web.newPage(); job.reader=reader; job.phase='reader'; job.readerNav=reader.evaluate((u)=>{location.href=u;},article.readerUrl).catch(e=>{job.navError=String(e);}); await page.close().catch(()=>{}); return pending(job);
    }
    if(job.phase==='reader'){
      const page=job.reader; if(!page||page.url()==='about:blank')return pending(job); const ready=await page.evaluate(()=>!!globalThis.PDFViewerApplication?.pdfDocument).catch(()=>false); if(!ready)return pending(job); const pdata=await parseAcmPdf(page); const article=job.article||{doi,publisher:'acm',readerUrl:'https://dl.acm.org/doi/epdf/'+doi,sections:[],figures:[],tables:[],references:[],authors:[],abstract:'',title:'',access:{}}; article.representation='publisher-pdf-text'; article.pdfPageCount=pdata.pageCount||0; article.pdfError=pdata.error||job.navError||''; article.status=pdata.ok?'ok':'partial'; if(pdata.ok)article.sections=pdata.sections; finish(article); if(article.status==='ok')cache.set(doi,article); await saveNormalized(article); await saveCanonical(doi,article.resolvedUrl||('https://dl.acm.org/doi/'+doi),'acm'); jobs.delete(doi); await page.close().catch(()=>{}); return article;
    }
    return pending(job);
  };
  const pollArticle = async input => {
    const doi = cleanDoi(input);
    return cache.get(doi) ?? advanceAcm(doi, jobs);
  };
  const batches=new Map(); let batchSeq=0;
  const BATCH_SUPPORTED=['wiley','springer','nature','ieee','acs','rsc','aip','iop','aaas','plos','frontiers','sciencedirect','cambridge','aps','oup','mdpi'];
  const batchSummary = b => ({
    ...(b.id && { id: b.id }), status: b.status, total: b.order.length,
    completed: b.results.size, active: b.active.size, queued: b.order.length - b.next,
    concurrency: b.concurrency, createdAt: b.createdAt,
  });
  const report = b => b.execution?.progress({
    phase: 'articles', done: b.results.size, total: b.order.length, pending: b.order.length - b.next,
  });
  const batchResult = (b, doi, article) => {
    if (b.results.has(doi) || b.signal.aborted) return;
    b.results.set(doi, annotateAccess(article));
    b.delivery?.push(doi);
    report(b);
  };
  const startBatchJob = async (b, doi) => {
    const job = { doi, startedAt: Date.now(), mode: 'html', page: null, navError: '', oupRetried: false };
    b.active.set(doi, job);
    if (doi.startsWith('10.1145/')) {
      job.mode = 'acm';
      // A caller can switch from a single polling read to an awaited read.
      if (!b.id && jobs.has(doi) && !b.opts.refresh) {
        b.readers.set(doi, jobs.get(doi));
        jobs.delete(doi);
      } else await startAcm(doi, b.readers);
      return;
    }
    const direct = apsDirectUrl(doi);
    const canonical = direct || b.opts.ignoreCanonical ? '' : await loadCanonical(doi);
    b.signal.throwIfAborted();
    job.page = await web.newPage();
    b.signal.throwIfAborted();
    const url = direct || canonical || 'https://doi.org/' + doi;
    try { await job.page.evaluate(u => { location.href = u; }, url); }
    catch (e) { job.navError = String(e); }
  };
  const closeBatchJob = async (b, job) => {
    const reader = b.readers.get(job.doi);
    b.readers.delete(job.doi);
    await Promise.all([job.page, reader?.page, reader?.reader].filter(Boolean)
      .map(page => page.close().catch(() => {})));
    b.active.delete(job.doi);
  };
  const finishBatchJob = async (b, job, result) => {
    if (result?.status !== 'ok' && job.page && !job.page.isClosed?.()) {
      const gate = await inspectGate(job.page);
      if (gate) result = { ...gate, doi: job.doi };
    }
    await closeBatchJob(b, job);
    batchResult(b, job.doi, result);
  };
  const inspectBatchJob=async(b,job)=>{const now=Date.now(),elapsed=now-job.startedAt,timeoutMs=b.opts.timeoutMs??60000,settleMs=b.opts.settleMs??5000; if(job.mode==='acm'){let r; try{r=await advanceAcm(job.doi,b.readers);}catch(e){r={status:'source-not-ready',doi:job.doi,publisher:'acm',error:String(e)};} if(r.status==='pending'&&elapsed<timeoutMs)return; if(r.status==='pending')r={...r,status:'source-not-ready',error:'batch timeout waiting for ACM eReader'}; await finishBatchJob(b,job,r); return;} const page=job.page,url=page?.url?.()||''; if(!page||url==='about:blank'){if(elapsed<timeoutMs)return; await finishBatchJob(b,job,{status:'source-not-ready',doi:job.doi,resolvedUrl:url,navError:job.navError});return;} const kind=publisherOf(url); if(!BATCH_SUPPORTED.includes(kind)){if(elapsed<timeoutMs)return; await finishBatchJob(b,job,{status:'source-not-ready',doi:job.doi,resolvedUrl:url,publisher:kind,navError:job.navError}); return;} let article=null; try{article=await parseHtml(page,kind,job.doi); finish(article);}catch(e){job.navError+=(job.navError?' | ':'')+String(e); if(elapsed<timeoutMs)return;} if(article){article.representation='publisher-html'; job.lastArticle=article; if((article.sections?.length||0)>0&&!job.firstUsableAt)job.firstUsableAt=now; if(coreFilled(article)||((article.sections?.length||0)>0&&elapsed>=settleMs)){article.status='ok'; cache.set(job.doi,article); await saveCanonical(job.doi,article.resolvedUrl||url,kind); if(b.opts.keepRaw)await saveRawSnapshot(page,article); await saveNormalized(article); await finishBatchJob(b,job,article); return;} if(kind==='oup'&&!job.oupRetried&&elapsed>=2500&&(article.sections?.length||0)===0){const clean=url.replace(/[?#].*$/,''); if(clean&&clean!==url){job.oupRetried=true; try{await page.evaluate((u)=>{location.href=u;return true;},clean);}catch(e){job.navError+=(job.navError?' | ':'')+String(e);} return;}}} if(elapsed<timeoutMs)return; if(article){article.status=(article.sections?.length||0)>0?'ok':'partial'; await saveCanonical(job.doi,article.resolvedUrl||url,kind); if(b.opts.keepRaw)await saveRawSnapshot(page,article); if(article.status==='ok'){cache.set(job.doi,article);await saveNormalized(article);} await finishBatchJob(b,job,article);return;} await finishBatchJob(b,job,{status:'source-not-ready',doi:job.doi,resolvedUrl:url,publisher:kind,navError:job.navError});};
  // One scheduler for awaited reads and explicitly detached batches. Only
  // detached batches retain a delivery queue and a public batch handle.
  const runBatch = async b => {
    const { signal, opts } = b;
    const tick = Math.max(100, Math.min(5000, Number(opts.tickMs) || 500));
    try {
      report(b);
      while (b.next < b.order.length || b.active.size) {
        signal.throwIfAborted();
        while (b.active.size < b.concurrency && b.next < b.order.length) {
          signal.throwIfAborted();
          const doi = b.order[b.next++];
          const hit = opts.refresh ? null : opts.reparseRaw ? await loadRawArticle(doi)
            : cache.get(doi) ?? await loadNormalized(doi);
          signal.throwIfAborted();
          if (hit) batchResult(b, doi, hit);
          else await startBatchJob(b, doi);
        }
        signal.throwIfAborted();
        await Promise.all([...b.active.values()].map(async job => {
          try { await inspectBatchJob(b, job); }
          catch (error) {
            if (!signal.aborted) await finishBatchJob(b, job, {
              status: 'source-not-ready', doi: job.doi, error: String(error),
            });
          }
        }));
        if (b.active.size && (b.next === b.order.length || b.active.size >= b.concurrency))
          await delay(tick, undefined, { signal });
      }
      b.status = signal.aborted ? 'cancelled' : 'done';
    } catch (error) {
      b.status = signal.aborted ? 'cancelled' : 'failed';
      if (!signal.aborted) {
        if (!b.id) throw error;
        b.runnerError = String(error);
      }
    } finally {
      b.next = b.order.length;
      await Promise.all([...b.active.values()].map(job => closeBatchJob(b, job)));
    }
  };
  const startBatch = (inputs, opts, detached) => {
    if (!Array.isArray(inputs) || !inputs.length) throw new Error('Expected a non-empty DOI array');
    const order = [...new Set(inputs.map(cleanDoi))];
    const execution = detached ? null : background?.execution?.current();
    const controller = execution ? null : new AbortController();
    const b = {
      status: 'running', order, next: 0, active: new Map(), readers: new Map(), results: new Map(),
      concurrency: Math.max(1, Math.min(16, Math.floor(Number(opts.concurrency) || 6))),
      opts: { ...opts }, createdAt: new Date().toISOString(), execution, controller,
      signal: execution?.signal ?? controller.signal,
    };
    if (detached) {
      b.id = 'batch-' + Date.now().toString(36) + '-' + (++batchSeq).toString(36);
      b.delivery = [];
      batches.set(b.id, b);
    }
    b.runner = runBatch(b);
    return b;
  };
  const collected = b => {
    const summary = { ...batchSummary(b), runnerError: b.runnerError || '' };
    if (b.status === 'running') return summary;
    return { ...summary, results: b.order.filter(doi => b.results.has(doi)).map(doi => ({ doi, result: b.results.get(doi) })) };
  };
  const fetchMany = async (inputs, opts = {}) => {
    const b = startBatch(inputs, opts, false);
    await b.runner;
    b.signal.throwIfAborted();
    return collected(b);
  };
  const submitMany = async (inputs, opts = {}) => batchSummary(startBatch(inputs, opts, true));
  const pollBatch=async(id)=>{const b=batches.get(String(id)); if(!b)return {status:'not-found',id:String(id)}; const delivered=b.delivery.splice(0).map(doi=>({doi,result:b.results.get(doi)})); return {...batchSummary(b),completedNow:delivered,runnerError:b.runnerError||''};};
  const collectBatch = async id => {
    const b = batches.get(String(id));
    return b ? collected(b) : { status: 'not-found', id: String(id) };
  };
  const cancelBatch = async id => {
    const b = batches.get(String(id));
    if (!b) return { status: 'not-found', id: String(id) };
    if (b.status === 'running') b.controller.abort();
    await b.runner;
    return batchSummary(b);
  };
  const fetchArticle=async(input,opts={})=>{const doi=cleanDoi(input);
    if (doi.startsWith('10.1145/') && opts.wait !== false) {
      const batch = await fetchMany([input], opts);
      return batch.results[0].result;
    }
    if(!opts.refresh&&!opts.reparseRaw&&cache.has(doi))return cache.get(doi);
    if(!opts.refresh&&!opts.reparseRaw){const disk=await loadNormalized(doi);if(disk)return disk;}
    if(!opts.refresh&&opts.reparseRaw){const raw=await loadRawArticle(doi);if(raw)return raw;}
    if (doi.startsWith('10.1145/')) return jobs.has(doi) ? advanceAcm(doi, jobs) : startAcm(doi, jobs);
    const page=await web.newPage();
    try{let navError=''; const direct=apsDirectUrl(doi); const canonical=opts.ignoreCanonical?'':await loadCanonical(doi); const startUrl=direct||canonical||('https://doi.org/'+doi); try{await page.goto(startUrl,{waitUntil:'domcontentloaded',timeout:18000});}catch(e){navError=String(e);} await page.waitForTimeout(opts.pageWaitMs??900); if(/linkinghub\.elsevier\.com/i.test(page.url())){await waitSemanticReady(page,{urlIncludes:'sciencedirect.com/science/article',selector:'body',minText:1,timeoutMs:5000,pollMs:120});}
      let kind=publisherOf(page.url());
      {const gate=await inspectGate(page); if(gate)return {...gate,doi,publisher:kind,navError};}
      if(kind==='oup'){let ready=await waitSemanticReady(page,{selector:'.article-body',minText:1000,timeoutMs:2500,pollMs:150}); if(ready.status!=='ready'){const cleanUrl=page.url().replace(/[?#].*$/,''); if(cleanUrl){try{await page.goto(cleanUrl,{waitUntil:'domcontentloaded',timeout:15000});}catch(e){navError+=(navError?' | ':'')+String(e);} await waitSemanticReady(page,{selector:'.article-body',minText:1000,timeoutMs:7000,pollMs:150}); kind=publisherOf(page.url());}}}
      if(!['wiley','springer','nature','ieee','acs','rsc','aip','iop','aaas','plos','frontiers','sciencedirect','cambridge','aps','oup','mdpi'].includes(kind))return {status:'unsupported-publisher',doi,resolvedUrl:page.url(),publisher:kind,navError};
      const article=await parseHtmlSettled(page,kind,doi); article.representation='publisher-html'; if(article.status==='ok')cache.set(doi,article); await saveCanonical(doi,article.resolvedUrl||page.url(),kind); if(opts.keepRaw)await saveRawSnapshot(page,article); await saveNormalized(article); return annotateAccess(article);
    }finally{await page.close().catch(()=>{});}};
  // Restart the shared profile headed and show url (a publisher or institution
  // sign-in, or a bot check) to a person. Afterwards call setHeadless(true).
  const openSignIn=async(url)=>{if(!url)throw new Error('openSignIn(url) needs the page to show, for example the resolvedUrl of a result.'); await web.setHeadless(false); const page=await web.newPage(); await page.goto(String(url),{waitUntil:'domcontentloaded'}).catch(()=>{}); return {status:'sign-in-open',url:page.url(),next:'After the person finishes, call setHeadless(true).'};};
  Object.assign(web,{openSignIn,fetch:fetchArticle,poll:pollArticle,fetchMany,submitMany,pollBatch,collectBatch,cancelBatch,supportedPublishers:['wiley','springer','nature','ieee','acm','acs','rsc','aip','iop','aaas','plos','frontiers','sciencedirect','cambridge','aps','oup','mdpi']});
  return web;
}
