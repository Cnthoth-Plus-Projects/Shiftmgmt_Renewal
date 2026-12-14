import { bookContentsKey,checkGuide,type GuideDoc,type GuideInfo,type Part,type PresetId } from "../../shared/domain/guide";
import { library } from "./guide-library";

// Keep each editable manuscript and its revisions under the original ID.
// The same catalog drives Settings and the help dialog.
export const books: {title:string;hint:string;icon:string;sections:PresetId[]}[]=[
  {title:"업무 준비",hint:"처음 시작하기 · 근무지 · 인력과 시급",icon:"badge",sections:["home","sites","workforce"]},
  {title:"근무표 작성·배포",hint:"근무표 만들기 · 근무 시뮬레이션 · 배포 이력",icon:"calendar_month",sections:["schedule-create","schedule-simulation","schedule-status"]},
  {title:"실적 관리",hint:"엑셀 작성 · 대체·연장근무 · 현장 회신",icon:"fact_check",sections:["performance-intake"]},
  {title:"수당·문서·보고",hint:"수당 검토 · 품의와 별첨 · 대시보드",icon:"calculate",sections:["allowance-calc","proposal-export","dashboard"]},
  {title:"시스템 운영",hint:"설정 · 백업과 복원 · 계정 · 활동 이력 · 가이드 편집",icon:"settings",sections:["operations","backup","user-mgmt","access-history","editing"]}
];
export const bookFor=(id:string)=>books.find(b=>b.sections.some(s=>s===id));
export const searchText=(s:string)=>s.replace(/\s/g,"").toLowerCase();
export function catalog(saved:GuideInfo[],query:string){
  const term=searchText(query);
  const matches=(s:string)=>searchText(s).includes(term);
  const entries:{id:string;title:string;hint:string;icon:string;custom:boolean}[]=[];
  for(const {title,hint,icon,sections} of books){
    const member=sections.find(id=>matches([library[id][0],library[id][1],saved.find(row=>row.id===id)?.title].join(" ")));
    if(!member&&!matches(title+" "+hint))continue;
    const selected=member??sections[0];
    const savedTitle=saved.find(row=>row.id===selected)?.title;
    entries.push({id:selected,title,icon,custom:false,hint:term&&member?savedTitle??library[member][0]:hint});
  }
  for(const row of saved){
    if(row.id.startsWith("custom-")&&matches(row.title))
      entries.push({id:row.id,title:row.title,hint:"직접 만든 가이드",icon:"article",custom:true});
  }
  return entries;
}

export function sectionTitle(doc:GuideDoc){
  return library[doc.id as PresetId]?.[0]===doc.title?doc.title.replace(/ 가이드$/,""):doc.title;
}

// Assemble a printable copy only. Two sections can both have a "step-0"
// link, different styles, or custom chapter keys up to the full length limit.
export function printableBook(docs:GuideDoc[],title:string):GuideDoc{
  if(docs.length===1)return docs[0];
  const contents:Part[]=[{tag:"h3",children:[title]}];
  const chapters:GuideDoc["chapters"]=[];
  for(const [n,doc] of docs.entries()){
    const local=new Map(doc.chapters.map((chapter,i)=>[chapter.key,"unit-"+n+"-"+i]));
    const rewrite=(nodes:Part[]):Part[]=>nodes.map(node=>typeof node==="string"?node:{
      ...node,to:node.to?local.get(node.to):undefined,children:node.children?rewrite(node.children):undefined
    });
    contents.push({tag:"h4",children:[sectionTitle(doc)]},{tag:"div",children:doc.chapters.map((c,i)=>({
      tag:"p",children:[{tag:"a",to:local.get(c.key),children:[String(chapters.length+i+1).padStart(2,"0")+"   "+c.label]}]
    }))});
    for(const c of doc.chapters){
      chapters.push({key:local.get(c.key)!,label:c.label,body:[
        {tag:"div",font:doc.font,size:doc.size,children:rewrite(c.body)}
      ]});
    }
  }
  return checkGuide({id:docs[0].id,title,font:"Pretendard",size:16,
    chapters:[{key:bookContentsKey,label:"목차",body:contents},...chapters]});
}
