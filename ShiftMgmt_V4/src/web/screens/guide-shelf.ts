import { checkGuide, escapeGuide as esc, type GuideInfo, type PresetId } from "../../shared/domain/guide";
import { original } from "./guide-library";
import { catalog } from "./guide-books";
import { icon,PerformanceGuide } from "./performance-guide";
import { emptyChapter, GuideEditor, newKey } from "./guide-editor";

export class GuideShelf {
  private editor?:GuideEditor;
  private reader=new PerformanceGuide();
  private destroyed=false;
  private ticket=0;
  private items:GuideInfo[]=[];
  private user="";
  private error:HTMLElement;
  private search:HTMLInputElement;
  constructor(private slot:HTMLElement) {
    slot.innerHTML=`<div class="gd-library"><div class="gd-line">
      <input type="search" aria-label="가이드 찾기" placeholder="가이드 이름이나 업무 검색">
      <button class="gd-primary">${icon("add")}새 가이드</button></div>
      <div role="status"></div><div class="gd-books"></div></div>`;
    this.search=slot.querySelector("input")!;
    this.error=slot.querySelector("[role=status]")!;
    this.search.oninput=()=>this.display();
    slot.querySelector("button")!.onclick=()=>void this.open();
  }
  destroy(){this.destroyed=true;this.ticket++;this.reader.close();this.editor?.dispose();}
  async refresh(){
    const request=++this.ticket;
    try{
      const [session,result]=await Promise.all([window.appBridge!.getSession(),window.appBridge!.listGuides()]);
      if(request!==this.ticket)return;
      if(!session.ok||!session.data||!result.ok)throw new Error(!result.ok?result.message:"관리자 로그인을 확인하세요.");
      this.user=session.data.userId;
      this.items=result.data;
      this.error.textContent="";
      this.display();
    }catch(e){
      this.error.textContent=(e as Error).message;
      const retry=document.createElement("button");retry.textContent="다시 시도";
      retry.onclick=()=>void this.refresh();this.error.append(retry);
    }
  }
  private display(){
    const books=this.slot.querySelector<HTMLElement>(".gd-books")!;
    books.replaceChildren();
    for(const {id,title,hint,icon:symbol} of catalog(this.items,this.search.value)){
      const button=document.createElement("button");
      button.dataset.book=id;
      button.setAttribute("aria-haspopup","dialog");
      button.innerHTML=`${icon(symbol)}<span><b>${esc(title)}</b><small>${esc(hint)}</small></span>${icon("chevron_right")}`;
      button.onclick=()=>this.read(id);
      books.append(button);
    }
    if(!books.children.length)books.textContent="일치하는 가이드가 없습니다. 다른 이름으로 검색하세요.";
  }
  private read(id:string,key="start"){
    if(!this.destroyed)void this.reader.open(key,id,(section,topic)=>void this.open(section,topic));
  }
  private async open(id?:string,key?:string){
    if(!this.user)return;
    const request=++this.ticket;
    this.error.textContent="";
    try{
      this.editor?.dispose();
      if(!id){
        const doc=checkGuide({id:"custom-"+newKey(),title:"새 가이드",font:"Pretendard",size:16,chapters:[emptyChapter()]});
        this.editor=new GuideEditor(doc,{current:null,history:[]},this.user,()=>void this.refresh());
        return;
      }
      const result=await window.appBridge!.readGuide(id);
      if(request!==this.ticket)return;
      if(!result.ok)throw new Error(result.message);
      const doc=result.data.current?checkGuide(result.data.current.doc):await original(id as PresetId);
      if (request!==this.ticket) return;
      this.editor=new GuideEditor(doc,result.data,this.user,()=>void this.refresh(),key?{key,back:topic=>this.read(id,topic)}:undefined);
    }catch(e){this.error.textContent=(e as Error).message;}
  }
}
