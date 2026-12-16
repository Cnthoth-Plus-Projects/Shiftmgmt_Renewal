import { open, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import type { CloseIssue } from "../../shared/domain/month-close";
import { inflateSync } from "node:zlib";
import type { AllowanceDocumentExportFormat } from "../../shared/domain/allowance-document";

// Only check explicitly requested closing documents. Never execute formulas, load links or open Office.
const maxBytes = 64 * 1024 * 1024;

async function checkWorkbook(bytes: Buffer) {
  const { default: JSZip } = await import("jszip");
  const archive = await JSZip.loadAsync(bytes);
  const entries = Object.values(archive.files);
  if (!archive.file("xl/workbook.xml") || entries.length > 4096) return false;
  let expanded = 0;
  for (const entry of entries) {
    if (entry.dir) continue;
    const size = (entry as { _data?: { uncompressedSize?: number } })._data?.uncompressedSize;
    if (size == null || size < 0 || (expanded += size) > 128 * 1024 * 1024) return false;
  }
  await JSZip.loadAsync(bytes, {checkCRC32:true});
  const { Workbook } = await import("exceljs");
  const book = new Workbook();
  await book.xlsx.load(Uint8Array.from(bytes).buffer);
  return book.worksheets.some(sheet => sheet.actualRowCount > 0 && sheet.actualColumnCount > 0);
}

async function checkPdf(bytes: Buffer) {
  if (bytes.subarray(0,5).toString("ascii") !== "%PDF-") return false;
  const trailer = /startxref\s+(\d+)\s+%%EOF\s*$/.exec(bytes.subarray(-2048).toString("latin1"));
  if (!trailer) return false;
  const at = Number(trailer[1]);
  if (!/^(?:xref\b|\d+\s+\d+\s+obj\b)/.test(bytes.subarray(at, at + 48).toString("latin1"))) return false;
  const { PDFDocument, PDFRawStream, PDFName, PDFArray } = await import("pdf-lib");
  const pdf = await PDFDocument.load(bytes,{throwOnInvalidObject:true,updateMetadata:false});
  const pages = pdf.getPages();
  if (!pages.length || pdf.catalog.Pages().Count().asNumber() !== pages.length) return false;
  // Chrome compresses content streams with zlib. Parsing the page tree alone misses truncated content.
  let remaining = 128 * 1024 * 1024;
  for (const page of pages) {
    const content = page.node.Contents();
    if (!content) return false;
    const streams = content instanceof PDFArray ? content.asArray() : [content];
    if (!streams.length) return false;
    for (const ref of streams) {
      const stream = pdf.context.lookup(ref);
      if (!(stream instanceof PDFRawStream)) return false;
      const data = stream.getContents();
      if (!data.length || remaining <= 0) return false;
      const decoded = stream.dict.lookup(PDFName.of("Filter")) === PDFName.of("FlateDecode")
        ? inflateSync(data,{maxOutputLength:remaining}) : data;
      if (!decoded.length || (remaining -= decoded.length) < 0) return false;
    }
  }
  return true;
}

export async function inspectAllowanceFile(file: string, format: AllowanceDocumentExportFormat,
  hash?: string | null): Promise<CloseIssue["documentProblem"]> {
  if (!file.toLowerCase().endsWith("." + format)) return "path";
  let bytes: Buffer;
  try {
    const handle = await open(file,"r");
    try {
      const info = await handle.stat();
      if (!info.isFile()) return "path";
      if (!info.size) return "empty";
      if (info.size > maxBytes) return "limit";
      bytes = await handle.readFile();
      if (bytes.length !== info.size) return "changed";
    } finally { await handle.close(); }
  } catch (error) {
    if (!["ENOENT","ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return "access";
    try { return (await stat(path.dirname(file))).isDirectory() ? "missing" : "folder"; }
    catch (parentError) {
      return ["ENOENT","ENOTDIR"].includes((parentError as NodeJS.ErrnoException).code ?? "") ? "folder" : "access";
    }
  }
  try {
    if (!await (format === "pdf" ? checkPdf(bytes) : checkWorkbook(bytes))) return "damaged";
  } catch { return "damaged"; }
  if (hash === undefined) return "legacy";
  return hash && createHash("sha256").update(bytes).digest("hex") === hash ? undefined : "changed";
}

export async function checkAllowanceFile(file: string, format: AllowanceDocumentExportFormat) {
  return await inspectAllowanceFile(file,format) === "legacy";
}
