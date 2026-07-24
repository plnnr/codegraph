#!/usr/bin/env node
/**
 * Cursor Agent CLI with/without CodeGraph A/B (headless).
 *
 * Mirrors scripts/agent-eval/run-all.sh headless arms, but drives `agent -p`
 * instead of `claude -p`. MCP config is file-based (no --mcp-config): each arm
 * writes the target repo's `.cursor/mcp.json`, runs, then restores it.
 *
 * Usage:
 *   node scripts/agent-eval/run-all-cursor.mjs <repo-path> "<question>" [reps]
 *
 * Env:
 *   CG_BIN     codegraph entry (default: <repo>/dist/bin/codegraph.js via node)
 *   MODEL      Cursor model slug (default: claude-sonnet-5-thinking-high)
 *   AGENT_BIN  agent binary (default: agent)
 *   AGENT_EVAL_OUT  output dir (default: C:/tmp/agent-eval or /tmp/agent-eval)
 *   NODE_BIN   node binary for MCP server spawn (default: process.execPath)
 */
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(process.argv[2] || '');
const Q_RAW = process.argv[3] || '';
// Cursor Agent CLI does not surface MCP initialize instructions the way Claude
// Code does, so agents often never discover MCP tools. Append the SAME neutral
// discovery hint to BOTH arms (without-arm has no codegraph server, so it is a
// no-op there). Do not name codegraph specifically — that would contaminate.
const Q =
  Q_RAW +
  (process.env.CURSOR_MCP_HINT === '0'
    ? ''
    : ' If project MCP tools are available, prefer them for structural/symbol questions before Grep/Read.');
const REPS = Math.max(1, Number(process.argv[4] || 2));

if (!REPO || !Q) {
  console.error('usage: run-all-cursor.mjs <repo-path> "<question>" [reps=2]');
  process.exit(2);
}
if (!existsSync(join(REPO, '.codegraph'))) {
  console.error(`no .codegraph index at ${REPO} — index it first`);
  process.exit(1);
}

const HARNESS = __dirname;
const OUT = process.env.AGENT_EVAL_OUT || join(tmpdir(), 'agent-eval');
const AGENT_PS1 =
  process.env.AGENT_PS1 ||
  join(homedir(), 'AppData', 'Local', 'cursor-agent', 'cursor-agent.ps1');
const AGENT =
  process.env.AGENT_BIN ||
  (process.platform === 'win32' && existsSync(AGENT_PS1)
    ? AGENT_PS1
    : 'agent');
const MODEL = process.env.MODEL || 'claude-sonnet-5-thinking-high';
const NODE_BIN = process.env.NODE_BIN || process.execPath;
const CG_JS =
  process.env.CG_BIN ||
  resolve(join(HARNESS, '..', '..', 'dist', 'bin', 'codegraph.js'));

mkdirSync(OUT, { recursive: true });
process.env.CODEGRAPH_NO_PROMPT_HOOK = '1';

function whichAgent() {
  return AGENT;
}

function writeMcp(cfg) {
  const dir = join(REPO, '.cursor');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'mcp.json');
  const bak = join(dir, 'mcp.json.agent-eval.bak');
  if (existsSync(path) && !existsSync(bak)) {
    copyFileSync(path, bak);
  }
  writeFileSync(path, JSON.stringify(cfg, null, 2));
  return { path, bak };
}

function restoreMcp(path, bak) {
  try {
    if (existsSync(bak)) {
      copyFileSync(bak, path);
      rmSync(bak, { force: true });
    } else {
      rmSync(path, { force: true });
    }
  } catch (e) {
    console.error(`warn: restore mcp.json failed: ${e.message}`);
  }
}

function mcpWith() {
  // Spawn via node + dist js so Windows doesn't need a working `codegraph` on PATH.
  return {
    mcpServers: {
      codegraph: {
        command: NODE_BIN,
        args: [CG_JS, 'serve', '--mcp', '--path', REPO],
        env: {
          CODEGRAPH_WASM_RELAUNCHED: '1',
          CODEGRAPH_NO_PROMPT_HOOK: '1',
        },
      },
    },
  };
}

function mcpWithout() {
  return { mcpServers: {} };
}

function runAgent(args) {
  if (process.platform === 'win32' && AGENT.endsWith('.ps1')) {
    return spawnSync(
      join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', AGENT, ...args],
      {
        cwd: REPO,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        env: { ...process.env, CODEGRAPH_NO_PROMPT_HOOK: '1' },
        windowsHide: true,
      }
    );
  }
  return spawnSync(AGENT, args, {
    cwd: REPO,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, CODEGRAPH_NO_PROMPT_HOOK: '1' },
    windowsHide: true,
  });
}

function mcpCmd(subcommand, id) {
  const r = runAgent(['mcp', subcommand, id]);
  const msg = ((r.stdout || '') + (r.stderr || '')).trim().split(/\r?\n/).pop() || '';
  console.log(`###### mcp ${subcommand} ${id}: exit=${r.status} ${msg.slice(0, 120)}`);
  return r.status === 0;
}

function runArm(label, cfg, { enableMcp = false } = {}) {
  const log = join(OUT, `run-${label}.jsonl`);
  const err = join(OUT, `run-${label}.err`);
  console.log(`\n############################## HEADLESS [${label}] ##############################`);
  const { path, bak } = writeMcp(cfg);
  try {
    // Cursor keeps an approved-server list separate from mcp.json. An enabled
    // codegraph server can still load on the without-arm unless we disable it.
    if (enableMcp) mcpCmd('enable', 'codegraph');
    else mcpCmd('disable', 'codegraph');

    const args = [
      '-p', Q,
      '--output-format', 'stream-json',
      '--model', MODEL,
      '--trust',
      '--force',
      '--approve-mcps',
      '--sandbox', 'disabled',
      '--workspace', REPO,
      '--mode', 'ask',
    ];
    const r = runAgent(args);
    writeFileSync(log, r.stdout || '');
    writeFileSync(err, `${r.stderr || ''}\nexit=${r.status}\nsignal=${r.signal}\n`);
    const lines = (r.stdout || '').split(/\r?\n/).filter(Boolean).length;
    console.log(`exit ${r.status} -> ${log} (${lines} lines)`);
    if (r.status !== 0) {
      console.log((r.stderr || '').split(/\r?\n/).slice(-8).join('\n'));
    }
    spawnSync(NODE_BIN, [join(HARNESS, 'parse-run-cursor.mjs'), log], {
      stdio: 'inherit',
    });
  } finally {
    restoreMcp(path, bak);
  }
}

console.log(`###### agent:     ${whichAgent()}`);
console.log(`###### model:     ${MODEL}`);
console.log(`###### codegraph: ${NODE_BIN} ${CG_JS}`);
console.log(`###### repo:      ${REPO}`);
console.log(`###### question:  ${Q}`);
console.log(`###### reps:      ${REPS}`);
console.log(`###### out:       ${OUT}`);

for (let i = 1; i <= REPS; i++) {
  const suffix = REPS > 1 ? `-r${i}` : '';
  runArm(`cursor-with${suffix}`, mcpWith(), { enableMcp: true });
  runArm(`cursor-without${suffix}`, mcpWithout());
}

console.log('\n############################## RUN-ALL-CURSOR COMPLETE ##############################');
