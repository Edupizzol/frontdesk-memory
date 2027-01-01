// Sample data. Issue 2 replaces createSampleProfiles with real profiles behind the same interface.

export interface BusinessProfile {
  id: string;
  name: string;
  greeting: string;
}

export interface BusinessProfiles {
  /** Shown in the interface: sample profiles change the name and greeting, not how the agent behaves. */
  sample: boolean;
  list(): Promise<BusinessProfile[]>;
}

export function createSampleProfiles(): BusinessProfiles {
  const profiles: BusinessProfile[] = [
    { id: "pet-shop", name: "Biscuit Pet Shop", greeting: "Welcome to Biscuit Pet Shop. How can the front desk help?" },
    { id: "dental-clinic", name: "Harbor Dental", greeting: "Welcome to Harbor Dental. How can the front desk help?" },
    { id: "bike-repair", name: "Spoke Street Bikes", greeting: "Welcome to Spoke Street Bikes. How can the front desk help?" },
  ];
  return { sample: true, list: async () => profiles };
}
