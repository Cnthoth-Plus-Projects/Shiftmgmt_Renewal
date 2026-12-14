import { type GuideDoc,type GuideData,type GuideFont,type PresetId,checkGuide,guideSize,guideLimit,
  renderParts,guideText,fonts,escapeGuide as esc } from "../../shared/domain/guide";
import { captureParts,library as libraryNames,original,showFormats } from "./guide-library";
import { PerformanceGuide,download,downloadPdf,icon,makeDialog } from "./performance-guide";
import { GuideFormat,fontOptions,formatBar } from "./guide-format";

export const newKey=()=>crypto.randomUUID().replaceAll("-","").slice(0,16);
export const emptyChapter=()=>({key:newKey(),label:"새 주제",body:[{tag:"h3",children:["제목을 입력하세요"]},{tag:"p",children:["여기에 내용을 입력하세요."]}]});
const time=(iso:string)=>new Date(iso).toLocaleString("ko-KR",{dateStyle:"short",timeStyle:"short"});
const panelHtml=`
<header class="gd-bar"><span class="gd-tag">편집</span>
  <input id="gd-title" maxlength="70" aria-label="가이드 제목" placeholder="가이드 제목">
  <button data-act="history" title="변경 이력">${icon("history")}<span>변경 이력</span></button>
  <button data-act="preview" title="미리보기">${icon("visibility")}<span>미리보기</span></button>
  <button data-act="pdf">${icon("download")}PDF 저장</button>
  <button data-act="save" class="gd-primary">${icon("save")}저장</button>
  <button data-act="close" aria-label="편집기 닫기" class="gd-quiet">${icon("close")}</button>
</header>
<div class="gd-editor-main">
  <aside class="gd-rail">
    <div class="gd-line"><strong>목차</strong><button data-act="add" class="gd-tint">${icon("add")}주제 추가</button></div>
    <nav aria-label="편집할 주제"></nav>
    <div class="gd-move">
      <button data-act="up" title="위로 이동" aria-label="위로 이동">${icon("arrow_upward")}</button>
      <button data-act="down" title="아래로 이동" aria-label="아래로 이동">${icon("arrow_downward")}</button>
      <button data-act="clone" title="주제 복제" aria-label="주제 복제">${icon("content_copy")}</button>
      <button data-act="delete" title="주제 삭제" aria-label="주제 삭제">${icon("delete")}</button>
    </div>
    <button data-act="options">${icon("tune")}문서 설정</button>
    <button data-act="portable">${icon("drive_file_move")}파일 가져오기·내보내기</button>
    <button data-act="help" class="gd-quiet">${icon("help")}편집 방법</button>
  </aside>
  <section class="gd-writing">
    <div class="gd-tools" role="toolbar" aria-label="글과 문단 서식">${formatBar}</div>
    <div class="gd-page-scroll"><div class="gd-page-card">
      <div class="gd-subject"><span></span><input id="gd-label" maxlength="50" aria-label="주제 이름" placeholder="목차에 표시할 이름"></div>
      <article class="pg-sheet"><section class="gd-prose" contenteditable="true" role="textbox" aria-label="가이드 본문" aria-multiline="true" spellcheck="false"></section></article>
    </div></div>
  </section>
</div>
<footer class="gd-bar"><span class="gd-status" role="status"></span>
  <span id="gd-count"></span><input id="gd-note" maxlength="100" placeholder="무엇을 고쳤나요? (선택)" aria-label="변경 메모"></footer>`;

export class GuideEditor {
  private box=makeDialog("가이드 편집기","gd-editor");
  private abort=new AbortController();
  private reader=new PerformanceGuide();
  private extra?:HTMLDialogElement;
  private doc: GuideDoc;
  private saved:string;
  private index=0;
  private undo:string[]=[];
  private redo:string[]=[];
  private last:string;
  private lastTyped=0;
  private paper:HTMLElement;
  private toolbar:GuideFormat;
  private dirty=false;
  private saving=false;
  private key:string;
  private timer=0;
  private draftAvailable=false;
  private q=<T extends HTMLElement=HTMLInputElement>(selector:string)=>this.box.querySelector<T>(selector)!;
  private btn=(act:string)=>this.q<HTMLButtonElement>(`[data-act="${act}"]`);
  private tell=(text:string)=>{this.q(".gd-status").textContent=text;};
  constructor(doc:GuideDoc,private data:GuideData,user:string,private onSaved:()=>void,selection?:{key:string;back:(key:string)=>void}) {
    this.doc=doc;
    if(selection){
      this.index=Math.max(0,doc.chapters.findIndex(c=>c.key===selection.key));
      this.box.addEventListener("close",()=>selection.back(this.doc.chapters[this.index].key),{once:true});
    }
    this.saved=this.last=JSON.stringify(doc);
    this.key="guide-draft-v1/"+user+"/"+doc.id;
    this.box.innerHTML=panelHtml;
    this.paper=this.q(".gd-prose");
    this.toolbar=new GuideFormat(this.paper,this.q(".gd-tools"),typing=>this.update(typing),this.tell,
      act=>act==="find"?this.find():this.travel(act==="redo"),this.abort.signal);
    this.box.addEventListener("cancel",e=>{e.preventDefault();this.requestClose();});
    this.box.addEventListener("close",()=>this.dispose(),{once:true});
    this.box.onkeydown=e=>{
      if(e.isComposing||!(e.ctrlKey||e.metaKey))return;
      const k=e.key.toLowerCase();
      if(["s","p","h","z","y"].includes(k)){
        e.preventDefault();
        if(k==="s")void this.save();
        else if(k==="p")this.preview();
        else if(k==="h")this.find();
        else this.travel(k==="y"||e.shiftKey);
      }
    };
    this.q("#gd-title").oninput=()=>{this.doc.title=this.q("#gd-title").value;this.update(true);};
    this.q("#gd-label").oninput=()=>{
      this.doc.chapters[this.index].label=this.q("#gd-label").value;
      this.toc();this.update(true);
    };
    this.q("#gd-label").onchange=()=>this.toolbar.reset(this.doc.chapters);
    const acts:Record<string,()=>void>={
      save:()=>void this.save(),close:()=>this.requestClose(),preview:()=>this.preview(),
      pdf:()=>this.withDoc(doc=>void downloadPdf(doc,this.btn("pdf"),this.q(".gd-status"))),
      up:()=>this.move(-1),down:()=>this.move(1),add:()=>this.add(false),clone:()=>this.add(true),
      delete:()=>this.remove(),options:()=>this.options(),history:()=>this.history(),portable:()=>this.portable(),
      help:async()=>{
        const doc=await original("editing");
        if (this.box.open) this.reader.preview(doc,"");
      }
    };
    for(const [key,fn] of Object.entries(acts))this.btn(key).onclick=fn;
    this.paint(); this.box.showModal();
    this.tell("종이에 직접 입력하세요. 글을 드래그하면 선택한 부분만 꾸밀 수 있습니다.");
    this.resume();
  }
  private toc(){
    this.q("nav").innerHTML=this.doc.chapters.map((c,i)=>
      `<button aria-current="${i===this.index?"step":"false"}"><span>${String(i+1).padStart(2,"0")}</span>${esc(c.label||"이름 없음")}</button>`).join("");
    this.q("nav").querySelectorAll("button").forEach((btn,i)=>btn.onclick=()=>{
      this.index=i;this.lastTyped=0;this.paint();this.q("nav button[aria-current=step]").focus({preventScroll:true});
    });
  }
  private paint() {
    this.index=Math.min(this.index,this.doc.chapters.length-1);
    const c=this.doc.chapters[this.index];
    this.toc();
    this.q("#gd-title").value=this.doc.title;
    this.q("#gd-label").value=c.label;
    this.q(".gd-subject span").textContent=String(this.index+1).padStart(2,"0");
    this.paper.dataset.key=c.key;
    this.paper.innerHTML=renderParts(c.body);
    showFormats(this.paper);
    const sheet=this.q(".pg-sheet");
    sheet.style.fontFamily=this.doc.font;sheet.style.fontSize=this.doc.size+"px";
    this.q(".gd-page-scroll").scrollTop=0;
    this.toolbar.reset(this.doc.chapters);
    this.btn("up").disabled=this.index===0;
    this.btn("down").disabled=this.index===this.doc.chapters.length-1;
    this.btn("delete").disabled=this.doc.chapters.length===1;
    this.q("nav button[aria-current=step]").scrollIntoView({block:"nearest"});
    this.counts();
  }
  private counts(){
    this.q("#gd-count").textContent=`${this.doc.chapters.length}개 주제 · ${Math.ceil(guideSize(this.doc)/1024)} KB`;
    this.q("[data-command=undo]").disabled=!this.undo.length;
    this.q("[data-command=redo]").disabled=!this.redo.length;
  }
  private update(typing=false,paint=false){
    if(!paint)this.doc.chapters[this.index].body=captureParts(this.paper);
    const value=JSON.stringify(this.doc);
    if(this.last===value)return;
    const now=Date.now();
    if(!typing||now-this.lastTyped>500)this.undo.push(this.last);
    this.lastTyped=typing?now:0;
    if(this.undo.length>35)this.undo.shift();
    this.redo=[];
    this.last=value;
    this.markDirty();
    if(paint)this.paint();
  }
  private markDirty(){
    this.dirty=this.last!==this.saved;
    this.counts();
    this.tell(this.dirty?"편집 중 · ‘저장’을 누르면 업무 화면에 반영됩니다.":"마지막 저장과 같습니다.");
    if(guideSize(this.doc)>guideLimit)this.tell("용량을 초과했습니다. 그림을 줄이거나 주제를 다른 가이드로 옮기세요.");
    clearTimeout(this.timer);
    this.timer=window.setTimeout(()=>this.draft(),600);
  }
  private draft(){
    try{
      if(this.dirty)sessionStorage.setItem(this.key,JSON.stringify({doc:this.doc,version:this.data.current?.version??0}));
      else sessionStorage.removeItem(this.key);
      this.draftAvailable=this.dirty;
    }catch{this.draftAvailable=false;this.tell("임시 보관 공간이 부족합니다. 저장하거나 파일로 내보내세요.");}
  }
  private resume(){
    try{
      const stored=sessionStorage.getItem(this.key);
      if(!stored)return;
      const draft=JSON.parse(stored);
      const doc=checkGuide(draft.doc);
      if(doc.id!==this.doc.id)return;
      const stale=draft.version!==(this.data.current?.version??0);
      const popup=this.popup("저장 전 원고가 있습니다",`<p>${stale?"다른 창에서 최신본을 저장했습니다. 임시 원고는 파일로 보관할 수 있습니다.":"이 탭에서 작성한 임시 원고를 이어서 편집하시겠어요?"}</p>
        <button id="gd-resume" class="gd-primary">${stale?"임시 원고 내보내기":"이어서 편집"}</button><button id="gd-drop">임시 원고 버리기</button>`);
      popup.querySelector<HTMLButtonElement>("#gd-resume")!.onclick=()=>{
        if(stale)this.exportJson(doc);else this.replace(doc);
        popup.close();
      };
      popup.querySelector<HTMLButtonElement>("#gd-drop")!.onclick=()=>{sessionStorage.removeItem(this.key);popup.close();};
    }catch{this.tell("임시 원고를 읽지 못해 마지막 저장본을 열었습니다.");}
  }
  private travel(forward:boolean){
    const source=forward?this.redo:this.undo;
    const value=source.pop();if(!value)return;
    (forward?this.undo:this.redo).push(this.last);
    this.doc=JSON.parse(value);this.last=value;this.lastTyped=0;
    this.paint();this.markDirty();
  }
  private replace(doc:GuideDoc){
    this.doc=structuredClone(doc);this.index=0;this.update(false,true);this.paint();
    this.tell("편집기에 불러왔습니다. 확인한 뒤 ‘저장’을 누르세요.");
  }
  private move(delta:number){
    const item=this.doc.chapters.splice(this.index,1)[0];
    this.index+=delta;this.doc.chapters.splice(this.index,0,item);
    this.update(false,true);
  }
  private add(clone:boolean){
    if(this.doc.chapters.length>=40)return this.tell("한 가이드에 최대 40개 주제를 담을 수 있습니다.");
    const item=clone?structuredClone(this.doc.chapters[this.index]):emptyChapter();
    if(clone){item.key=newKey();item.label=item.label.slice(0,46)+" 복사";}
    this.doc.chapters.splice(++this.index,0,item);
    this.update(false,true);this.q("#gd-label").select();
  }
  private remove(){
    const target=this.doc.chapters[this.index];
    if(this.doc.chapters.some(c=>c!==target&&JSON.stringify(c.body).includes('"to":"'+target.key+'"'))){
      this.tell("다른 주제에서 이곳으로 연결됩니다. 먼저 해당 글을 선택하고 ‘주제 연결 → 연결 해제’를 누르세요.");return;
    }
    const box=this.popup("주제 삭제",`<p>‘${esc(target.label)}’을 목차에서 지울까요? 실행 취소로 되돌릴 수 있습니다.</p><button id="gd-remove">주제 삭제</button>`);
    box.querySelector<HTMLButtonElement>("#gd-remove")!.onclick=()=>{
      this.doc.chapters.splice(this.index,1);this.update(false,true);box.close();
    };
  }
  private withDoc(fn:(doc:GuideDoc)=>void){
    try{fn(checkGuide(this.doc));}catch(error){this.tell((error as Error).message);}
  }
  private preview(){
    this.withDoc(doc=>this.reader.preview(doc,doc.chapters[this.index].key));
  }
  private async save(close=false){
    if(this.saving)return;
    this.saving=true;
    this.btn("save").disabled=true;
    try{
      const snapshot=this.last;
      const doc=checkGuide(this.doc);
      this.tell("저장 중…");
      const result=await window.appBridge!.saveGuide({doc,version:this.data.current?.version??0,note:this.q("#gd-note").value});
      if(!result.ok)throw new Error(result.message);
      this.data=result.data;
      this.saved=snapshot;this.dirty=this.last!==snapshot;
      this.q("#gd-note").value="";
      clearTimeout(this.timer);this.draft();this.onSaved();
      this.tell(this.dirty?"저장 중 추가로 편집했습니다. 한 번 더 저장하세요.":`${this.data.current!.version}판 저장 완료 · 화면 도움말과 PDF에 반영했습니다.`);
      if(close&&!this.dirty)this.box.close();
    }catch(e){this.tell((e as Error).message);}
    finally{this.saving=false;this.btn("save").disabled=false;}
  }
  private popup(name:string,html:string){
    this.extra?.close();
    const modal=this.extra=makeDialog(name,"gd-sub");
    modal.innerHTML=`<header class="gd-bar"><h2>${name}</h2><button aria-label="닫기">${icon("close")}</button></header>
      <div class="gd-popup-content">${html}<p role="status"></p></div>`;
    modal.querySelector("button")!.onclick=()=>modal.close();
    modal.showModal();
    return modal;
  }
  private options(){
    const modal=this.popup("문서 설정",`<p>전체 주제에 적용합니다. 따로 꾸민 글자는 선택한 서식을 유지합니다.</p>
      <div class="gd-line"><label>기본 글꼴 <select>${fontOptions}</select></label>
      <label>기본 크기 <input type="number" min="10" max="56" step="1"> px</label></div>
      <button class="gd-primary">전체 주제에 적용</button>`);
    const family=modal.querySelector("select")!,size=modal.querySelector("input")!;
    family.value=this.doc.font;size.value=String(this.doc.size);
    modal.querySelector<HTMLButtonElement>(".gd-primary")!.onclick=()=>{
      if(!size.value||!size.reportValidity()){size.focus();return;}
      this.doc.font=family.value as GuideFont;this.doc.size=Number(size.value);
      this.update(false,true);modal.close();
    };
  }
  private find(){
    const modal=this.popup("찾아 바꾸기",`<p>현재 가이드 모든 주제의 본문과 제목에서 바꿉니다. 다른 서식에 걸친 단어는 직접 고쳐 주세요.</p>
      <input aria-label="찾을 말" placeholder="찾을 말"><input aria-label="바꿀 말" placeholder="바꿀 말">
      <button class="gd-primary">모두 바꾸기</button>`);
    const [before,after]=Array.from(modal.querySelectorAll("input"));
    before.focus();
    modal.querySelector<HTMLButtonElement>(".gd-primary")!.onclick=()=>{
      if(!before.value)return before.focus();
      let count=0;
      const swap=(s:string)=>s.replaceAll(before.value,()=>{count++;return after.value;});
      const visit=(body:GuideDoc["chapters"][number]["body"])=>body.forEach((n,i)=>{
        if(typeof n==="string")body[i]=swap(n);
        else if(n.children)visit(n.children);
      });
      if(after.value.length>120)return void(modal.querySelector<HTMLElement>("[role=status]")!.textContent="바꿀 말을 120자 이내로 줄이세요.");
      const next=structuredClone(this.doc);
      next.title=swap(next.title);
      for(const c of next.chapters){c.label=swap(c.label);visit(c.body);}
      if(!count)return void(modal.querySelector<HTMLElement>("[role=status]")!.textContent="일치하는 말이 없습니다.");
      try{this.doc=checkGuide(next);}catch(e){modal.querySelector<HTMLElement>("[role=status]")!.textContent=(e as Error).message;return;}
      this.update(false,true);modal.close();this.tell(`${count}곳을 바꿨습니다. 실행 취소로 되돌릴 수 있습니다.`);
    };
  }
  private history(){
    const builtin=this.doc.id in libraryNames;
    const modal=this.popup("변경 이력",`<p>최근 15개 저장본입니다. 이전 원고를 불러와도 ‘저장’ 전에는 다른 화면에 반영되지 않습니다.</p>
      <div class="gd-revisions">${this.data.history.map(row=>`<section>
        <div><b>${row.version}판 · ${esc(row.author)}</b><small>${time(row.edited)}</small><span>${esc(row.note||row.title)}</span></div>
        <button data-view="${row.version}">보기</button><button data-diff="${row.version}">비교</button><button data-load="${row.version}">불러오기</button></section>`).join("")}
        ${builtin?'<section><b>프로그램 기본 원고</b><button data-view="0">보기</button><button data-load="0">불러오기</button></section>':""}
      </div>`);
    modal.querySelectorAll<HTMLButtonElement>("[data-load],[data-view],[data-diff]").forEach(btn=>btn.onclick=async()=>{
      const version=Number(btn.dataset.view??btn.dataset.load??btn.dataset.diff);
      try{
        let doc:GuideDoc;
        if(version===0)doc=await original(this.doc.id as PresetId);
        else{
          const result=await window.appBridge!.readGuide(this.doc.id,version);
          if(!modal.open)return;
          if(!result.ok)throw new Error(result.message);
          doc=checkGuide(result.data.current?.doc);
        }
        if(!modal.open)return;
        if(btn.dataset.diff!==undefined)this.compare(doc,version);
        else if(btn.dataset.view!==undefined)this.reader.preview(doc,"");
        else{
          this.replace(doc);this.q("#gd-note").value=version?`${version}판에서 복원`:"기본 원고 복원";
          modal.close();
        }
      }catch(e){modal.querySelector<HTMLElement>("[role=status]")!.textContent=(e as Error).message;}
    });
  }
  private compare(old:GuideDoc,version:number){
    const current=this.doc;
    const changes:string[]=[];
    const pair=(label:string,from:string,to:string)=>{
      changes.push(`<section><strong>${esc(label)}</strong><del>${esc(from||"없음")}</del><ins>${esc(to||"없음")}</ins></section>`);
    };
    const summary=(d:GuideDoc)=>d.title+" · "+fonts[d.font]+" "+d.size+"px";
    if(summary(old)!==summary(current))pair("문서 설정",summary(old),summary(current));
    for(const key of new Set([...old.chapters,...current.chapters].map(c=>c.key))){
      const a=old.chapters.find(c=>c.key===key),b=current.chapters.find(c=>c.key===key);
      const oldPos=a?old.chapters.indexOf(a)+1:0,newPos=b?current.chapters.indexOf(b)+1:0;
      if(JSON.stringify(a)===JSON.stringify(b)&&oldPos===newPos)continue;
      const before=a?guideText(a.body).replace(/\s+/g," "):"",after=b?guideText(b.body).replace(/\s+/g," "):"";
      if(a?.label!==b?.label||oldPos!==newPos)pair("목차",a?oldPos+" · "+a.label:"",b?newPos+" · "+b.label:"");
      if(before===after){
        if(JSON.stringify(a?.body)!==JSON.stringify(b?.body))changes.push(`<p>${esc(b?.label??"")} · 서식, 그림 또는 연결이 변경됐습니다.</p>`);
        continue;
      }
      let i=0;
      while(i<Math.min(before.length,after.length)&&before[i]===after[i])i++;
      const excerpt=(text:string)=>(i>35?"…":"")+text.slice(Math.max(0,i-35),i+125)+(text.length>i+125?"…":"");
      pair((a?.label??b!.label)+" · 처음 달라진 부분",excerpt(before),excerpt(after));
    }
    const box=makeDialog("저장본 비교","gd-sub");
    box.innerHTML=`<header class="gd-bar"><h2>${version}판과 현재 원고 비교</h2><button>닫기</button></header>
      <div class="gd-popup-content gd-diff">${changes.length?changes.join(""):"변경된 내용이 없습니다."}</div>`;
    const close=()=>box.close();
    const history=this.extra;
    history?.addEventListener("close",close,{once:true});
    box.addEventListener("close",()=>history?.removeEventListener("close",close),{once:true});
    box.querySelector("button")!.onclick=close;box.showModal();
  }
  private exportJson(doc:GuideDoc) {
    download(new Blob([JSON.stringify(doc)],{type:"application/json"}),doc.title+".guide.json");
  }
  private portable(){
    const modal=this.popup("가이드 파일 이동",`<p>다른 PC에서 편집하려면 원고 파일을 보내세요. 읽기만 할 분에게는 PDF를 전달하세요.</p>
      <button class="gd-primary">파일로 내보내기</button><hr>
      <p>가져온 내용은 지금 편집 중인 가이드에 들어갑니다. 미리보기로 확인한 뒤 저장하세요.</p>
      <label>원고 가져오기 <input type="file" accept=".json"></label>`);
    modal.querySelector<HTMLButtonElement>(".gd-primary")!.onclick=()=>{modal.close();this.withDoc(doc=>this.exportJson(doc));};
    const input=modal.querySelector("input")!;
    input.onchange=async()=>{
      const file=input.files?.[0];
      if(!file)return;
      try{
        if(file.size>guideLimit)throw new Error("파일이 너무 큽니다. 가이드에서 내보낸 원고를 선택하세요.");
        const doc=checkGuide(JSON.parse(await file.text()));
        if(!modal.open)return;
        this.replace({...doc,id:this.doc.id});modal.close();
      }catch(e){
        modal.querySelector<HTMLElement>("[role=status]")!.textContent=e instanceof SyntaxError?"올바른 가이드 파일을 선택하세요.":(e as Error).message;
        input.value="";
      }
    };
  }
  private requestClose(){
    if(this.saving)return;
    if(!this.dirty){this.box.close();return;}
    clearTimeout(this.timer);this.draft();
    const keep=this.draftAvailable&&(this.data.current!==null||this.doc.id in libraryNames);
    const modal=this.popup("편집을 마칠까요?",`<p>저장하지 않은 변경 내용이 있습니다.${keep?" 임시 보관한 원고는 이 탭에서 다시 열 수 있습니다.":""}</p>
      <button id="gd-end" class="gd-primary">저장 후 닫기</button>${keep?'<button id="gd-keep">임시 보관 후 닫기</button>':""}
      <button id="gd-discard">변경 버리기</button><button id="gd-continue">계속 편집</button>`);
    modal.querySelector<HTMLButtonElement>("#gd-end")!.onclick=()=>{modal.close();void this.save(true);};
    if(keep)modal.querySelector<HTMLButtonElement>("#gd-keep")!.onclick=()=>{modal.close();this.box.close();};
    modal.querySelector<HTMLButtonElement>("#gd-discard")!.onclick=()=>{this.dirty=false;this.draft();modal.close();this.box.close();};
    modal.querySelector<HTMLButtonElement>("#gd-continue")!.onclick=()=>modal.close();
  }
  dispose(){
    this.abort.abort();clearTimeout(this.timer);this.extra?.close();this.reader.close();
    if(this.box.open)this.box.close();
  }
}
