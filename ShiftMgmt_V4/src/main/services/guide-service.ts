import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { checkGuide, escapeGuide, guideSheet, isGuideId, type GuideData, type GuideInfo, type GuideRevision, type GuideSave } from "../../shared/domain/guide";
import { renderHtmlToPdfBytes } from "./installed-chrome-pdf-service";

export const guideHistoryLimit = 15;
const folder = (root: string) => path.join(root, "data", "guides");
function filename(root:string,id:string) {
  if(!isGuideId(id)) throw new Error("가이드 이름을 확인한 뒤 다시 선택하세요.");
  return path.join(folder(root),id+".json");
}
function info({id,title,author,edited,note,version}:GuideRevision): GuideInfo {
  return {id,title,author,edited,note,version};
}
function revisions(root:string,id:string): GuideRevision[] {
  const file=filename(root,id);
  if(!existsSync(file)) return [];
  try {
    const entries:GuideRevision[]=JSON.parse(readFileSync(file,"utf8"));
    if(!Array.isArray(entries)||!entries.length||entries.length>guideHistoryLimit||entries.some((r,i)=>
      r.id!==id||r.doc?.id!==id||!Number.isSafeInteger(r.version)||r.version!==entries[0].version-i||
      [r.title,r.author,r.edited,r.note].some(field=>typeof field!=="string"))) throw new Error();
    return entries;
  } catch {
    throw new Error("가이드 기록을 읽지 못했습니다. 원본은 유지했습니다. 운영 관리자에게 가이드 파일 점검을 요청하세요.");
  }
}
export function listGuides(root:string): GuideInfo[] {
  if(!existsSync(folder(root))) return [];
  return readdirSync(folder(root)).filter(name=>name.endsWith(".json")&&isGuideId(name.slice(0,-5)))
    .map(name=>info(revisions(root,name.slice(0,-5))[0]));
}
export function readGuide(root:string,id:string,version?:number,admin=false):GuideData {
  if(version!==undefined && !admin) throw new Error("이전 기록은 관리자가 볼 수 있습니다.");
  const entries=revisions(root,id);
  const row=version===undefined?entries[0]:entries.find(r=>r.version===version);
  if(version!==undefined&&!row) throw new Error("해당 기록이 없습니다. 변경 이력을 다시 열어 주세요.");
  const current=row?{...info(row),doc:checkGuide(row.doc)}:null;
  if(current&&!admin){current.note="";current.author="";}
  return {current, history:admin?entries.map(info):[]};
}

// A single synchronous compare-and-replace avoids lost edits between tabs on the local server.
export function saveGuide(root:string,input:GuideSave,author:string): GuideData {
  const doc=checkGuide(input?.doc);
  const entries=revisions(root,doc.id);
  const version=entries[0]?.version??0;
  if(version!==input.version) throw new Error("다른 창에서 먼저 저장했습니다. ‘파일로 내보내기’로 내 수정을 보관한 뒤 최신본을 다시 열어 주세요.");
  const note=typeof input.note==="string"?input.note.trim().slice(0,100):"";
  const current:GuideRevision={doc,id:doc.id,title:doc.title,version:version+1,edited:new Date().toISOString(),author,note};
  const next=[current,...entries].slice(0,guideHistoryLimit);
  const file=filename(root,doc.id);
  const tmp=file+"."+randomUUID()+".tmp";
  try {
    mkdirSync(folder(root),{recursive:true});
    writeFileSync(tmp,JSON.stringify(next),{encoding:"utf8",flag:"wx",mode:0o600});
    renameSync(tmp,file);
  } catch {
    if(existsSync(tmp)) unlinkSync(tmp);
    throw new Error("가이드를 저장하지 못했습니다. 디스크 여유 공간과 폴더 권한을 확인한 뒤 다시 시도하세요.");
  }
  return {current,history:next.map(info)};
}

let rendering=false;
export async function guidePdf(input:unknown):Promise<string> {
  const doc=checkGuide(input);
  if(rendering) throw new Error("다른 PDF를 만드는 중입니다. 잠시 후 다시 눌러 주세요.");
  rendering=true;
  try {
    const web=path.resolve(__dirname,"../../../browser/web");
    const css=readFileSync(path.join(web,"guide-paper.css"),"utf8");
    const fonts=[["Regular",400],["Bold",700]].map(([name,weight])=>{
      const data=readFileSync(path.join(web,"assets","woff2",`Pretendard-${name}.woff2`)).toString("base64");
      return `@font-face{font-family:Pretendard;font-weight:${weight};src:url(data:font/woff2;base64,${data}) format('woff2')}`;
    }).join("");
    const html=`<!doctype html><html lang="ko"><head><meta charset="utf-8">
      <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; font-src data:; img-src data:">
      <title>${escapeGuide(doc.title)}</title><style>${fonts}${css}</style></head>
      <body class="gd-print">${doc.chapters.map((_,i)=>guideSheet(doc,i,true)).join("")}</body></html>`;
    return (await renderHtmlToPdfBytes(html)).toString("base64");
  } finally { rendering=false; }
}
