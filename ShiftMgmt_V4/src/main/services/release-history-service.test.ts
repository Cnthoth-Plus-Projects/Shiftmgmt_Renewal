import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  listReleaseHistory,
  listReleaseNotesBetweenVersions,
  parseReleaseManifest,
  saveReleaseNote
} from "./release-history-service";

describe("release-history-service", () => {
  it("persists version notes separately, rejects stale edits and clears a saved note", () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "shiftmgmt-notes-"));
    try {
      const version = "1.0.10";
      expect(saveReleaseNote(root, { version, text: "설치 확인", previousText: "" })).toBe("설치 확인");
      expect(listReleaseHistory({ keyword: "설치 확인" }, root).find(item => item.version === version)?.localNote).toBe("설치 확인");
      expect(() => saveReleaseNote(root, { version, text: "이전 창", previousText: "" })).toThrow("다른 창");
      expect(() => saveReleaseNote(root, { version: "999.0.0", text: "x", previousText: "" })).toThrow("버전을");
      expect(saveReleaseNote(root, { version, text: "", previousText: "설치 확인" })).toBe("");
      expect(JSON.parse(readFileSync(path.join(root, "release-notes.json"), "utf8"))).toEqual({});
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("parses the extended release manifest shape", () => {
    const parsed = parseReleaseManifest({
      version: "0.4.6",
      required: false,
      headline: "0.4.6 패치노트",
      summary: "요약",
      notes: ["핵심 변경"],
      sections: [
        {
          title: "표기 방식",
          description: "설명",
          items: [{ title: "번호 목록", detail: "순서대로 표시" }],
          tables: [
            {
              title: "비교표",
              columns: ["구분", "변경"],
              rows: [["패치노트", "개선"]]
            }
          ]
        }
      ],
      requiresDbBackup: false,
      publishedAt: "2026-04-24T00:00:00.000Z"
    });

    expect(parsed?.summary).toBe("요약");
    expect(parsed?.sections?.[0]?.items?.[0]?.title).toBe("번호 목록");
    expect(parsed?.sections?.[0]?.tables?.[0]?.columns).toEqual(["구분", "변경"]);
  });

  it("finds release history with normalized keyword search", () => {
    const records = listReleaseHistory({
      keyword: "패치 확인범위",
      requiredFilter: "all",
      backupFilter: "all"
    });

    expect(records.some((record) => record.version === "0.4.6")).toBe(true);
  });

  it("returns every unseen release note between two versions in ascending order", () => {
    const manifests = listReleaseNotesBetweenVersions({
      currentVersion: "0.4.6",
      lastSeenVersion: "0.4.4"
    });

    expect(manifests.map((manifest) => manifest.version)).toEqual(["0.4.5", "0.4.6"]);
  });
});
