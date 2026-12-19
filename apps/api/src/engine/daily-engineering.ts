import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  DailyCommitItemDTO,
  DailyEngineeringReportDTO,
  IssueCategory,
} from '@vyntrix/shared';
import type { ModelGateway } from '../ai/gateway.js';
import type { AppConfig } from '../config.js';
import type { VyntrixStore } from '../db/repositories.js';
import type { GithubEcosystemEngine } from './github-ecosystem.js';
import { getIstParts } from './scheduler.js';

const execFileAsync = promisify(execFile);

/**
 * Executes an npm subcommand safely across Windows and POSIX without hitting
 * Windows Node 20+/24 CVE-2024-27980 `spawn EINVAL` on `.cmd` batch wrappers.
 */
export async function runNpmCommand(
  args: string[],
  cwd: string,
  timeout = 90000,
): Promise<{ stdout: string; stderr: string }> {
  const bundledNpmCli = path.join(
    path.dirname(process.execPath),
    'node_modules',
    'npm',
    'bin',
    'npm-cli.js',
  );
  if (fs.existsSync(bundledNpmCli)) {
    return execFileAsync(process.execPath, [bundledNpmCli, ...args], {
      cwd,
      timeout,
    });
  }
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  return execFileAsync(npmCmd, args, {
    cwd,
    timeout,
    shell: process.platform === 'win32',
  });
}

interface ProposedImprovement {
  repoFullName: string;
  title: string;
  category: IssueCategory;
  priority: 'critical' | 'high' | 'medium' | 'low';
  assignedAgent: string;
  problem: string;
  expectedBehavior: string;
  acceptanceCriteria: string[];
  targetFiles: string[];
}

interface ProposedPatch {
  commitTitle: string;
  rationale: string;
  files: Array<{
    relativePath: string;
    content: string;
  }>;
}

function isSubstantiveChange(oldContent: string, newContent: string): boolean {
  const norm = (s: string) => s.replace(/\s+/g, ' ').trim();
  return norm(oldContent) !== norm(newContent) && newContent.trim().length > 0;
}

/**
 * In GitHub Actions the runner filesystem is discarded, so a report that is
 * only written locally is lost. Commit it there (or when explicitly opted
 * in); local/server runs keep the report on disk unless opted in.
 */
export function shouldCommitDailyReport(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    env.GITHUB_ACTIONS === 'true' ||
    env.VYNTRIX_COMMIT_DAILY_REPORT === '1' ||
    env.VYNTRIX_COMMIT_DAILY_REPORT === 'true'
  );
}

/**
 * A daily run must not report success when nothing shipped. Returns the
 * process exit code the CLI should use, with a human-readable reason.
 */
export function dailyRunOutcome(params: {
  providerConfigured: boolean;
  globalError?: string | null;
  reportStatus: DailyEngineeringReportDTO['status'];
  commitsVerified: number;
  reportCommitted: boolean;
}): { exitCode: number; reason: string } {
  if (!params.providerConfigured) {
    return {
      exitCode: 1,
      reason:
        'No AI provider key configured (set GROQ_API_KEY, GEMINI_API_KEY, OPENAI_API_KEY or ANTHROPIC_API_KEY); nothing was synthesised or shipped.',
    };
  }
  if (params.reportCommitted) {
    // The report landed on GitHub, so the run shipped an honest trace even
    // if discovery/analysis partially failed (e.g. provider rate limits).
    // Fail loudly only when nothing at all shipped.
    return {
      exitCode: 0,
      reason:
        params.reportStatus === 'failed' || params.globalError
          ? 'Daily report committed to GitHub; failures are recorded in the report for follow-up.'
          : 'Daily report committed to GitHub.',
    };
  }
  if (params.reportStatus === 'failed') {
    return {
      exitCode: 1,
      reason: 'Daily engineering workflow failed; see failed operations in the report.',
    };
  }
  if (params.commitsVerified === 0 && !params.reportCommitted) {
    return {
      exitCode: 1,
      reason:
        'Daily run shipped nothing: zero verified commits and the daily report was not committed. Check provider key, GITHUB_TOKEN permissions, and failed operations above.',
    };
  }
  if (params.globalError && params.commitsVerified === 0) {
    return {
      exitCode: 1,
      reason: `Global discovery failed (${params.globalError}) and no verified commits shipped.`,
    };
  }
  return {
    exitCode: 0,
    reason: `${params.commitsVerified} verified commit(s) shipped.`,
  };
}

export class DailyEngineeringEngine {
  constructor(
    private readonly store: VyntrixStore,
    private readonly gateway: ModelGateway,
    private readonly ecosystem: GithubEcosystemEngine,
    private readonly config: AppConfig,
  ) {}

  async runDailyWorkflow(
    workspaceId: string,
    triggerType: DailyEngineeringReportDTO['triggerType'] = 'manual',
    maxCommits = 10,
  ): Promise<DailyEngineeringReportDTO> {
    const ist = getIstParts();
    const report = this.store.createDailyEngineeringReport({
      workspaceId,
      runDateIst: ist.dateIst,
      triggerType,
      targetCommits: maxCommits,
    });

    this.store.appendExecutionEvent({
      workspaceId,
      sourceType: 'scheduler',
      sourceId: report.id,
      eventType: 'daily_engineering.started',
      payload: { runDateIst: ist.dateIst, triggerType, targetCommits: maxCommits },
    });

    const securityFindings: string[] = [];
    const pendingWork: string[] = [];
    const failedOperations: string[] = [];
    const reposUpdated = new Set<string>();

    let issuesDiscovered = 0;
    let issuesCreated = 0;
    let bugsFixed = 0;
    let featuresImplemented = 0;
    let testsExecuted = 0;
    let testsPassed = 0;
    let testsFailed = 0;
    let commitsCreated = 0;
    let commitsPushed = 0;
    let commitsVerified = 0;

    try {
      // ── STEP 1: SYSTEM INSPECTION ───────────────────────────────────────────
      const overview = await this.ecosystem.syncAndGetOverview(workspaceId);
      const token = this.store.getGithubToken(workspaceId, this.config.githubToken);

      const repoMap = new Map<string, { path: string; isMain: boolean }>();
      repoMap.set(overview.mainRepo.fullName, {
        path: this.config.rootDir,
        isMain: true,
      });
      for (const b of overview.botRepositories) {
        if (b.devStatus !== 'archived' && fs.existsSync(b.localPath)) {
          repoMap.set(b.fullName, { path: b.localPath, isMain: false });
        }
      }

      const inspectionSummaries: string[] = [];
      for (const [fullName, info] of repoMap.entries()) {
        // Check secrets hygiene across repo
        const filesToCheck: string[] = [];
        const walk = (d: string, relBase = '') => {
          for (const e of fs.readdirSync(d, { withFileTypes: true })) {
            if (
              ['node_modules', '.git', 'dist', 'data', 'bots-staging', 'applications'].includes(
                e.name,
              )
            ) {
              continue;
            }
            const full = path.join(d, e.name);
            const rel = relBase ? `${relBase}/${e.name}` : e.name;
            if (e.isDirectory()) walk(full, rel);
            else if (/\.(m?js|ts|json|md|yml)$/.test(e.name)) {
              filesToCheck.push(rel);
            }
          }
        };
        walk(info.path);

        try {
          this.ecosystem.scanRepoFilesForSecrets(info.path, filesToCheck);
        } catch (secErr) {
          securityFindings.push(
            `${fullName}: ${secErr instanceof Error ? secErr.message : String(secErr)}`,
          );
        }

        // Run existing tests
        testsExecuted++;
        let testStatus = 'unknown';
        try {
          if (info.isMain) {
            await runNpmCommand(['test'], info.path, 90000);
          } else {
            await execFileAsync(
              process.execPath,
              ['--test', 'test/agent.test.mjs'],
              { cwd: info.path, timeout: 20000 },
            );
          }
          testsPassed++;
          testStatus = 'passed';
        } catch (tErr) {
          testsFailed++;
          testStatus = `failed: ${tErr instanceof Error ? tErr.message : String(tErr)}`;
        }

        inspectionSummaries.push(
          `Repo: ${fullName} (${info.isMain ? 'Main Platform' : 'Bot Repo'}) | Tests: ${testStatus} | Files: ${filesToCheck.slice(0, 35).join(', ')}`,
        );
      }

      if (overview.mainRepo.latestWorkflow?.conclusion === 'failure') {
        inspectionSummaries.push(
          `ALERT: Latest GitHub Actions workflow "${overview.mainRepo.latestWorkflow.name}" failed!`,
        );
      }

      const openIssuesText = overview.issues
        .filter((i) => i.state === 'open')
        .slice(0, 20)
        .map((i) => `- [${i.repoFullName} #${i.issueNumber}] (${i.category}) ${i.title}`)
        .join('\n');

      // ── STEP 2 & 3: AI INTELLIGENCE ANALYSIS & PRIORITISATION ──────────────
      let proposedTasks: ProposedImprovement[] = [];
      if (this.gateway.hasConfiguredProvider()) {
       try {
        const analysis = await this.gateway.generateJson<{
          improvements: ProposedImprovement[];
}>({
          temperature: 0.25,
          maxTokens: 2048,
          systemInstruction: `You are VYNTRIX Chief Engineering Intelligence analyzing real repository telemetry.
Propose up to ${maxCommits} genuine, concrete, testable improvements across the inspected repositories (focusing on unit tests, security hardening, edge-case bug fixes, performance optimizations, or missing validation—NEVER trivial formatting or meaningless README whitespace edits).
Each targetFiles entry MUST be an existing file or a new test file under test/ inside the chosen repoFullName.`,
          messages: [
            {
              role: 'user',
              content: [
                `Inspection Telemetry:\n${inspectionSummaries.join('\n')}`,
                openIssuesText ? `\nExisting Open GitHub Issues:\n${openIssuesText}` : '',
                securityFindings.length > 0
                  ? `\nSecurity Findings:\n${securityFindings.join('\n')}`
                  : '',
              ].join('\n'),
            },
          ],
          jsonSchema: {
            type: 'object',
            properties: {
              improvements: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    repoFullName: { type: 'string' },
                    title: { type: 'string' },
                    category: {
                      type: 'string',
                      enum: [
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
                      ],
                    },
                    priority: {
                      type: 'string',
                      enum: ['critical', 'high', 'medium', 'low'],
                    },
                    assignedAgent: { type: 'string' },
                    problem: { type: 'string' },
                    expectedBehavior: { type: 'string' },
                    acceptanceCriteria: {
                      type: 'array',
                      items: { type: 'string' },
                    },
                    targetFiles: {
                      type: 'array',
                      items: { type: 'string' },
                    },
                  },
                  required: [
                    'repoFullName',
                    'title',
                    'category',
                    'priority',
                    'assignedAgent',
                    'problem',
                    'expectedBehavior',
                    'acceptanceCriteria',
                    'targetFiles',
                  ],
                },
              },
            },
            required: ['improvements'],
          },
        });
        proposedTasks = (analysis.data.improvements ?? []).slice(0, maxCommits);
       } catch (analysisErr) {
        // Rate limits / invalid model JSON must not abort the whole run:
        // record it, still write + commit the daily report below.
        failedOperations.push(
          `AI analysis failed: ${analysisErr instanceof Error ? analysisErr.message : String(analysisErr)}`,
        );
       }
      } else {
        failedOperations.push(
          'No AI model provider configured; autonomous code improvement synthesis skipped.',
        );
      }

      issuesDiscovered = proposedTasks.length;

      // ── STEP 4–9: ISSUE CREATION, DEVELOPMENT, TESTING, COMMIT & VERIFY ───
      for (const task of proposedTasks) {
        const targetRepoInfo = repoMap.get(task.repoFullName);
        if (!targetRepoInfo) {
          pendingWork.push(`Skipped unknown repo target: ${task.repoFullName}`);
          continue;
        }

        const item: DailyCommitItemDTO = this.store.createDailyCommitItem({
          reportId: report.id,
          workspaceId,
          repoFullName: task.repoFullName,
          title: task.title,
          category: task.category,
          priority: task.priority,
          assignedAgent: task.assignedAgent,
          stage: 'identified',
        });

        let issueNumber: number | null = null;
        let issueUrl: string | null = null;

        if (token) {
          try {
            const issueRes = await this.ecosystem.createOrReuseIssue({
              workspaceId,
              repoFullName: task.repoFullName,
              title: task.title,
              problem: task.problem,
              expectedBehavior: task.expectedBehavior,
              acceptanceCriteria: task.acceptanceCriteria,
              category: task.category,
              priority: task.priority,
            });
            issueNumber = issueRes.issue.issueNumber;
            issueUrl = issueRes.issue.htmlUrl;
            if (issueRes.created) issuesCreated++;
            this.store.updateDailyCommitItem(item.id, {
              issueNumber,
              issueUrl,
              stage: 'in_progress',
            });
          } catch (issErr) {
            failedOperations.push(
              `Issue creation failed for "${task.title}": ${issErr instanceof Error ? issErr.message : String(issErr)}`,
            );
          }
        } else {
          this.store.updateDailyCommitItem(item.id, { stage: 'in_progress' });
        }

        // Read existing target files for grounded editing
        const currentFiles: Record<string, string> = {};
        for (const rel of task.targetFiles.slice(0, 3)) {
          const safeFull = path.resolve(targetRepoInfo.path, rel);
          if (
            safeFull.startsWith(path.resolve(targetRepoInfo.path) + path.sep) &&
            fs.existsSync(safeFull) &&
            !fs.statSync(safeFull).isDirectory()
          ) {
            currentFiles[rel] = fs.readFileSync(safeFull, 'utf8').slice(0, 4000);
          }
        }

        const backups = new Map<string, string | null>();
        try {
          const patchRes = await this.gateway.generateJson<ProposedPatch>({
            temperature: 0.15,
            maxTokens: 4096,
            systemInstruction: `You are ${task.assignedAgent} inside VYNTRIX executing a genuine engineering improvement.
Produce exact, syntactically valid, tested file contents. Never make empty or cosmetic edits. Keep existing exports and tests intact.`,
            messages: [
              {
                role: 'user',
                content: [
                  `Repository: ${task.repoFullName}`,
                  `Task: ${task.title} (${task.category}, priority=${task.priority})`,
                  `Problem: ${task.problem}`,
                  `Expected: ${task.expectedBehavior}`,
                  `Current Target Files:\n${JSON.stringify(currentFiles, null, 2)}`,
                ].join('\n'),
              },
            ],
            jsonSchema: {
              type: 'object',
              properties: {
                commitTitle: { type: 'string' },
                rationale: { type: 'string' },
                files: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      relativePath: { type: 'string' },
                      content: { type: 'string' },
                    },
                    required: ['relativePath', 'content'],
                  },
                },
              },
              required: ['commitTitle', 'rationale', 'files'],
            },
          });

          const validPatches = (patchRes.data.files ?? []).filter((f) => {
            const safeFull = path.resolve(targetRepoInfo.path, f.relativePath);
            if (!safeFull.startsWith(path.resolve(targetRepoInfo.path) + path.sep)) {
              return false;
            }
            const prev = fs.existsSync(safeFull)
              ? fs.readFileSync(safeFull, 'utf8')
              : '';
            return isSubstantiveChange(prev, f.content);
          });

          if (validPatches.length === 0) {
            this.store.updateDailyCommitItem(item.id, {
              stage: 'failed',
              error: 'No substantive file changes generated; skipped empty commit.',
            });
            pendingWork.push(`${task.title} (no substantive diff)`);
            continue;
          }

          const changedRelPaths: string[] = [];
          for (const f of validPatches) {
            const safeFull = path.resolve(targetRepoInfo.path, f.relativePath);
            backups.set(
              safeFull,
              fs.existsSync(safeFull) ? fs.readFileSync(safeFull, 'utf8') : null,
            );
            fs.mkdirSync(path.dirname(safeFull), { recursive: true });
            fs.writeFileSync(safeFull, f.content, 'utf8');
            changedRelPaths.push(f.relativePath);
          }

          this.store.updateDailyCommitItem(item.id, {
            stage: 'implemented',
            filesChanged: changedRelPaths,
          });

          // STEP 6 & 7: VALIDATION & CODE REVIEW
          this.ecosystem.scanRepoFilesForSecrets(
            targetRepoInfo.path,
            changedRelPaths,
          );

          testsExecuted++;
          let verifyOut = '';
          if (targetRepoInfo.isMain) {
            const tc = await runNpmCommand(
              ['run', 'typecheck'],
              targetRepoInfo.path,
              60000,
            );
            const tr = await runNpmCommand(['test'], targetRepoInfo.path, 90000);
            verifyOut = `${tc.stdout}\n${tr.stdout}`.trim();
          } else {
            const tr = await execFileAsync(
              process.execPath,
              ['--test', 'test/agent.test.mjs'],
              { cwd: targetRepoInfo.path, timeout: 20000 },
            );
            verifyOut = tr.stdout.trim();
          }
          testsPassed++;
          this.store.updateDailyCommitItem(item.id, {
            stage: 'tested',
            testOutput: verifyOut.slice(0, 4000),
          });

          // STEP 8 & 9: COMMIT, PUSH, VERIFY & CLOSE ISSUE
          if (token) {
            const issueSuffix = issueNumber ? ` (#${issueNumber})` : '';
            const msgPrefix =
              task.category === 'bug'
                ? 'fix'
                : task.category === 'documentation'
                  ? 'docs'
                  : task.category === 'testing'
                    ? 'test'
                    : task.category === 'security'
                      ? 'security'
                      : 'feat';
            const cleanTitle = patchRes.data.commitTitle
              .replace(/^(feat|fix|docs|test|security|chore)(\([^)]+\))?:\s*/i, '')
              .trim();
            const commitMsg = `${msgPrefix}: ${cleanTitle}${issueSuffix}`;

            const commitRes = await this.ecosystem.commitPushAndVerify({
              workspaceId,
              repoPath: targetRepoInfo.path,
              repoFullName: task.repoFullName,
              filesToStage: changedRelPaths,
              commitMessage: commitMsg,
            });
            commitsCreated++;
            if (commitRes.pushed) commitsPushed++;
            if (commitRes.verifiedOnGithub) commitsVerified++;
            reposUpdated.add(task.repoFullName);

            if (task.category === 'bug') bugsFixed++;
            else if (task.category === 'feature' || task.category === 'enhancement')
              featuresImplemented++;

            this.store.updateDailyCommitItem(item.id, {
              stage: commitRes.verifiedOnGithub ? 'verified' : 'pushed',
              commitSha: commitRes.commitSha.slice(0, 8),
              commitUrl: commitRes.commitUrl,
            });

            if (issueNumber && commitRes.verifiedOnGithub) {
              await this.ecosystem.closeVerifiedIssue({
                workspaceId,
                repoFullName: task.repoFullName,
                issueNumber,
                commitSha: commitRes.commitSha.slice(0, 8),
                verificationSummary: verifyOut,
              });
            }
          } else {
            // Rollback if no GitHub token? Keep verified local commit or note unpushed
            pendingWork.push(`${task.title} (tested locally; GITHUB_TOKEN missing for push)`);
          }
        } catch (err) {
          testsFailed++;
          // Rollback unverified files!
          for (const [full, orig] of backups.entries()) {
            if (orig === null) {
              if (fs.existsSync(full)) fs.unlinkSync(full);
            } else {
              fs.writeFileSync(full, orig, 'utf8');
            }
          }
          const msg = err instanceof Error ? err.message : String(err);
          failedOperations.push(`${task.title}: ${msg}`);
          this.store.updateDailyCommitItem(item.id, {
            stage: 'failed',
            error: msg,
          });
        }
      }

      const unmet = Math.max(0, maxCommits - commitsVerified);
      if (unmet > 0) {
        pendingWork.push(
          `${unmet} of ${maxCommits} daily target commits remain unmet (only verified, legitimate improvements are committed).`,
        );
      }

      const summaryMd = [
        `# VYNTRIX Daily Engineering Report — ${ist.dateIst}`,
        '',
        `- **Trigger:** \`${triggerType}\``,
        `- **Repositories Inspected:** ${repoMap.size}`,
        `- **Issues Discovered:** ${issuesDiscovered} · **Issues Created:** ${issuesCreated}`,
        `- **Tests Executed:** ${testsExecuted} (**Passed:** ${testsPassed}, **Failed:** ${testsFailed})`,
        `- **Daily Commit Target:** ${maxCommits} · **Created:** ${commitsCreated} · **Pushed:** ${commitsPushed} · **Verified on GitHub:** ${commitsVerified}`,
        `- **Updated Repositories:** ${reposUpdated.size > 0 ? [...reposUpdated].join(', ') : 'None'}`,
        '',
        securityFindings.length > 0
          ? `## Security Findings\n${securityFindings.map((s) => `- ${s}`).join('\n')}`
          : '## Security Findings\nNo leaked secrets or security blocks detected.',
        '',
        pendingWork.length > 0
          ? `## Pending / Unmet Target\n${pendingWork.map((p) => `- ${p}`).join('\n')}`
          : '',
        failedOperations.length > 0
          ? `## Failed Operations\n${failedOperations.map((f) => `- ${f}`).join('\n')}`
          : '',
      ]
        .filter(Boolean)
        .join('\n');

      fs.mkdirSync(this.config.reportsDir, { recursive: true });
      const dailyDir = path.join(this.config.reportsDir, 'daily');
      fs.mkdirSync(dailyDir, { recursive: true });
      const reportFiles = [
        path.join(dailyDir, `${ist.dateIst}.md`),
        path.join(this.config.reportsDir, `daily-engineering-${ist.dateIst}.md`),
      ];
      for (const f of reportFiles) fs.writeFileSync(f, summaryMd, 'utf8');

      // Ship the report itself. Previously it was only written to the
      // (ephemeral) runner disk, so a green Actions run left no trace on
      // main. In Actions / when opted in, commit + push + verify it.
      let reportCommitted = false;
      let reportCommitFailed = false;
      if (shouldCommitDailyReport()) {
        if (!token) {
          reportCommitFailed = true;
          failedOperations.push(
            'Daily report not committed: GITHUB_TOKEN missing in this environment.',
          );
        } else {
          const relReportFiles = reportFiles
            .map((f) => path.relative(this.config.rootDir, f).replace(/\\/g, '/'))
            .filter((rel) => rel && !rel.startsWith('..'));
          try {
            const commitRes = await this.ecosystem.commitPushAndVerify({
              workspaceId,
              repoPath: this.config.rootDir,
              repoFullName: overview.mainRepo.fullName,
              filesToStage: relReportFiles,
              commitMessage: `docs(reports): daily engineering report ${ist.dateIst}`,
            });
            reportCommitted = commitRes.verifiedOnGithub;
            commitsCreated++;
            if (commitRes.pushed) commitsPushed++;
            if (commitRes.verifiedOnGithub) commitsVerified++;
            reposUpdated.add(overview.mainRepo.fullName);
            if (!commitRes.verifiedOnGithub) {
              reportCommitFailed = true;
              failedOperations.push(
                `Daily report commit ${commitRes.commitSha.slice(0, 8)} pushed but could not be verified on GitHub.`,
              );
            }
          } catch (err) {
            // Identical report already on main (re-run same day) is not a
            // failure: the report is already shipped.
            const msg = err instanceof Error ? err.message : String(err);
            if (/empty commit|no net changes/i.test(msg)) {
              reportCommitted = true;
            } else {
              reportCommitFailed = true;
              failedOperations.push(`Daily report commit failed: ${msg}`);
            }
          }
        }
      }

      const finalStatus: DailyEngineeringReportDTO['status'] =
        reportCommitFailed ||
        (commitsVerified === 0 && failedOperations.length > 0)
          ? 'failed'
          : commitsVerified < maxCommits
            ? 'partial'
            : 'completed';

      const completedReport = this.store.updateDailyEngineeringReport(
        report.id,
        {
          status: finalStatus,
          reposInspected: repoMap.size,
          issuesDiscovered,
          issuesCreated,
          bugsFixed,
          featuresImplemented,
          testsExecuted,
          testsPassed,
          testsFailed,
          commitsCreated,
          commitsPushed,
          commitsVerified,
          reposUpdated: [...reposUpdated],
          securityFindings,
          pendingWork,
          failedOperations,
          summaryMarkdown: summaryMd,
          completedAt: new Date().toISOString(),
        },
      )!;

      this.store.appendExecutionEvent({
        workspaceId,
        sourceType: 'scheduler',
        sourceId: report.id,
        eventType: 'daily_engineering.completed',
        payload: {
          status: finalStatus,
          commitsVerified,
          targetCommits: maxCommits,
        },
      });

      completedReport.reportCommitted = reportCommitted;
      return completedReport;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      failedOperations.push(msg);
      const summaryMarkdown = [
        `# VYNTRIX Daily Engineering Report — ${ist.dateIst}`,
        '',
        'Daily Engineering Workflow failed before completion.',
        '',
        '## Failed Operations',
        ...failedOperations.map((f) => `- ${f}`),
      ].join('\n');
      // Even a failed run should leave its report on GitHub, not only in
      // the ephemeral runner. Best-effort: never mask the original error.
      let reportCommitted = false;
      try {
        const dailyDir = path.join(this.config.reportsDir, 'daily');
        fs.mkdirSync(dailyDir, { recursive: true });
        const reportFiles = [
          path.join(dailyDir, `${ist.dateIst}.md`),
          path.join(this.config.reportsDir, `daily-engineering-${ist.dateIst}.md`),
        ];
        for (const f of reportFiles) fs.writeFileSync(f, summaryMarkdown, 'utf8');
        const token = this.store.getGithubToken(
          workspaceId,
          this.config.githubToken,
        );
        if (shouldCommitDailyReport() && token) {
          const relReportFiles = reportFiles
            .map((f) => path.relative(this.config.rootDir, f).replace(/\\/g, '/'))
            .filter((rel) => rel && !rel.startsWith('..'));
          const commitRes = await this.ecosystem.commitPushAndVerify({
            workspaceId,
            repoPath: this.config.rootDir,
            repoFullName: this.ecosystem.getMainRepoFullName(workspaceId),
            filesToStage: relReportFiles,
            commitMessage: `docs(reports): daily engineering report ${ist.dateIst}`,
          });
          reportCommitted = commitRes.verifiedOnGithub;
        }
      } catch (reportErr) {
        const rmsg =
          reportErr instanceof Error ? reportErr.message : String(reportErr);
        if (/empty commit|no net changes/i.test(rmsg)) {
          reportCommitted = true;
        } else {
          failedOperations.push(`Daily report commit failed: ${rmsg}`);
        }
      }
      const failedReport = this.store.updateDailyEngineeringReport(report.id, {
        status: 'failed',
        failedOperations,
        summaryMarkdown,
        completedAt: new Date().toISOString(),
      })!;
      failedReport.reportCommitted = reportCommitted;
      return failedReport;
    }
  }
}
