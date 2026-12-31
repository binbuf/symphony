export type ProviderName = 'claude' | 'cursor' | 'opencode' | 'codex' | 'gemini' | 'antigravity' | 'fake';

/** v2 session kinds plus legacy fixture names still accepted by the fake provider. */
export type SessionKind =
  | 'execution'
  | 'ralph_start'
  | 'ralph_end'
  | 'advisor_pre'
  | 'advisor_post'
  | 'author_review'
  | 'timeout_check'
  | 'watch'
  | 'verify_repair'
  | 'advise_cli'
  | 'gap_analysis'
  | 'code_review'
  | 'art_pass'
  | 'goal_stop_audit'
  | 'task'
  | 'resume'
  | 'nudge'
  | 'continue'
  | 'escalate'
  | 'fallback'
  | 'wrapup'
  | 'judge'
  | 'repair';

export type Modality = 'text'|'image'|'audio'|'video'|'pdf';
export interface ProviderInputs {
  modalities:readonly Modality[];
  delivery:'native'|'file_tool'|'none';
}
export interface Attachment {
  artifactId:string;
  modality:Exclude<Modality,'text'>;
  mimeType:string;
  sha256:string;
  byteLength:number;
  durationMs?:number;
}
export interface DeliveredAttachment extends Attachment {bytes:Buffer}
export interface BuildCommandOpts {
  imageFiles?: readonly string[];
  attachments?:readonly DeliveredAttachment[];
  bin: string;
  prompt: string;
  /** The runner writes the prompt here first so every session keeps an auditable copy on disk. */
  promptFile: string;
  taskId: string;
  attempt: number;
  kind: SessionKind;
  /** Model role name (workhorse/art/escalation/author/advisor/utility), for role-aware fixtures. */
  role?: string;
  resumeId?: string;
  model?: string;
  /** Reasoning-effort / variant knob, already validated for this provider (e.g. "high"). */
  variant?: string;
  autoApprove: boolean;
  /** When true the session may read files but must not edit or run commands; adapters map this to their read-only mode. */
  readOnly?: boolean;
  budgetUsd?: number;
  extraArgs: string[];
  cwd: string;
}

export interface SpawnSpec {
  delivered?:string[];
  bin: string;
  args: string[];
  stdinPayload?: string;
  env?: Record<string, string>;
}

/**
 * Provider-reported token usage for one session, recorded as the provider spells it. Semantics
 * differ (for OpenAI-style usage `inputTokens` includes cached tokens; for Anthropic-style it
 * excludes cache reads/creations, which are summed into `cachedInputTokens`), so fields are never
 * synthesised: a provider that does not report a distinction leaves the field undefined.
 */
export interface TokenUsage {
  inputTokens?: number;
  /** Input served from / written to the prompt cache, where the provider reports it separately. */
  cachedInputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  totalTokens?: number;
}

export type NormalizedEvent =
  | { kind: 'init'; sessionId: string; model?: string }
  | { kind: 'thinking'; text: string }
  | { kind: 'text'; text: string }
  | { kind: 'tool_use'; toolId?:string; name: string; hint: string; input?: unknown }
  | { kind: 'tool_result'; toolId?:string; text: string; isError?: boolean }
  | ResultEvent
  | { kind: 'error'; text: string }
  | { kind: 'raw'; text: string; stream: 'stdout' | 'stderr' };

export interface ResultEvent {
  kind: 'result';
  ok: boolean;
  text: string;
  sessionId?: string;
  costUsd?: number;
  turns?: number;
  errorSubtype?: string;
  durationMs?: number;
  synthesized?: boolean;
  /** Token usage the provider reported with this result, when it reports it on the result event. */
  usage?: TokenUsage;
}

export interface ClassifyHints {
  apiErrorCategories: string[];
  errorTexts: string[];
  costUsd?: number;
  /** HTTP status parsed from a provider error event (e.g. 429, 503), when the adapter can see it. */
  httpStatus?: number;
  /** Provider-declared retryability (`isRetryable`), when an error event carries it. */
  retryable?: boolean;
  /** Server-requested delay before the next attempt, in seconds (Retry-After). */
  retryAfterSec?: number;
  /** Token usage accumulated across the session's events, when the provider reports it. */
  usage?: TokenUsage;
}

export interface LineParser {
  /** Intermediate messages are never a substitute for the provider's terminal result. */
  readonly requiresResult?: boolean;
  parse(line: string): NormalizedEvent[];
  hints(): ClassifyHints;
}

export type ReadOnlyEnforcement = 'flags' | 'evidence' | 'none';

export interface Provider {
  readonly inputs?:(model:string|undefined,readOnly:boolean)=>ProviderInputs;
  readonly name: ProviderName;
  readonly supportsBudget: boolean;
  readonly supportsResume: boolean;
  /** Whether the CLI has a reasoning-effort / variant knob the harness can set. */
  readonly supportsVariant: boolean;
  /** Whether a session's MCP servers can be scoped per invocation by the adapter (legacy; v2 delegates MCP). */
  readonly supportsMcp: boolean;
  /**
   * How this adapter enforces read-only auxiliary sessions (fail-closed contract):
   *  - `flags`: verified CLI flags / sandbox / tool denylist denying writes to the live checkout;
   *  - `evidence`: tools are disabled and a bounded evidence bundle is supplied inline;
   *  - `none`: cannot enforce read-only; auxiliary sessions must fail closed at preflight.
   */
  readonly readOnlyEnforcement: ReadOnlyEnforcement;
  /** Human-readable explanation of the read-only guarantee, surfaced by doctor. */
  readonly readOnlyNote?: string;
  /**
   * The variant ids a model advertises, when the provider exposes a per-model catalog (OpenCode
   * does). `undefined` means the catalog could not be read, so support is unknown; a provider with
   * no catalog leaves this undefined and accepts the variant for every model.
   */
  readonly modelVariants?: (bin: string, model: string | undefined) => Set<string> | undefined;
  /** Args appended to `bin` for a preflight auth check; exit 0 = authenticated. */
  readonly authCheckArgs?: string[];
  buildCommand(o: BuildCommandOpts): SpawnSpec;
  createParser(): LineParser;
}
