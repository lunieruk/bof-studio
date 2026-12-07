import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  readDenyRules, parseStream, grokSubEnv, grokSubArgs, servedModel, callGrokSub, resetGrokSubState,
  grokSubSignedOut, grokSubUnavailableReason, sealedHomeProblem, loginSecrets,
} from '../lib/bof/prompt-writer/adapters/grokSub.js';

const LOGIN = JSON.stringify({ 'https://auth.x.ai::id': { key: 'k'.repeat(40), refresh_token: 'r'.repeat(40), email: 'x@y.z', oidc_issuer: 'https://auth.x.ai/a-long-issuer-path' } });
const SEALED = ['auth.json', 'config.toml', 'sessions', 'installed-plugins', 'bundled', 'logs'];

function fakeFs(files = {}) {
  const written = {};
  const removed = [];
  const dirs = { '/home/haris/.bof-grok': SEALED, '/home/haris/.bof-grok/installed-plugins': ['registry.lock'], ...(files.dirs || {}) };
  return {
    written,
    removed,
    readFile: async (p) => {
      if (p === '/home/haris/.bof-grok/auth.json' && files.login !== undefined) return files.login;
      if (p === '/home/haris/.bof-grok/config.toml' && files.config !== undefined) return files.config;
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    },
    readdir: async (p) => {
      if (dirs[p]) return dirs[p];
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    },
    lstat: async (p) => {
      if (files.denied?.includes(p)) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      if (dirs[p]) return {};
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    },
    mkdir: async () => {},
    writeFile: async (p, d) => {
      written[p] = d;
    },
    rm: async (p) => {
      removed.push(p);
    },
  };
}

function fakeSpawn({ stdout = '', stderr = '', code = 0 } = {}, seen = {}) {
  return (bin, args, opts) => {
    Object.assign(seen, { bin, args, opts });
    const child = new EventEmitter();
    child.pid = 4242;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    setImmediate(() => {
      if (stdout) child.stdout.emit('data', stdout);
      if (stderr) child.stderr.emit('data', stderr);
      child.emit('close', code);
    });
    return child;
  };
}

const ev = (o) => JSON.stringify(o);
const okStream = (answer, model = 'grok-4.7-build') => [
  ev({ type: 'text', data: "I'll read TASK.md first." }),
  ev({ type: 'tool_call', toolCallId: '1', toolName: 'read_file' }),
  ev({ type: 'tool_call_update', toolCallId: '1', status: 'completed' }),
  ev({ type: 'text', data: answer }),
  ev({ type: 'end', stopReason: 'end_turn', usage: { input_tokens: 10, cache_read_input_tokens: 90, output_tokens: 5 }, modelUsage: { [model]: {} } }),
].join('\n');

const env = { HOME: '/home/haris', PATH: '/usr/bin', XAI_API_KEY: 'paid-key', GROK_HOME: '/elsewhere', BOF_GROK_BIN: '/bin/grok' };
const req = { system: 'sys', userText: 'user', images: [{ index: 1, mediaType: 'image/png', base64: 'aGk=' }] };
const deps = (spawn, fs = fakeFs({ login: LOGIN })) => ({ env, spawn, fs, uuid: () => 'u1', kill: () => {} });

test('deny rules leave only this run own folder: not other runs, not exact prefixes, not ~user', () => {
  const r = readDenyRules('/tmp/bofgrok-u1');
  for (const want of [
    'Read(~/**)', 'Read(~*)', 'Read(~*/**)', 'Read(/[!t]*/**)', 'Read(/tmp?*/**)', 'Read(/.*/**)', 'Read(/t)', 'Read(/tm/**)',
    'Read(/tmp/[!b]*)', 'Read(/tmp/bofgrok[!-]*/**)', 'Read(/tmp/bofgrok-[!u]*/**)', 'Read(/tmp/bofgrok-u[!1]*/**)',
    'Read(/tmp/bofgrok-u1?*)', 'Read(/tmp/bofgrok/**)', 'Read(/tmp/bofgrok-u/**)', 'Read(/tmp/.*/**)',
  ]) {
    assert.ok(r.includes(want), want);
  }
  // Nothing denies the task folder itself.
  assert.ok(!r.includes('Read(/tmp/bofgrok-u1)') && !r.includes('Read(/tmp/bofgrok-u1/**)'));
});

test('args: read_file only, no web, no memory, no subagents, no self-update, every deny rule', () => {
  const a = grokSubArgs('grok-4.7', '/tmp/bofgrok-u1');
  assert.deepEqual(a.slice(a.indexOf('--tools'), a.indexOf('--tools') + 2), ['--tools', 'read_file']);
  for (const f of ['--disable-web-search', '--no-memory', '--no-subagents', '--no-plan', '--no-auto-update']) assert.ok(a.includes(f), f);
  assert.equal(a[a.indexOf('--output-format') + 1], 'streaming-json');
  assert.equal(a.filter((x) => x === '--deny').length, readDenyRules('/tmp/bofgrok-u1').length + 1);
  assert.equal(a[a.indexOf('--permission-mode') + 1], 'dontAsk');
  assert.ok(a.includes('MCPTool(*)'));
  assert.equal(a[a.indexOf('--disallowed-tools') + 1], 'search_tool,use_tool');
});

test('child env: no API key, no GROK_/XAI_ variables, HOME kept for the login', () => {
  const e = grokSubEnv(env);
  assert.equal(e.XAI_API_KEY, undefined);
  assert.equal(e.GROK_HOME, '/home/haris/.bof-grok'); // the sealed folder, never the caller's GROK_HOME
  assert.equal(e.HOME, '/home/haris');
  // Claude Code / Cursor setups are never loaded, whatever the server's environment says.
  assert.equal(grokSubEnv({ ...env, GROK_CLAUDE_RULES_ENABLED: 'true' }).GROK_CLAUDE_RULES_ENABLED, 'false');
  assert.equal(e.GROK_CURSOR_MCPS_ENABLED, 'false');
});

test('only the events we use are kept: a multi-MB picture echo is dropped', async () => {
  const { keepLine } = await import('../lib/bof/prompt-writer/adapters/grokSub.js');
  assert.equal(keepLine('{"type":"tool_call_update","content":[{"data":"AAAA"}]}'), false);
  assert.equal(keepLine('{"type":"end","stopReason":"end_turn"}'), true);
  resetGrokSubState();
  const huge = ev({ type: 'tool_call_update', content: [{ type: 'image', data: 'A'.repeat(3_000_000) }] });
  const stream = okStream('<answer>big</answer>').replace(ev({ type: 'tool_call_update', toolCallId: '1', status: 'completed' }), huge);
  const r = await callGrokSub(req, deps(fakeSpawn({ stdout: stream })));
  assert.equal(r.text, '<answer>big</answer>');
});

test('parseStream keeps only the text after the last file read; null without an end line', () => {
  const p = parseStream(okStream('<answer>x</answer>'));
  assert.equal(p.text, '<answer>x</answer>');
  assert.equal(p.stopReason, 'end_turn');
  assert.equal(parseStream('not json\n'), null);
  assert.equal(parseStream(ev({ type: 'error', message: 'boom' })).error, true);
});

test('servedModel: grok-4.7-build counts as grok-4.7; another model is reported', () => {
  assert.equal(servedModel({ modelUsage: { 'grok-4.7-build': {} } }, 'grok-4.7'), 'grok-4.7');
  assert.equal(servedModel({ modelUsage: { 'grok-4.5': {} } }, 'grok-4.7'), 'grok-4.5');
});

test('a good run: answer text, cached input counted, pictures written into the folder, cwd is the folder', async () => {
  resetGrokSubState();
  const seen = {};
  const fs = fakeFs({ login: LOGIN });
  const r = await callGrokSub(req, deps(fakeSpawn({ stdout: okStream('<answer>ok</answer>') }, seen), fs));
  assert.equal(r.text, '<answer>ok</answer>');
  assert.equal(r.model, 'grok-4.7');
  assert.equal(r.usage.input_tokens, 100);
  assert.equal(seen.opts.cwd, '/tmp/bofgrok-u1');
  assert.equal(seen.opts.env.XAI_API_KEY, undefined);
  assert.ok(fs.written['/tmp/bofgrok-u1/picture-1.png']);
  assert.ok(fs.written['/tmp/bofgrok-u1/TASK.md'].includes('picture-1.png'));
  assert.deepEqual(fs.removed, ['/tmp/bofgrok-u1', '/home/haris/.bof-grok/sessions/%2Ftmp%2Fbofgrok-u1']);
  assert.equal(seen.opts.env.GROK_HOME, '/home/haris/.bof-grok');
});

test('sealed settings folder: any config line Grok did not write itself stops the writer, in any TOML spelling', async () => {
  resetGrokSubState();
  const own = '[marketplace]\ndefault_skills_installs_purged = true\nofficial_marketplace_auto_installed = true\n\n[[marketplace.sources]]\nname = "xAI Official"\ngit = "https://github.com/xai-org/plugin-marketplace.git"\n';
  assert.equal(await sealedHomeProblem(env, fakeFs({ config: own })), null);
  for (const bad of [
    '[model.grok-4.7]\napi_key = "x"', '[model.grok-4.7]\n"api_key" = "x"', 'model."grok-4.7".api_key = "x"',
    '[mcp_servers.web]\nurl = "https://x"', '[paths]\nextra_rule_dirs = ["/srv"]', '[auth]\nauth_provider_command = "x"',
  ]) {
    const fs = fakeFs({ login: LOGIN, config: `${own}${bad}\n` });
    assert.match(await grokSubUnavailableReason(env, { fs, binExists: () => true }), /config\.toml/, bad);
    let spawned = false;
    await assert.rejects(callGrokSub(req, deps(() => { spawned = true; }, fs)), (e) => e.code === 'writer_unavailable');
    assert.equal(spawned, false, bad);
  }
});

test('sealed settings folder: rules, skills, plugins, a missing folder, /etc/grok or ~/.agents stop the writer', async () => {
  assert.match(await sealedHomeProblem(env, fakeFs({ dirs: { '/home/haris/.bof-grok': [...SEALED, 'rules'] } })), /unexpected entries \(rules\)/);
  assert.match(await sealedHomeProblem(env, fakeFs({ dirs: { '/home/haris/.bof-grok/installed-plugins': ['registry.lock', 'web-fetch'] } })), /plugin/);
  assert.match(await sealedHomeProblem(env, fakeFs({ dirs: { '/etc/grok': ['managed_config.toml'] } })), /\/etc\/grok/);
  assert.match(await sealedHomeProblem(env, fakeFs({ dirs: { '/home/haris/.agents': ['skills'] } })), /\.agents/);
  assert.match(await sealedHomeProblem({ ...env, BOF_GROK_SUB_HOME: '/nowhere' }, fakeFs({})), /missing/);
  // A folder we may not look into is not "absent": Grok may still read a file inside it.
  assert.match(await sealedHomeProblem(env, fakeFs({ denied: ['/etc/grok'] })), /\/etc\/grok could not be checked/);
});

test('login echo check uses credential values only, not the issuer URL', async () => {
  const secrets = await loginSecrets(env, fakeFs({ login: LOGIN }));
  assert.deepEqual(secrets.sort(), ['k'.repeat(40), 'r'.repeat(40)]);
});

test('an answer that echoes the login is refused', async () => {
  resetGrokSubState();
  await assert.rejects(callGrokSub(req, deps(fakeSpawn({ stdout: okStream(`here: ${'r'.repeat(40)}`) }))), (e) => e.code === 'provider_error');
});

test('not signed in: marks the writer unavailable until restart', async () => {
  resetGrokSubState();
  await assert.rejects(
    callGrokSub(req, deps(fakeSpawn({ stderr: 'Error: Not signed in. To authenticate without a browser, run:', code: 1 }))),
    (e) => e.code === 'writer_unavailable',
  );
  assert.equal(grokSubSignedOut(), true);
  assert.match(await grokSubUnavailableReason(env, { fs: fakeFs({ login: LOGIN }), binExists: () => true }), /expired or been revoked/);
  resetGrokSubState();
});

test('no login file or no program: unavailable with a plain reason; a stop other than end_turn is an error', async () => {
  resetGrokSubState();
  assert.match(await grokSubUnavailableReason(env, { fs: fakeFs({}), binExists: () => true }), /not signed in/);
  assert.match(await grokSubUnavailableReason(env, { fs: fakeFs({ login: LOGIN }), binExists: () => false }), /not installed/);
  const cut = okStream('<answer>half').replace('"end_turn"', '"max_turn_requests"');
  await assert.rejects(callGrokSub(req, deps(fakeSpawn({ stdout: cut }))), (e) => e.code === 'provider_error');
});
