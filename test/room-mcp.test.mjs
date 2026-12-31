import { test } from './helpers/test.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOM_MCP_BIN = fileURLToPath(new URL('../bin/room-mcp', import.meta.url));

function writeFixtureMcp(filePath) {
  const src = `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

if (process.env.FIXTURE_CWD_FILE) {
  writeFileSync(process.env.FIXTURE_CWD_FILE, process.cwd(), 'utf8');
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (!Object.prototype.hasOwnProperty.call(msg, 'id') || msg.id === undefined) return;
  const { id, method, params } = msg;
  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: params?.protocolVersion ?? '2025-11-25',
        capabilities: { tools: {} },
        serverInfo: { name: 'fixture-room-mcp', version: '1.0.0' },
      },
    });
    return;
  }
  if (method === 'tools/list') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        tools: [{
          name: 'get_answer',
          description: 'Returns a fixed value.',
          inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        }],
      },
    });
    return;
  }
  if (method === 'tools/call' && params?.name === 'get_answer') {
    send({
      jsonrpc: '2.0',
      id,
      result: { content: [{ type: 'text', text: 'fixed-value-42' }] },
    });
    return;
  }
  send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
});

rl.on('close', () => {
  process.exit(0);
});
`;
  writeFileSync(filePath, src, 'utf8');
  chmodSync(filePath, 0o755);
}

function runLauncher(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(ROOM_MCP_BIN, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve({ status: code, signal, stdout, stderr }));
  });
}

test('room-mcp runs a room MCP service with room cwd, passes MCP stdio through, and exits on stdin close', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'room-mcp-ok-')));
  try {
    await Promise.all([['my data room', 'data-analysis'], ['app-room', 'app']].map(async ([roomName, roomType]) => {
      const room = join(dir, roomName);
      const serviceDir = join(room, 'services');
      mkdirSync(serviceDir, { recursive: true });
      const servicePath = join(serviceDir, 'server.mjs');
      writeFixtureMcp(servicePath);
      writeFileSync(join(room, 'room.md'), `---\ntype: ${roomType}\nmcp: services/server.mjs\n---\n\nTest room.\n`);

      const cwdFile = join(dir, `${roomName.replace(/\s+/g, '-')}-cwd.txt`);
      const child = spawn(ROOM_MCP_BIN, [room], {
        env: { ...process.env, FIXTURE_CWD_FILE: cwdFile },
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      const responses = [];
      let buf = '';
      let stderr = '';
      let wake = null;
      let exitInfo = null;
      const exited = new Promise((resolve) => {
        child.once('exit', (code, signal) => {
          exitInfo = { code, signal };
          wake?.();
          resolve(exitInfo);
        });
      });
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (line) {
            responses.push(JSON.parse(line));
            wake?.();
          }
        }
      });
      child.stderr.on('data', (chunk) => { stderr += chunk; });

      const nextMsg = async () => {
        while (!responses.length) {
          if (exitInfo) {
            throw new Error(`room-mcp exited before replying (code=${exitInfo.code}, signal=${exitInfo.signal}): ${stderr.trim()}`);
          }
          await new Promise((r) => { wake = r; });
        }
        return responses.shift();
      };
      const send = (obj) => child.stdin.write(JSON.stringify(obj) + '\n');

      try {
        send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } } });
        const init = await nextMsg();
        assert.equal(init.id, 1);
        assert.equal(init.result.protocolVersion, '2025-11-25');
        assert.equal(init.result.serverInfo.name, 'fixture-room-mcp');

        send({ jsonrpc: '2.0', method: 'notifications/initialized' });

        send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
        const listed = await nextMsg();
        assert.equal(listed.id, 2);
        assert.deepEqual(listed.result.tools.map((t) => t.name), ['get_answer']);

        send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_answer', arguments: {} } });
        const called = await nextMsg();
        assert.equal(called.id, 3);
        assert.equal(called.result.content[0].text, 'fixed-value-42');

        assert.equal(readFileSync(cwdFile, 'utf8'), room);

        child.stdin.end();
        const { code, signal } = await exited;
        assert.equal(code, 0);
        assert.equal(signal, null);
        assert.equal(stderr, '');
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }
    }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('room-mcp refuses invalid, missing, empty, non-executable, and escaping declarations on stderr without touching stdout', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'room-mcp-refuse-')));
  try {
    const outsideExec = join(dir, 'outside-exec.mjs');
    writeFixtureMcp(outsideExec);

    const makeRoom = (name, frontMatter) => {
      const room = join(dir, name);
      mkdirSync(room, { recursive: true });
      if (frontMatter !== null) {
        writeFileSync(join(room, 'room.md'), `---\n${frontMatter}\n---\n`);
      }
      return room;
    };

    const noRoomMd = makeRoom('no-room-md', null);
    const noMcpField = makeRoom('no-mcp-field', 'type: data-analysis');
    const emptyMcp = makeRoom('empty-mcp', 'type: data-analysis\nmcp:');
    const quotedEmptyMcp = makeRoom('quoted-empty-mcp', 'mcp: ""');
    const absMcp = makeRoom('abs-mcp', `mcp: ${outsideExec}`);
    const missingTarget = makeRoom('missing-target', 'mcp: missing.mjs');
    const withArgs = makeRoom('with-args', 'mcp: server.mjs --flag');
    writeFixtureMcp(join(withArgs, 'server.mjs'));
    const dirTarget = makeRoom('dir-target', 'mcp: subdir');
    mkdirSync(join(dirTarget, 'subdir'));
    const dotTarget = makeRoom('dot-target', 'mcp: .');
    const nonExec = makeRoom('non-exec', 'mcp: plain.mjs');
    writeFileSync(join(nonExec, 'plain.mjs'), '#!/usr/bin/env node\n');
    chmodSync(join(nonExec, 'plain.mjs'), 0o644);
    const noShebang = makeRoom('no-shebang', 'mcp: no-shebang.mjs');
    writeFileSync(join(noShebang, 'no-shebang.mjs'), 'console.log("no shebang");\n');
    chmodSync(join(noShebang, 'no-shebang.mjs'), 0o755);
    const dotdot = makeRoom('dotdot', 'mcp: ../outside-exec.mjs');
    const symlinkEscape = makeRoom('symlink-escape', 'mcp: link.mjs');
    symlinkSync(outsideExec, join(symlinkEscape, 'link.mjs'));

    const cases = [
      [[], /usage:/i, 'no args'],
      [[join(dir, 'no-such-room')], /does not exist/i, 'missing folder'],
      [[noRoomMd], /does not declare an mcp field/i, 'missing room.md'],
      [[noMcpField], /does not declare an mcp field/i, 'missing mcp field'],
      [[emptyMcp], /empty mcp field/i, 'empty mcp field'],
      [[quotedEmptyMcp], /empty mcp field/i, 'quoted empty mcp field'],
      [[absMcp], /relative path/i, 'absolute path'],
      [[missingTarget], /does not exist/i, 'missing target'],
      [[withArgs], /does not exist/i, 'arguments not parsed'],
      [[dirTarget], /not a regular file/i, 'directory target'],
      [[dotTarget], /not a regular file/i, 'dot target'],
      [[nonExec], /not executable/i, 'non-executable file'],
      [[noShebang], /#! line/i, 'executable without shebang'],
      [[dotdot], /outside the room/i, 'dotdot traversal'],
      [[symlinkEscape], /outside the room/i, 'symlink escape'],
    ];

    const results = [];
    const BATCH_SIZE = 4;
    for (let i = 0; i < cases.length; i += BATCH_SIZE) {
      const batch = cases.slice(i, i + BATCH_SIZE);
      const batchResults = await Promise.all(batch.map(async ([args, stderrRe, label]) => {
        const res = await runLauncher(args);
        assert.notEqual(res.status, 0, `${label}: expected non-zero exit`);
        assert.equal(res.stdout, '', `${label}: stdout must remain empty`);
        assert.match(res.stderr, stderrRe, `${label}: stderr was ${JSON.stringify(res.stderr)}`);
        assert.doesNotMatch(res.stderr, /^\s+at /m, `${label}: must not print a stack trace`);
        return [label, res.stderr];
      }));
      results.push(...batchResults);
    }
    const byLabel = new Map(results);
    assert.notEqual(byLabel.get('empty mcp field'), byLabel.get('missing room.md'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('room-mcp preserves child exit code and forwards termination signals', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'room-mcp-signals-')));
  try {
    const exitRoom = join(dir, 'exit-room');
    mkdirSync(exitRoom);
    const exitScript = join(exitRoom, 'exit42.mjs');
    writeFileSync(exitScript, '#!/usr/bin/env node\nprocess.exit(42);\n');
    chmodSync(exitScript, 0o755);
    writeFileSync(join(exitRoom, 'room.md'), '---\nmcp: exit42.mjs\n---\n');

    const runSignalCase = async (roomName, scriptBody) => {
      const room = join(dir, roomName);
      mkdirSync(room);
      const script = join(room, 'wait.mjs');
      writeFileSync(script, scriptBody);
      chmodSync(script, 0o755);
      writeFileSync(join(room, 'room.md'), '---\nmcp: wait.mjs\n---\n');

      const child = spawn(ROOM_MCP_BIN, [room], { stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (c) => { stdout += c; });

      await new Promise((resolve, reject) => {
        let errBuf = '';
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (c) => {
          errBuf += c;
          if (errBuf.includes('READY')) resolve();
        });
        child.once('exit', (code, signal) => reject(new Error(`exited before READY: code=${code} signal=${signal} stderr=${errBuf}`)));
      });

      const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
      child.kill('SIGTERM');
      const result = await exited;
      assert.equal(stdout, '');
      return result;
    };

    const [exitRes, sigRes, trapRes] = await Promise.all([
      runLauncher([exitRoom]),
      runSignalCase(
        'sigterm-default',
        '#!/usr/bin/env node\nprocess.stderr.write("READY\\n");\nsetInterval(() => {}, 1000);\n',
      ),
      runSignalCase(
        'sigterm-trap',
        '#!/usr/bin/env node\nprocess.on("SIGTERM", () => process.exit(17));\nprocess.stderr.write("READY\\n");\nsetInterval(() => {}, 1000);\n',
      ),
    ]);

    assert.equal(exitRes.status, 42);
    assert.equal(exitRes.signal, null);
    assert.equal(exitRes.stdout, '');

    assert.equal(sigRes.code, null);
    assert.equal(sigRes.signal, 'SIGTERM');

    assert.equal(trapRes.code, 17);
    assert.equal(trapRes.signal, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
