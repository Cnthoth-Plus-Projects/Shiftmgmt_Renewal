export type CloseAction = "schedule" | "performance" | "review" | "proposal" | "documents";

export interface CloseIssue {
  action: CloseAction;
  status?: "pending" | "rejected";
  label: string;
  guide: string;
}

export interface MonthCloseSite {
  name: string;
  siteId?: string;
  scheduleId?: string;
  scheduled: boolean;
  exported: boolean;
  published: boolean;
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
  amount: number;
  finalizedAmount: number;
  issues: CloseIssue[];
}

export interface MonthCloseCheck {
  month: string;
  checkedAt: string;
  sites: MonthCloseSite[];
  notices: CloseIssue[];
}
