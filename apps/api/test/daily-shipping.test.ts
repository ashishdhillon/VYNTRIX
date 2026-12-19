import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  dailyRunOutcome,
  shouldCommitDailyReport,
} from '../src/engine/daily-engineering.js';
import {
  resolvePythonCommand,
  verifyMultiLanguageApplication,
} from '../src/engine/app-factory.js';

test('daily report is committed in Actions / when opted in, not locally by default', () => {
  assert.equal(shouldCommitDailyReport({ GITHUB_ACTIONS: 'true' }), true);
  assert.equal(
    shouldCommitDailyReport({ VYNTRIX_COMMIT_DAILY_REPORT: '1' }),
    true,
  );
  assert.equal(shouldCommitDailyReport({}), false);
});

test('no provider key fails loudly instead of silent success', () => {
  const outcome = dailyRunOutcome({
    providerConfigured: false,
    reportStatus: 'failed',
    commitsVerified: 0,
    reportCommitted: false,
  });
  assert.equal(outcome.exitCode, 1);
  assert.match(outcome.reason, /No AI provider key/);
});

test('green run with nothing shipped fails', () => {
  const outcome = dailyRunOutcome({
    providerConfigured: true,
    reportStatus: 'partial',
    commitsVerified: 0,
    reportCommitted: false,
  });
  assert.equal(outcome.exitCode, 1);
  assert.match(outcome.reason, /shipped nothing/);
});

test('committed daily report counts as shipped', () => {
  const outcome = dailyRunOutcome({
    providerConfigured: true,
    reportStatus: 'partial',
    commitsVerified: 1,
    reportCommitted: true,
  });
  assert.equal(outcome.exitCode, 0);
});

test('failed report status fails even with a report commit attempt', () => {
  const outcome = dailyRunOutcome({
    providerConfigured: true,
    reportStatus: 'failed',
    commitsVerified: 0,
    reportCommitted: false,
  });
  assert.equal(outcome.exitCode, 1);
});

test('python verification resolves python3 on Linux runners', async () => {
  const cmd = await resolvePythonCommand();
  assert.ok(cmd.length > 0);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vyntrix-py-'));
  try {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'app.py'), 'def add(a, b):\n    return a + b\n');
    fs.writeFileSync(path.join(dir, 'src', '__init__.py'), '');
    fs.writeFileSync(path.join(dir, 'tests', '__init__.py'), '');
    fs.writeFileSync(
      path.join(dir, 'tests', 'test_app.py'),
      'import unittest\nimport sys, os\nsys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "src"))\nfrom app import add\n\nclass T(unittest.TestCase):\n    def test_add(self):\n        self.assertEqual(add(2, 3), 5)\n',
    );
    const res = await verifyMultiLanguageApplication(dir, 'python');
    assert.equal(res.buildOk, true, res.buildLog);
    assert.equal(res.testOk, true, res.testLog);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
