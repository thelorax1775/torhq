export interface HealthResult {
  healthy: boolean;
  version?: string;
  detail?: string;
  latencyMs?: number;
}

export interface ServiceAdapter {
  readonly kind: string;
  readonly status: "functional" | "stubbed";
  health(): Promise<HealthResult>;
}

export interface AdapterConfig {
  baseUrl: string;
  secret: string;
  extra?: Record<string, unknown>;
}

export interface ArrItem {
  id?: number;
  title: string;
  year?: number;
  status?: string;
  monitored?: boolean;
  hasFile?: boolean;
}
export interface ArrActivity {
  id: number;
  eventType: string;
  title: string;
  date: string;
}

export interface ArrCandidate {
  selectionId: string;
  title: string;
  subtitle?: string;
  year?: number;
  poster?: string;
  overview?: string;
  alreadyAdded: boolean;
}
