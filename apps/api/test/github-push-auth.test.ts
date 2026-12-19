import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildGithubPushArgs,
  GITHUB_EXTRAHEADER_KEY,
} from '../src/engine/github-ecosystem.js';
import { redactSecrets } from '../src/security/validation.js';

const TOKEN = 'test-token-1234567890';

function extraheaderValues(args: string[]): string[] {
  const values: string[] = [];
  for (let i = 0; i < args.length - 1; i++) {
    if (args[i] === '-c' && args[i + 1].startsWith(`${GITHUB_EXTRAHEADER_KEY}=`)) {
      values.push(args[i + 1].slice(GITHUB_EXTRAHEADER_KEY.length + 1));
    }
  }
  return values;
}

test('push args reset checkout extraheader before setting exactly one Authorization', () => {
  // Simulate actions/checkout persist-credentials: local git config already
  // holds an AUTHORIZATION extraheader. Git applies -c values after config
  // file values, and an empty extraheader resets the accumulated list, so
  // the effective header list must be reset-then-ours, never checkout+ours.
  const args = buildGithubPushArgs({ token: TOKEN, branch: 'main' });
  const values = extraheaderValues(args);
  assert.equal(values.length, 2);
  assert.equal(values[0], '', 'first extraheader must reset the list');
  assert.match(values[1], /^AUTHORIZATION: basic /);
  const decoded = Buffer.from(values[1].split(' ')[2], 'base64').toString();
  assert.equal(decoded, `x-access-token:${TOKEN}`);
  // Reset must come before the push subcommand to take effect.
  assert.ok(args.indexOf('push') > args.lastIndexOf('-c'));
});

test('branch push tracks upstream; detached HEAD pushes HEAD:branch without -u', () => {
  const branchArgs = buildGithubPushArgs({ token: TOKEN, branch: 'main' });
  assert.deepEqual(branchArgs.slice(-4), ['push', '-u', 'origin', 'main']);

  const detachedArgs = buildGithubPushArgs({
    token: TOKEN,
    branch: 'main',
    isDetachedHead: true,
  });
  assert.deepEqual(detachedArgs.slice(-3), ['push', 'origin', 'HEAD:main']);
  assert.ok(!detachedArgs.includes('-u'));
});

test('push token and its base64 form are redacted from git errors', () => {
  const args = buildGithubPushArgs({ token: TOKEN, branch: 'main' });
  const basic = Buffer.from(`x-access-token:${TOKEN}`).toString('base64');
  const fakeError = `Command failed: git ${args.join(' ')} push -u origin main`;
  const redacted = redactSecrets(fakeError, [TOKEN]);
  assert.ok(!redacted.includes(TOKEN));
  assert.ok(!redacted.includes(basic));
  assert.match(redacted, /\[REDACTED\]/);
});
