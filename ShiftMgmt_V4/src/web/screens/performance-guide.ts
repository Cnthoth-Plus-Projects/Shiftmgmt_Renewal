import { bookFor,catalog,printableBook,searchText,sectionTitle } from "./guide-books";
import { checkGuide, escapeGuide as esc, guideSheet, guideText, type GuideDoc, type PresetId } from "../../shared/domain/guide";
import { library, original, showFormats } from "./guide-library";

export const icon=(name:string)=>`<span class="material-symbols-outlined" aria-hidden="true">${name}</span>`;
export function download(blob:Blob, name:string){
  const link=document.createElement("a");
  link.href=URL.createObjectURL(blob);
  link.download=Array.from(name.replace(/[\\/:*?"<>|]/g,"_"),c=>c.charCodeAt(0)<32?"_":c).join("");
  link.click();
  setTimeout(()=>URL.revokeObjectURL(link.href),30000);
}
export async function downloadPdf(doc:GuideDoc,button:HTMLButtonElement,status:HTMLElement){
  if(button.disabled)return;
  button.disabled=true;
  status.textContent="현재 원고로 PDF를 만들고 있습니다…";
  try{
    const result=await window.appBridge!.exportGuidePdf(checkGuide(doc));
    if(!result.ok)throw new Error(result.message);
    if(!button.isConnected)return;
    const bytes=Uint8Array.from(atob(result.data),char=>char.charCodeAt(0));
    if(String.fromCharCode(...bytes.slice(0,5))!=="%PDF-")throw new Error("파일을 만들지 못했습니다.");
    download(new Blob([bytes],{type:"application/pdf"}),doc.title+".pdf");
    status.textContent="저장한 PDF는 다운로드 목록(Ctrl+J)에서 확인하세요.";
  }catch(err){
    status.textContent=(err instanceof Error?err.message:"PDF 생성에 실패했습니다.")+" 인쇄에서 ‘PDF로 저장’도 가능합니다.";
  }finally{button.disabled=false;}
}

function printGuide(doc:GuideDoc){
  const pages=document.createElement("div");
  pages.className="gd-print";
  pages.innerHTML=doc.chapters.map((_,i)=>guideSheet(doc,i)).join("");
  showFormats(pages);
  document.body.append(pages);
  try{ window.print(); } finally {pages.remove();}
}

export function makeDialog(label:string,style:string) {
  const box=document.createElement("dialog");
  box.className="gd-panel "+style;
  box.setAttribute("aria-label",label);
  document.body.append(box);
  box.addEventListener("close",()=>box.remove(),{once:true});
  return box;
}

export type EditSection=(id:string,key:string)=>void;
export class PerformanceGuide {
  private current?:HTMLDialogElement;
  close(){this.current?.close();this.current=undefined;}
  private async load(id:string){
    const result=await window.appBridge!.readGuide(id);
    if(!result.ok)throw new Error(result.message);
    if(result.data.current)return checkGuide(result.data.current.doc);
    if(!Object.hasOwn(library,id))throw new Error("가이드 목록을 새로 열어 주세요.");
    return original(id as PresetId);
  }
  async open(key="start",id="performance-intake",edit?:EditSection,single=false){
    this.close();
    const book=single?undefined:bookFor(id);
    const modal=this.current=makeDialog(book?.title??"가이드","gd-reader");
    modal.innerHTML='<div class="gd-message" role="status">가이드를 불러오는 중입니다…</div>';
    modal.showModal();
    try{
      const docs=await Promise.all((book?.sections??[id]).map(section=>this.load(section)));
      if(!modal.open)return;
      this.render(modal,docs,id,key,true,edit);
    }catch(err){
      if(!modal.open)return;
      modal.innerHTML=`<div class="gd-message">${esc(err instanceof Error?err.message:"저장한 가이드를 열지 못했습니다.")}
      <button type="button">다시 시도</button><button type="button">닫기</button></div>`;
      const [again,close]=Array.from(modal.querySelectorAll("button"));
      again.onclick=()=>void this.open(key,id,edit,single);
      close.onclick=()=>modal.close();
      if(book&&book.sections.length>1){
        const only=document.createElement("button");
        only.textContent="현재 단원만 열기";
        only.onclick=()=>void this.open(key,id,edit,true);
        close.before(only);
      }
    }
  }
  preview(doc:GuideDoc,key:string){
    this.close();
    const box=this.current=makeDialog(doc.title,"gd-reader");
    this.render(box,[doc],doc.id,key);
    box.showModal();
  }
  private async browse(box:HTMLDialogElement,edit?:EditSection){
    const list=makeDialog("모든 가이드","gd-sub");
    list.innerHTML='<header class="gd-bar"><h2>모든 가이드</h2><button>닫기</button></header><div class="gd-popup-content"><input type="search" aria-label="가이드 이름 검색" placeholder="가이드 이름이나 업무 검색"><div class="gd-catalog">불러오는 중…</div></div>';
    list.querySelector("button")!.onclick=()=>list.close();
    const dismiss=()=>list.close();
    box.addEventListener("close",dismiss,{once:true});
    list.addEventListener("close",()=>box.removeEventListener("close",dismiss),{once:true});
    list.showModal();
    const target=list.querySelector<HTMLElement>(".gd-catalog")!;
    const search=list.querySelector("input")!;
    search.focus();
    try{
      const result=await window.appBridge!.listGuides();
      if(!result.ok)throw new Error(result.message);
      const show=()=>{
        target.replaceChildren();
        for(const entry of catalog(result.data,search.value)){
          const button=document.createElement("button");
          button.innerHTML=`${icon(entry.icon)}<span><b>${esc(entry.title)}</b><small>${esc(entry.hint)}</small></span>`;
          button.onclick=()=>{list.close();void this.open("start",entry.id,edit);};
          target.append(button);
        }
        if(!target.children.length)target.textContent="검색어를 줄이거나 다른 이름을 입력하세요.";
      };
      search.oninput=show;show();
    }catch(e){target.textContent=(e as Error).message;}
  }
  private render(box:HTMLDialogElement,docs:GuideDoc[],id:string,key:string,published=false,edit?:EditSection){
    const grouped=docs.length>1;
    const title=grouped?bookFor(id)!.title:docs[0].title;
    box.setAttribute("aria-label",title);
    box.id="perf-writing-guide";
    box.innerHTML=`<header class="gd-bar"><h2>${icon("menu_book")}${esc(title)}</h2>
      ${edit?'<button id="gd-edit" class="gd-tint">'+icon("edit")+(grouped?"이 단원 편집":"편집")+'</button>':""}
      ${grouped?`<select id="gd-scope" aria-label="인쇄 및 PDF 범위">
        <option value="book">가이드 전체</option><option value="unit" ${edit?"":"selected"}>현재 단원</option></select>`:""}
      <button id="pg-print">${icon("print")}인쇄</button><button class="gd-primary" id="pg-save">${icon("download")}PDF 저장</button>
      <button class="gd-quiet" aria-label="닫기" id="pg-close">${icon("close")}</button></header>
      <div class="gd-reader-body"><aside class="gd-rail">
      <strong>목차</strong><input type="search" placeholder="목차와 본문 검색" aria-label="가이드 내용 검색">
      <nav aria-label="주제 목록"></nav><p hidden>다른 단어로 검색해 보세요.</p>
      ${published?'<button id="gd-all">모든 가이드</button>':""}</aside>
      <div id="pg-page" tabindex="0" role="region" aria-label="작성 방법"></div></div>
      <footer class="gd-bar"><span role="status" class="gd-status"></span>
      <button id="pg-prev">이전</button><button id="pg-next" class="gd-tint"></button></footer>`;
    const q=<T extends HTMLElement=HTMLButtonElement>(s:string)=>box.querySelector<T>(s)!;
    const status=q<HTMLElement>(".gd-status"),page=q<HTMLElement>("#pg-page"),nav=q<HTMLElement>("nav");
    const search=q<HTMLInputElement>("input");
    const topics=docs.flatMap(doc=>doc.chapters.map((c,sourceIndex)=>({doc,c,sourceIndex,
      text:searchText(doc.title+" "+c.label+" "+guideText(c.body))})));
    let index=0;
    const sections=new Map<GuideDoc,HTMLElement>();
    const buttons=topics.map(({doc,c,sourceIndex},i)=>{
      if(grouped&&!sourceIndex){
        const heading=document.createElement("h3");
        heading.textContent=sectionTitle(doc);
        sections.set(doc,heading);nav.append(heading);
      }
      const btn=document.createElement("button");
      btn.innerHTML=`<span>${String(i+1).padStart(2,"0")}</span>${esc(c.label)}`;
      btn.onclick=()=>select(i);
      nav.append(btn);
      return btn;
    });
    const filter=()=>{
      const term=searchText(search.value);
      buttons.forEach((b,i)=>b.hidden=!topics[i].text.includes(term));
      sections.forEach((h,doc)=>h.hidden=!topics.some((t,i)=>t.doc===doc&&!buttons[i].hidden));
      const first=buttons.findIndex(b=>!b.hidden);
      q(".gd-rail p").hidden=first>=0;
      return first;
    };
    const select=(i:number,focus=true)=>{
      if(buttons[i].hidden){search.value="";filter();}
      index=i;
      const {doc,sourceIndex}=topics[i];
      page.innerHTML=guideSheet(doc,sourceIndex,false,{number:i+1,total:topics.length});
      showFormats(page);
      page.scrollTop=0;
      if(focus)page.focus({preventScroll:true});
      buttons.forEach((b,j)=>b.setAttribute("aria-current",i===j?"step":"false"));
      buttons[i].scrollIntoView({block:"nearest",inline:"nearest"});
      status.textContent=`${index+1} / ${topics.length} 주제`;
      q("#pg-prev").disabled=!i;
      q("#pg-next").textContent=topics[i+1]?`다음 · ${topics[i+1].c.label}`:"닫기";
    };
    search.oninput=()=>{
      const first=filter();
      if(first>=0&&search.value)select(first,false);
    };
    page.onclick=e=>{
      const a=(e.target as Element).closest<HTMLAnchorElement>("a");
      if(!a)return;
      e.preventDefault();
      const pos=topics.findIndex(t=>t.doc===topics[index].doc&&"#chapter-"+t.c.key===a.hash);
      if(pos>=0)select(pos);
    };
    const output=(fn:(doc:GuideDoc)=>void)=>{
      const unit=topics[index].doc;
      try{
        fn(grouped&&q<HTMLSelectElement>("#gd-scope").value==="book"?printableBook(docs,title):unit);
      }catch(e){status.textContent=(e as Error).message+" 출력 범위를 ‘현재 단원’으로 바꿔 주세요.";}
    };
    q("#pg-close").onclick=()=>box.close();
    if(published)q("#gd-all").onclick=()=>void this.browse(box,edit);
    if(edit)q("#gd-edit").onclick=()=>{
      const {doc,c}=topics[index];
      this.close();edit(doc.id,c.key);
    };
    q("#pg-save").onclick=()=>output(doc=>void downloadPdf(doc,q("#pg-save"),status));
    q("#pg-print").onclick=()=>output(printGuide);
    q("#pg-prev").onclick=()=>select(index-1);
    q("#pg-next").onclick=()=>index===topics.length-1?box.close():select(index+1);
    const start=topics.findIndex(t=>t.doc.id===id&&t.c.key===key);
    select(start>=0?start:Math.max(0,topics.findIndex(t=>t.doc.id===id)),false);
    if(box.open)buttons[index].focus({preventScroll:true});
  }
}
