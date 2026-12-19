import type {
  DiscoveredProblemDTO,
  ProblemClassification,
  ResearchSourceDTO,
  SolutionDecisionType,
} from '@vyntrix/shared';
import type { ModelGateway } from '../ai/gateway.js';
import type { AppConfig } from '../config.js';
import type { VyntrixStore } from '../db/repositories.js';
import type { AgentRegistryService } from './agent-registry.js';
import type { AutonomousAppFactory } from './app-factory.js';

export interface RawResearchItem {
  sourceName: string;
  sourceUrl: string;
  title: string;
  snippet: string;
  domain: string;
}

export function jaccardTextSimilarity(a: string, b: string): number {
  const tokenize = (s: string) =>
    new Set(
      String(s || '')
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter((w) => w.length >= 2),
    );
  const sa = tokenize(a);
  const sb = tokenize(b);
  if (sa.size === 0 || sb.size === 0) return 0;
  let inter = 0;
  for (const t of sa) if (sb.has(t)) inter++;
  return inter / (sa.size + sb.size - inter);
}

export function computeWeightedOpportunityScore(m: {
  impact: number;
  frequency: number;
  severity: number;
  feasibility: number;
  complexity: number;
  securityRisk: number;
}): number {
  const clamp = (v: number) => Math.max(0, Math.min(100, Number(v || 0)));
  const raw =
    clamp(m.impact) * 0.28 +
    clamp(m.frequency) * 0.18 +
    clamp(m.severity) * 0.22 +
    clamp(m.feasibility) * 0.32 -
    clamp(m.complexity) * 0.18 -
    clamp(m.securityRisk) * 0.14;
  return Math.max(0, Math.min(100, Math.round(raw)));
}

export function parseSourcePayload(
  source: Pick<ResearchSourceDTO, 'name' | 'sourceType' | 'endpointUrl'>,
  rawText: string,
): RawResearchItem[] {
  const stripHtml = (s: string) =>
    String(s || '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

  if (source.sourceType === 'arxiv_atom') {
    const entries: RawResearchItem[] = [];
    const entryMatches = rawText.matchAll(/<entry>([\s\S]*?)<\/entry>/gi);
    for (const m of entryMatches) {
      const block = m[1];
      const title = stripHtml(block.match(/<title>([\s\S]*?)<\/title>/i)?.[1] || '');
      const url = stripHtml(block.match(/<id>([\s\S]*?)<\/id>/i)?.[1] || '');
      const summary = stripHtml(
        block.match(/<summary>([\s\S]*?)<\/summary>/i)?.[1] || '',
      );
      if (title && url) {
        entries.push({
          sourceName: source.name,
          sourceUrl: url,
          title,
          snippet: summary.slice(0, 500),
          domain: 'Scientific Research & AI',
        });
      }
    }
    return entries.slice(0, 8);
  }

  const parsed = JSON.parse(rawText) as Record<string, unknown>;

  if (source.sourceType === 'hn_algolia') {
    const hits = Array.isArray(parsed.hits) ? parsed.hits : [];
    return hits
      .map((h) => {
        const rec = h as Record<string, unknown>;
        const title = String(rec.title || '').trim();
        const oid = String(rec.objectID || '');
        const url = String(
          rec.url || `https://news.ycombinator.com/item?id=${oid}`,
        );
        const snippet = stripHtml(String(rec.story_text || title)).slice(0, 500);
        return {
          sourceName: source.name,
          sourceUrl: url,
          title,
          snippet,
          domain: 'Developer Productivity & SaaS',
        };
      })
      .filter((x) => x.title.length > 5)
      .slice(0, 8);
  }

  if (
    source.sourceType === 'github_api' ||
    source.sourceType === 'github_issues'
  ) {
    const items = Array.isArray(parsed.items) ? parsed.items : [];
    return items
      .map((item) => {
        const rec = item as Record<string, unknown>;
        const title = String(rec.full_name || rec.title || '').trim();
        const url = String(rec.html_url || source.endpointUrl);
        const snippet = stripHtml(
          String(rec.description || rec.body || title),
        ).slice(0, 500);
        return {
          sourceName: source.name,
          sourceUrl: url,
          title,
          snippet,
          domain: 'Software Engineering & Open Source',
        };
      })
      .filter((x) => x.title.length > 3)
      .slice(0, 8);
  }

  if (source.sourceType === 'devto_api' && Array.isArray(parsed)) {
    return (parsed as Array<Record<string, unknown>>)
      .map((a) => ({
        sourceName: source.name,
        sourceUrl: String(a.url || source.endpointUrl),
        title: String(a.title || '').trim(),
        snippet: stripHtml(String(a.description || a.title || '')).slice(0, 500),
        domain: 'Technology & Engineering',
      }))
      .filter((x) => x.title.length > 5)
      .slice(0, 8);
  }

  return [];
}

interface AnalyzedProblemCandidate {
  sourceUrl: string;
  sourceName: string;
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
  decision: SolutionDecisionType;
  recommendedLanguage: DiscoveredProblemDTO['recommendedLanguage'];
  decisionRationale: string;
}

export class GlobalIntelligenceEngine {
  private readonly httpFetch: typeof fetch;

  constructor(
    private readonly store: VyntrixStore,
    private readonly gateway: ModelGateway,
    private readonly appFactory: AutonomousAppFactory,
    private readonly agentRegistry: AgentRegistryService,
    private readonly config: AppConfig,
    customFetch?: typeof fetch,
  ) {
    this.httpFetch = customFetch ?? fetch;
  }

  async scanPublicSources(
    workspaceId: string,
    options: { force?: boolean } = {},
  ): Promise<{
    sourcesScanned: number;
    sourcesFailed: number;
    rawItems: RawResearchItem[];
    errors: Array<{ source: string; error: string }>;
  }> {
    this.store.ensureResearchSources(workspaceId);
    const sources = this.store.listResearchSources(workspaceId);
    const now = Date.now();
    const minIntervalMs = 15 * 60 * 1000;

    const rawItems: RawResearchItem[] = [];
    const errors: Array<{ source: string; error: string }> = [];
    let sourcesScanned = 0;
    let sourcesFailed = 0;

    for (const src of sources) {
      if (!src.enabled) continue;
      if (
        !options.force &&
        src.lastScannedAt &&
        now - new Date(src.lastScannedAt).getTime() < minIntervalMs
      ) {
        continue;
      }
      if (!options.force && src.retryAfter && new Date(src.retryAfter).getTime() > now) {
        continue;
      }

      const headers: Record<string, string> = {
        'User-Agent': 'VYNTRIX-GlobalIntelligence/1.0 (+https://github.com/Gowthamkumar09/VYNTRIX)',
        Accept:
          src.sourceType === 'arxiv_atom'
            ? 'application/atom+xml, text/xml'
            : 'application/json',
      };
      if (src.sourceType.startsWith('github')) {
        const token = this.store.getGithubToken(
          workspaceId,
          this.config.githubToken,
        );
        if (token) headers.Authorization = `Bearer ${token}`;
      }

      try {
        const res = await this.httpFetch(src.endpointUrl, {
          headers,
          signal: AbortSignal.timeout(12000),
        });
        if (!res.ok) {
          throw new Error(`HTTP ${res.status} from ${src.name}`);
        }
        const text = await res.text();
        const items = parseSourcePayload(src, text);
        rawItems.push(...items);
        sourcesScanned++;
        this.store.updateResearchSourceScan(src.id, {
          scanStatus: 'ok',
          lastScannedAt: new Date().toISOString(),
          lastError: null,
          itemsDiscoveredDelta: items.length,
          consecutiveFailures: 0,
          retryAfter: null,
        });
      } catch (err) {
        sourcesFailed++;
        const msg = err instanceof Error ? err.message : String(err);
        const failures = src.consecutiveFailures + 1;
        const backoffMs = Math.min(3600_000, failures * 300_000);
        const isRate = /403|429|rate limit/i.test(msg);
        this.store.updateResearchSourceScan(src.id, {
          scanStatus: isRate ? 'rate_limited' : 'failed',
          lastScannedAt: new Date().toISOString(),
          lastError: msg,
          consecutiveFailures: failures,
          retryAfter: new Date(Date.now() + backoffMs).toISOString(),
        });
        errors.push({ source: src.name, error: msg });
      }
    }

    this.store.appendExecutionEvent({
      workspaceId,
      sourceType: 'global_intel',
      sourceId: workspaceId,
      eventType: 'global_intel.sources_scanned',
      payload: {
        sourcesScanned,
        sourcesFailed,
        rawItemCount: rawItems.length,
      },
    });

    return { sourcesScanned, sourcesFailed, rawItems, errors };
  }

  private findDuplicateMatch(
    workspaceId: string,
    title: string,
    sourceUrl: string,
  ): { isDuplicate: boolean; matchedTitle: string | null } {
    const existingProblems = this.store.listDiscoveredProblems(workspaceId);
    const existingApps = this.store.listApplications(workspaceId);
    const modularAgents = this.agentRegistry.discoverModularAgents();

    for (const p of existingProblems) {
      if (p.sourceUrl === sourceUrl && sourceUrl.length > 0) {
        return { isDuplicate: true, matchedTitle: p.title };
      }
      if (jaccardTextSimilarity(title, p.title) >= 0.62) {
        return { isDuplicate: true, matchedTitle: p.title };
      }
    }
    for (const app of existingApps) {
      if (jaccardTextSimilarity(title, app.name) >= 0.62) {
        return { isDuplicate: true, matchedTitle: app.name };
      }
    }
    for (const ag of modularAgents) {
      if (jaccardTextSimilarity(title, `${ag.name} ${ag.description}`) >= 0.65) {
        return { isDuplicate: true, matchedTitle: ag.name };
      }
    }
    return { isDuplicate: false, matchedTitle: null };
  }

  async discoverAndEvaluate(
    workspaceId: string,
    options: { forceScan?: boolean; executeTop?: boolean } = {},
  ): Promise<{
    sourcesScanned: number;
    sourcesFailed: number;
    discovered: DiscoveredProblemDTO[];
    executedAppId: string | null;
  }> {
    const scan = await this.scanPublicSources(workspaceId, {
      force: options.forceScan,
    });
    if (scan.rawItems.length === 0) {
      return {
        sourcesScanned: scan.sourcesScanned,
        sourcesFailed: scan.sourcesFailed,
        discovered: [],
        executedAppId: null,
      };
    }

    const allowedUrls = new Set(scan.rawItems.map((i) => i.sourceUrl));
    const sourcesByName = new Map(
      this.store.listResearchSources(workspaceId).map((s) => [s.name, s]),
    );

    if (!this.gateway.hasConfiguredProvider()) {
      throw new Error(
        'Cannot perform cognitive problem synthesis without a configured AI provider.',
      );
    }

    const evidenceInput = scan.rawItems
      .slice(0, 8)
      .map(
        (item, idx) =>
          `[${idx + 1}] Source: ${item.sourceName} | Domain: ${item.domain} | URL: ${item.sourceUrl}\nTitle: ${item.title}\nExcerpt: ${item.snippet}`,
      )
      .join('\n\n');

    const analysis = await this.gateway.generateJson<{
      problems: AnalyzedProblemCandidate[];
}>({
      temperature: 0.25,
      maxTokens: 2048,
      systemInstruction: `You are the VYNTRIX Global Problem Intelligence & Solution Decision Engine.
Analyze the provided real public evidence items ONLY (never invent URLs or fabricate external problems).
Select up to 3 real, non-trivial engineering or software opportunities strictly grounded in those items.
For each item:
- sourceUrl MUST exactly match one of the provided URLs.
- Classify honestly as confirmed_problem, reported_problem, emerging_opportunity, research_hypothesis, or unverified_claim.
- Evaluate impactScore, feasibilityScore, complexityScore, securityRiskScore (0..100).
- Pick decision among: specialised_ai_agent, standalone_app, fullstack_web_app, developer_tool, cli_utility, api_sdk, improve_agent, improve_app, oss_contribution, reject.
- Pick best-fit recommendedLanguage among: python, c, cpp, java, nodejs, typescript.`,
      messages: [
        {
          role: 'user',
          content: `Public Evidence Feed (${scan.rawItems.length} items):\n\n${evidenceInput}`,
        },
      ],
      jsonSchema: {
        type: 'object',
        properties: {
          problems: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                sourceUrl: { type: 'string' },
                sourceName: { type: 'string' },
                domain: { type: 'string' },
                title: { type: 'string' },
                description: { type: 'string' },
                evidenceSummary: { type: 'string' },
                classification: {
                  type: 'string',
                  enum: [
                    'confirmed_problem',
                    'reported_problem',
                    'emerging_opportunity',
                    'research_hypothesis',
                    'unverified_claim',
                  ],
                },
                affectedUsers: { type: 'string' },
                targetAudience: { type: 'string' },
                existingSolutions: { type: 'string' },
                limitations: { type: 'string' },
                requiredTechnologies: {
                  type: 'array',
                  items: { type: 'string' },
                },
                feasibilityScore: { type: 'number' },
                impactScore: { type: 'number' },
                complexityScore: { type: 'number' },
                securityRiskScore: { type: 'number' },
                decision: {
                  type: 'string',
                  enum: [
                    'specialised_ai_agent',
                    'standalone_app',
                    'fullstack_web_app',
                    'mobile_app',
                    'developer_tool',
                    'cli_utility',
                    'api_sdk',
                    'improve_agent',
                    'improve_app',
                    'oss_contribution',
                    'reject',
                  ],
                },
                recommendedLanguage: {
                  type: 'string',
                  enum: ['nodejs', 'python', 'c', 'cpp', 'java', 'typescript'],
                },
                decisionRationale: { type: 'string' },
              },
              required: [
                'sourceUrl',
                'sourceName',
                'domain',
                'title',
                'description',
                'evidenceSummary',
                'classification',
                'feasibilityScore',
                'impactScore',
                'complexityScore',
                'securityRiskScore',
                'decision',
                'recommendedLanguage',
                'decisionRationale',
              ],
            },
          },
        },
        required: ['problems'],
      },
    });

    const recorded: DiscoveredProblemDTO[] = [];
    for (const cand of (analysis.data.problems || []).slice(0, 6)) {
      if (!allowedUrls.has(cand.sourceUrl)) continue;
      const dup = this.findDuplicateMatch(workspaceId, cand.title, cand.sourceUrl);
      const score = computeWeightedOpportunityScore({
        impact: cand.impactScore,
        frequency: cand.classification === 'confirmed_problem' ? 85 : 65,
        severity: cand.impactScore,
        feasibility: cand.feasibilityScore,
        complexity: cand.complexityScore,
        securityRisk: cand.securityRiskScore,
      });

      const shouldReject =
        cand.decision === 'reject' ||
        cand.classification === 'unverified_claim' ||
        cand.feasibilityScore < 35;

      const classification: ProblemClassification = dup.isDuplicate
        ? 'duplicate_discovery'
        : cand.classification;
      const status: DiscoveredProblemDTO['status'] = dup.isDuplicate
        ? 'duplicate'
        : shouldReject
          ? 'rejected'
          : 'evaluated';

      const srcRow = sourcesByName.get(cand.sourceName);
      const saved = this.store.createDiscoveredProblem({
        workspaceId,
        sourceId: srcRow?.id ?? null,
        sourceName: cand.sourceName,
        sourceUrl: cand.sourceUrl,
        domain: cand.domain || 'Software Engineering',
        title: cand.title,
        description: cand.description,
        evidenceSummary: dup.isDuplicate
          ? `${cand.evidenceSummary} [Duplicate of: ${dup.matchedTitle}]`
          : cand.evidenceSummary,
        classification,
        affectedUsers: cand.affectedUsers || 'Developers & Organizations',
        targetAudience: cand.targetAudience || 'Software Teams',
        existingSolutions: cand.existingSolutions || 'Manual workflows',
        limitations: cand.limitations || 'Fragmented tooling',
        requiredTechnologies: cand.requiredTechnologies || [cand.recommendedLanguage],
        feasibilityScore: Math.round(cand.feasibilityScore),
        impactScore: Math.round(cand.impactScore),
        complexityScore: Math.round(cand.complexityScore),
        securityRiskScore: Math.round(cand.securityRiskScore),
        overallScore: dup.isDuplicate ? 0 : score,
        decision: shouldReject ? 'reject' : cand.decision,
        recommendedLanguage: cand.recommendedLanguage || 'nodejs',
        decisionRationale: cand.decisionRationale,
        status,
      });
      recorded.push(saved);
    }

    let executedAppId: string | null = null;
    if (options.executeTop) {
      const built = await this.executeTopOpportunity(workspaceId);
      executedAppId = built?.application.id ?? null;
    }

    return {
      sourcesScanned: scan.sourcesScanned,
      sourcesFailed: scan.sourcesFailed,
      discovered: recorded,
      executedAppId,
    };
  }

  async executeTopOpportunity(workspaceId: string): Promise<{
    problem: DiscoveredProblemDTO;
    application: Awaited<ReturnType<AutonomousAppFactory['generateApplication']>>;
  } | null> {
    const candidates = this.store
      .listDiscoveredProblems(workspaceId)
      .filter(
        (p) =>
          p.status === 'evaluated' &&
          p.decision !== 'reject' &&
          p.classification !== 'duplicate_discovery' &&
          p.classification !== 'unverified_claim',
      )
      .sort((a, b) => b.overallScore - a.overallScore);

    const top = candidates[0];
    if (!top) return null;

    this.store.updateDiscoveredProblem(top.id, { status: 'in_progress' });
    try {
      const langMap: Record<
        DiscoveredProblemDTO['recommendedLanguage'],
        'nodejs' | 'python' | 'c' | 'cpp' | 'java' | 'typescript'
      > = {
        nodejs: 'nodejs',
        typescript: 'nodejs',
        python: 'python',
        c: 'c',
        cpp: 'cpp',
        java: 'java',
      };

      const targetLang = langMap[top.recommendedLanguage] || 'nodejs';
      const category =
        top.decision === 'developer_tool' || top.decision === 'cli_utility'
          ? 'Developer Tool'
          : top.decision === 'specialised_ai_agent'
            ? 'AI Application'
            : 'Automation Platform';

      const application = await this.appFactory.generateApplication({
        workspaceId,
        appName: top.title.slice(0, 64),
        category,
        language: targetLang,
        autoStartPreview: targetLang === 'nodejs',
        prompt: [
          `Problem Discovered (${top.sourceName} — ${top.sourceUrl}): ${top.title}`,
          `Description: ${top.description}`,
          `Evidence: ${top.evidenceSummary}`,
          `Target Audience: ${top.targetAudience}`,
          `Limitations of Existing Solutions: ${top.limitations}`,
          `Selected Architecture Decision: ${top.decision} (${top.decisionRationale})`,
        ].join('\n'),
      });

      this.store.updateDiscoveredProblem(top.id, {
        status: 'built',
        linkedAppId: application.id,
      });

      this.store.appendExecutionEvent({
        workspaceId,
        sourceType: 'global_intel',
        sourceId: top.id,
        eventType: 'global_intel.solution_built',
        payload: {
          problemId: top.id,
          applicationId: application.id,
          language: targetLang,
          overallScore: top.overallScore,
        },
      });

      return {
        problem: this.store.getDiscoveredProblem(top.id)!,
        application,
      };
    } catch (err) {
      this.store.updateDiscoveredProblem(top.id, { status: 'evaluated' });
      throw err;
    }
  }
}
