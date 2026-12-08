export type Role = 'planner' | 'site' | 'meter' | 'finance';
export interface Actor {
  id: string;
  role: Role;
  sites: string[];
}
export type Direction = 'reduce' | 'increase';
export type ResourceKind = 'battery' | 'load' | 'charger';
export type Stage = 'reserved' | 'released' | 'called' | 'final';
export type MapOf<T> = Record<string, T>;
export interface Site {
  id: string;
  name: string;
  reduceLimit: number;
  increaseLimit: number;
  circuit: string;
}
export interface Resource {
  id: string;
  name: string;
  site: string;
  kind: ResourceKind;
  rampW: number;
  version: number;
  minRestSlots: number;
  programs: string[];
  enabled: boolean;
}
export interface Availability {
  resource: string;
  day: string;
  from: number;
  until: number;
  reduceW: number;
  increaseW: number;
  energyWm: number;
  rev: number;
}
export interface Restriction {
  id: string;
  resource: string;
  from: number;
  until: number;
  reason: string;
  writtenAt: number;
  endedAt?: number;
}
export interface Program {
  id: string;
  name: string;
  direction: Direction;
  unitCentsPerKwh: number;
  penaltyCentsPerKwh: number;
  toleranceW: number;
  graceMinutes: number;
  revision: number;
}
export interface Bid {
  id: string;
  program: Program;
  from: number;
  until: number;
  targetW: number;
  createdAt: number;
  allocations: Allocation[];
  revision: number;
  stage: Stage;
  reason?: string;
  dispatch?: string;
}
export interface Allocation {
  id: string;
  resource: string;
  site: string;
  powerW: number;
  availabilityRev: number;
}
export interface Dispatch {
  id: string;
  bid: string;
  startedAt: number;
  schedule: Activation[];
  revision: number;
  endAt?: number;
  endReason?: string;
}
export interface Activation {
  resource: string;
  allocation: string;
  site: string;
  from: number;
  until: number;
  powerW: number;
}
export interface Baseline {
  resource: string;
  slot: number;
  watts: number;
  basis: string;
  writtenAt: number;
  by: string;
  revision: number;
}
export interface Reading {
  resource: string;
  slot: number;
  watts?: number;
  source: string;
  reason?: string;
  quality: 'valid' | 'rejected';
  revision: number;
  writtenAt: number;
  by: string;
}
export interface Excusal {
  id: string;
  dispatch: string;
  resource: string;
  from: number;
  until: number;
  reason: string;
  writtenAt: number;
}
export interface Line {
  resource: string;
  site: string;
  slot: number;
  allocation: string;
  watts: number;
  measuredW?: number;
  baselineRevision?: number;
  readingRevision?: number;
  verifiedWm: number;
  shortWm: number;
  excuse?: string;
  shortageCase?: string;
  paymentCents: number;
  chargeCents: number;
}
export interface Issue {
  site: string;
  resource: string;
  slot: number;
  reason: 'no_baseline' | 'no_reading' | 'rejected_reading';
}
export interface Statement {
  id: string;
  dispatch: string;
  kind: 'initial' | 'amendment';
  supersedes?: string;
  digest: string;
  lines: Line[];
  payable: number;
  delta: number;
  issuedAt: number;
  by: string;
  reason?: string;
}

export interface MissingCase {
  id: string;
  dispatch: string;
  resource: string;
  site: string;
  slot: number;
  filedAt: number;
  filedBy: string;
  reason: string;
  status: 'filed' | 'charged' | 'declined';
  revision: number;
  baseRevision: number;
  meterRevision: number;
  reviewedAt?: number;
  reviewedBy?: string;
  decisionReason?: string;
}
export interface DaySeal {
  day: number;
  digest: string;
  netCents: number;
  lines: import('./finance/export.js').ExportLine[];
  carry: Array<{bid: string; dispatch?: string; stage: Stage; scheduledDay: number}>;
  issuedAt: number;
  issuedBy: string;
  comment: string;
}
export interface CheckpointConcern {
  kind: 'restriction' | 'baseline' | 'meter' | 'settlement';
  site: string;
  resource?: string;
  reference?: string;
  affectedAt: number;
  detail: string;
}
export interface Checkpoint {
  id: string;
  bid: string;
  site: string;
  revision: number;
  bidRevision: number;
  digest: string;
  concerns: CheckpointConcern[];
  summary: string;
  createdBy: string;
  createdAt: number;
  receivedBy?: string;
  receivedAt?: number;
  receiveNote?: string;
  closedBy?: string;
  closedAt?: number;
  closeNote?: string;
  disposition?: 'resolved' | 'replaced';
}
export interface State {
  clock: number;
  sites: MapOf<Site>;
  resources: MapOf<Resource>;
  availability: MapOf<Availability>;
  restrictions: MapOf<Restriction>;
  programs: MapOf<Program>;
  bids: MapOf<Bid>;
  dispatches: MapOf<Dispatch>;
  baselines: MapOf<Baseline[]>;
  readings: MapOf<Reading[]>;
  excusals: MapOf<Excusal>;
  statements: MapOf<Statement>;
  missingCases: MapOf<MissingCase>;
  seals: MapOf<DaySeal>;
  checkpoints: MapOf<Checkpoint>;
}

export function emptyState(): State {
  return {
    clock: 0,
    sites: {},
    resources: {},
    availability: {},
    restrictions: {},
    programs: {},
    bids: {},
    dispatches: {},
    baselines: {},
    readings: {},
    excusals: {},
    statements: {},
    missingCases: {},
    seals: {},
    checkpoints: {},
  };
}
