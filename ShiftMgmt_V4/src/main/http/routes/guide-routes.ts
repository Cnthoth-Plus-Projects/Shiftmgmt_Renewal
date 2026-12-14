import type { RouteRegistry } from "../route-registry";
import type { GuideSave } from "../../../shared/domain/guide";
import { listGuides, readGuide, saveGuide, guidePdf } from "../../services/guide-service";

async function respond<T>(action:()=>T) {
  try {
    return {ok:true, data:await action()};
  } catch(error) {
    const message=error instanceof Error && /^[가-힣‘]/.test(error.message)
      ? error.message : "가이드를 처리하지 못했습니다. 다시 시도해 주세요.";
    return {ok:false,errorCode:"GUIDE_FAILED",message};
  }
}
export function registerGuideRoutes(registry:RouteRegistry) {
  registry.register("guides:list",(_args,ctx)=>respond(()=>listGuides(ctx.dataDir).map(row=>
    ctx.session?.role==="admin"?row:{...row,author:"",note:""})));
  registry.register("guides:read",([id,version],ctx)=>respond(()=>
    readGuide(ctx.dataDir,id as string,version as number|undefined,ctx.session?.role==="admin")));
  registry.register("guides:save",([input],ctx)=>respond(async()=>{
    const result=saveGuide(ctx.dataDir,input as GuideSave,ctx.session!.displayName||ctx.session!.loginId);
    await ctx.recordActivity({actionType:"app-settings-save",actionLabel:"가이드 저장",routeKey:"operations",
      routeLabel:"운영 관리",details:`${result.current!.title} · ${result.current!.version}판`});
    return result;
  }));
  registry.register("guides:pdf",([doc])=>respond(()=>guidePdf(doc)));
}
