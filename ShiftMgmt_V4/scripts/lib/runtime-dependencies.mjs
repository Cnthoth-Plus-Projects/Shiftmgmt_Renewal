import { cpSync } from "node:fs";
import path from "node:path";

// Node uses the CommonJS entries for these pinned packages. Preserve licenses and runtime resources.
export function includeRuntimeDependency(relative) {
  const member = relative.replaceAll("\\", "/");
  if (/(^|\/)(LICENSE|NOTICE|COPYING)(?:[.-]|$)/i.test(member)) return true;
  if (/\.(?:map|d\.[cm]?ts|tsbuildinfo)$/i.test(member)) return false;
  return !/^(?:pdf-lib\/(?:dist|src|es|ts3\.4)|exceljs\/dist|dayjs\/esm)(?:\/|$)/.test(member);
}

export function copyRuntimeDependencies(source, stage) {
  cpSync(source, path.join(stage, "node_modules"), {
    recursive: true, dereference: false,
    filter: file => includeRuntimeDependency(path.relative(source, file))
  });
}
