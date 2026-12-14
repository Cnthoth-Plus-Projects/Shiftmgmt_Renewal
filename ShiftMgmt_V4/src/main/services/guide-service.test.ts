import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { guideHistoryLimit, listGuides, readGuide, saveGuide } from "./guide-service";
import { checkGuide, guideSheet, type GuideDoc, type Part } from "../../shared/domain/guide";
import { getChannelContract } from "../../shared/bridge/channel-contracts";

const sample=(body:Part[]=["첫 번째 내용"]):GuideDoc=>({
  id:"performance-intake",title:"실적관리가이드",font:"Pretendard",size:16,chapters:[{key:"start",label:"시작",body}]
});
function inFolder(action:(root:string)=>void) {
  const root=mkdtempSync(path.join(os.tmpdir(),"local-guide-"));
  try {action(root);} finally {rmSync(root,{recursive:true,force:true});}
}
describe("local guide versions",()=>{
  it("keeps the illustrated simulation guide separate, editable, and printable",()=>inFolder(root=>{
    const doc=checkGuide(JSON.parse(readFileSync(path.resolve("src/web/assets/schedule-simulation.guide.json"),"utf8")));
    expect(doc.id).toBe("schedule-simulation");
    expect(doc.chapters.map(c=>c.key)).toEqual(["start","swap","kinds","pay","issues","plans","publish"]);
    const printed=doc.chapters.map((_,i)=>guideSheet(doc,i,true)).join("");
    for(const term of ["맞교환","대체근무","16건","일반 재배치","추가근무","점검","날짜별 산출 근거","안 저장·비교","배포 폴더로 게시","PDF 저장"]){
      expect(printed.includes(term),term).toBe(true);
    }
    for (const c of doc.chapters.slice(1)) expect(printed.includes('href="#chapter-'+c.key+'"'),c.label).toBe(true);
    expect(printed.match(/data:image\/png;base64,/g)?.length).toBeGreaterThanOrEqual(7);
    const edited={...doc,title:"우리 현장 안내",size:17};
    saveGuide(root,{version:0,doc:edited,note:"예시"},"관리자");
    expect(readGuide(root,"schedule-create").current).toBeNull();
    expect(readGuide(root,doc.id).current?.doc).toEqual(edited);
    expect(guideSheet(edited,0,true).includes("font-size:17px")).toBe(true);
  }));

  it("requires existing admin policy for editing and a login for help and print",()=>{
    expect(getChannelContract("guides:save")?.guard).toBe("admin");
    for(const name of ["list","read","pdf"]) expect(getChannelContract("guides:"+name)?.guard).toBe("session");
    expect(getChannelContract("guides:save")?.recordsActivity).toBe(true);
  });
  it("retains immutable revisions across reads and rejects lost updates",()=>inFolder(root=>{
    const doc=sample();
    expect(readGuide(root,doc.id).current).toBeNull();
    const first={doc,version:0,note:"첫 저장"};
    saveGuide(root,first,"김관리");
    expect(()=>saveGuide(root,first,"이관리")).toThrow(/다른 창/);
    const next=sample(["두 번째 내용"]);
    saveGuide(root,{...first,doc:next,version:1},"이관리");
    expect(readGuide(root,doc.id).current?.doc).toEqual(next);
    expect(readGuide(root,doc.id).history).toHaveLength(0);
    expect(()=>readGuide(root,doc.id,1)).toThrow(/관리자/);
    expect(readGuide(root,doc.id,1,true).current?.doc).toEqual(doc);
    expect(listGuides(root)).toMatchObject([{version:2,author:"이관리"}]);
    for(let i=2;i<17;i++) saveGuide(root,{...first,version:i},"김관리");
    expect(readGuide(root,doc.id,undefined,true).history).toHaveLength(guideHistoryLimit);
    expect(()=>readGuide(root,doc.id,1,true)).toThrow(/기록/);
  }));
  it("rejects malformed data without overwriting the saved file",()=>inFolder(root=>{
    const input={doc:sample(),version:0,note:""};
    saveGuide(root,input,"작성자");
    const file=path.join(root,"data/guides/performance-intake.json");
    writeFileSync(file,"broken");
    expect(()=>saveGuide(root,input,"다른 사람")).toThrow(/원본/);
    expect(readFileSync(file,"utf8")).toBe("broken");
    expect(()=>readGuide(root,"../file")).toThrow();
  }));
  it("escapes text and shares typography and local navigation with printing",()=>{
    const doc=checkGuide(sample([{tag:"a",to:"start",children:[{tag:"b",size:24,ink:"#123456",font:"Batang",weight:"400",slant:"italic",lines:"underline",children:["<글자> &"]}]}]));
    for(const print of [true,false]) {
      const html=guideSheet(doc,0,print);
      for (const value of ["#chapter-start","font-size:24px","font-family:Batang","color:#123456","&lt;글자&gt; &amp;"])expect(html).toContain(value);
      expect(html).not.toContain("<글자>");
      expect(html).toContain("font-weight:400;font-style:italic;text-decoration-line:underline");
    }
  });
  it("rejects unsafe tags, external resources, CSS, dangling links and oversized content",()=>{
    for(const part of [{tag:"script"},{tag:"img",image:"https://invalid.example/"},{tag:"a",to:"other"},{tag:"span",ink:"red;color:blue"},{tag:"b",size:1000}]){
      expect(()=>checkGuide(sample([part,"정상"]))).toThrow(/서식/);
    }
    expect(()=>checkGuide(sample(["가".repeat(330000)]))).toThrow(/용량/);
    expect(()=>checkGuide({...sample(),chapters:[]})).toThrow();
  });
});
