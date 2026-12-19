import { z } from 'zod';

// ── Providers & Settings ──────────────────────────────────────────────────────
export const ProviderTypeSchema = z.enum([
  'gemini',
  'openai',
  'anthropic',
  'ollama',
]);
export type ProviderType = z.infer<typeof ProviderTypeSchema>;

export const CreateProviderSchema = z.object({
  name: z.string().min(1).max(80),
  type: ProviderTypeSchema,
  baseUrl: z.string().url().optional().or(z.literal('')),
  apiKey: z.string().optional().default(''),
  defaultModel: z.string().min(1).max(120),
  isDefault: z.boolean().optional().default(false),
});
export type CreateProviderInput = z.infer<typeof CreateProviderSchema>;

export const UpdateProviderSchema = CreateProviderSchema.partial();
export type UpdateProviderInput = z.infer<typeof UpdateProviderSchema>;

export interface ProviderDTO {
  id: string;
  name: string;
  type: ProviderType;
  baseUrl: string | null;
  hasApiKey: boolean;
  maskedKey: string | null;
  defaultModel: string;
  isDefault: boolean;
  source: 'database' | 'environment';
  lastTestedAt: string | null;
  lastTestStatus: 'ok' | 'error' | null;
  lastTestMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

export const UpdateWorkspaceSettingsSchema = z.object({
  preferredStack: z.string().max(160).optional(),
  defaultResponseMode: z.string().max(60).optional(),
  autonomyPolicy: z.enum(['manual_approval', 'safe_auto_repair']).optional(),
  dailyScheduleEnabled: z.boolean().optional(),
  dailyScheduleHourIst: z.number().int().min(0).max(23).optional(),
  dailyScheduleMinuteIst: z.number().int().min(0).max(59).optional(),
  githubOwner: z.string().max(80).optional(),
  githubRepo: z.string().max(80).optional(),
  githubToken: z.string().optional(),
  deployWebhookUrl: z.string().max(500).optional(),
  tokenBudgetLimit: z.number().int().min(0).optional(),
  autoPublishGrowth: z.boolean().optional(),
});
export type UpdateWorkspaceSettingsInput = z.infer<
  typeof UpdateWorkspaceSettingsSchema
>;

export interface WorkspaceSettingsDTO {
  workspaceId: string;
  preferredStack: string;
  defaultResponseMode: string;
  autonomyPolicy: 'manual_approval' | 'safe_auto_repair';
  dailyScheduleEnabled: boolean;
  dailyScheduleHourIst: number;
  dailyScheduleMinuteIst: number;
  githubOwner: string;
  githubRepo: string;
  hasGithubToken: boolean;
  maskedGithubToken: string | null;
  deployWebhookUrl: string;
  tokenBudgetLimit: number;
  autoPublishGrowth: boolean;
  updatedAt: string;
}

// ── Workspaces ────────────────────────────────────────────────────────────────
export const CreateWorkspaceSchema = z.object({
  name: z.string().min(1).max(100),
  description: z.string().max(500).optional().default(''),
});
export type CreateWorkspaceInput = z.infer<typeof CreateWorkspaceSchema>;

export interface WorkspaceDTO {
  id: string;
  name: string;
  description: string;
  createdAt: string;
  updatedAt: string;
}

// ── Cognitive Engine & 9 Response Modes ───────────────────────────────────────
export const CognitiveDepthSchema = z.enum(['fast', 'balanced', 'deep']);
export type CognitiveDepth = z.infer<typeof CognitiveDepthSchema>;

export const CognitiveModeSchema = z.enum([
  'auto',
  'quick_answer',
  'deep_analysis',
  'brainstorming',
  'research',
  'engineering',
  'coding',
  'debugging',
  'strategic_planning',
  'autonomous_execution',
]);
export type CognitiveMode = z.infer<typeof CognitiveModeSchema>;

export const CognitiveRunRequestSchema = z.object({
  workspaceId: z.string().min(1),
  sessionId: z.string().optional(),
  prompt: z.string().min(1).max(32000),
  providerId: z.string().optional(),
  model: z.string().optional(),
  depth: CognitiveDepthSchema.optional().default('balanced'),
  mode: CognitiveModeSchema.optional().default('auto'),
  enableTools: z.boolean().optional().default(true),
  enableMemoryRecall: z.boolean().optional().default(true),
  autoConsolidateMemory: z.boolean().optional().default(true),
  thinkspaceId: z.string().optional(),
});
export type CognitiveRunRequest = z.infer<typeof CognitiveRunRequestSchema>;

export type CognitiveStepType =
  | 'intent_classification'
  | 'memory_recall'
  | 'decompose'
  | 'reasoning'
  | 'tool_call'
  | 'tool_result'
  | 'critique'
  | 'clarification'
  | 'synthesize'
  | 'memory_write'
  | 'error';

export interface CognitiveStepDTO {
  id: string;
  sessionId: string;
  runId: string;
  stepIndex: number;
  type: CognitiveStepType;
  title: string;
  content: string;
  metadata: Record<string, unknown>;
  latencyMs: number;
  tokensIn: number;
  tokensOut: number;
  createdAt: string;
}

export interface CognitiveSessionDTO {
  id: string;
  workspaceId: string;
  title: string;
  mode: CognitiveMode;
  providerId: string | null;
  model: string | null;
  status: 'idle' | 'running' | 'completed' | 'failed';
  createdAt: string;
  updatedAt: string;
}

// ── Memory Vault ──────────────────────────────────────────────────────────────
export const MemoryKindSchema = z.enum([
  'fact',
  'insight',
  'decision',
  'procedure',
  'reference',
]);
export type MemoryKind = z.infer<typeof MemoryKindSchema>;

export const CreateMemorySchema = z.object({
  workspaceId: z.string().min(1),
  kind: MemoryKindSchema.optional().default('insight'),
  title: z.string().min(1).max(160),
  content: z.string().min(1).max(20000),
  tags: z.array(z.string().max(40)).max(20).optional().default([]),
  importance: z.number().min(0).max(1).optional().default(0.7),
  source: z.string().max(120).optional().default('manual'),
});
export type CreateMemoryInput = z.infer<typeof CreateMemorySchema>;

export interface MemoryNodeDTO {
  id: string;
  workspaceId: string;
  kind: MemoryKind;
  title: string;
  content: string;
  tags: string[];
  importance: number;
  source: string;
  embeddingModel: string | null;
  createdAt: string;
  updatedAt: string;
  similarity?: number;
}

// ── ThinkSpace & Innovation Lab (8 Brainstorming Roles) ───────────────────────
export const ThinkSpaceNodeTypeSchema = z.enum([
  'hypothesis',
  'evidence',
  'question',
  'synthesis',
  'agent_output',
  'note',
]);
export type ThinkSpaceNodeType = z.infer<typeof ThinkSpaceNodeTypeSchema>;

export const ThinkSpaceEdgeTypeSchema = z.enum([
  'supports',
  'contradicts',
  'derives',
  'refines',
  'depends_on',
]);
export type ThinkSpaceEdgeType = z.infer<typeof ThinkSpaceEdgeTypeSchema>;

export const CreateThinkSpaceSchema = z.object({
  workspaceId: z.string().min(1),
  title: z.string().min(1).max(120),
  description: z.string().max(1000).optional().default(''),
});

export const CreateThinkSpaceNodeSchema = z.object({
  type: ThinkSpaceNodeTypeSchema.optional().default('hypothesis'),
  title: z.string().min(1).max(160),
  content: z.string().max(16000).optional().default(''),
  x: z.number().default(120),
  y: z.number().default(120),
  metadata: z.record(z.unknown()).optional().default({}),
});

export const UpdateThinkSpaceNodeSchema = CreateThinkSpaceNodeSchema.partial();

export const CreateThinkSpaceEdgeSchema = z.object({
  sourceNodeId: z.string().min(1),
  targetNodeId: z.string().min(1),
  relation: ThinkSpaceEdgeTypeSchema.optional().default('derives'),
  label: z.string().max(80).optional().default(''),
});

export const ThinkSpaceAiActionSchema = z.object({
  action: z.enum(['expand', 'synthesize', 'critique', 'alternatives']),
  nodeIds: z.array(z.string()).min(1),
  instruction: z.string().max(2000).optional().default(''),
  providerId: z.string().optional(),
  model: z.string().optional(),
});

export const RunThinkSpaceLabSchema = z.object({
  idea: z.string().min(3).max(8000),
  constraints: z.string().max(4000).optional().default(''),
  providerId: z.string().optional(),
  model: z.string().optional(),
});

export interface ThinkSpaceRoleContribution {
  role:
    | 'The Innovator'
    | 'The Architect'
    | 'The Critic'
    | 'The Researcher'
    | 'The Strategist'
    | 'The Optimiser'
    | 'The Risk Analyst'
    | 'The Final Decision Agent';
  stance: string;
  keyPoints: string[];
  concernsOrRisks: string[];
  recommendation: string;
}

export interface FeasibilityScorecard {
  technicalFeasibility: number;
  marketUtility: number;
  implementationComplexity: number;
  securityReadiness: number;
  overallScore: number;
  criteriaNotes: Array<{ criterion: string; score: number; rationale: string }>;
}

export interface ThinkSpaceLabSessionDTO {
  id: string;
  thinkspaceId: string;
  workspaceId: string;
  idea: string;
  problemDiscovery: string;
  solutionDirections: Array<{
    title: string;
    summary: string;
    stack: string[];
    pros: string[];
    cons: string[];
  }>;
  roleContributions: ThinkSpaceRoleContribution[];
  feasibility: FeasibilityScorecard;
  finalRecommendation: string;
  implementationRoadmap: string[];
  convertedAppId: string | null;
  createdAt: string;
}

export interface ThinkSpaceDTO {
  id: string;
  workspaceId: string;
  title: string;
  description: string;
  createdAt: string;
  updatedAt: string;
}

export interface ThinkSpaceNodeDTO {
  id: string;
  thinkspaceId: string;
  type: ThinkSpaceNodeType;
  title: string;
  content: string;
  x: number;
  y: number;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface ThinkSpaceEdgeDTO {
  id: string;
  thinkspaceId: string;
  sourceNodeId: string;
  targetNodeId: string;
  relation: ThinkSpaceEdgeType;
  label: string;
  createdAt: string;
}

// ── AI Workforce (12 Specialised Agents) & Orchestration ─────────────────────
export const CreateAgentSchema = z.object({
  workspaceId: z.string().min(1),
  name: z.string().min(1).max(80),
  role: z.string().min(1).max(120),
  description: z.string().max(500).optional().default(''),
  systemPrompt: z.string().min(1).max(16000),
  inputSchemaJson: z.record(z.unknown()).optional(),
  outputSchemaJson: z.record(z.unknown()).optional(),
  providerId: z.string().optional().nullable(),
  model: z.string().optional().nullable(),
  enabledTools: z.array(z.string()).optional().default([
    'memory_search',
    'calculator_eval',
    'json_transform',
  ]),
  temperature: z.number().min(0).max(2).optional().default(0.3),
});
export type CreateAgentInput = z.infer<typeof CreateAgentSchema>;

export const UpdateAgentSchema = CreateAgentSchema.partial();

export interface AgentDefinitionDTO {
  id: string;
  workspaceId: string;
  name: string;
  role: string;
  description: string;
  systemPrompt: string;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
  providerId: string | null;
  model: string | null;
  enabledTools: string[];
  temperature: number;
  isBuiltin: boolean;
  tasksCompleted: number;
  tasksFailed: number;
  avgLatencyMs: number;
  totalTokens: number;
  createdAt: string;
  updatedAt: string;
}

export const OrchestrationStrategySchema = z.enum([
  'adaptive_dag',
  'parallel_fanout',
  'sequential',
]);
export type OrchestrationStrategy = z.infer<typeof OrchestrationStrategySchema>;

export const CreateOrchestrationSchema = z.object({
  workspaceId: z.string().min(1),
  goal: z.string().min(1).max(24000),
  strategy: OrchestrationStrategySchema.optional().default('adaptive_dag'),
  providerId: z.string().optional(),
  model: z.string().optional(),
  agentIds: z.array(z.string()).optional(),
  thinkspaceId: z.string().optional(),
});
export type CreateOrchestrationInput = z.infer<typeof CreateOrchestrationSchema>;

export type RunStatus =
  | 'pending'
  | 'planning'
  | 'running'
  | 'synthesizing'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type TaskStatus =
  | 'pending'
  | 'blocked'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface AgentTaskDTO {
  id: string;
  runId: string;
  taskKey: string;
  title: string;
  instruction: string;
  agentId: string;
  agentName: string;
  dependsOn: string[];
  status: TaskStatus;
  output: string;
  toolTrace: Array<{
    tool: string;
    args: Record<string, unknown>;
    result: unknown;
    ok: boolean;
    durationMs: number;
  }>;
  error: string | null;
  tokensIn: number;
  tokensOut: number;
  latencyMs: number;
  startedAt: string | null;
  completedAt: string | null;
}

export interface OrchestrationRunDTO {
  id: string;
  workspaceId: string;
  goal: string;
  strategy: OrchestrationStrategy;
  status: RunStatus;
  providerId: string | null;
  model: string | null;
  planRationale: string;
  finalSynthesis: string;
  error: string | null;
  totalTokensIn: number;
  totalTokensOut: number;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  tasks: AgentTaskDTO[];
}

// ── Autonomous Application Factory & Library ──────────────────────────────────
export const AppCategorySchema = z.enum([
  'AI Application',
  'SaaS Platform',
  'Business Application',
  'Productivity Tool',
  'Developer Tool',
  'Education Platform',
  'E-Commerce',
  'Finance Application',
  'Automation Platform',
  'Data Analytics',
  'AI/ML Application',
]);
export type AppCategory = z.infer<typeof AppCategorySchema>;

export const SupportedLanguageSchema = z.enum([
  'auto',
  'nodejs',
  'python',
  'c',
  'cpp',
  'java',
  'typescript',
]);
export type SupportedLanguage = z.infer<typeof SupportedLanguageSchema>;

export const CreateApplicationSchema = z.object({
  workspaceId: z.string().min(1),
  prompt: z.string().min(5).max(16000),
  category: AppCategorySchema.optional().default('SaaS Platform'),
  language: SupportedLanguageSchema.optional().default('auto'),
  appName: z.string().max(80).optional(),
  providerId: z.string().optional(),
  model: z.string().optional(),
  autoStartPreview: z.boolean().optional().default(true),
  thinkspaceLabId: z.string().optional(),
});
export type CreateApplicationInput = z.input<typeof CreateApplicationSchema>;

export interface GeneratedApplicationDTO {
  id: string;
  workspaceId: string;
  name: string;
  slug: string;
  description: string;
  category: string;
  language: string;
  techStack: string[];
  rootPath: string;
  buildStatus: 'pending' | 'building' | 'passed' | 'failed';
  testStatus: 'pending' | 'running' | 'passed' | 'failed';
  deploymentStatus: 'not_deployed' | 'running_local' | 'deployed' | 'failed';
  previewPort: number | null;
  previewUrl: string | null;
  githubRepo: string;
  githubBranch: string;
  latestCommitSha: string | null;
  bugCount: number;
  openBugCount: number;
  buildLog: string;
  testLog: string;
  readmeMarkdown: string;
  createdAt: string;
  updatedAt: string;
}

// ── Bug Intelligence & Self-Repair ────────────────────────────────────────────
export type BugSeverity = 'critical' | 'high' | 'medium' | 'low';
export type BugStatus =
  | 'open'
  | 'analyzing'
  | 'repairing'
  | 'verified'
  | 'resolved'
  | 'failed'
  | 'requires_approval';

export interface BugReportDTO {
  id: string;
  workspaceId: string;
  applicationId: string;
  applicationName: string;
  title: string;
  severity: BugSeverity;
  category: string;
  affectedFiles: string[];
  rootCause: string;
  evidence: string;
  proposedRepair: string;
  repairBranch: string | null;
  repairCommitSha: string | null;
  verificationLog: string;
  status: BugStatus;
  createdAt: string;
  updatedAt: string;
}

// ── Daily Autonomous Operations & Reports ─────────────────────────────────────
export interface SchedulerRunDTO {
  id: string;
  workspaceId: string;
  jobName: string;
  runDateIst: string;
  status: 'running' | 'completed' | 'failed' | 'skipped';
  triggerType: 'cron_ist' | 'manual' | 'retry';
  summary: string;
  generatedAppId: string | null;
  reportId: string | null;
  error: string | null;
  startedAt: string;
  completedAt: string | null;
}

export interface EngineeringReportDTO {
  id: string;
  workspaceId: string;
  title: string;
  reportType: 'daily_autonomous' | 'build_audit' | 'bug_repair' | 'growth_review';
  markdown: string;
  metrics: Record<string, unknown>;
  filePath: string | null;
  createdAt: string;
}

// ── Growth & Publicity Engine ─────────────────────────────────────────────────
export interface GrowthProfileDTO {
  id: string;
  workspaceId: string;
  applicationId: string;
  applicationName: string;
  seoDescription: string;
  topics: string[];
  readmeScore: number;
  readmeRecommendations: string[];
  targetCommunities: Array<{
    platform: string;
    community: string;
    audienceFit: string;
    postingRules: string;
  }>;
  updatedAt: string;
}

export type GrowthChannel =
  | 'linkedin'
  | 'twitter_x'
  | 'reddit'
  | 'devto'
  | 'hashnode'
  | 'product_hunt'
  | 'github_discussions';

export interface GrowthCampaignItemDTO {
  id: string;
  workspaceId: string;
  applicationId: string;
  channel: GrowthChannel;
  title: string;
  bodyMarkdown: string;
  hashtags: string[];
  approvalStatus: 'pending_approval' | 'approved' | 'published' | 'rejected';
  scheduledFor: string | null;
  publishedAt: string | null;
  createdAt: string;
}

export interface GrowthAssetDTO {
  id: string;
  workspaceId: string;
  applicationId: string;
  assetType: 'launch_banner_svg' | 'thumbnail_svg' | 'demo_script' | 'weekly_showcase';
  title: string;
  content: string;
  mimeType: string;
  filePath: string | null;
  createdAt: string;
}

export interface GrowthAnalyticsSnapshotDTO {
  id: string;
  applicationId: string;
  githubRepo: string;
  connected: boolean;
  stars: number;
  forks: number;
  watchers: number;
  openIssues: number;
  openPullRequests: number;
  views14d: number | null;
  clones14d: number | null;
  note: string;
  capturedAt: string;
}

// ── GitHub Ecosystem, Specialised Bots & Daily Engineering Reports ──────────
export const IssueCategorySchema = z.enum([
  'bug',
  'enhancement',
  'security',
  'performance',
  'documentation',
  'testing',
  'feature',
  'maintenance',
  'agent-improvement',
  'automation',
]);
export type IssueCategory = z.infer<typeof IssueCategorySchema>;

export const CreateGithubIssueSchema = z.object({
  workspaceId: z.string().min(1),
  repoFullName: z.string().optional(),
  title: z.string().min(3).max(200),
  problem: z.string().min(5).max(8000),
  expectedBehavior: z.string().min(3).max(4000),
  acceptanceCriteria: z.array(z.string()).min(1).max(20),
  category: IssueCategorySchema.default('enhancement'),
  priority: z.enum(['critical', 'high', 'medium', 'low']).default('medium'),
});
export type CreateGithubIssueInput = z.infer<typeof CreateGithubIssueSchema>;

export interface BotRepositoryDTO {
  id: string;
  workspaceId: string;
  repoOwner: string;
  repoName: string;
  fullName: string;
  agentRole: string;
  description: string;
  localPath: string;
  htmlUrl: string;
  defaultBranch: string;
  latestCommitSha: string | null;
  openIssuesCount: number;
  devStatus: 'planned' | 'published' | 'active' | 'archived' | 'error';
  technologies: string[];
  lastVerifiedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface GithubIssueRecordDTO {
  id: string;
  workspaceId: string;
  repoFullName: string;
  issueNumber: number;
  title: string;
  body: string;
  category: IssueCategory;
  priority: 'critical' | 'high' | 'medium' | 'low';
  labels: string[];
  state: 'open' | 'closed';
  htmlUrl: string;
  linkedCommitSha: string | null;
  createdAt: string;
  updatedAt: string;
}

export type DailyCommitStage =
  | 'identified'
  | 'in_progress'
  | 'implemented'
  | 'tested'
  | 'committed'
  | 'pushed'
  | 'verified'
  | 'failed';

export interface DailyCommitItemDTO {
  id: string;
  reportId: string;
  workspaceId: string;
  repoFullName: string;
  title: string;
  category: IssueCategory;
  priority: 'critical' | 'high' | 'medium' | 'low';
  assignedAgent: string;
  issueNumber: number | null;
  issueUrl: string | null;
  branchName: string | null;
  stage: DailyCommitStage;
  commitSha: string | null;
  commitUrl: string | null;
  filesChanged: string[];
  testOutput: string;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DailyEngineeringReportDTO {
  id: string;
  workspaceId: string;
  runDateIst: string;
  status: 'running' | 'completed' | 'partial' | 'failed';
  triggerType: 'cron_ist' | 'manual' | 'cli';
  targetCommits: number;
  reposInspected: number;
  issuesDiscovered: number;
  issuesCreated: number;
  bugsFixed: number;
  featuresImplemented: number;
  testsExecuted: number;
  testsPassed: number;
  testsFailed: number;
  commitsCreated: number;
  commitsPushed: number;
  commitsVerified: number;
  reposUpdated: string[];
  securityFindings: string[];
  pendingWork: string[];
  failedOperations: string[];
  summaryMarkdown: string;
  startedAt: string;
  completedAt: string | null;
  /** True when the daily report file itself was committed+verified on GitHub (Actions runs). */
  reportCommitted?: boolean;
  items: DailyCommitItemDTO[];
}

export interface JobQueueItemDTO {
  id: string;
  workspaceId: string;
  jobType: string;
  payload: Record<string, unknown>;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'dead_letter';
  attempts: number;
  maxAttempts: number;
  nextRunAt: string;
  lockedBy: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

// ── Global Problem Discovery, PR Workflow, Deployment & Registry ───────────
export interface ModularAgentManifestDTO {
  slug: string;
  name: string;
  role: string;
  version: string;
  description: string;
  legacyStandaloneRepo: string | null;
  relativeDirectory: string;
  capabilities: string[];
  technologies: string[];
  monorepo: string;
}

export interface ResearchSourceDTO {
  id: string;
  workspaceId: string;
  name: string;
  sourceType: 'github_api' | 'github_issues' | 'hn_algolia' | 'arxiv_atom' | 'devto_api' | 'stackexchange_api';
  endpointUrl: string;
  enabled: boolean;
  lastScannedAt: string | null;
  scanStatus: 'never' | 'ok' | 'rate_limited' | 'failed';
  lastError: string | null;
  itemsDiscovered: number;
  consecutiveFailures: number;
  retryAfter: string | null;
  createdAt: string;
  updatedAt: string;
}

export type ProblemClassification =
  | 'confirmed_problem'
  | 'reported_problem'
  | 'emerging_opportunity'
  | 'research_hypothesis'
  | 'duplicate_discovery'
  | 'unverified_claim';

export type SolutionDecisionType =
  | 'specialised_ai_agent'
  | 'standalone_app'
  | 'fullstack_web_app'
  | 'mobile_app'
  | 'developer_tool'
  | 'cli_utility'
  | 'api_sdk'
  | 'improve_agent'
  | 'improve_app'
  | 'oss_contribution'
  | 'reject';

export interface DiscoveredProblemDTO {
  id: string;
  workspaceId: string;
  sourceId: string | null;
  sourceName: string;
  sourceUrl: string;
  domain: string;
  title: string;
  description: string;
  evidenceSummary: string;
  classification: ProblemClassification;
  affectedUsers: string;
  targetAudience: string;
  existingSolutions: string;
  limitations: string;
  requiredTechnologies: string[];
  feasibilityScore: number;
  impactScore: number;
  complexityScore: number;
  securityRiskScore: number;
  overallScore: number;
  decision: SolutionDecisionType;
  recommendedLanguage: 'nodejs' | 'python' | 'c' | 'cpp' | 'java' | 'typescript';
  decisionRationale: string;
  status: 'discovered' | 'evaluated' | 'selected' | 'in_progress' | 'built' | 'published' | 'rejected' | 'duplicate';
  linkedAppId: string | null;
  linkedIssueUrl: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PullRequestRecordDTO {
  id: string;
  workspaceId: string;
  repoFullName: string;
  prNumber: number;
  branchName: string;
  headSha: string;
  title: string;
  htmlUrl: string;
  state: 'open' | 'closed' | 'merged';
  checksPassed: boolean;
  merged: boolean;
  mergeCommitSha: string | null;
  issueNumber: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface DeploymentTargetDTO {
  id: string;
  workspaceId: string;
  applicationId: string;
  provider: 'local_isolated' | 'vercel' | 'netlify' | 'cloudflare_pages' | 'render';
  status: 'not_configured' | 'ready' | 'deploying' | 'deployed' | 'failed';
  liveUrl: string | null;
  healthHttpStatus: number | null;
  healthLatencyMs: number | null;
  note: string;
  lastCheckedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

// ── Execution Events & Tools ──────────────────────────────────────────────────
export interface ExecutionEventDTO {
  id: string;
  workspaceId: string;
  sourceType:
    | 'cognitive'
    | 'orchestration'
    | 'thinkspace'
    | 'provider'
    | 'factory'
    | 'bug_repair'
    | 'scheduler'
    | 'github'
    | 'growth'
    | 'global_intel'
    | 'deployment';
  sourceId: string;
  eventType: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface ToolDescriptorDTO {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}
