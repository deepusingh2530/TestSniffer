/**
 * Shared domain types for TestSniffer.
 *
 * Everything that crosses a boundary (disk, network, model egress) MUST be a
 * plain serializable structure defined here - no live Playwright objects.
 */

export type LocatorEngine =
  | 'getByRole'
  | 'getByLabel'
  | 'getByTestId'
  | 'getByPlaceholder'
  | 'getByText'
  | 'getByTitle'
  | 'locator';

export type CandidateSource = 'original' | 'heuristic' | 'llm' | 'rule';

/**
 * A serializable locator descriptor. Providers (heuristic or LLM) emit these;
 * the Playwright extension compiles them into live `Locator` objects.
 */
export interface LocatorCandidate {
  engine: LocatorEngine;
  /** Positional args for the engine, e.g. ['button', { name: 'Sign in' }] */
  args: Array<string | Record<string, unknown>>;
  /** Pre-verification confidence in [0, 1]. Clamped by the verifier. */
  confidence: number;
  source: CandidateSource;
  rationale: string;
}

export interface SnapshotElement {
  /** Stable-ish CSS path (nth-of-type chain), depth bounded. */
  path: string;
  tag: string;
  role?: string;
  /** Best-effort accessible name (aria-label / label / text / alt / title). */
  name?: string;
  text?: string;
  testId?: string;
  label?: string;
  placeholder?: string;
  title?: string;
  inputType?: string;
  visible: boolean;
  enabled: boolean;
  editable: boolean;
  /** Ancestor landmark/section roles, outermost first (bounded). */
  landmarks: string[];
  /** Allow-listed attributes only (no values for sensitive inputs). */
  attributes: Record<string, string>;
}

export interface SnapshotBudget {
  nodeLimit: number;
  byteLimit: number;
  nodes: number;
  bytes: number;
  truncated: boolean;
}

export interface DomSnapshot {
  capturedAt: string;
  /** Redacted before persistence / egress. */
  url: string;
  title: string;
  budget: SnapshotBudget;
  elements: SnapshotElement[];
}

export type HealOutcome =
  | 'fast-path'
  | 'healed'
  | 'heal-rejected-low-confidence'
  | 'heal-rejected-ambiguous'
  | 'heal-rejected-verification'
  | 'heal-budget-exhausted'
  | 'failed';

export type AuditKind =
  | 'locator_heal'
  | 'heal_rejected'
  | 'quarantine'
  | 'waiver'
  | 'release_gate'
  | 'redaction_failure';

export interface AuditRecord {
  seq: number;
  timestamp: string;
  kind: AuditKind;
  tenantId: string;
  actor: string;
  outcome: HealOutcome | string;
  payload: Record<string, unknown>;
  prevHash: string;
  hash: string;
  /** HMAC-SHA256 over `hash` when an audit key is configured. */
  signatureAlgorithm?: 'HMAC-SHA256';
  signature?: string;
}

export interface CheckRecord {
  name: string;
  passed: boolean;
  detail?: string;
}

export interface HealRequest {
  /** Serializable description of the failing locator + action. */
  action: string;
  errorText: string;
  originalSelector?: string;
  snapshot: DomSnapshot;
}

export interface HealDecision {
  candidate: LocatorCandidate | null;
  confidence: number;
  checks: CheckRecord[];
  candidatesConsidered: number;
  reason: string;
}
