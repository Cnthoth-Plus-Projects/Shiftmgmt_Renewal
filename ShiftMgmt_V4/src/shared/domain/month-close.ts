import type { WorkConfirmation } from "./performance-file";
import type { AllowanceDocumentFolderSetting, AllowanceDocumentKind } from "./allowance-document";

export type CloseAction = "schedule" | "performance" | "review" | "proposal" | "documents";

export interface CloseIssue {
  comparison?: import("./performance-file").WorkComparison;
  action: CloseAction;
  proposalId?: string;
  reviewKey?: string;
  reviewMonths?: string[];
  folderSetting?: AllowanceDocumentFolderSetting;
  documentProblem?: "folder" | "missing" | "access" | "empty" | "damaged" | "changed" | "legacy" | "limit" | "path";
  fileName?: string;
  outputFormat?: import("./allowance-document").AllowanceDocumentExportFormat;
  documentKind?: AllowanceDocumentKind;
  printRole?: "original" | "latest";
  employeeCode?: string;
  steps?: string[];
  status?: "pending" | "rejected";
  label: string;
  guide: string;
}

export interface MonthCloseSite {
  outstanding?: { people:number; amount:number; unpriced:number; rejected:number; unknown:number };
  payChanges?: import("./month-close-progress").PayChange[];
  name: string;
  siteId?: string;
  scheduleId?: string;
  scheduled: boolean;
  exported: boolean;
  published: boolean;
  otherVersionPublished?: boolean;
  // No comparison data is available for some older approved records.
  currentReturn?: "matched" | "other" | "unknown";
  returned: boolean;
  pending: number;
  rejected: number;
  reapproval: number;
  approved: number;
  reviewPending: number;
  reviewRejected: number;
  awaitingProposal: number;
  finalized: number;
  documented: number;
  replacementNotes?: string[];
  printChecks?: Array<{
    role: "original" | "latest" | "previous";
    format: string;
    printedAt: string;
    proposalName: string;
    problems: string[];
  }>;
  amount: number;
  finalizedAmount: number;
  issues: CloseIssue[];
}

export interface MonthCloseCheck {
  payChangeDetails?: import("./pay-change-detail").PayChangeDetail[];
  month: string;
  checkedAt: string;
  sites: MonthCloseSite[];
  outstandingPeople?:number;
  missingPerformance?: Array<{code:string; name:string; previousMonth:string; amount:number; reviewKey?:string; recheck?:boolean}>;
  confirmedNoPayment?: string[];
  notices: CloseIssue[];
  reviewHistory?: WorkConfirmation[];
}

export interface HistoricalIssue {
  date:string; code:string; name:string; site:string; file:string;
  row?:number; label:string; guide:string; key?:string;
}
export interface HistoricalCheck {
  reviewed:number; months:number; issues:HistoricalIssue[];
}
