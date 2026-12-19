import dns from 'node:dns';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createRuntime, type VyntrixRuntime } from './app.js';
import {
  dailyRunOutcome,
  shouldCommitDailyReport,
} from './engine/daily-engineering.js';

dns.setDefaultResultOrder('ipv4first');
net.setDefaultAutoSelectFamily(false);

function listAppFiles(rootDir: string, appRoot: string): string[] {
  const skip = new Set(['node_modules', '.git', 'dist', 'build', 'out', '__pycache__']);
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (skip.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(path.relative(rootDir, full).replace(/\\/g, '/'));
    }
  };
  walk(appRoot);
  return out.filter((rel) => rel && !rel.startsWith('..'));
}

/**
 * Generated applications were previously only written to the ephemeral
 * Actions runner disk. Commit a verified generated app to main so the run
 * actually ships it. Returns a commit URL or null (with reason logged).
 */
async function commitGeneratedApp(
  rt: VyntrixRuntime,
  workspaceId: string,
  executedAppId: string | null | undefined,
): Promise<string | null> {
  if (!executedAppId || !shouldCommitDailyReport()) return null;
  const app = rt.store.getApplication(executedAppId);
  if (!app) return null;
  if (app.buildStatus !== 'passed' || app.testStatus !== 'passed') {
    console.error(
      `VYNTRIX Daily CLI: generated app ${app.name} not committed (build=${app.buildStatus}, test=${app.testStatus}).`,
    );
    return null;
  }
  const files = listAppFiles(rt.config.rootDir, app.rootPath);
  if (files.length === 0) return null;
  const res = await rt.ecosystem.commitPushAndVerify({
    workspaceId,
    repoPath: rt.config.rootDir,
    repoFullName: rt.ecosystem.getMainRepoFullName(workspaceId),
    filesToStage: files,
    commitMessage: `feat(apps): add autonomously built ${app.slug}`,
  });
  console.log(
    `VYNTRIX Daily CLI: generated app committed: ${res.commitUrl} (verified=${res.verifiedOnGithub})`,
  );
  return res.verifiedOnGithub ? res.commitUrl : null;
}

async function runCliDaily(): Promise<number> {
  const rt = createRuntime({ disableScheduler: true });
  try {
    const ws = rt.store.listWorkspaces()[0];
    if (!ws) throw new Error('No workspace initialized.');

    const providerConfigured = rt.gateway.hasConfiguredProvider();
    if (!providerConfigured) {
      const outcome = dailyRunOutcome({
        providerConfigured,
        reportStatus: 'failed',
        commitsVerified: 0,
        reportCommitted: false,
      });
      console.error(`VYNTRIX Daily CLI: ${outcome.reason}`);
      return outcome.exitCode;
    }

    let globalError: string | null = null;
    const globalResult = await rt.globalIntel
      .discoverAndEvaluate(ws.id, { forceScan: true, executeTop: true })
      .catch((err) => {
        globalError = err instanceof Error ? err.message : String(err);
        console.error(
          `VYNTRIX Daily CLI: global discovery failed: ${globalError}`,
        );
        return { error: globalError, executedAppId: null };
      });

    let generatedAppCommit: string | null = null;
    try {
      generatedAppCommit = await commitGeneratedApp(
        rt,
        ws.id,
        (globalResult as { executedAppId?: string | null }).executedAppId,
      );
    } catch (err) {
      globalError =
        globalError ||
        `generated app commit failed: ${err instanceof Error ? err.message : String(err)}`;
      console.error(`VYNTRIX Daily CLI: ${globalError}`);
    }

    const report = await rt.dailyEngineering.runDailyWorkflow(ws.id, 'cli', 10);
    const outcome = dailyRunOutcome({
      providerConfigured,
      globalError,
      reportStatus: report.status,
      commitsVerified:
        report.commitsVerified + (generatedAppCommit ? 1 : 0),
      reportCommitted: Boolean(report.reportCommitted),
    });
    console.log(
      JSON.stringify(
        {
          globalDiscovery: globalResult,
          generatedAppCommit,
          reportId: report.id,
          status: report.status,
          runDateIst: report.runDateIst,
          commitsVerified: report.commitsVerified,
          reportCommitted: Boolean(report.reportCommitted),
          targetCommits: report.targetCommits,
          reposInspected: report.reposInspected,
          failedOperations: report.failedOperations,
          outcome: outcome.reason,
        },
        null,
        2,
      ),
    );
    if (outcome.exitCode !== 0) {
      console.error(`VYNTRIX Daily CLI: ${outcome.reason}`);
    }
    return outcome.exitCode;
  } finally {
    rt.close();
  }
}

runCliDaily()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error('VYNTRIX Daily CLI failed:', err);
    process.exit(1);
  });
