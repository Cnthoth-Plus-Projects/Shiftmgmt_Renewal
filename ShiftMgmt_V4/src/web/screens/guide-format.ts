import { fonts, type GuideChapter } from "../../shared/domain/guide";
import { icon } from "./performance-guide";

export const fontOptions=Object.entries(fonts).map(([f,name])=>`<option value="${f}">${name}</option>`).join("");
function tool(command:string,label:string,symbol:string) {
  return `<button data-command="${command}" aria-label="${label}" title="${label}">${icon(symbol)}</button>`;
}
export const formatBar=`
  ${tool("undo","실행 취소 (Ctrl+Z)","undo")}${tool("redo","다시 실행 (Ctrl+Y)","redo")}
  <span class="gd-div"></span>
  <select id="gd-block" aria-label="문단 종류"><option value="">문단</option><option value="h3">큰 제목</option><option value="h4">작은 제목</option><option value="p">본문</option><option value="blockquote">인용</option></select>
  <select id="gd-font" aria-label="글꼴"><option value="">글꼴</option>${fontOptions}</select>
  <select id="gd-size" aria-label="글자 크기"><option value="">크기</option>${Array.from({length:47},(_,i)=>`<option>${10+i}</option>`).join("")}</select>
  ${tool("bold","굵게 (Ctrl+B)","format_bold")}${tool("italic","기울임","format_italic")}${tool("underline","밑줄","format_underlined")}${tool("strikeThrough","취소선","strikethrough_s")}
  <label title="글자 색">${icon("format_color_text")}<input id="gd-ink" type="color" aria-label="글자 색" value="#154b8e"></label>
  <label title="형광펜">${icon("ink_highlighter")}<input id="gd-fill" type="color" aria-label="강조 배경색" value="#ffdf75"></label>
  ${tool("removeFormat","서식 지우기","format_clear")}<span class="gd-div"></span>
  ${tool("left","왼쪽 정렬","format_align_left")}${tool("center","가운데 정렬","format_align_center")}${tool("right","오른쪽 정렬","format_align_right")}
  ${tool("insertUnorderedList","글머리표","format_list_bulleted")}${tool("insertOrderedList","번호 매기기","format_list_numbered")}
  <select id="gd-table" aria-label="표 편집"><option value="">표</option><option value="table">표 넣기</option><option value="row">행 추가</option><option value="column">열 추가</option><option value="no-row">행 삭제</option><option value="no-column">열 삭제</option><option value="no-table">표 삭제</option></select>
  ${tool("image","사진 또는 화면 캡처 넣기","image")}
  <input type="file" id="gd-image" accept="image/jpeg,image/png,image/webp" hidden>
  <select id="gd-picture" aria-label="그림 조절" hidden><option value="">그림 크기</option><option value="25">25%</option><option value="50">50%</option><option value="75">75%</option><option value="100">100%</option><option value="delete">그림 삭제</option></select>
  <select id="gd-link" aria-label="다른 주제 연결"></select>
  ${tool("notice","안내 상자 넣기","lightbulb")}${tool("line","구분선","horizontal_rule")}
  ${tool("find","찾아 바꾸기","find_replace")}`;

export class GuideFormat {
  private range?:Range;
  private picture?:HTMLImageElement;
  private composer=false;
  constructor(private paper:HTMLElement,private bar:HTMLElement,private change:(typing?:boolean)=>void,private message:(text:string)=>void,
    private action:(key:string)=>void,signal:AbortSignal) {
    const field=<T extends HTMLElement=HTMLSelectElement>(id:string)=>bar.querySelector<T>("#gd-"+id)!;
    document.addEventListener("selectionchange",()=>{
      const sel=window.getSelection();
      if(sel?.rangeCount && paper.contains(sel.getRangeAt(0).commonAncestorContainer)) this.range=sel.getRangeAt(0).cloneRange();
    },{signal});
    bar.onmousedown=e=>{if((e.target as Element).closest("button"))e.preventDefault();};
    bar.onclick=e=>{
      const cmd=(e.target as Element).closest("button")?.dataset.command;
      if(!cmd)return;
      if(["undo","redo","find"].includes(cmd))return this.action(cmd);
      if(cmd==="image")return field<HTMLInputElement>("image").click();
      this.focus();
      if(cmd==="notice"||cmd==="line")this.insert(cmd==="line"?"<hr><p><br></p>":"<aside><strong>확인하세요</strong><p>여기에 안내를 입력하세요.</p></aside><p><br></p>");
      else if(["left","center","right"].includes(cmd))this.format("text-align",cmd);
      else if(["bold","italic","underline","strikeThrough","removeFormat"].includes(cmd))this.format("toggle",cmd);
      else{
        document.execCommand(cmd);
        this.change();
      }
    };
    for(const [id,key] of Object.entries({font:"font-family",size:"font-size",ink:"color",fill:"background-color"})){
      const input=field<HTMLInputElement|HTMLSelectElement>(id);
      input.onchange=()=>{
        if(input.type==="color") input.parentElement?.style.setProperty("--picked",input.value);
        if(input.value)this.format(key,input.value+(id==="size"?"px":""));
        if(input instanceof HTMLSelectElement)input.value="";
      };
    }
    field("block").onchange=()=>{
      const control=field("block");
      this.focus();
      document.execCommand("formatBlock",false,control.value);
      control.value="";this.change();
    };
    field("link").onchange=()=>{
      const link=field("link");
      if(!link.value)return;
      this.focus();
      if(link.value==="off")document.execCommand("unlink");
      else if(window.getSelection()?.isCollapsed) {
        const a=document.createElement("a");
        a.href="#chapter-"+link.value;
        a.textContent=link.selectedOptions[0].text;
        this.insert(a.outerHTML);
      }else document.execCommand("createLink",false,"#chapter-"+link.value);
      link.value="";this.change();
    };
    field("table").onchange=()=>{
      const select=field("table");
      this.focus();this.table(select.value);select.value="";
    };
    const upload=field<HTMLInputElement>("image");
    upload.onchange=()=>{
      const file=upload.files?.[0];upload.value="";
      if(file)void this.image(file);
    };
    field("picture").onchange=()=>{
      const select=field("picture");
      if(!this.picture)return;
      if(select.value==="delete"){this.picture.remove();this.selectPicture();}
      else this.picture.style.width=select.value+"%";
      select.value="";this.change();
    };
    paper.onclick=e=>{
      if((e.target as Element).closest("a"))e.preventDefault();
      this.selectPicture(e.target instanceof HTMLImageElement?e.target:undefined);
    };
    paper.onpaste=e=>{
      e.preventDefault();
      const file=e.clipboardData?.files[0];
      if(file)return void this.image(file);
      const text=e.clipboardData?.getData("text/plain");
      if(text)document.execCommand("insertText",false,text);
    };
    paper.ondrop=e=>e.preventDefault();
    paper.ondragover=e=>e.preventDefault();
    paper.onkeydown=e=>{
      if(e.isComposing||e.altKey||e.shiftKey||!(e.ctrlKey||e.metaKey))return;
      const cmd=({b:"bold",i:"italic",u:"underline"} as Record<string,string>)[e.key.toLowerCase()];
      if(cmd){e.preventDefault();this.format("toggle",cmd);}
    };
    paper.addEventListener("compositionstart",()=>{this.composer=true;});
    paper.addEventListener("compositionend",()=>{this.composer=false;this.change(true);});
    paper.oninput=e=>{if(!this.composer)this.change(["insertText","deleteContentBackward","deleteContentForward"].includes((e as InputEvent).inputType));};
  }
  reset(chapters: GuideChapter[]){
    this.range=undefined;this.selectPicture();
    const links=this.bar.querySelector<HTMLSelectElement>("#gd-link")!;
    links.replaceChildren(new Option("주제 연결",""),...chapters.map(c=>new Option(c.label,c.key)),new Option("연결 해제","off"));
  }
  private selectPicture(pic?:HTMLImageElement){
    this.picture?.classList.remove("gd-selected-image");
    this.picture=pic;
    pic?.classList.add("gd-selected-image");
    this.bar.querySelector<HTMLElement>("#gd-picture")!.hidden=!pic;
    if(pic)this.message("위 도구의 ‘그림 크기’에서 크기를 바꾸거나 삭제하세요.");
  }
  private focus(){
    const selection=window.getSelection()!;
    const range=this.range?.cloneRange();
    this.paper.focus({preventScroll:true});
    if(range && this.paper.contains(range.commonAncestorContainer)){
      selection.removeAllRanges();selection.addRange(range);
    }
    if(!selection.rangeCount || !this.paper.contains(selection.getRangeAt(0).commonAncestorContainer)){
      selection.selectAllChildren(this.paper);selection.collapseToEnd();
    }
    return selection.getRangeAt(0);
  }
  private format(property:string,value:string){
    const r=this.focus();
    const parent=r.startContainer instanceof Element?r.startContainer:r.startContainer.parentElement;
    const block=parent?.closest<HTMLElement>("p,li,h2,h3,h4,blockquote,td,th,caption,aside,div");
    if(r.collapsed && block && block!==this.paper && this.paper.contains(block) && property==="toggle"){
      r.selectNodeContents(block);
    }
    if(r.collapsed && block && block!==this.paper && this.paper.contains(block)&&property!=="toggle"){
      block.style.setProperty(property,value);this.change();return;
    }
    if(r.collapsed){this.message("꾸밀 글자를 먼저 드래그해 주세요.");return;}
    const walk=document.createTreeWalker(this.paper,NodeFilter.SHOW_TEXT);
    const segments:{node:Text;start:number;end:number}[]=[];
    while(walk.nextNode()){
      const node=walk.currentNode as Text;
      if(!r.intersectsNode(node)) continue;
      const start=r.startContainer===node?r.startOffset:0;
      const end=r.endContainer===node?r.endOffset:node.length;
      if(end>start)segments.push({node,start,end});
    }
    let first:Text|undefined,last:Text|undefined;
    for(const {node,start,end} of segments){
      if(property==="text-align"){
        node.parentElement?.closest<HTMLElement>("p,li,h2,h3,h4,td,th,div,aside")?.style.setProperty(property,value);
        continue;
      }
      if(end<node.length)node.splitText(end);
      const text=start?node.splitText(start):node;
      let span=text.parentElement!;
      if(span.localName!=="span"||span.childNodes.length!==1){
        span=document.createElement("span");text.before(span);span.append(text);
      }
      if(property==="toggle"){
        const style=getComputedStyle(span);
        if(value==="bold")span.style.fontWeight=Number(style.fontWeight)>=600?"400":"700";
        if(value==="italic")span.style.fontStyle=style.fontStyle==="italic"?"normal":"italic";
        if(value==="underline"||value==="strikeThrough"){
          const effect=value==="underline"?"underline":"line-through";
          const parts=new Set(style.textDecorationLine.split(" ").filter(x=>x!=="none"));
          if(parts.has(effect))parts.delete(effect);else parts.add(effect);
          span.style.textDecorationLine=Array.from(parts).join(" ")||"none";
        }
        if(value==="removeFormat"){
          span.removeAttribute("style");
          span.style.fontWeight="400";span.style.fontStyle="normal";
          span.style.fontFamily=this.paper.parentElement!.style.fontFamily;
          span.style.fontSize=this.paper.parentElement!.style.fontSize;
          span.style.color="#203853";span.style.backgroundColor="#ffffff";
        }
      }else span.style.setProperty(property,value);
      first??=text;last=text;
    }
    if(first&&last){
      r.setStart(first,0);r.setEnd(last,last.length);this.range=r.cloneRange();
    }
    this.change();
  }
  private insert(html:string){
    this.focus();
    document.execCommand("insertHTML",false,html);
    this.change();
  }
  private table(cmd:string){
    if(cmd==="table"){
      this.insert("<table><thead><tr><th>항목</th><th>작성 방법</th></tr></thead><tbody><tr><td>예시</td><td>내용 입력</td></tr><tr><td><br></td><td><br></td></tr></tbody></table><p><br></p>");
      return;
    }
    const start=this.focus().startContainer;
    const cell=(start instanceof Element?start:start.parentElement)?.closest<HTMLTableCellElement>("th,td");
    const table=cell?.closest("table"),row=cell?.parentElement as HTMLTableRowElement;
    if(!table||!cell||!this.paper.contains(table))return this.message("먼저 표 안에서 바꿀 칸을 눌러 주세요.");
    const index=cell.cellIndex;
    if(cmd==="row"){
      const added=table.insertRow(row.rowIndex+1);
      for(let i=0;i<row.cells.length;i++)added.insertCell().innerHTML="<br>";
    }else if(cmd==="column"){
      for(const line of Array.from(table.rows)){
        const col=document.createElement(line.cells[0]?.localName==="th"&&line.parentElement?.localName==="thead"?"th":"td");
        col.innerHTML="<br>";line.insertBefore(col,line.cells[index+1]??null);
      }
    }else if(cmd==="no-table"||(cmd==="no-row"&&table.rows.length===1)||(cmd==="no-column"&&row.cells.length===1))table.remove();
    else if(cmd==="no-row")row.remove();
    else if(cmd==="no-column")Array.from(table.rows).forEach(line=>line.cells[index]?.remove());
    this.change();
  }
  private async image(file:File){
    const paper=this.paper;
    const revision=paper.dataset.key;
    try{
      if(!["image/png","image/jpeg","image/webp"].includes(file.type)||file.size>12582912)throw new Error();
      const img=await createImageBitmap(file);
      const canvas=document.createElement("canvas");
      const ratio=Math.min(1,1250/img.width,1450/img.height);
      canvas.width=Math.round(img.width*ratio);canvas.height=Math.round(img.height*ratio);
      const ctx=canvas.getContext("2d")!;
      ctx.fillStyle="white";ctx.fillRect(0,0,canvas.width,canvas.height);
      ctx.drawImage(img,0,0,canvas.width,canvas.height);img.close();
      const data=canvas.toDataURL("image/jpeg",0.8);
      if(!paper.isConnected||revision!==paper.dataset.key)return;
      this.insert(`<img src="${data}" alt="가이드 예시"><p><br></p>`);
      this.message("그림을 누르면 크기를 바꿀 수 있습니다. 개인 정보가 없는지 확인하세요.");
    }catch{this.message("12MB 이하의 PNG, JPG, WebP 사진을 선택하세요.");}
  }
}
