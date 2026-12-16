import { describe, expect, it } from "vitest";
import {
  CHANNEL_CONTRACTS,
  CORE_CHANNELS,
  getChannelContract,
  getChannelContractByMethod,
  isCoreChannel,
} from "./channel-contracts";

describe("channel-contracts", () => {
  it("defines exactly 133 channel contracts with unique channels and methods", () => {
    expect(CHANNEL_CONTRACTS).toHaveLength(133);

    const channels = CHANNEL_CONTRACTS.map((contract) => contract.channel);
    const methods = CHANNEL_CONTRACTS.map((contract) => contract.method);

    expect(new Set(channels).size).toBe(133);
    expect(new Set(methods).size).toBe(133);
  });

  it("matches expected group distributions (17 core, 43 operations, 31 workforce, 18 performance, 20 allowance, 4 guides)", () => {
    const counts = CHANNEL_CONTRACTS.reduce(
      (accumulator, contract) => {
        accumulator[contract.group] = (accumulator[contract.group] || 0) + 1;
        return accumulator;
      },
      {} as Record<string, number>,
    );

    expect(counts).toEqual({
      core: 17,
      operations: 43,
      workforce: 31,
      performance: 18,
      allowance: 20,
      guides: 4,
    });
  });

  it("matches expected guard distributions (44 admin, 45 session, 30 action, 1 accessHistory, 13 none)", () => {
    const counts = CHANNEL_CONTRACTS.reduce(
      (accumulator, contract) => {
        accumulator[contract.guard] = (accumulator[contract.guard] || 0) + 1;
        return accumulator;
      },
      {} as Record<string, number>,
    );

    expect(counts).toEqual({
      admin: 44,
      session: 45,
      action: 30,
      accessHistory: 1,
      none: 13,
    });
  });

  it("enforces actionPermission constraints", () => {
    for (const contract of CHANNEL_CONTRACTS) {
      if (contract.guard === "action") {
        expect(contract.actionPermission).toBeDefined();
      } else {
        expect(contract.actionPermission).toBeUndefined();
      }
    }
  });

  it("matches expected counts for activity, dialogs, and data-directory access", () => {
    const activityCount = CHANNEL_CONTRACTS.filter(
      (contract) => contract.recordsActivity,
    ).length;
    const dialogCount = CHANNEL_CONTRACTS.filter(
      (contract) => contract.dialog !== undefined,
    ).length;
    const dataDirCount = CHANNEL_CONTRACTS.filter(
      (contract) => contract.usesDataDir,
    ).length;

    expect(activityCount).toBe(67);
    expect(getChannelContract("allowance:cancel-work-confirmation")).toMatchObject({
      actionPermission:"allowance-approval",guard:"action",recordsActivity:true,usesDataDir:false
    });
    expect(getChannelContract("allowance:confirm-work-warning")).toMatchObject({
      actionPermission:"allowance-approval",guard:"action",recordsActivity:true,usesDataDir:true
    });
    expect(dialogCount).toBe(8);
    expect(getChannelContract("auth:sign-out")?.usesDataDir).toBe(true);
    expect(getChannelContract("performance:get-sync-state")?.usesDataDir).toBe(true);
    expect(getChannelContract("allowance:open-document-folder")).toMatchObject({
      guard: "session",
      dialog: "openPath",
      usesDataDir: false
    });
    expect(dataDirCount).toBe(36);
  });

  it("guards preset writes with existing planner permission", () => {
    expect(getChannelContractByMethod("listPatternPresets")?.guard).toBe("session");
    for (const method of ["savePatternPreset", "deletePatternPreset"]) {
      const contract = getChannelContractByMethod(method);
      expect(contract?.guard).toBe("action");
      expect(contract?.actionPermission).toBe("shift-pattern-write");
      expect(contract?.recordsActivity).toBe(true);
    }
  });

  it("derives CORE_CHANNELS with exactly 17 channels", () => {
    expect(CORE_CHANNELS).toHaveLength(17);
    expect(new Set(CORE_CHANNELS).size).toBe(17);

    for (const channel of CORE_CHANNELS) {
      expect(isCoreChannel(channel)).toBe(true);
      const contract = getChannelContract(channel);
      expect(contract?.group).toBe("core");
    }
  });

  it("looks up contracts by channel and by method", () => {
    const byChannel = getChannelContract("app:get-version");
    expect(byChannel?.method).toBe("getAppVersion");

    const byMethod = getChannelContractByMethod("getAppVersion");
    expect(byMethod?.channel).toBe("app:get-version");

    expect(getChannelContract("unknown-channel")).toBeUndefined();
    expect(getChannelContractByMethod("unknownMethod")).toBeUndefined();

    // J3: operations:select-json-backup-file 1:1 replacement check
    const backupContract = getChannelContract("operations:select-json-backup-file");
    expect(backupContract).toBeDefined();
    expect(backupContract?.method).toBe("selectJsonBackupFile");
    expect(backupContract?.guard).toBe("admin");
    expect(backupContract?.dialog).toBe("openFile");

    expect(getChannelContract("operations:select-migration-file")).toBeUndefined();
    expect(getChannelContractByMethod("selectMigrationFile")).toBeUndefined();

    expect(getChannelContractByMethod("listPolicyHistory")?.channel).toBe("operations:list-policy-history");
    expect(getChannelContractByMethod("previewPolicyChange")?.channel).toBe("operations:preview-policy-change");
    expect(getChannelContractByMethod("applyPolicyChange")?.channel).toBe("operations:apply-policy-change");
  });
});
