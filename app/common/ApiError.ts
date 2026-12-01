import { Memo } from "app/common/ACLPermissions";

/**
 * A tip for fixing an error.
 */
export interface ApiTip {
  action: "add-members" | "upgrade" | "ask-for-help" | "manage";
  message: string;
}

export type LimitType = "collaborators" | "docs" | "workspaces" | "assistant" | "apiCallsPerMonth";

/**
 * Documentation of a limit relevant to an API error.
 */
export interface ApiLimit {
  quantity: LimitType;  // what are we counting
  subquantity?: string;    // a nuance to what we are counting
  maximum: number;         // maximum allowed
  value: number;           // current value of quantity for user
  projectedValue: number;  // value of quantity expected if request had been allowed
}

/**
 * Details of a form value rejected because it is longer than the form allows.
 */
export interface FormValueTooLongDetails {
  /** The question of the form field, to tell the respondent which field to shorten. */
  question: string;
  /** The number of characters the form allows. */
  maximum: number;
  /** The number of characters that were submitted. */
  length: number;
}

/**
 * Structured details about an API error.
 */
export interface ApiErrorDetails {
  code?: ApiErrorCode;

  limit?: ApiLimit;

  // If set, this is the more user-friendly message to show to the user than error.message.
  userError?: string;

  // If set, describes a form submission rejected as too long.
  formValueTooLong?: FormValueTooLongDetails;

  // If set, contains suggestions for fixing a problem.
  tips?: ApiTip[];

  memos?: Memo[];
}

export type ApiErrorCode =
  | "UserNotConfirmed" |
  "FormNotFound" |
  "FormNotPublished" |
  "FormValueTooLong" |
  "ContextLimitExceeded" |
  "RestartUnavailable" |
  "AttachmentFileMissing" |
  "SyncNotOwned" |
  "SyncSourceDocNotFound" |
  "SyncOrphaned" |
  "SyncConfigMismatch" |
  "SyncAccessRestricted" |
  "SyncNoDestinationAccess" |
  "SyncSourceError" |
  "SyncTablesNotFound" |
  "SyncNotAllowed" |
  "SyncChainedSource" |
  "SyncChainedDestination" |
  "SyncFormulaColumns" |
  "SyncReferenceColumns" |
  "SyncAttachmentColumns" |
  "SyncRowLimitExceeded" |
  "SyncDeleted";

/**
 * An error with an http status code.
 */
export class ApiError extends Error {
  constructor(message: string, public status: number, public details?: ApiErrorDetails) {
    super(message);
  }
}
