/**
 * Base error taxonomy. Every failure path is explicit and fail-closed:
 * we never convert an unverifiable situation into a success.
 */

export type SnifferErrorCode =
  | 'BUDGET_EXHAUSTED'
  | 'LOW_CONFIDENCE'
  | 'AMBIGUOUS_CANDIDATE'
  | 'VERIFICATION_FAILED'
  | 'REDACTION_FAILED'
  | 'AUDIT_INTEGRITY'
  | 'ASSERTION_LOCK'
  | 'PROVIDER_UNAVAILABLE'
  | 'CONFIG_INVALID';

export class SnifferError extends Error {
  readonly code: SnifferErrorCode;
  readonly evidence: Record<string, unknown>;

  constructor(code: SnifferErrorCode, message: string, evidence: Record<string, unknown> = {}) {
    super(message);
    this.name = 'SnifferError';
    this.code = code;
    this.evidence = evidence;
  }
}

export class RedactionError extends SnifferError {
  constructor(message: string, evidence: Record<string, unknown> = {}) {
    super('REDACTION_FAILED', message, evidence);
    this.name = 'RedactionError';
  }
}

export class AuditIntegrityError extends SnifferError {
  constructor(message: string, evidence: Record<string, unknown> = {}) {
    super('AUDIT_INTEGRITY', message, evidence);
    this.name = 'AuditIntegrityError';
  }
}

export class AssertionLockViolationError extends SnifferError {
  constructor(message: string, evidence: Record<string, unknown> = {}) {
    super('ASSERTION_LOCK', message, evidence);
    this.name = 'AssertionLockViolationError';
  }
}
