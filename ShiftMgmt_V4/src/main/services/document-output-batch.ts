import { constants, copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";

interface PendingDocument {
  directory: string;
  temporary: string;
  target: string;
  copied: boolean;
}

/** Finish writing every document before publishing any of the requested files. */
export class DocumentOutputBatch {
  private files: PendingDocument[] = [];
  private committed = false;

  stage(target: string): string {
    const directory = mkdtempSync(path.join(path.dirname(target), ".shiftmgmt-"));
    const temporary = path.join(directory, path.basename(target) + ".partial");
    this.files.push({ directory, temporary, target, copied: false });
    return temporary;
  }

  stagedHashes(targets: string[]): string[] {
    return targets.map(target => {
      const file = this.files.find(item => item.target === target);
      if (!file) throw new Error("저장할 문서가 준비되지 않았습니다.");
      return createHash("sha256").update(readFileSync(file.temporary)).digest("hex");
    });
  }

  save<T>(recordHistory: () => T): T {
    for (const file of this.files) {
      try {
        copyFileSync(file.temporary, file.target, constants.COPYFILE_EXCL);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") {
          throw new Error(`같은 이름의 파일이 방금 저장됐습니다. 기존 파일을 보존했습니다. 다시 출력해 주세요.\n${file.target}`);
        }
        throw error;
      }
      file.copied = true;
    }
    const record = recordHistory();
    this.committed = true;
    return record;
  }

  close(): void {
    for (const file of this.files) {
      if (!this.committed && file.copied) rmSync(file.target, { force: true });
      rmSync(file.directory, { recursive: true, force: true });
    }
  }
}
