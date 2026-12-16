import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PDFDocument } from "pdf-lib";
import { createHash } from "node:crypto";
import ExcelJS from "exceljs";
import { expect, it } from "vitest";
import { checkAllowanceFile, inspectAllowanceFile } from "./allowance-file-check";

it("실제 Excel·PDF 데이터와 빈 파일, 깨진 압축, 잘린 PDF, 이름만 바꾼 문서를 구분한다",async()=>{
  const folder=mkdtempSync(path.join(tmpdir(),"shift-allowance-doc-"));
  try {
    const xlsx=path.join(folder,"별첨 1.xlsx"), pdf=path.join(folder,"품의서.pdf");
    expect(await inspectAllowanceFile(path.join(folder,"없는 폴더","품의서.pdf"),"pdf")).toBe("folder");
    expect(await inspectAllowanceFile(xlsx,"xlsx")).toBe("missing");
    writeFileSync(xlsx,Buffer.alloc(0));
    expect(await inspectAllowanceFile(xlsx,"xlsx")).toBe("empty");
    const book=new ExcelJS.Workbook();
    book.addWorksheet("점검").addRow(["수당",50000]);
    const bytes=Buffer.from(await book.xlsx.writeBuffer());
    writeFileSync(xlsx,bytes);
    expect(await checkAllowanceFile(xlsx,"xlsx")).toBe(true);
    expect(await checkAllowanceFile(xlsx,"pdf")).toBe(false);
    bytes[Math.floor(bytes.length/2)]^=0xff;
    writeFileSync(xlsx,bytes);
    expect(await checkAllowanceFile(xlsx,"xlsx")).toBe(false);
    const doc=await PDFDocument.create();
    doc.addPage().drawText("2026-11");
    const full=Buffer.from(await doc.save({useObjectStreams:false}));
    writeFileSync(pdf,full);
    expect(await checkAllowanceFile(pdf,"pdf")).toBe(true);
    const digest=createHash("sha256").update(full).digest("hex");
    expect(await inspectAllowanceFile(pdf,"pdf",digest)).toBeUndefined();
    expect(await inspectAllowanceFile(pdf,"pdf")).toBe("legacy");
    const edited=await PDFDocument.load(full,{updateMetadata:false});
    edited.getPage(0).drawText("edited",{y:300});
    const changed=Buffer.from(await edited.save({useObjectStreams:false}));
    expect(changed.equals(full)).toBe(false);
    writeFileSync(pdf,changed);
    expect(await inspectAllowanceFile(pdf,"pdf",digest)).toBe("changed");
    expect(await checkAllowanceFile(pdf,"pdf")).toBe(true);
    writeFileSync(xlsx,full);
    expect(await checkAllowanceFile(xlsx,"xlsx")).toBe(false);
    for (const invalid of [Buffer.alloc(0),Buffer.from("%PDF-1.7\n/Type /Page\n%%EOF"),full.subarray(0,-7)]) {
      writeFileSync(pdf,invalid);
      expect(await checkAllowanceFile(pdf,"pdf")).toBe(false);
    }
    const damaged=Buffer.from(full);
    const streamStart=damaged.indexOf("stream\n");
    expect(streamStart).toBeGreaterThan(0);
    damaged[streamStart+9]^=0xff;
    writeFileSync(pdf,damaged);
    expect(await checkAllowanceFile(pdf,"pdf")).toBe(false);
  } finally { rmSync(folder,{recursive:true,force:true}); }
});
