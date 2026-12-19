import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  CreateApplicationInput,
  GeneratedApplicationDTO,
} from '@vyntrix/shared';
import type { ModelGateway } from '../ai/gateway.js';
import type { AppConfig } from '../config.js';
import type { VyntrixStore } from '../db/repositories.js';
import type { AppRunner } from './app-runner.js';

const execFileAsync = promisify(execFile);

let cachedPythonCommand: string | null = null;

/**
 * Ubuntu/GitHub Actions runners provide `python3`, not `python`; Windows
 * usually provides `python`/`py`. Resolve once instead of assuming `python`,
 * which made every generated Python app (and the test suite) fail
 * verification on Linux runners.
 */
export async function resolvePythonCommand(): Promise<string> {
  if (cachedPythonCommand) return cachedPythonCommand;
  const candidates =
    process.platform === 'win32'
      ? ['python', 'py', 'python3']
      : ['python3', 'python'];
  for (const candidate of candidates) {
    try {
      await execFileAsync(candidate, ['--version'], { timeout: 10000 });
      cachedPythonCommand = candidate;
      return candidate;
    } catch {
      // try next candidate
    }
  }
  throw new Error(
    `No Python interpreter found (tried: ${candidates.join(', ')}). Install Python 3 to verify Python applications.`,
  );
}

interface GeneratedAppBlueprint {
  name: string;
  slug: string;
  description: string;
  category: string;
  language: 'nodejs' | 'python' | 'c' | 'cpp' | 'java';
  techStack: string[];
  problemStatement: string;
  proposedSolution: string;
  keyFeatures: string[];
  apiDocumentation: string;
  readmeMarkdown: string;
  files: Array<{
    relativePath: string;
    content: string;
  }>;
}

function sanitizeSlug(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return cleaned || `vyntrix-app-${Date.now().toString(36)}`;
}

function safeResolveChildPath(rootDir: string, relPath: string): string {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const resolved = path.resolve(rootDir, normalized);
  if (!resolved.startsWith(path.resolve(rootDir) + path.sep)) {
    throw new Error(`Unsafe generated file path rejected: ${relPath}`);
  }
  return resolved;
}

function collectFilesByExt(
  rootDir: string,
  extRegex: RegExp,
  skipDirs = new Set(['node_modules', '.git', 'out', 'build', '__pycache__']),
): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (skipDirs.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (extRegex.test(entry.name)) out.push(full);
    }
  };
  walk(rootDir);
  return out;
}

export async function verifyNodeApplication(appRoot: string): Promise<{
  buildOk: boolean;
  buildLog: string;
  testOk: boolean;
  testLog: string;
}> {
  const buildLogs: string[] = [];
  let buildOk = true;

  const pkgPath = path.join(appRoot, 'package.json');
  if (!fs.existsSync(pkgPath)) {
    buildOk = false;
    buildLogs.push('ERROR: package.json missing.');
  } else {
    try {
      JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      buildLogs.push('package.json valid JSON.');
    } catch (err) {
      buildOk = false;
      buildLogs.push(
        `ERROR: Invalid package.json: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  const scripts = collectFilesByExt(appRoot, /\.(mjs|js)$/);
  if (scripts.length === 0) {
    buildOk = false;
    buildLogs.push('ERROR: No executable JavaScript/ESM files found.');
  }
  for (const script of scripts) {
    try {
      await execFileAsync(process.execPath, ['--check', script], {
        timeout: 15000,
      });
      buildLogs.push(`Syntax OK: ${path.relative(appRoot, script)}`);
    } catch (err) {
      buildOk = false;
      const e = err as { stderr?: string; message?: string };
      buildLogs.push(
        `Syntax ERROR in ${path.relative(appRoot, script)}: ${e.stderr || e.message}`,
      );
    }
  }

  const testDir = path.join(appRoot, 'test');
  let testOk = false;
  let testLog = '';
  if (!fs.existsSync(testDir)) {
    testOk = false;
    testLog = 'ERROR: test/ directory missing.';
  } else {
    const testFiles = fs
      .readdirSync(testDir)
      .filter((f) => f.endsWith('.test.mjs') || f.endsWith('.test.js'))
      .map((f) => path.join(testDir, f));
    if (testFiles.length === 0) {
      testOk = false;
      testLog = 'ERROR: No *.test.mjs test files found inside test/.';
    } else {
      try {
        const cleanEnv = { ...process.env };
        delete cleanEnv.NODE_TEST_CONTEXT;
        const { stdout, stderr } = await execFileAsync(
          process.execPath,
          ['--test', ...testFiles],
          { cwd: appRoot, env: cleanEnv, timeout: 30000 },
        );
        testLog = `${stdout}\n${stderr}`.trim();
        testOk = !/ℹ\s+tests\s+0\b/.test(testLog) && !/ℹ\s+fail\s+[1-9]\d*/.test(testLog);
      } catch (err) {
        testOk = false;
        const e = err as { stdout?: string; stderr?: string; message?: string };
        testLog = `${e.stdout || ''}\n${e.stderr || e.message || ''}`.trim();
      }
    }
  }

  return {
    buildOk,
    buildLog: buildLogs.join('\n'),
    testOk,
    testLog,
  };
}

export async function verifyMultiLanguageApplication(
  appRoot: string,
  language: string,
): Promise<{
  buildOk: boolean;
  buildLog: string;
  testOk: boolean;
  testLog: string;
}> {
  const normLang = String(language || 'nodejs').toLowerCase();
  if (normLang === 'nodejs' || normLang === 'typescript' || normLang === 'javascript') {
    return verifyNodeApplication(appRoot);
  }

  if (normLang === 'python') {
    const pyFiles = collectFilesByExt(appRoot, /\.py$/);
    if (pyFiles.length === 0) {
      return {
        buildOk: false,
        buildLog: 'ERROR: No Python (.py) source files found.',
        testOk: false,
        testLog: 'Skipped tests due to missing Python files.',
      };
    }
    const buildLogs: string[] = [];
    let buildOk = true;
    let pythonCmd: string;
    try {
      pythonCmd = await resolvePythonCommand();
    } catch (err) {
      return {
        buildOk: false,
        buildLog: err instanceof Error ? err.message : String(err),
        testOk: false,
        testLog: 'Skipped tests: no Python interpreter available.',
      };
    }
    for (const f of pyFiles) {
      try {
        await execFileAsync(pythonCmd, ['-m', 'py_compile', f], {
          cwd: appRoot,
          timeout: 15000,
        });
        buildLogs.push(`py_compile OK: ${path.relative(appRoot, f)}`);
      } catch (err) {
        buildOk = false;
        const e = err as { stderr?: string; message?: string };
        buildLogs.push(
          `py_compile FAILED (${path.relative(appRoot, f)}): ${e.stderr || e.message}`,
        );
      }
    }
    let testOk = false;
    let testLog = '';
    const hasTests = fs.existsSync(path.join(appRoot, 'tests'));
    if (!hasTests) {
      testLog = 'ERROR: tests/ directory missing.';
    } else {
      try {
        const { stdout, stderr } = await execFileAsync(
          pythonCmd,
          ['-m', 'unittest', 'discover', '-s', 'tests', '-v'],
          { cwd: appRoot, timeout: 30000 },
        );
        testOk = true;
        testLog = `${stdout}\n${stderr}`.trim();
      } catch (err) {
        testOk = false;
        const e = err as { stdout?: string; stderr?: string; message?: string };
        testLog = `${e.stdout || ''}\n${e.stderr || e.message || ''}`.trim();
      }
    }
    return { buildOk, buildLog: buildLogs.join('\n'), testOk, testLog };
  }

  if (normLang === 'c' || normLang === 'cpp') {
    const isCpp = normLang === 'cpp';
    const compiler = isCpp ? 'g++' : 'gcc';
    const srcFiles = collectFilesByExt(
      appRoot,
      isCpp ? /\.(cpp|cc|cxx)$/ : /\.c$/,
    );
    if (srcFiles.length === 0) {
      return {
        buildOk: false,
        buildLog: `ERROR: No ${normLang.toUpperCase()} source files found.`,
        testOk: false,
        testLog: 'Skipped test run.',
      };
    }

    const binExt = process.platform === 'win32' ? '.exe' : '';
    const testSources = srcFiles.filter((f) =>
      path.relative(appRoot, f).replace(/\\/g, '/').startsWith('tests/'),
    );
    const nonMainSources = srcFiles.filter((f) => {
      const rel = path.relative(appRoot, f).replace(/\\/g, '/');
      return !rel.startsWith('tests/') && !/main\.(c|cpp)$/i.test(rel);
    });
    const mainFile = srcFiles.find((f) =>
      /src[\\/]main\.(c|cpp)$/i.test(f),
    );

    const outDir = path.join(appRoot, 'build');
    fs.mkdirSync(outDir, { recursive: true });
    const appBin = path.join(outDir, `app${binExt}`);
    const testBin = path.join(outDir, `test_runner${binExt}`);
    const stdFlags = isCpp ? ['-std=c++17', '-Wall', '-Wextra'] : ['-std=c11', '-Wall', '-Wextra'];

    const buildLogs: string[] = [];
    let buildOk = true;
    const includeArgs = fs.existsSync(path.join(appRoot, 'include'))
      ? ['-I', path.join(appRoot, 'include')]
      : [];

    if (mainFile) {
      try {
        const res = await execFileAsync(
          compiler,
          [...stdFlags, ...includeArgs, mainFile, ...nonMainSources, '-o', appBin],
          { cwd: appRoot, timeout: 30000 },
        );
        buildLogs.push(
          `Compiled main binary (${compiler}): ${path.basename(appBin)}\n${res.stderr}`.trim(),
        );
      } catch (err) {
        buildOk = false;
        const e = err as { stderr?: string; message?: string };
        buildLogs.push(`${compiler} build FAILED: ${e.stderr || e.message}`);
      }
    }

    let testOk = false;
    let testLog = '';
    if (testSources.length === 0) {
      testLog = 'ERROR: No tests/*.c(pp) test harness found.';
    } else {
      try {
        await execFileAsync(
          compiler,
          [...stdFlags, ...includeArgs, ...testSources, ...nonMainSources, '-o', testBin],
          { cwd: appRoot, timeout: 30000 },
        );
        const runRes = await execFileAsync(testBin, [], {
          cwd: appRoot,
          timeout: 20000,
        });
        testOk = true;
        testLog = `${runRes.stdout}\n${runRes.stderr}`.trim() || 'Native C/C++ tests passed (exit 0).';
      } catch (err) {
        testOk = false;
        const e = err as { stdout?: string; stderr?: string; message?: string };
        testLog = `${e.stdout || ''}\n${e.stderr || e.message || ''}`.trim();
      }
    }
    return { buildOk, buildLog: buildLogs.join('\n'), testOk, testLog };
  }

  if (normLang === 'java') {
    const javaFiles = collectFilesByExt(appRoot, /\.java$/);
    if (javaFiles.length === 0) {
      return {
        buildOk: false,
        buildLog: 'ERROR: No Java (.java) source files found.',
        testOk: false,
        testLog: 'Skipped tests.',
      };
    }
    const outDir = path.join(appRoot, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    let buildOk = false;
    let buildLog = '';
    try {
      const res = await execFileAsync('javac', ['-d', outDir, ...javaFiles], {
        cwd: appRoot,
        timeout: 45000,
      });
      buildOk = true;
      buildLog = `javac compiled ${javaFiles.length} file(s) into out/\n${res.stderr}`.trim();
    } catch (err) {
      buildOk = false;
      const e = err as { stderr?: string; message?: string };
      buildLog = `javac FAILED: ${e.stderr || e.message}`;
    }

    let testOk = false;
    let testLog = '';
    if (buildOk) {
      const hasRunner = javaFiles.some((f) => path.basename(f) === 'TestRunner.java');
      if (!hasRunner) {
        testLog = 'ERROR: TestRunner.java missing.';
      } else {
        try {
          const runRes = await execFileAsync(
            'java',
            ['-ea', '-cp', outDir, 'TestRunner'],
            { cwd: appRoot, timeout: 25000 },
          );
          testOk = true;
          testLog = `${runRes.stdout}\n${runRes.stderr}`.trim() || 'Java assertions passed.';
        } catch (err) {
          testOk = false;
          const e = err as { stdout?: string; stderr?: string; message?: string };
          testLog = `${e.stdout || ''}\n${e.stderr || e.message || ''}`.trim();
        }
      }
    }
    return { buildOk, buildLog, testOk, testLog };
  }

  return verifyNodeApplication(appRoot);
}

function build21SectionReadme(params: {
  bp: GeneratedAppBlueprint;
  files: string[];
  installCmd: string;
  runCmd: string;
  testCmd: string;
}): string {
  const { bp, files, installCmd, runCmd, testCmd } = params;
  const base = bp.readmeMarkdown || '';
  const hasAll = [
    'problem statement',
    'proposed solution',
    'security considerations',
    'known limitations',
    'future improvements',
  ].every((h) => base.toLowerCase().includes(h));

  if (hasAll && base.includes('Created by VYNTRIX AI')) {
    return base;
  }

  const tree = files.map((f) => `- \`${f}\``).join('\n');
  const features = (bp.keyFeatures || []).map((k) => `- ${k}`).join('\n') || '- Automated verified core functionality';

  return [
    `# ${bp.name}`,
    '',
    `> **Created by VYNTRIX AI** — Autonomous Multi-Language Software Engineering Platform (\`Gowthamkumar09/VYNTRIX\`)`,
    '',
    `## 1. Project Description`,
    bp.description,
    '',
    `## 2. Problem Statement`,
    bp.problemStatement || bp.description,
    '',
    `## 3. Proposed Solution`,
    bp.proposedSolution || `Engineered in ${bp.language} with modular architecture and automated test verification.`,
    '',
    `## 4. Key Features`,
    features,
    '',
    `## 5. Technology Stack`,
    bp.techStack.map((t) => `- ${t}`).join('\n'),
    '',
    `## 6. Architecture`,
    `Modular source/test layout implemented cleanly in **${bp.language.toUpperCase()}**. See [ARCHITECTURE.md](./ARCHITECTURE.md) for component boundaries.`,
    '',
    `## 7. Directory Structure`,
    tree,
    '',
    `## 8. Installation`,
    '```bash',
    installCmd,
    '```',
    '',
    `## 9. Configuration`,
    'No external proprietary runtime dependencies are required by default.',
    '',
    `## 10. Environment Variables`,
    `- \`PORT\` (optional for HTTP services, default \`3000\`)`,
    `- \`HOST\` (optional for HTTP services, default \`127.0.0.1\`)`,
    '',
    `## 11. Execution Instructions`,
    '```bash',
    runCmd,
    '```',
    '',
    `## 12. Usage Examples`,
    `Run the executable command above or inspect source entrypoints listed in Directory Structure.`,
    '',
    `## 13. API Documentation`,
    bp.apiDocumentation || 'Exposes documented programmatic functions / HTTP routes verified by the automated test suite.',
    '',
    `## 14. Testing Instructions`,
    '```bash',
    testCmd,
    '```',
    '',
    `## 15. Screenshots & Demo Verification`,
    'Build and test logs are captured directly in the VYNTRIX Control Center upon verification.',
    '',
    `## 16. Security Considerations`,
    'Inputs are validated at entry boundaries, no hardcoded secrets are stored, and tests verify failure paths. See [SECURITY.md](./SECURITY.md).',
    '',
    `## 17. Known Limitations`,
    'Standalone single-node local workspace module unless paired with external cloud deployment credentials.',
    '',
    `## 18. Future Improvements`,
    '- Extended benchmark coverage and automated release packaging via VYNTRIX Continuous Maintenance.',
    '',
    `## 19. Contribution Guidelines`,
    'See [CONTRIBUTING.md](./CONTRIBUTING.md) and open Pull Requests verified with automated checks.',
    '',
    `## 20. License`,
    'MIT License — Created by VYNTRIX AI.',
    '',
  ].join('\n');
}

export class AutonomousAppFactory {
  constructor(
    private readonly store: VyntrixStore,
    private readonly gateway: ModelGateway,
    private readonly config: AppConfig,
    private readonly runner: AppRunner,
  ) {}

  async generateApplication(
    input: CreateApplicationInput,
  ): Promise<GeneratedApplicationDTO> {
    const settings = this.store.getWorkspaceSettings(input.workspaceId);
    const githubRepo = `${settings.githubOwner}/${settings.githubRepo}`;
    const requestedLang = input.language || 'auto';

    const languageSpec =
      requestedLang === 'python'
        ? `TARGET LANGUAGE: Python 3.11 (strictly standard library, ZERO external pip packages).
Mandatory files:
1. "requirements.txt" (comment noting stdlib-only zero external dependencies)
2. "src/__init__.py" and "src/app.py" (clean functions/classes + if __name__ == "__main__": CLI output)
3. "tests/__init__.py" and "tests/test_app.py" (uses unittest.TestCase testing happy paths & edge errors)`
        : requestedLang === 'c'
          ? `TARGET LANGUAGE: C11 (strictly standard C library, compile cleanly under gcc -std=c11 -Wall -Wextra).
Mandatory files:
1. "Makefile" (targets: all, test, clean)
2. "include/app.h" (function prototypes & include guard)
3. "src/lib.c" (clean C functions using safe bounds checking, NO gets/strcpy/sprintf)
4. "src/main.c" (CLI entrypoint printing JSON/structured verification result)
5. "tests/test_main.c" (uses <assert.h> testing lib.c functions thoroughly and printing PASS)`
          : requestedLang === 'cpp'
            ? `TARGET LANGUAGE: C++17 (strictly standard C++17 STL, compile cleanly under g++ -std=c++17 -Wall -Wextra).
Mandatory files:
1. "Makefile" (targets: all, test, clean)
2. "include/app.hpp" (#pragma once + clean class/struct interfaces)
3. "src/lib.cpp" (modern C++17 implementation)
4. "src/main.cpp" (CLI entrypoint printing structured execution output)
5. "tests/test_main.cpp" (uses <cassert> verifying behavior & printing PASS)`
            : requestedLang === 'java'
              ? `TARGET LANGUAGE: Java 24 (standard JDK 24 only, ZERO Maven external jars).
Mandatory files:
1. "src/Main.java" (public class Main with domain logic methods + main CLI entrypoint)
2. "tests/TestRunner.java" (public class TestRunner invoking Main methods with Java assertions \`assert\` & throwing RuntimeException on failure, printing PASS)`
              : `TARGET LANGUAGE: Node.js >= 24 Full-Stack ESM Web Application (ZERO external npm dependencies — use only node:http, node:fs, node:path, node:url, node:sqlite, node:crypto, node:test, node:assert/strict).
Mandatory files:
1. "package.json" — valid JSON with "type": "module", "scripts": { "start": "node server.mjs", "test": "node --test test/app.test.mjs" }.
2. "server.mjs" — exports createServer({ dbPath }) for isolated testing AND starts listening on process.env.PORT || 3000 and process.env.HOST || "127.0.0.1" ONLY when executed as main entrypoint (import.meta.url === pathToFileURL(process.argv[1]).href). Must expose GET /health -> 200 JSON, GET / -> public/index.html, and real SQLite CRUD API routes.
3. "public/index.html" — sleek dark responsive interactive UI using fetch() against /api/... routes.
4. "test/app.test.mjs" — real node:test suite importing createServer with ':memory:', ephemeral port 0, testing /health & CRUD persistence.`;

    const blueprintRes = await this.gateway.generateJson<GeneratedAppBlueprint>({
      providerId: input.providerId,
      model: input.model,
      temperature: 0.2,
      maxTokens: 16384,
      systemInstruction: [
        'You are the VYNTRIX Autonomous Application Factory & Multi-Language Software Factory coordinating Software Architect, Language Engineers (C, C++, Python, Java, Node.js), Security Engineer, Test Engineer, and Documentation Agent.',
        '',
        requestedLang === 'auto'
          ? 'Select the single best-suited language among ["nodejs", "python", "c", "cpp", "java"] for the build request, and follow that language file contract accurately.'
          : '',
        languageSpec,
        'Include "vyntrix.meta.json" declaring { "createdBy": "VYNTRIX AI", "language": "...", "name": "...", "category": "..." }.',
        'Keep "readmeMarkdown" concise (<400 chars — VYNTRIX automatically expands all 21 documentation sections) and keep every generated code file clean and valid JSON.',
      ]
        .filter(Boolean)
        .join('\n'),
      messages: [
        {
          role: 'user',
          content: [
            `Build Request: ${input.prompt}`,
            `Category: ${input.category}`,
            requestedLang !== 'auto' ? `Required Language: ${requestedLang}` : '',
            input.appName ? `Requested App Name: ${input.appName}` : '',
          ]
            .filter(Boolean)
            .join('\n'),
        },
      ],
      jsonSchema: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          slug: { type: 'string' },
          description: { type: 'string' },
          category: { type: 'string' },
          language: {
            type: 'string',
            enum: ['nodejs', 'python', 'c', 'cpp', 'java'],
          },
          techStack: { type: 'array', items: { type: 'string' } },
          problemStatement: { type: 'string' },
          proposedSolution: { type: 'string' },
          keyFeatures: { type: 'array', items: { type: 'string' } },
          apiDocumentation: { type: 'string' },
          readmeMarkdown: { type: 'string' },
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
        required: [
          'name',
          'slug',
          'description',
          'category',
          'language',
          'techStack',
          'readmeMarkdown',
          'files',
        ],
      },
    });

    const bp = blueprintRes.data;
    const resolvedLang =
      requestedLang !== 'auto' && requestedLang !== 'typescript'
        ? requestedLang
        : bp.language || 'nodejs';

    const baseSlug = sanitizeSlug(bp.slug || bp.name);
    let uniqueSlug = baseSlug;
    let suffix = 2;
    while (fs.existsSync(path.join(this.config.applicationsDir, uniqueSlug))) {
      uniqueSlug = `${baseSlug}-${suffix++}`;
    }

    const appRoot = path.join(this.config.applicationsDir, uniqueSlug);
    fs.mkdirSync(appRoot, { recursive: true });

    for (const file of bp.files) {
      const target = safeResolveChildPath(appRoot, file.relativePath);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, file.content, 'utf8');
    }

    const installCmd =
      resolvedLang === 'nodejs'
        ? 'npm install # zero external packages required on Node >= 24'
        : resolvedLang === 'python'
          ? 'python --version # stdlib Python 3.11+, zero external pip packages'
          : resolvedLang === 'java'
            ? 'javac -version # JDK 17+ / 24'
            : 'make all';
    const runCmd =
      resolvedLang === 'nodejs'
        ? 'node server.mjs'
        : resolvedLang === 'python'
          ? 'python -m src.app'
          : resolvedLang === 'java'
            ? 'javac -d out src/Main.java && java -cp out Main'
            : './build/app';
    const testCmd =
      resolvedLang === 'nodejs'
        ? 'npm test'
        : resolvedLang === 'python'
          ? 'python -m unittest discover -s tests -v'
          : resolvedLang === 'java'
            ? 'javac -d out src/Main.java tests/TestRunner.java && java -ea -cp out TestRunner'
            : 'make test';

    const fileList = bp.files.map((f) => f.relativePath);
    const readmeContent = build21SectionReadme({
      bp: { ...bp, language: resolvedLang as GeneratedAppBlueprint['language'] },
      files: fileList,
      installCmd,
      runCmd,
      testCmd,
    });
    fs.writeFileSync(path.join(appRoot, 'README.md'), readmeContent, 'utf8');
    fs.writeFileSync(
      path.join(appRoot, 'ARCHITECTURE.md'),
      `# ${bp.name} Architecture\n\n- **Language:** ${resolvedLang}\n- **Modules:**\n${fileList.map((f) => `  - \`${f}\``).join('\n')}\n\n${bp.proposedSolution || bp.description}\n`,
      'utf8',
    );
    fs.writeFileSync(
      path.join(appRoot, 'CONTRIBUTING.md'),
      `# Contributing to ${bp.name}\n\nRun \`${testCmd}\` locally before opening any pull request against \`${githubRepo}\`.\n`,
      'utf8',
    );
    fs.writeFileSync(
      path.join(appRoot, 'SECURITY.md'),
      `# Security Policy\n\n- No hardcoded credentials or private tokens.\n- Report defects via GitHub Issues on ${githubRepo}.\n`,
      'utf8',
    );

    const metaPath = path.join(appRoot, 'vyntrix.meta.json');
    if (!fs.existsSync(metaPath)) {
      fs.writeFileSync(
        metaPath,
        JSON.stringify(
          {
            createdBy: 'VYNTRIX AI',
            name: bp.name,
            slug: uniqueSlug,
            category: bp.category || input.category || 'SaaS Platform',
            language: resolvedLang,
            techStack: bp.techStack,
            createdAt: new Date().toISOString(),
          },
          null,
          2,
        ),
        'utf8',
      );
    }

    let appRecord = this.store.createApplication({
      workspaceId: input.workspaceId,
      name: input.appName?.trim() || bp.name,
      slug: uniqueSlug,
      description: bp.description,
      category: bp.category || input.category || 'SaaS Platform',
      language: resolvedLang,
      techStack: bp.techStack,
      rootPath: appRoot,
      githubRepo,
      readmeMarkdown: readmeContent,
    });

    if (input.thinkspaceLabId) {
      this.store.markLabConverted(input.thinkspaceLabId, appRecord.id);
    }

    const verification = await verifyMultiLanguageApplication(appRoot, resolvedLang);

    appRecord = this.store.updateApplication(appRecord.id, {
      buildStatus: verification.buildOk ? 'passed' : 'failed',
      buildLog: verification.buildLog,
      testStatus: verification.testOk ? 'passed' : 'failed',
      testLog: verification.testLog,
    })!;

    if (!verification.buildOk || !verification.testOk) {
      this.store.createBugReport({
        workspaceId: input.workspaceId,
        applicationId: appRecord.id,
        applicationName: appRecord.name,
        title: !verification.buildOk
          ? `Generated ${resolvedLang.toUpperCase()} Build / Compile Defect`
          : `Automated ${resolvedLang.toUpperCase()} Test Suite Failure`,
        severity: 'high',
        category: !verification.buildOk ? 'build' : 'test_failure',
        affectedFiles: fileList.slice(0, 5),
        rootCause: 'Detected automatically during post-generation build & test verification.',
        evidence: `${verification.buildLog}\n\n${verification.testLog}`.trim(),
        status: 'open',
      });
    } else if (input.autoStartPreview && resolvedLang === 'nodejs') {
      try {
        await this.runner.startApp(appRecord.id);
        appRecord = this.store.getApplication(appRecord.id)!;
      } catch {
        appRecord = this.store.getApplication(appRecord.id)!;
      }
    }

    this.store.appendExecutionEvent({
      workspaceId: input.workspaceId,
      sourceType: 'factory',
      sourceId: appRecord.id,
      eventType: 'factory.application.created',
      payload: {
        slug: appRecord.slug,
        language: resolvedLang,
        buildStatus: appRecord.buildStatus,
        testStatus: appRecord.testStatus,
        deploymentStatus: appRecord.deploymentStatus,
      },
    });

    return appRecord;
  }

  listAppFiles(appId: string): Array<{ path: string; size: number }> {
    const app = this.store.getApplication(appId);
    if (!app || !fs.existsSync(app.rootPath)) return [];
    const results: Array<{ path: string; size: number }> = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.name === '.git') continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else {
          const stat = fs.statSync(full);
          results.push({
            path: path.relative(app.rootPath, full).replace(/\\/g, '/'),
            size: stat.size,
          });
        }
      }
    };
    walk(app.rootPath);
    return results.sort((a, b) => a.path.localeCompare(b.path));
  }

  readAppFile(appId: string, relPath: string): string {
    const app = this.store.getApplication(appId);
    if (!app) throw new Error('Application not found.');
    const resolved = safeResolveChildPath(app.rootPath, relPath);
    if (!fs.existsSync(resolved)) {
      throw new Error(`File not found: ${relPath}`);
    }
    return fs.readFileSync(resolved, 'utf8');
  }
}
