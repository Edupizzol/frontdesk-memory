// Sample data. Issue 4 replaces createSampleApprovals with the real queue behind the same interface.

export interface Approval {
  id: string;
  customer: string;
  request: string;
  reason: string;
  status: "pending" | "approved" | "declined";
}

export interface Approvals {
  /** Shown in the interface, so sample requests are never taken for real ones. */
  sample: boolean;
  list(): Promise<Approval[]>;
  /** Returns undefined when there is no pending request with this id. */
  decide(id: string, decision: "approved" | "declined"): Promise<Approval | undefined>;
}

export function createSampleApprovals(): Approvals {
  const approvals: Approval[] = [
    { id: "a1", customer: "Marta (fictional)", request: "Move Thursday's 10:00 visit to Friday at 16:00", reason: "Friday afternoon is outside her usual hours", status: "pending" },
    { id: "a2", customer: "Joel (fictional)", request: "Book a first visit on Monday at 9:30", reason: "New customers need your approval", status: "pending" },
  ];
  return {
    sample: true,
    list: async () => approvals.map((approval) => ({ ...approval })),
    decide: async (id, decision) => {
      const approval = approvals.find((item) => item.id === id && item.status === "pending");
      if (!approval) return undefined;
      approval.status = decision;
      return { ...approval };
    },
  };
}
