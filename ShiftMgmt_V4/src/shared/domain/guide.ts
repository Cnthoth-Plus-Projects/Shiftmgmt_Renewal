// Guide contents are data, never arbitrary HTML or CSS. Both the reader and the PDF use this model.
export const fonts = {
  Pretendard: "프리텐다드", "Malgun Gothic": "맑은 고딕", Batang: "바탕", Dotum: "돋움",
  Gulim: "굴림", Gungsuh: "궁서", Arial: "Arial", "Times New Roman": "Times New Roman"
};
export const guideIds = ["home","sites","workforce","schedule-create","schedule-simulation","schedule-status","performance-intake",
  "allowance-calc","proposal-export","dashboard","operations","backup","user-mgmt","access-history","editing"] as const;
export type PresetId = typeof guideIds[number];
export const isGuideId = (id: unknown): id is string => typeof id === "string" &&
  ((guideIds as readonly string[]).includes(id) || /^custom-[a-f0-9]{16}$/.test(id));
export const guideTags = new Set(["div","p","br","span","b","strong","u","i","em","s","strike","sub","sup","hr","h2","h3","h4",
  "ol","ul","li","mark","blockquote","aside","table","caption","thead","tbody","tr","th","td","a","img","pre","code"]);
export type GuideFont = keyof typeof fonts;
export type Part = string | {
  tag: string; children?: Part[]; kind?: string; font?: GuideFont; size?: number;
  ink?: string; fill?: string; align?: string; to?: string; image?: string; width?: number;
  weight?: string; slant?: string; lines?: string;
};
export interface GuideChapter { key: string; label: string; body: Part[] }
export interface GuideDoc { id: string; title: string; font: GuideFont; size: number; chapters: GuideChapter[] }
export interface GuideInfo { id:string; title:string; version:number; edited:string; author:string; note:string }
export interface GuideRevision extends GuideInfo { doc: GuideDoc }
export interface GuideData { current: GuideRevision | null; history: GuideInfo[] }
export interface GuideSave { doc:GuideDoc; version:number; note:string }
export const guideLimit = 950000;
export const guideSize = (doc: GuideDoc) => new TextEncoder().encode(JSON.stringify(doc)).length;
const validKey = (key: unknown): key is string => typeof key==="string" && /^[a-z0-9-]{1,48}$/.test(key);
const isFont = (f: unknown): f is GuideFont => typeof f==="string" && Object.hasOwn(fonts,f);
const isSize = (s: number) => Number.isInteger(s) && s>=10 && s<=56;
const validString = (value: unknown, limit: number) => typeof value==="string" && value.trim().length>0 && value.length<=limit;
const validColor = (color: unknown) => typeof color==="string" && /^#[a-f0-9]{6}$/i.test(color);
export function guideText(body: Part[]): string {
  return body.map(n=>typeof n==="string"?n:n.tag==="img"?"[그림]":guideText(n.children ?? [])).join(" ");
}

export function checkGuide(input: unknown): GuideDoc {
  const doc = input as GuideDoc;
  if (!doc || !isGuideId(doc.id) || !validString(doc.title,70) || !isFont(doc.font) || !isSize(doc.size)
    || !Array.isArray(doc.chapters) || !doc.chapters.length || doc.chapters.length>40) {
    throw new Error("제목과 글꼴을 확인하세요. 가이드 한 권에는 1~40개 주제를 넣을 수 있습니다.");
  }
  const keys = new Set(doc.chapters.map(c=>c?.key));
  if (keys.size!==doc.chapters.length) throw new Error("같은 주제가 중복되어 있습니다.");
  let count=0;
  function parts(nodes:Part[], depth:number): Part[] {
    if (!Array.isArray(nodes)||depth>32) throw new Error("중첩된 서식이 너무 많습니다. 글자 서식을 지우고 다시 시도하세요.");
    return nodes.map(n=>{
      if (++count>15000) throw new Error("내용이 많습니다. 가이드를 두 권으로 나눠 주세요.");
      if (typeof n==="string") return n;
      if (!n || !guideTags.has(n.tag)
        || (n.kind!==undefined && !["pg-lead","pg-result","step-number"].includes(n.kind))
        || (n.font!==undefined && !isFont(n.font)) || (n.size!==undefined && !isSize(n.size))
        || (n.align!==undefined && !["left","center","right","justify"].includes(n.align))
        || (n.weight!==undefined && !["400","700","normal","bold"].includes(n.weight))
        || (n.slant!==undefined && !["normal","italic"].includes(n.slant))
        || (n.lines!==undefined && !["none","underline","line-through","underline line-through","line-through underline"].includes(n.lines))
        || (n.ink!==undefined && !validColor(n.ink)) || (n.fill!==undefined && !validColor(n.fill))
        || (n.width!==undefined && (!Number.isInteger(n.width)||n.width<10||n.width>100))
        || (n.tag==="img" && (typeof n.image!=="string"||!/^data:image\/(?:png|jpeg);base64,[A-Za-z0-9+/]+=*$/.test(n.image)))
        || (n.tag==="a" && (!validKey(n.to)||!keys.has(n.to)))) {
        throw new Error("지원하지 않는 서식이 있거나 연결된 주제가 없습니다. 해당 부분을 확인하세요.");
      }
      const {tag,kind,font,size,ink,fill,align,width,weight,slant,lines}=n;
      return {tag,kind,font,size,ink,fill,align,width,weight,slant,lines,to:tag==="a"?n.to:undefined,image:tag==="img"?n.image:undefined,
        children:n.children?.length?parts(n.children,depth+1):undefined};
    });
  }
  const chapters=doc.chapters.map((c,i)=>{
    if(!c || !validKey(c.key)||!validString(c.label,50)) throw new Error(`${i+1}번째 주제 이름을 입력하세요.`);
    const body=parts(c.body,0);
    if(!guideText(body).trim()) throw new Error(`‘${c.label}’에 내용을 입력하세요.`);
    return {key:c.key,label:c.label.trim(),body};
  });
  const result={id:doc.id,title:doc.title.trim(),font:doc.font,size:doc.size,chapters};
  if (guideSize(result)>guideLimit) throw new Error("한 권의 용량을 넘었습니다. 그림을 줄이거나 가이드를 나눠 주세요.");
  return result;
}

export const escapeGuide = (s:string) => s.replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;")
  .replaceAll('"',"&quot;").replaceAll("'","&#39;");

// The app applies the same whitelisted formatting with CSSOM, respecting the shell's strict CSP.
function attributes(style:Record<string,string|undefined>, print:boolean) {
  const declarations=Object.entries(style).filter(([,value])=>value).map(([k,v])=>k+":"+v).join(";");
  return declarations ? ` ${print?"style":"data-format"}="${escapeGuide(declarations)}"` : "";
}
export function renderParts(body:Part[], print=false): string {
  return body.map(n=>{
    if(typeof n==="string") return escapeGuide(n);
    const tag=n.tag;
    const style=attributes({"font-family":n.font,"font-size":n.size? n.size+"px":undefined,color:n.ink,
      "font-weight":n.weight,"font-style":n.slant,"text-decoration-line":n.lines,
      "background-color":n.fill,"text-align":n.align,width:n.width?n.width+"%":undefined},print);
    const attrs=style+(n.kind?` class="${n.kind}"`:"")+(n.to?` href="#chapter-${n.to}"`:"");
    if (tag==="img") return `<img alt="가이드 예시" src="${n.image}"${attrs}>`;
    if (tag==="br"||tag==="hr") return `<${tag}>`;
    return `<${tag}${attrs}>${renderParts(n.children??[],print)}</${tag}>`;
  }).join("");
}
// A combined guide adds an unnumbered contents page before the reader's topics.
export const bookContentsKey = "guide-book-contents";
export function guideSheet(doc:GuideDoc,index:number,print=false,position?:{number:number;total:number}) {
  const offset=doc.chapters[0].key===bookContentsKey&&doc.chapters.length>1?1:0;
  const {number,total}=position??{number:index+1-offset,total:doc.chapters.length-offset};
  const prefix=number?String(number).padStart(2,"0")+" &nbsp; ":"";
  const progress=number?`주제 ${number} / ${total}`:`전체 ${total}개 주제`;
  const c=doc.chapters[index],title=escapeGuide(doc.title);
  return `<article class="pg-sheet" id="chapter-${c.key}"${attributes({"font-family":doc.font,"font-size":doc.size+"px"},print)}>
    <header><span>교대근무관리 시스템</span><span>${title}</span></header>
    <div class="pg-chapter">${prefix}${escapeGuide(c.label)}</div>
    <section class="gd-prose">${renderParts(c.body,print)}</section>
    <footer><span>${title}</span><b>${progress}</b></footer>
  </article>`;
}
