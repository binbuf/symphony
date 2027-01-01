import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import type { PathOverrides, Paths } from './paths.js';
import type { ProviderName } from './providers/types.js';
import type { Task } from './tasks.js';
import { UsageError, isRecord, parseTimeZone, type TimeZone } from './util.js';

export const PROVIDER_NAMES: ProviderName[] = ['claude', 'cursor', 'opencode', 'codex', 'gemini', 'antigravity', 'fake'];
export const MODEL_ROLES = ['workhorse', 'art', 'escalation', 'author', 'advisor', 'utility'] as const;
export type ModelRoleName = (typeof MODEL_ROLES)[number];

export interface ModelSpec {
  provider: ProviderName;
  /** OpenCode only: upstream provider for a bare model id. */
  modelProvider?: string;
  model: string;
  variant?: string;
}

export interface RoleAlias {
  role: ModelRoleName;
}

export type RoleConfig = ModelSpec | RoleAlias;

export interface ProviderConfig {
  bin: string;
  extraArgs: string[];
}

export interface RalphConfig {
  enabled: boolean;
  managerRole: ModelRoleName;
  maxSessionsPerTask: number;
  postReviewReserve?: number;
  maxSubtasksPerTask: number;
  allowSubtasks: boolean;
  allowPivot: boolean;
  consultAdvisorOnPivot: boolean;
  stallDetection: { enabled: boolean; maxRepeats: number };
}

export interface AdvisorConfig {
  adjudication: { enabled:boolean; maxRebuttals:0|1 };
  enabled: boolean;
  authorRole: ModelRoleName;
  advisorRole: ModelRoleName;
  preReview: boolean;
  postReview: boolean;
  granularity: 'task' | 'subtask';
  maxPreRounds: number;
  preSoftLimit?: number;
  postSoftLimit?: number;
  onPreExhausted: 'block' | 'proceed_with_advisor_notes';
  maxPostRejections: number;
  timeoutMin: number;
}

export interface TimeoutCheckConfig {
  enabled: boolean;
  role: ModelRoleName;
  initialDelayMin: number;
  intervalMin: number;
  hardTimeoutMin: number;
  idleFallbackMin: number;
  maxRerunsOnKill: number;
  timeoutMin: number;
}

export interface WatchConfig {
  enabled: boolean;
  role: ModelRoleName;
  intervalMin: number;
  onCriticalEvents: boolean;
  eventCooldownMin: number;
  timeoutMin: number;
}

export interface FlexConfig {
  variantPrefix: string;
  variants: string[];
  onUnavailable: 'wait' | 'block' | 'standard';
  pollIntervalSec: number;
  maxWaitMin: number;
  onMaxWaitExceeded: 'block' | 'fail' | 'standard';
  standardVariant?: string;
}

export type ExecutionMode = 'roadmap' | 'goals' | 'auto';
export type PreReviewMode = 'auto' | 'advisor_only' | 'full' | 'off';
export type ReviewCadence = 'every_task' | 'periodic' | 'before_stop' | 'off';
export type ArtPassCadence = 'on_ui_touch' | 'every_task' | 'periodic' | 'before_stop' | 'off';
export type FindingSeverity = 'critical' | 'high' | 'medium' | 'low';

export interface ExecutionConfig {
  profile: 'standard' | 'trusted_local' | 'windows_appcontainer';
  mode: ExecutionMode;
  autoApprove: boolean;
  onBlocked: 'stop' | 'continue';
  nudgeOnMissingResult: boolean;
}

export interface GoalCodeReviewConfig {
  enabled: boolean;
  role: ModelRoleName;
  cadence: ReviewCadence;
  everyNTasks: number;
  minBlockingSeverity: FindingSeverity;
}

export interface GoalArtPassConfig {
  captureManifest?:string;
  taskCaptureManifest?:string;
  requiredModalities?: Array<'image'|'audio'|'video'|'pdf'>;
  enabled: boolean;
  role: ModelRoleName;
  cadence: ArtPassCadence;
  everyNTasks: number;
  pathGlobs: string[];
  minBlockingSeverity: FindingSeverity;
}

export interface CalibrationRule {
  item: string;
  approver?: string;
  manifest?: string;
  focusGoals?: string[];
  waitFor?: string[];
  checkpoint?: { required: string[]; maxStalledTasks: number; setupBudget?: number };
}

export interface GoalsConfig {
  plannerRole: ModelRoleName;
  preReviewMode: PreReviewMode;
  requireAdvisorStopApproval: boolean;
  stopAuditRole: ModelRoleName;
  requireVerificationOnStop: boolean;
  designDocs: string[];
  inlineDesignBudgetChars: number;
  maxGoalsBytes: number;
  baselineVerifyOnStart: boolean;
  maxCycles: number;
  onMaxCycles: 'block' | 'pause';
  maxStopRejections: number;
  maxConsecutiveStopAttempts: number;
  maxStopAttemptsPerRun: number;
  maxReviewFixCycles: number;
  maxSameGapRepeats: number;
  maxNoProgressCycles: number;
  progressProbe?: string;
  onApproachBlocked?: 'stop' | 'reassess';
  calibration?: CalibrationRule & { following?: CalibrationRule[] };
  requireReviewImpact?: boolean;
  reviewFixSoftLimit?: number;
  timeoutMin: number;
  codeReview: GoalCodeReviewConfig;
  artPass: GoalArtPassConfig;
}

export interface ContextConfig {
  memoryBudgetChars: number;
  maxNotesPerSession: number;
  repoMap: boolean;
  designDocs: boolean;
  maxTaskBytes: number;
}

export interface VerifyConfig {
  command: string;
  intermediateCommand?: string;
  infer: boolean;
  timeoutMin: number;
  retries: number;
  repair: boolean;
  repairAttempts: number;
  repairTimeoutMin: number;
  profiles: Record<string, string>;
}

export interface GitConfig {
  commitPerSession: boolean;
  checkpointMode: 'commit' | 'ref';
  autoIgnoreUntracked: boolean;
  extraIgnore: string[];
  commitMessageTemplate: string;
}

export interface LimitsConfig {
  maxMinutesPerRun: number;
  workspaceTtlHours?: number;
  strictPerCallBudget: boolean;
  acknowledgeUnmeteredRoutes: Array<{ provider: ProviderName; model: string; variant?: string }>;
  maxTasksPerRun: number;
  maxSessionsPerRun: number;
  maxTokensPerRun: number;
  maxCostUsdPerRun: number;
  maxCostUsdPerTask: number;
  maxMinutesPerTask: number;
  maxSubtaskDepth: number;
  nudgeTimeoutMin: number;
  prepareTimeoutMin: number;
  promptRetentionDays:number;
  transcriptRetentionDays:number;
  streamRetentionDays: number;
  maxStreamRows: number;
}

export interface RetryConfig {
  maxAttempts: number;
  baseSec: number;
  factor: number;
  maxSec: number;
  jitter: number;
  honorRetryAfter: boolean;
}

export interface HaltConfig {
  maxConsecutiveFailures: number;
  maxAttemptsPerTask: number;
  onCategories: string[];
}

export interface LoggingConfig {
  level: 'quiet' | 'progress' | 'verbose';
  heartbeatSeconds: number;
  showAgentActivity: boolean;
  streamVerification: boolean;
  showResourceUsage: boolean;
}

export interface UiConfig {
  tui: boolean;
  timeZone: TimeZone;
}

export interface SlackEvents {
  runStart: boolean;
  taskStart: boolean;
  taskDone: boolean;
  taskFailed: boolean;
  taskBlocked: boolean;
  advisorReview: boolean;
  ralphPivot: boolean;
  timeoutCheck: boolean;
  watch: boolean;
  budgetClose: boolean;
  budgetExceeded: boolean;
  halt: boolean;
  runEnd: boolean;
  gapAnalysis: boolean;
  codeReview: boolean;
  artPass: boolean;
  goalsMet: boolean;
}

export interface SlackConfig {
  enabled: boolean;
  apiKeyEnv: string;
  project: string;
  channel: string;
  user: string;
  mention: boolean;
  timeoutMs: number;
  events: SlackEvents;
}

export interface HooksConfig {
  afterTask?: string;
  onHalt?: string;
  onBlocked?: string;
  onRunEnd?: string;
}

export interface TaskSetConfig {
  name: string;
  mode?: ExecutionMode;
  docs?: string;
  paths?: PathOverrides;
}

export interface Config {
  models: Record<ModelRoleName, RoleConfig>;
  providers: Record<ProviderName, ProviderConfig>;
  ralph: RalphConfig;
  advisor: AdvisorConfig;
  goals: GoalsConfig;
  timeoutCheck: TimeoutCheckConfig;
  watch: WatchConfig;
  flex: FlexConfig;
  execution: ExecutionConfig;
  context: ContextConfig;
  verify: VerifyConfig;
  git: GitConfig;
  limits: LimitsConfig;
  retry: RetryConfig;
  halt: HaltConfig;
  ui: UiConfig;
  logging: LoggingConfig;
  slack: SlackConfig;
  hooks: HooksConfig;
  paths: PathOverrides;
  taskSets: TaskSetConfig[];
}

export const DEFAULT_MODELS: Record<ModelRoleName, RoleConfig> = {
  workhorse: { provider: 'opencode', modelProvider: 'deepinfra', model: 'deepseek-ai/DeepSeek-V4.1-Flash-1214', variant: 'high' },
  art: { provider: 'codex', model: 'gpt-6.3-astra', variant: 'high' },
  escalation: { provider: 'codex', model: 'gpt-6.3-astra', variant: 'high' },
  author: { provider: 'codex', model: 'gpt-6.3-astra', variant: 'high' },
  advisor: { provider: 'antigravity', model: 'gemini-4-neon-high', variant: 'high' },
  utility: { role: 'workhorse' },
};

export const DEFAULT_PROVIDERS: Record<ProviderName, ProviderConfig> = {
  opencode: { bin: 'opencode', extraArgs: [] },
  codex: { bin: 'codex', extraArgs: [] },
  antigravity: { bin: 'agy', extraArgs: [] },
  claude: { bin: 'claude', extraArgs: [] },
  cursor: { bin: 'agent', extraArgs: [] },
  gemini: { bin: 'gemini', extraArgs: [] },
  fake: { bin: process.execPath, extraArgs: [] },
};

export const DEFAULTS: Config = {
  models: DEFAULT_MODELS,
  providers: DEFAULT_PROVIDERS,
  ralph: {
    enabled: true,
    managerRole: 'author',
    maxSessionsPerTask: 13,
    maxSubtasksPerTask: 13,
    postReviewReserve: 5,
    allowSubtasks: true,
    allowPivot: true,
    consultAdvisorOnPivot: true,
    stallDetection: { enabled: true, maxRepeats: 2 },
  },
  advisor: {
    adjudication: { enabled:true, maxRebuttals:1 },
    enabled: true,
    authorRole: 'author',
    advisorRole: 'advisor',
    preReview: true,
    postReview: true,
    granularity: 'task',
    maxPreRounds: 6,
    onPreExhausted: 'block',
    maxPostRejections: 5,
    timeoutMin: 15,
  },
  goals: {
    plannerRole: 'author',
    preReviewMode: 'auto',
    requireAdvisorStopApproval: true,
    stopAuditRole: 'advisor',
    requireVerificationOnStop: true,
    designDocs: [],
    inlineDesignBudgetChars: 24000,
    maxGoalsBytes: 32768,
    baselineVerifyOnStart: true,
    maxCycles: 20,
    onMaxCycles: 'block',
    maxStopRejections: 2,
    maxConsecutiveStopAttempts: 2,
    maxStopAttemptsPerRun: 6,
    maxReviewFixCycles: 5,
    maxSameGapRepeats: 2,
    maxNoProgressCycles: 3,
    timeoutMin: 15,
    codeReview: {
      enabled: true,
      role: 'advisor',
      cadence: 'every_task',
      everyNTasks: 1,
      minBlockingSeverity: 'high',
    },
    artPass: {
      enabled: true,
      role: 'advisor',
      cadence: 'on_ui_touch',
      everyNTasks: 2,
      pathGlobs: [
        '**/*.{tsx,jsx,vue,svelte,html,css,scss,less,svg,glsl,wgsl}',
        '**/styles/**',
        '**/ui/**',
        '**/components/**',
        '**/assets/**',
      ],
      minBlockingSeverity: 'high',
    },
  },
  timeoutCheck: {
    enabled: true,
    role: 'utility',
    initialDelayMin: 25,
    intervalMin: 15,
    hardTimeoutMin: 240,
    idleFallbackMin: 20,
    maxRerunsOnKill: 2,
    timeoutMin: 5,
  },
  watch: {
    enabled: true,
    role: 'utility',
    intervalMin: 60,
    onCriticalEvents: true,
    eventCooldownMin: 5,
    timeoutMin: 5,
  },
  flex: {
    variantPrefix: 'flex-',
    variants: [],
    onUnavailable: 'wait',
    pollIntervalSec: 60,
    maxWaitMin: 0,
    onMaxWaitExceeded: 'block',
  },
  execution: {
    profile: 'standard',
    mode: 'roadmap',
    autoApprove: true,
    onBlocked: 'stop',
    nudgeOnMissingResult: true,
  },
  context: {
    memoryBudgetChars: 10000,
    maxNotesPerSession: 12,
    repoMap: true,
    designDocs: true,
    maxTaskBytes: 32768,
  },
  verify: {
    command: '',
    infer: true,
    timeoutMin: 30,
    retries: 1,
    repair: false,
    repairAttempts: 1,
    repairTimeoutMin: 45,
    profiles: {},
  },
  git: {
    commitPerSession: true,
    checkpointMode: 'commit',
    autoIgnoreUntracked: true,
    extraIgnore: [],
    commitMessageTemplate: '{id}: {title} [{status}]',
  },
  limits: {
    maxMinutesPerRun: 0,
    strictPerCallBudget: false,
    acknowledgeUnmeteredRoutes: [],
    maxTasksPerRun: 0,
    maxSessionsPerRun: 0,
    maxTokensPerRun: 0,
    maxCostUsdPerRun: 0,
    maxCostUsdPerTask: 0,
    maxMinutesPerTask: 0,
    maxSubtaskDepth: 2,
    nudgeTimeoutMin: 45,
    prepareTimeoutMin: 60,
    promptRetentionDays:0,transcriptRetentionDays:0,
    streamRetentionDays: 7,
    maxStreamRows: 100000,
  },
  retry: {
    maxAttempts: 8,
    baseSec: 30,
    factor: 2,
    maxSec: 900,
    jitter: 0.2,
    honorRetryAfter: true,
  },
  halt: {
    maxConsecutiveFailures: 2,
    maxAttemptsPerTask: 3,
    onCategories: ['auth', 'billing', 'usage_limit', 'model', 'config'],
  },
  ui: { tui: true, timeZone: 'local' },
  logging: { level: 'progress', heartbeatSeconds: 60, showAgentActivity: true, streamVerification: true, showResourceUsage: true },
  slack: {
    enabled: false,
    apiKeyEnv: 'SLACK_BOT_TOKEN',
    project: '',
    channel: '',
    user: '',
    mention: true,
    timeoutMs: 10000,
    events: {
      runStart: true,
      taskStart: false,
      taskDone: true,
      taskFailed: true,
      taskBlocked: true,
      advisorReview: true,
      ralphPivot: true,
      timeoutCheck: true,
      watch: true,
      budgetClose: true,
      budgetExceeded: true,
      halt: true,
      runEnd: true,
      gapAnalysis: false,
      codeReview: false,
      artPass: false,
      goalsMet: true,
    },
  },
  hooks: {},
  paths: {},
  taskSets: [],
};

const providerEnum = z.enum(PROVIDER_NAMES as [ProviderName, ...ProviderName[]]);
const roleEnum = z.enum([...MODEL_ROLES] as [ModelRoleName, ...ModelRoleName[]]);
const nonEmpty = z.string().trim().min(1);
const nonNeg = z.number().finite().min(0);
const positive = z.number().finite().positive();
const nonNegInt = z.number().int().min(0);

const modelSpecSchema = z.strictObject({
  provider: providerEnum,
  modelProvider: nonEmpty.optional(),
  model: nonEmpty,
  variant: nonEmpty.optional(),
});
const roleSchema = z.union([
  modelSpecSchema,
  z.strictObject({ role: roleEnum }),
]);

const providersSchema = z.strictObject({
  opencode: z.strictObject({ bin: nonEmpty.optional(), extraArgs: z.array(z.string()).optional() }).prefault({}),
  codex: z.strictObject({ bin: nonEmpty.optional(), extraArgs: z.array(z.string()).optional() }).prefault({}),
  antigravity: z.strictObject({ bin: nonEmpty.optional(), extraArgs: z.array(z.string()).optional() }).prefault({}),
  claude: z.strictObject({ bin: nonEmpty.optional(), extraArgs: z.array(z.string()).optional() }).prefault({}),
  cursor: z.strictObject({ bin: nonEmpty.optional(), extraArgs: z.array(z.string()).optional() }).prefault({}),
  gemini: z.strictObject({ bin: nonEmpty.optional(), extraArgs: z.array(z.string()).optional() }).prefault({}),
  fake: z.strictObject({ bin: nonEmpty.optional(), extraArgs: z.array(z.string()).optional() }).prefault({}),
}).prefault({});

const modelsSchema = z.strictObject({
  workhorse: roleSchema.optional(),
  art: roleSchema.optional(),
  escalation: roleSchema.optional(),
  author: roleSchema.optional(),
  advisor: roleSchema.optional(),
  utility: roleSchema.optional(),
}).prefault({});

const ralphSchema = z.strictObject({
  enabled: z.boolean().optional(),
  managerRole: roleEnum.optional(),
  maxSessionsPerTask: nonNegInt.optional(),
  postReviewReserve: nonNegInt.optional(),
  maxSubtasksPerTask: nonNegInt.optional(),
  allowSubtasks: z.boolean().optional(),
  allowPivot: z.boolean().optional(),
  consultAdvisorOnPivot: z.boolean().optional(),
  stallDetection: z.strictObject({
    enabled: z.boolean().optional(),
    maxRepeats: nonNegInt.optional(),
  }).prefault({}),
}).prefault({});

const advisorSchema = z.strictObject({
  adjudication:z.strictObject({enabled:z.boolean().optional(),maxRebuttals:z.union([z.literal(0),z.literal(1)]).optional()}).optional(),
  enabled: z.boolean().optional(),
  authorRole: roleEnum.optional(),
  advisorRole: roleEnum.optional(),
  preReview: z.boolean().optional(),
  postReview: z.boolean().optional(),
  granularity: z.enum(['task', 'subtask']).optional(),
  maxPreRounds: nonNegInt.optional(),
  preSoftLimit: nonNegInt.optional(),
  postSoftLimit: nonNegInt.optional(),
  onPreExhausted: z.enum(['block', 'proceed_with_advisor_notes']).optional(),
  maxPostRejections: nonNegInt.optional(),
  timeoutMin: positive.optional(),
}).prefault({});

const timeoutCheckSchema = z.strictObject({
  enabled: z.boolean().optional(),
  role: roleEnum.optional(),
  initialDelayMin: nonNeg.optional(),
  intervalMin: positive.optional(),
  hardTimeoutMin: positive.optional(),
  idleFallbackMin: nonNeg.optional(),
  maxRerunsOnKill: nonNegInt.optional(),
  timeoutMin: positive.optional(),
}).prefault({});

const watchSchema = z.strictObject({
  enabled: z.boolean().optional(),
  role: roleEnum.optional(),
  intervalMin: positive.optional(),
  onCriticalEvents: z.boolean().optional(),
  eventCooldownMin: nonNeg.optional(),
  timeoutMin: positive.optional(),
}).prefault({});

const flexSchema = z.strictObject({
  variantPrefix: z.string().optional(),
  variants: z.array(z.string()).optional(),
  onUnavailable: z.enum(['wait', 'block', 'standard']).optional(),
  pollIntervalSec: nonNeg.optional(),
  maxWaitMin: nonNeg.optional(),
  onMaxWaitExceeded: z.enum(['block', 'fail', 'standard']).optional(),
  standardVariant: nonEmpty.optional(),
}).prefault({});

const executionModeEnum = z.enum(['roadmap', 'goals', 'auto']);
const severityEnum = z.enum(['critical', 'high', 'medium', 'low']);

const executionSchema = z.strictObject({
  profile: z.enum(['standard', 'trusted_local','windows_appcontainer']).optional(),
  mode: executionModeEnum.optional(),
  autoApprove: z.boolean().optional(),
  onBlocked: z.enum(['stop', 'continue']).optional(),
  nudgeOnMissingResult: z.boolean().optional(),
}).prefault({});

const probeId = z.string().regex(/^[\w.:/-]{1,160}$/);
const calibrationRule = {
  item:probeId,
  checkpoint:z.strictObject({
    required:z.array(probeId).min(1).max(100),
    maxStalledTasks:z.number().int().positive(),
    setupBudget:z.number().int().nonnegative().optional(),
  }).optional(),
  approver:nonEmpty.optional(),
  manifest:nonEmpty.optional(),
  waitFor:z.array(nonEmpty).min(1).optional(),
  focusGoals:z.array(nonEmpty).min(1).optional(),
};
const calibrationSchema = z.strictObject({
  ...calibrationRule,
  following:z.array(z.strictObject(calibrationRule)).min(1).optional(),
}).refine(rule => {
  const items=[rule.item,...(rule.following ?? []).map(r=>r.item)];
  return new Set(items).size===items.length;
}, 'Calibration items must be unique').refine(first=>{
  const rules=[first,...first.following??[]];
  const ids=new Set(rules.map(r=>r.item));
  for(const rule of rules){
    if(!rule.checkpoint)continue;
    if(!rule.focusGoals?.length)return false;
    for(const id of rule.checkpoint.required){
      if(ids.has(id))return false;
      ids.add(id);
    }
  }
  return true;
}, 'Each checkpoint needs focusGoals and distinct outcome IDs separate from calibration items').refine(first=>{
  const rules=[first,...first.following??[]];
  for(let i=0;i<rules.length;i++){
    const peers=rules[i].waitFor??[];
    for(const item of peers){
      const peer=rules[++i];
      if(!peer || peer.item!==item || peer.waitFor)return false;
    }
  }
  return true;
}, 'waitFor must list the immediately following calibration items in order without nested groups');

const goalsSchema = z.strictObject({
  plannerRole: roleEnum.optional(),
  preReviewMode: z.enum(['auto', 'advisor_only', 'full', 'off']).optional(),
  requireAdvisorStopApproval: z.boolean().optional(),
  stopAuditRole: roleEnum.optional(),
  requireVerificationOnStop: z.boolean().optional(),
  designDocs: z.array(nonEmpty).optional(),
  inlineDesignBudgetChars: positive.optional(),
  maxGoalsBytes: positive.optional(),
  baselineVerifyOnStart: z.boolean().optional(),
  maxCycles: nonNegInt.optional(),
  onMaxCycles: z.enum(['block', 'pause']).optional(),
  maxStopRejections: nonNegInt.optional(),
  maxConsecutiveStopAttempts: nonNegInt.optional(),
  maxStopAttemptsPerRun: nonNegInt.optional(),
  maxReviewFixCycles: nonNegInt.optional(),
  maxSameGapRepeats: nonNegInt.optional(),
  maxNoProgressCycles: nonNegInt.optional(),
  progressProbe: nonEmpty.optional(),
  onApproachBlocked:z.enum(['stop','reassess']).optional(),
  calibration:calibrationSchema.optional(),
  requireReviewImpact:z.boolean().optional(),
  reviewFixSoftLimit: nonNegInt.optional(),
  timeoutMin: positive.optional(),
  codeReview: z.strictObject({
    enabled: z.boolean().optional(),
    role: roleEnum.optional(),
    cadence: z.enum(['every_task', 'periodic', 'before_stop', 'off']).optional(),
    everyNTasks: z.number().int().min(1).optional(),
    minBlockingSeverity: severityEnum.optional(),
  }).prefault({}),
  artPass: z.strictObject({
    captureManifest:nonEmpty.optional(),
    taskCaptureManifest:nonEmpty.refine(s=>s.includes('{task}'),'Expected {task} in task capture manifest').optional(),
    requiredModalities:z.array(z.enum(['image','audio','video','pdf'])).max(4).optional(),
    enabled: z.boolean().optional(),
    role: roleEnum.optional(),
    cadence: z.enum(['on_ui_touch', 'every_task', 'periodic', 'before_stop', 'off']).optional(),
    everyNTasks: z.number().int().min(1).optional(),
    pathGlobs: z.array(nonEmpty).optional(),
    minBlockingSeverity: severityEnum.optional(),
  }).prefault({}),
}).prefault({});

const contextSchema = z.strictObject({
  memoryBudgetChars: nonNeg.optional(),
  maxNotesPerSession: nonNegInt.optional(),
  repoMap: z.boolean().optional(),
  designDocs: z.boolean().optional(),
  maxTaskBytes: positive.optional(),
}).prefault({});

const verifySchema = z.strictObject({
  intermediateCommand: nonEmpty.optional(),
  command: z.string().optional(),
  infer: z.boolean().optional(),
  timeoutMin: positive.optional(),
  retries: nonNegInt.optional(),
  repair: z.boolean().optional(),
  repairAttempts: nonNegInt.optional(),
  repairTimeoutMin: positive.optional(),
  profiles: z.record(nonEmpty, nonEmpty).optional(),
}).prefault({});

const gitSchema = z.strictObject({
  commitPerSession: z.boolean().optional(),
  checkpointMode: z.enum(['commit', 'ref']).optional(),
  autoIgnoreUntracked: z.boolean().optional(),
  extraIgnore: z.array(z.string()).optional(),
  commitMessageTemplate: z.string().optional(),
}).prefault({});

const limitsSchema = z.strictObject({
  maxMinutesPerRun: nonNeg.optional(),
  workspaceTtlHours: positive.optional(),
  strictPerCallBudget: z.boolean().optional(),
  acknowledgeUnmeteredRoutes: z.array(z.strictObject({
    provider: providerEnum, model: nonEmpty, variant: nonEmpty.optional(),
  })).optional(),
  maxTasksPerRun: nonNegInt.optional(),
  maxSessionsPerRun: nonNegInt.optional(),
  maxTokensPerRun: nonNegInt.optional(),
  maxCostUsdPerRun: nonNeg.optional(),
  maxCostUsdPerTask: nonNeg.optional(),
  maxMinutesPerTask: nonNeg.optional(),
  maxSubtaskDepth: nonNegInt.optional(),
  nudgeTimeoutMin: positive.optional(),
  prepareTimeoutMin: positive.optional(),
  promptRetentionDays:nonNeg.optional(),transcriptRetentionDays:nonNeg.optional(),
  streamRetentionDays: nonNeg.optional(),
  maxStreamRows: nonNegInt.optional(),
}).prefault({});

const retrySchema = z.strictObject({
  maxAttempts: nonNegInt.optional(),
  baseSec: nonNeg.optional(),
  factor: z.number().finite().min(1).optional(),
  maxSec: nonNeg.optional(),
  jitter: z.number().finite().min(0).max(1).optional(),
  honorRetryAfter: z.boolean().optional(),
}).prefault({});

const haltSchema = z.strictObject({
  maxConsecutiveFailures: nonNegInt.optional(),
  maxAttemptsPerTask: nonNegInt.optional(),
  onCategories: z.array(z.string()).optional(),
}).prefault({});

const slackEventsSchema = z.strictObject({
  runStart: z.boolean().optional(),
  taskStart: z.boolean().optional(),
  taskDone: z.boolean().optional(),
  taskFailed: z.boolean().optional(),
  taskBlocked: z.boolean().optional(),
  advisorReview: z.boolean().optional(),
  ralphPivot: z.boolean().optional(),
  timeoutCheck: z.boolean().optional(),
  watch: z.boolean().optional(),
  budgetClose: z.boolean().optional(),
  budgetExceeded: z.boolean().optional(),
  halt: z.boolean().optional(),
  runEnd: z.boolean().optional(),
  gapAnalysis: z.boolean().optional(),
  codeReview: z.boolean().optional(),
  artPass: z.boolean().optional(),
  goalsMet: z.boolean().optional(),
}).prefault({});

const slackSchema = z.strictObject({
  enabled: z.boolean().optional(),
  apiKeyEnv: nonEmpty.optional(),
  project: z.string().optional(),
  channel: z.string().optional(),
  user: z.string().optional(),
  mention: z.boolean().optional(),
  timeoutMs: positive.optional(),
  events: slackEventsSchema,
}).prefault({});

const hooksSchema = z.strictObject({
  afterTask: z.string().optional(),
  onHalt: z.string().optional(),
  onBlocked: z.string().optional(),
  onRunEnd: z.string().optional(),
}).prefault({});

const pathsSchema = z.strictObject({
  workspacesDir: nonEmpty.optional(),
  docs: z.string().optional(),
  roadmap: z.string().optional(),
  goals: z.string().optional(),
  progress: z.string().optional(),
  progressDir: z.string().optional(),
  tasks: z.string().optional(),
  design: z.string().optional(),
  adr: z.string().optional(),
  logs: z.string().optional(),
  index: z.string().optional(),
  stop: z.string().optional(),
  state: z.string().optional(),
  runs: z.string().optional(),
  log: z.string().optional(),
}).prefault({});

const taskSetSchema = z.strictObject({
  name: nonEmpty,
  mode: executionModeEnum.optional(),
  docs: z.string().optional(),
  paths: pathsSchema.optional(),
});

const rawConfigSchema = z.strictObject({
  models: modelsSchema,
  providers: providersSchema,
  ralph: ralphSchema,
  advisor: advisorSchema,
  goals: goalsSchema,
  timeoutCheck: timeoutCheckSchema,
  watch: watchSchema,
  flex: flexSchema,
  execution: executionSchema,
  context: contextSchema,
  verify: verifySchema,
  git: gitSchema,
  limits: limitsSchema,
  retry: retrySchema,
  halt: haltSchema,
  logging: z.strictObject({
    level: z.enum(['quiet', 'progress', 'verbose']).optional(),
    heartbeatSeconds: z.number().int().min(0).max(86400).optional(),
    showAgentActivity: z.boolean().optional(),
    streamVerification: z.boolean().optional(),
    showResourceUsage: z.boolean().optional(),
  }).prefault({}),
  ui: z.strictObject({
    tui: z.boolean().optional(),
    timeZone: z.union([z.string(), z.number()]).optional(),
  }).prefault({}),
  slack: slackSchema,
  hooks: hooksSchema,
  paths: pathsSchema,
  taskSets: z.array(taskSetSchema).optional(),
});

function pickModel(base: RoleConfig, raw: unknown): RoleConfig {
  if (!raw) return base;
  if ('role' in (raw as Record<string, unknown>)) return { role: (raw as { role: ModelRoleName }).role };
  return raw as ModelSpec;
}

function mergeDeep<T extends Record<string, unknown>>(base: T, raw: unknown): T {
  if (!isRecord(raw)) return base;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined) continue;
    if (isRecord(v) && isRecord(out[k])) out[k] = mergeDeep(out[k] as Record<string, unknown>, v);
    else out[k] = v;
  }
  return out as T;
}

function formatZodError(err: z.ZodError, source: string): string {
  return err.issues
    .map((issue) => `${source}: ${issue.path.length ? issue.path.join('.') : '(root)'}: ${issue.message}`)
    .join('\n');
}

/** Resolve a role name through utility aliases to a concrete model spec. */
export function resolveRole(config: Config, role: ModelRoleName = 'workhorse'): ModelSpec {
  const seen = new Set<ModelRoleName>();
  let name: ModelRoleName = role;
  for (;;) {
    if (seen.has(name)) throw new UsageError(`models.${role}: circular role alias (${[...seen, name].join(' -> ')})`);
    seen.add(name);
    const entry = config.models[name] ?? DEFAULTS.models[name];
    if (!('role' in entry)) return entry;
    name = entry.role;
  }
}

/** Compose the model string handed to the CLI (`provider/model` for OpenCode). */
export function composeModel(providerName: ProviderName, modelProvider: string | undefined, model: string | undefined): string | undefined {
  if (providerName !== 'opencode' || !model || !modelProvider) return model;
  const prefix = `${modelProvider}/`;
  return model.startsWith(prefix) ? model : `${prefix}${model}`;
}

/** True when `variant` selects a flex service-tier variant. */
export function isFlexVariant(config: Config, variant: string | undefined): boolean {
  const v = variant?.trim();
  if (!v) return false;
  if (config.flex.variantPrefix && v.startsWith(config.flex.variantPrefix)) return true;
  return config.flex.variants.includes(v);
}

/** Keep the variant shown in pilot preflight in sync with the execution fallback. */
export function standardFlexVariant(config: Config, variant: string): string {
  const prefix = config.flex.variantPrefix;
  return config.flex.standardVariant ?? (prefix && variant.startsWith(prefix) ? variant.slice(prefix.length) : variant);
}

export interface CliOverrides {
  mode?: string;
  goalsPath?: string;
  baseline?: string;
  replan?: boolean;
  role?: string;
  provider?: string;
  model?: string;
  modelProvider?: string;
  variant?: string;
  timeoutMin?: number;
  budgetUsd?: number;
  maxCostUsd?: number;
  maxTasks?: number;
  maxIterations?: number;
  safe?: boolean;
  noNudge?: boolean;
  configPath?: string;
}

export interface SessionSpec {
  role?: ModelRoleName;
  providerName: ProviderName;
  bin: string;
  model?: string;
  variant?: string;
  extraArgs: string[];
  budgetUsd?: number;
  timeoutMin: number;
  idleTimeoutMin: number;
  autoApprove: boolean;
  readOnly?: boolean;
  sources: { provider: string; model: string; modelProvider: string; variant: string; role: string };
}

function asProviderName(x: unknown, where: string): ProviderName {
  if (typeof x !== 'string' || !(PROVIDER_NAMES as string[]).includes(x)) {
    throw new UsageError(`${where}: unknown provider ${JSON.stringify(x)}; expected one of ${PROVIDER_NAMES.join(', ')}`);
  }
  return x as ProviderName;
}

function asRoleName(x: unknown, where: string): ModelRoleName {
  if (typeof x !== 'string' || !(MODEL_ROLES as readonly string[]).includes(x)) {
    throw new UsageError(`${where}: unknown model role ${JSON.stringify(x)}; expected one of ${MODEL_ROLES.join(', ')}`);
  }
  return x as ModelRoleName;
}

export interface ResolveSessionOptions {
  role?: ModelRoleName | string;
  cli?: CliOverrides;
  env?: NodeJS.ProcessEnv;
  task?: Task;
  /** Ralph/Advisor dynamic role assignment; always loses to CLI/env/human task overrides. */
  assignedRole?: string;
  readOnly?: boolean;
  timeoutMin?: number;
  kind?: string;
}

/**
 * Resolve a session model with strict override precedence:
 * CLI flags > environment > human task front matter > Ralph/Advisor assigned role > models.workhorse.
 */
export function resolveSession(config: Config, opts: ResolveSessionOptions = {}): { spec: SessionSpec; warnings: string[] } {
  const warnings: string[] = [];
  const cli = opts.cli ?? {};
  const env = opts.env ?? process.env;
  const meta = opts.task?.meta ?? {};
  const humanRoleMeta = meta.role?.trim();
  const humanExplicit = Boolean(humanRoleMeta || meta.provider || meta.model || meta.variant || meta.modelProvider);

  let roleName: ModelRoleName;
  let roleSource: string;
  if (opts.role) { roleName = asRoleName(opts.role, '--role'); roleSource = 'cli role'; }
  else if (cli.role) { roleName = asRoleName(cli.role, '--role'); roleSource = '--role'; }
  else if (env.SYMPHONY_ROLE) { roleName = asRoleName(env.SYMPHONY_ROLE, 'env SYMPHONY_ROLE'); roleSource = 'env SYMPHONY_ROLE'; }
  else if (humanRoleMeta) { roleName = asRoleName(humanRoleMeta, `${opts.task?.taskFileRel ?? 'task'} front matter`); roleSource = 'task front matter'; }
  else if (opts.assignedRole) { roleName = asRoleName(opts.assignedRole, 'assigned role'); roleSource = 'assigned role'; }
  else { roleName = 'workhorse'; roleSource = 'default'; }

  const roleSpec = resolveRole(config, roleName);

  // Human-authored explicit provider/model/variant fields beat an assigned role's model choice.
  const useHumanFields = humanExplicit && !opts.role && !cli.role && !env.SYMPHONY_ROLE;
  let providerName: ProviderName;
  let providerSource: string;
  if (cli.provider) { providerName = asProviderName(cli.provider, '--provider'); providerSource = '--provider'; }
  else if (env.SYMPHONY_PROVIDER) { providerName = asProviderName(env.SYMPHONY_PROVIDER, 'env SYMPHONY_PROVIDER'); providerSource = 'env SYMPHONY_PROVIDER'; }
  else if (useHumanFields && meta.provider) { providerName = asProviderName(meta.provider, `${opts.task?.taskFileRel ?? 'task'} front matter`); providerSource = 'task front matter'; }
  else { providerName = roleSpec.provider; providerSource = roleSource === 'default' ? 'models.workhorse' : `models.${roleName}`; }

  let model: string | undefined;
  let modelSource: string;
  if (cli.model) { model = cli.model; modelSource = '--model'; }
  else if (env.SYMPHONY_MODEL) { model = env.SYMPHONY_MODEL; modelSource = 'env SYMPHONY_MODEL'; }
  else if (useHumanFields && meta.model) { model = meta.model; modelSource = 'task front matter'; }
  else {
    // A different provider selected by an override has no role model for that provider unless the role matches.
    model = providerName === roleSpec.provider ? roleSpec.model : roleSpec.model;
    modelSource = providerName === roleSpec.provider ? `models.${roleName}` : `models.${roleName}`;
  }

  let modelProvider: string | undefined;
  let modelProviderSource: string;
  if (cli.modelProvider !== undefined) { modelProvider = cli.modelProvider.trim() || undefined; modelProviderSource = '--model-provider'; }
  else if (env.SYMPHONY_MODEL_PROVIDER) { modelProvider = env.SYMPHONY_MODEL_PROVIDER.trim() || undefined; modelProviderSource = 'env SYMPHONY_MODEL_PROVIDER'; }
  else if (useHumanFields && meta.modelProvider) { modelProvider = meta.modelProvider.trim() || undefined; modelProviderSource = 'task front matter'; }
  else { modelProvider = providerName === roleSpec.provider ? roleSpec.modelProvider : undefined; modelProviderSource = roleSource === 'default' ? 'models.workhorse' : `models.${roleName}`; }
  if (modelProvider && providerName !== 'opencode') {
    const explicit = modelProviderSource === '--model-provider' || modelProviderSource === 'env SYMPHONY_MODEL_PROVIDER' || modelProviderSource === 'task front matter';
    if (explicit) warnings.push(`modelProvider "${modelProvider}" ignored: provider ${providerName} takes a bare model id [${modelProviderSource}]`);
    modelProvider = undefined;
  }
  model = composeModel(providerName, modelProvider, model);

  let variant: string | undefined;
  let variantSource: string;
  if (cli.variant !== undefined) { variant = cli.variant.trim() || undefined; variantSource = '--variant'; }
  else if (env.SYMPHONY_VARIANT) { variant = env.SYMPHONY_VARIANT.trim() || undefined; variantSource = 'env SYMPHONY_VARIANT'; }
  else if (useHumanFields && meta.variant) { variant = meta.variant.trim() || undefined; variantSource = 'task front matter'; }
  else { variant = providerName === roleSpec.provider ? roleSpec.variant : undefined; variantSource = roleSource === 'default' ? 'models.workhorse' : `models.${roleName}`; }
  if (!variant) variantSource = 'provider default';

  const pc = config.providers[providerName] ?? DEFAULT_PROVIDERS[providerName];
  const timeoutMin = opts.timeoutMin
    ?? (opts.kind === 'verify_repair' ? config.verify.repairTimeoutMin : undefined)
    ?? (meta.timeoutMin && Number(meta.timeoutMin) > 0 ? Number(meta.timeoutMin) : undefined)
    ?? (opts.kind === 'advisor_pre' || opts.kind === 'advisor_post' || opts.kind === 'author_review' || opts.kind === 'advise_cli'
      ? config.advisor.timeoutMin
      : opts.kind === 'gap_analysis' || opts.kind === 'code_review' || opts.kind === 'art_pass' || opts.kind === 'goal_stop_audit'
        ? config.goals.timeoutMin
        : opts.kind === 'timeout_check' ? config.timeoutCheck.timeoutMin
          : opts.kind === 'watch' ? config.watch.timeoutMin
            : config.timeoutCheck.hardTimeoutMin);

  const readOnly = opts.readOnly === true;
  return {
    spec: {
      role: roleName,
      providerName,
      bin: pc.bin,
      model,
      variant,
      extraArgs: pc.extraArgs,
      budgetUsd: cli.budgetUsd,
      timeoutMin,
      idleTimeoutMin: config.timeoutCheck.idleFallbackMin,
      autoApprove: readOnly ? false : (cli.safe ? false : config.execution.autoApprove),
      readOnly,
      sources: { provider: providerSource, model: modelSource, modelProvider: modelProviderSource, variant: variantSource, role: roleSource },
    },
    warnings,
  };
}

export interface ResolvedVerify {
  command: string;
  timeoutMin: number;
  source: 'task front matter' | 'config' | 'package.json';
}

const NPM_DEFAULT_TEST = /^\s*echo\s+["']?Error:\s*no test specified["']?\s*&&\s*exit\s+1\s*$/i;

export function inferVerifyCommand(root: string): string | undefined {
  try {
    const parsed = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as unknown;
    if (!isRecord(parsed) || !isRecord(parsed.scripts)) return undefined;
    const test = parsed.scripts.test;
    if (typeof test !== 'string' || !test.trim() || NPM_DEFAULT_TEST.test(test)) return undefined;
    return 'npm test';
  } catch {
    return undefined;
  }
}

export function resolveVerify(config: Config, task: Task | undefined, root?: string): ResolvedVerify | undefined {
  const fromTask = (task?.meta?.verify ?? '').trim();
  if (fromTask) return { command: fromTask, timeoutMin: config.verify.timeoutMin, source: 'task front matter' };
  const fromConfig = (config.verify.command ?? '').trim();
  if (fromConfig) return { command: fromConfig, timeoutMin: config.verify.timeoutMin, source: 'config' };
  if (config.verify.infer && root) {
    const inferred = inferVerifyCommand(root);
    if (inferred) return { command: inferred, timeoutMin: config.verify.timeoutMin, source: 'package.json' };
  }
  return undefined;
}

export function findTaskSet(config: Config, name: string): TaskSetConfig | undefined {
  return config.taskSets.find((s) => s.name === name);
}

export interface ConfigLocation {
  path?: string;
  kind: 'explicit' | 'installed' | 'root' | 'global' | 'none';
  legacy?: string;
}

/** Locate the active YAML config using the v2 dual-location discovery order. */
export function discoverConfig(paths: Paths, explicit?: string, env: NodeJS.ProcessEnv = process.env): ConfigLocation {
  if (explicit) {
    if (!existsSync(explicit)) throw new UsageError(`--config: file not found: ${explicit}`);
    return { path: explicit, kind: 'explicit' };
  }
  const candidates: Array<[string, ConfigLocation['kind']]> = [
    [paths.config, 'installed'],
    [paths.configYml, 'installed'],
    [paths.rootConfig, 'root'],
    [paths.rootConfigYml, 'root'],
  ];
  const home = env.HOME ?? env.USERPROFILE ?? homedir();
  if (home) {
    candidates.push([join(home, '.config', 'symphony', 'config.yaml'), 'global']);
    candidates.push([join(home, '.config', 'symphony', 'config.yml'), 'global']);
  }
  for (const [path, kind] of candidates) {
    if (existsSync(path)) return { path, kind };
  }
  if (existsSync(paths.configLegacy)) {
    return { kind: 'none', legacy: paths.configLegacy };
  }
  return { kind: 'none' };
}

export interface LoadedConfig {
  config: Config;
  fileExists: boolean;
  configPath?: string;
  location: ConfigLocation;
  warnings: string[];
}

/** Merge defaults ← YAML config file ← CLI flags. Missing file = built-in defaults. */
export function loadConfig(paths: Paths, cli: CliOverrides = {}, env: NodeJS.ProcessEnv = process.env): LoadedConfig {
  const warnings: string[] = [];
  const location = discoverConfig(paths, cli.configPath, env);
  if (location.legacy) {
    throw new UsageError(`found legacy v1 config ${location.legacy}; run \`symphony migrate\` to convert it to ${paths.config} (YAML)`);
  }
  let raw: unknown = {};
  if (location.path) {
    let text: string;
    try { text = readFileSync(location.path, 'utf8'); }
    catch (e) { throw new UsageError(`${location.path}: cannot read config (${(e as Error).message})`); }
    try { raw = parseYaml(text) ?? {}; }
    catch (e) { throw new UsageError(`${location.path}: invalid YAML (${(e as Error).message})`); }
    if (!isRecord(raw)) throw new UsageError(`${location.path}: expected a YAML mapping at the top level`);
  }

  let parsed: z.infer<typeof rawConfigSchema>;
  try {
    parsed = rawConfigSchema.parse(raw);
  } catch (e) {
    if (e instanceof z.ZodError) {
      throw new UsageError(`invalid Symphony configuration${location.path ? ` (${location.path})` : ''}:\n${formatZodError(e, location.path ?? 'config')}`);
    }
    throw e;
  }

  // Merge defaults with the parsed raw sections. Unknown/removed keys were rejected by strict schemas.
  const models: Record<ModelRoleName, RoleConfig> = {
    workhorse: pickModel(DEFAULTS.models.workhorse, parsed.models.workhorse),
    art: pickModel(DEFAULTS.models.art, parsed.models.art),
    escalation: pickModel(DEFAULTS.models.escalation, parsed.models.escalation),
    author: pickModel(DEFAULTS.models.author, parsed.models.author),
    advisor: pickModel(DEFAULTS.models.advisor, parsed.models.advisor),
    utility: pickModel(DEFAULTS.models.utility, parsed.models.utility),
  };
  // Validate role aliases early so a circular alias fails at load time.
  const roleProbe: Config = { ...DEFAULTS, models };
  for (const role of MODEL_ROLES) resolveRole(roleProbe, role);

  const providers = {} as Record<ProviderName, ProviderConfig>;
  for (const p of PROVIDER_NAMES) {
    const def = DEFAULT_PROVIDERS[p];
    const pRaw = (parsed.providers as Record<string, { bin?: string; extraArgs?: string[] } | undefined>)[p];
    providers[p] = {
      bin: pRaw?.bin ?? def.bin,
      extraArgs: pRaw?.extraArgs ?? def.extraArgs,
    };
  }

  const timeZoneRaw = parsed.ui.timeZone ?? DEFAULTS.ui.timeZone;
  let timeZone: TimeZone = DEFAULTS.ui.timeZone;
  if (typeof timeZoneRaw === 'string' || typeof timeZoneRaw === 'number') {
    const parsedTz = parseTimeZone(typeof timeZoneRaw === 'number' ? timeZoneRaw : timeZoneRaw);
    if (parsedTz === undefined) warnings.push(`ui.timeZone: expected "local", "utc", or an offset like "+05:30"; using ${String(DEFAULTS.ui.timeZone)}`);
    else timeZone = parsedTz;
  }

  const config: Config = {
    models,
    providers,
    ralph: mergeDeep(DEFAULTS.ralph as unknown as Record<string, unknown>, parsed.ralph) as unknown as RalphConfig,
    advisor: mergeDeep(DEFAULTS.advisor as unknown as Record<string, unknown>, parsed.advisor) as unknown as AdvisorConfig,
    goals: mergeDeep(DEFAULTS.goals as unknown as Record<string, unknown>, parsed.goals) as unknown as GoalsConfig,
    timeoutCheck: mergeDeep(DEFAULTS.timeoutCheck as unknown as Record<string, unknown>, parsed.timeoutCheck) as unknown as TimeoutCheckConfig,
    watch: mergeDeep(DEFAULTS.watch as unknown as Record<string, unknown>, parsed.watch) as unknown as WatchConfig,
    flex: mergeDeep(DEFAULTS.flex as unknown as Record<string, unknown>, parsed.flex) as unknown as FlexConfig,
    execution: mergeDeep(DEFAULTS.execution as unknown as Record<string, unknown>, parsed.execution) as unknown as ExecutionConfig,
    context: mergeDeep(DEFAULTS.context as unknown as Record<string, unknown>, parsed.context) as unknown as ContextConfig,
    verify: mergeDeep(DEFAULTS.verify as unknown as Record<string, unknown>, parsed.verify) as unknown as VerifyConfig,
    git: mergeDeep(DEFAULTS.git as unknown as Record<string, unknown>, parsed.git) as unknown as GitConfig,
    limits: mergeDeep(DEFAULTS.limits as unknown as Record<string, unknown>, parsed.limits) as unknown as LimitsConfig,
    retry: mergeDeep(DEFAULTS.retry as unknown as Record<string, unknown>, parsed.retry) as unknown as RetryConfig,
    halt: mergeDeep(DEFAULTS.halt as unknown as Record<string, unknown>, parsed.halt) as unknown as HaltConfig,
    ui: { tui: parsed.ui.tui ?? DEFAULTS.ui.tui, timeZone },
    logging: { ...DEFAULTS.logging, ...parsed.logging },
    slack: mergeDeep(DEFAULTS.slack as unknown as Record<string, unknown>, parsed.slack) as unknown as SlackConfig,
    hooks: mergeDeep(DEFAULTS.hooks as unknown as Record<string, unknown>, parsed.hooks) as unknown as HooksConfig,
    paths: mergeDeep(DEFAULTS.paths as unknown as Record<string, unknown>, parsed.paths) as unknown as PathOverrides,
    taskSets: (parsed.taskSets ?? []).map((s) => ({ ...s })),
  };
  // Preserve existing operator limits and private-workspace budgets. Only the
  // standard default profile receives additional, conditional repair capacity.
  const limits=parsed.ralph;
  if(config.execution.profile!=='standard' || !config.advisor.enabled || !config.advisor.postReview ||
     limits.maxSessionsPerTask!==undefined || limits.maxSubtasksPerTask!==undefined){
    config.ralph.maxSessionsPerTask=limits.maxSessionsPerTask??8;
    config.ralph.maxSubtasksPerTask=limits.maxSubtasksPerTask??10;
    if(limits.postReviewReserve===undefined)delete config.ralph.postReviewReserve;
  }
  if(config.ralph.postReviewReserve && (config.execution.profile!=='standard' ||
     config.ralph.postReviewReserve>=Math.min(config.ralph.maxSessionsPerTask,config.ralph.maxSubtasksPerTask)))
    throw new UsageError('ralph.postReviewReserve requires standard mode and room for a planned session and subtask',4);
  // Deep merge for slack.events happened above; ensure events defaults survive.
  config.slack.events = { ...DEFAULTS.slack.events, ...(parsed.slack.events as Partial<SlackEvents> | undefined) };
  // The brief and v1 migration also emit taskSets[].docs. Never inspect the
  // default package when the operator explicitly selected another pilot root.
  if (config.execution.profile !== 'standard') {
    for (const set of config.taskSets) {
      if (set.docs === undefined) continue;
      if (!set.docs.trim() || (set.paths?.docs !== undefined && set.paths.docs !== set.docs)) {
        throw new UsageError(`Ambiguous docs root for task set ${set.name}. Specify one paths.docs location.`);
      }
      set.paths = { ...set.paths, docs: set.docs };
    }
  }

  return {
    config,
    fileExists: location.path !== undefined,
    configPath: location.path,
    location,
    warnings,
  };
}

/** Hard ceilings include repairs. Only an accepted remediation unlocks the next slot. */
export function taskCapacity(config:Config,repairs=0){
  const {maxSessionsPerTask:sessions,maxSubtasksPerTask:subtasks,postReviewReserve=0}=config.ralph;
  const reserve=config.execution.profile==='standard' && config.advisor.enabled && config.advisor.postReview
    ? Math.max(0,Math.min(postReviewReserve,sessions-1,subtasks-1)) : 0;
  const held=Math.max(0,reserve-Math.min(config.advisor.maxPostRejections,repairs));
  return {sessions:sessions-held,subtasks:subtasks-held,held};
}

/** Human-readable serialization used by `symphony migrate`. */
export function configToYaml(config: Config): string {
  const modelLines: string[] = [];
  for (const role of MODEL_ROLES) {
    const entry = config.models[role];
    modelLines.push(`  ${role}:`);
    if ('role' in entry) {
      modelLines.push(`    role: ${entry.role}`);
    } else {
      modelLines.push(`    provider: ${entry.provider}`);
      if (entry.modelProvider) modelLines.push(`    modelProvider: ${entry.modelProvider}`);
      modelLines.push(`    model: ${entry.model}`);
      if (entry.variant) modelLines.push(`    variant: ${entry.variant}`);
    }
  }
  const providers = PROVIDER_NAMES.map((p) => `  ${p}: { bin: ${config.providers[p].bin}, extraArgs: ${JSON.stringify(config.providers[p].extraArgs)} }`);
  return [
    '# Symphony v2 configuration (converted by symphony migrate)',
    'models:',
    ...modelLines,
    'providers:',
    ...providers,
    `ralph:`,
    `  enabled: ${config.ralph.enabled}`,
    `  managerRole: ${config.ralph.managerRole}`,
    `  maxSessionsPerTask: ${config.ralph.maxSessionsPerTask}`,
    ...(config.ralph.postReviewReserve===undefined?[]:[`  postReviewReserve: ${config.ralph.postReviewReserve}`]),
    `  maxSubtasksPerTask: ${config.ralph.maxSubtasksPerTask}`,
    `  allowSubtasks: ${config.ralph.allowSubtasks}`,
    `  allowPivot: ${config.ralph.allowPivot}`,
    `  consultAdvisorOnPivot: ${config.ralph.consultAdvisorOnPivot}`,
    `  stallDetection:`,
    `    enabled: ${config.ralph.stallDetection.enabled}`,
    `    maxRepeats: ${config.ralph.stallDetection.maxRepeats}`,
    `advisor:`,
    `  enabled: ${config.advisor.enabled}`,
    `  adjudication: { enabled: ${config.advisor.adjudication.enabled}, maxRebuttals: ${config.advisor.adjudication.maxRebuttals} }`,
    `  authorRole: ${config.advisor.authorRole}`,
    `  advisorRole: ${config.advisor.advisorRole}`,
    `  preReview: ${config.advisor.preReview}`,
    `  postReview: ${config.advisor.postReview}`,
    `  granularity: ${config.advisor.granularity}`,
    `  maxPreRounds: ${config.advisor.maxPreRounds}`,
    ...(['preSoftLimit','postSoftLimit'] as const).filter(k=>config.advisor[k]!==undefined).map(k=>'  '+k+': '+config.advisor[k]),
    `  onPreExhausted: ${config.advisor.onPreExhausted}`,
    `  maxPostRejections: ${config.advisor.maxPostRejections}`,
    `  timeoutMin: ${config.advisor.timeoutMin}`,
    `timeoutCheck:`,
    `  enabled: ${config.timeoutCheck.enabled}`,
    `  role: ${config.timeoutCheck.role}`,
    `  initialDelayMin: ${config.timeoutCheck.initialDelayMin}`,
    `  intervalMin: ${config.timeoutCheck.intervalMin}`,
    `  hardTimeoutMin: ${config.timeoutCheck.hardTimeoutMin}`,
    `  idleFallbackMin: ${config.timeoutCheck.idleFallbackMin}`,
    `  maxRerunsOnKill: ${config.timeoutCheck.maxRerunsOnKill}`,
    `  timeoutMin: ${config.timeoutCheck.timeoutMin}`,
    `watch:`,
    `  enabled: ${config.watch.enabled}`,
    `  role: ${config.watch.role}`,
    `  intervalMin: ${config.watch.intervalMin}`,
    `  onCriticalEvents: ${config.watch.onCriticalEvents}`,
    `  eventCooldownMin: ${config.watch.eventCooldownMin}`,
    `  timeoutMin: ${config.watch.timeoutMin}`,
    `flex:`,
    `  variantPrefix: ${JSON.stringify(config.flex.variantPrefix)}`,
    `  variants: ${JSON.stringify(config.flex.variants)}`,
    `  onUnavailable: ${config.flex.onUnavailable}`,
    `  pollIntervalSec: ${config.flex.pollIntervalSec}`,
    `  maxWaitMin: ${config.flex.maxWaitMin}`,
    `  onMaxWaitExceeded: ${config.flex.onMaxWaitExceeded}`,
    `execution:`,
    `  profile: ${config.execution.profile}`,
    `  mode: ${config.execution.mode}`,
    `  autoApprove: ${config.execution.autoApprove}`,
    `  onBlocked: ${config.execution.onBlocked}`,
    `  nudgeOnMissingResult: ${config.execution.nudgeOnMissingResult}`,
    `goals:`,
    `  plannerRole: ${config.goals.plannerRole}`,
    `  preReviewMode: ${config.goals.preReviewMode}`,
    `  requireAdvisorStopApproval: ${config.goals.requireAdvisorStopApproval}`,
    `  stopAuditRole: ${config.goals.stopAuditRole}`,
    `  requireVerificationOnStop: ${config.goals.requireVerificationOnStop}`,
    `  maxCycles: ${config.goals.maxCycles}`,
    `  onMaxCycles: ${config.goals.onMaxCycles}`,
    `  maxReviewFixCycles: ${config.goals.maxReviewFixCycles}`,
    `  maxNoProgressCycles: ${config.goals.maxNoProgressCycles}`,
    `  maxSameGapRepeats: ${config.goals.maxSameGapRepeats}`,
    ...(['progressProbe','onApproachBlocked','calibration','requireReviewImpact','reviewFixSoftLimit','codeReview','artPass'] as const)
      .filter(k=>config.goals[k]!==undefined).map(k=>'  '+k+': '+JSON.stringify(config.goals[k])),
    `context:`,
    `  memoryBudgetChars: ${config.context.memoryBudgetChars}`,
    `  maxNotesPerSession: ${config.context.maxNotesPerSession}`,
    `  repoMap: ${config.context.repoMap}`,
    `  designDocs: ${config.context.designDocs}`,
    `  maxTaskBytes: ${config.context.maxTaskBytes}`,
    `verify:`,
    `  command: ${JSON.stringify(config.verify.command)}`,
    ...(config.verify.intermediateCommand ? ["  intermediateCommand: " + JSON.stringify(config.verify.intermediateCommand)] : []),
    `  infer: ${config.verify.infer}`,
    `  timeoutMin: ${config.verify.timeoutMin}`,
    `  retries: ${config.verify.retries}`,
    `  repair: ${config.verify.repair}`,
    `  repairAttempts: ${config.verify.repairAttempts}`,
    `  repairTimeoutMin: ${config.verify.repairTimeoutMin}`,
    `git:`,
    `  commitPerSession: ${config.git.commitPerSession}`,
    `  checkpointMode: ${config.git.checkpointMode}`,
    `  autoIgnoreUntracked: ${config.git.autoIgnoreUntracked}`,
    `  extraIgnore: ${JSON.stringify(config.git.extraIgnore)}`,
    `  commitMessageTemplate: ${JSON.stringify(config.git.commitMessageTemplate)}`,
    `limits:`,
    `  maxMinutesPerRun: ${config.limits.maxMinutesPerRun}`,
    `  maxSessionsPerRun: ${config.limits.maxSessionsPerRun}`,
    `  maxTokensPerRun: ${config.limits.maxTokensPerRun}`,
    ...(config.limits.workspaceTtlHours === undefined ? [] : [`  workspaceTtlHours: ${config.limits.workspaceTtlHours}`]),
    `  strictPerCallBudget: ${config.limits.strictPerCallBudget}`,
    `  acknowledgeUnmeteredRoutes: ${JSON.stringify(config.limits.acknowledgeUnmeteredRoutes)}`,
    `  maxTasksPerRun: ${config.limits.maxTasksPerRun}`,
    `  maxCostUsdPerRun: ${config.limits.maxCostUsdPerRun}`,
    `  maxCostUsdPerTask: ${config.limits.maxCostUsdPerTask}`,
    `  maxMinutesPerTask: ${config.limits.maxMinutesPerTask}`,
    `  maxSubtaskDepth: ${config.limits.maxSubtaskDepth}`,
    `  nudgeTimeoutMin: ${config.limits.nudgeTimeoutMin}`,
    `  prepareTimeoutMin: ${config.limits.prepareTimeoutMin}`,
    `  promptRetentionDays: ${config.limits.promptRetentionDays}`,
    `  transcriptRetentionDays: ${config.limits.transcriptRetentionDays}`,
    `  streamRetentionDays: ${config.limits.streamRetentionDays}`,
    `  maxStreamRows: ${config.limits.maxStreamRows}`,
    `retry:`,
    `  maxAttempts: ${config.retry.maxAttempts}`,
    `  baseSec: ${config.retry.baseSec}`,
    `  factor: ${config.retry.factor}`,
    `  maxSec: ${config.retry.maxSec}`,
    `  jitter: ${config.retry.jitter}`,
    `  honorRetryAfter: ${config.retry.honorRetryAfter}`,
    `halt:`,
    `  maxConsecutiveFailures: ${config.halt.maxConsecutiveFailures}`,
    `  maxAttemptsPerTask: ${config.halt.maxAttemptsPerTask}`,
    `  onCategories: ${JSON.stringify(config.halt.onCategories)}`,
    `logging:`,
    `  level: ${config.logging.level}`,
    `  heartbeatSeconds: ${config.logging.heartbeatSeconds}`,
    `  showAgentActivity: ${config.logging.showAgentActivity}`,
    `  streamVerification: ${config.logging.streamVerification}`,
    `  showResourceUsage: ${config.logging.showResourceUsage}`,
    `ui:`,
    `  tui: ${config.ui.tui}`,
    `  timeZone: ${JSON.stringify(config.ui.timeZone)}`,
    `slack:`,
    `  enabled: ${config.slack.enabled}`,
    `  apiKeyEnv: ${config.slack.apiKeyEnv}`,
    `  project: ${JSON.stringify(config.slack.project)}`,
    `  channel: ${JSON.stringify(config.slack.channel)}`,
    `  user: ${JSON.stringify(config.slack.user)}`,
    `  mention: ${config.slack.mention}`,
    `  timeoutMs: ${config.slack.timeoutMs}`,
    `  events:`,
    ...Object.entries(config.slack.events).map(([k, v]) => `    ${k}: ${v}`),
    `hooks: ${JSON.stringify(config.hooks)}`,
    `paths: ${JSON.stringify(config.paths)}`,
    `taskSets: ${JSON.stringify(config.taskSets)}`,
    '',
  ].join('\n');
}
