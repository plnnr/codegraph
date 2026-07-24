#!/usr/bin/env node
/**
 * Parse a Cursor Agent CLI `--output-format stream-json` run log into the same
 * summary shape the Claude `parse-run.mjs` prints (tool counts, duration).
 *
 * Cursor events differ from Claude Code:
 *   - tools are `type:"tool_call"` with `tool_call.readToolCall` / `.grepToolCall`
 *     / `.function` (MCP + misc) rather than assistant `tool_use` blocks
 *   - init may not list MCP tools; we infer codegraph usage from call names
 */
import { readFileSync } from 'node:fs';

const file = process.argv[2];
if (!file) {
  console.error('usage: parse-run-cursor.mjs <run.jsonl>');
  process.exit(2);
}

const raw = readFileSync(file);
// PowerShell `>` redirection writes UTF-16 LE; agent/Node write UTF-8.
let text;
if (raw.length >= 2 && raw[0] === 0xff && raw[1] === 0xfe) {
  text = raw.toString('utf16le').replace(/^\uFEFF/, '');
} else if (raw.length >= 2 && raw[0] === 0xfe && raw[1] === 0xff) {
  // rare BE — decode via swap
  text = Buffer.from(raw).swap16().toString('utf16le').replace(/^\uFEFF/, '');
} else {
  text = raw.toString('utf8').replace(/^\uFEFF/, '');
}
const lines = text.split(/\r?\n/).filter(Boolean);
const toolCalls = [];
let result = null;
let model = null;

function toolName(tc) {
  if (!tc || typeof tc !== 'object') return 'unknown';
  if (tc.mcpToolCall) {
    const a = tc.mcpToolCall.args || {};
    return a.toolName || a.name || 'mcp';
  }
  if (tc.readToolCall) return 'Read';
  if (tc.writeToolCall) return 'Write';
  if (tc.grepToolCall) return 'Grep';
  if (tc.shellToolCall || tc.bashToolCall) return 'Bash';
  if (tc.deleteToolCall) return 'Delete';
  if (tc.editToolCall || tc.strReplaceToolCall) return 'Edit';
  if (tc.globToolCall) return 'Glob';
  if (tc.function) {
    const n = tc.function.name || 'function';
    return n;
  }
  // Fallback: first key (e.g. someToolCall)
  const key = Object.keys(tc)[0];
  if (!key) return 'unknown';
  return key.replace(/ToolCall$/, '') || key;
}

function toolDetail(name, tc) {
  if (tc.mcpToolCall?.args) {
    const a = tc.mcpToolCall.args;
    const inner = a.args && typeof a.args === 'object' ? a.args : {};
    const q = inner.query ?? inner.task ?? inner.symbol ?? a.name;
    if (q) return ` ${JSON.stringify(String(q)).slice(0, 60)}`;
  }
  if (tc.readToolCall?.args?.path) {
    return ` ${String(tc.readToolCall.args.path).split(/[/\\]/).pop()}`;
  }
  if (tc.grepToolCall?.args?.pattern) {
    return ` ${String(tc.grepToolCall.args.pattern).slice(0, 50)}`;
  }
  if (tc.shellToolCall?.args?.command || tc.bashToolCall?.args?.command) {
    const cmd = tc.shellToolCall?.args?.command || tc.bashToolCall?.args?.command;
    return ` ${String(cmd).slice(0, 50)}`;
  }
  if (tc.function) {
    let args = tc.function.arguments;
    if (typeof args === 'string') {
      try { args = JSON.parse(args); } catch { /* keep string */ }
    }
    if (args && typeof args === 'object') {
      const q = args.query ?? args.task ?? args.symbol ?? args.path;
      if (q) return ` ${JSON.stringify(String(q)).slice(0, 60)}`;
    }
  }
  return '';
}

for (const line of lines) {
  let ev;
  try { ev = JSON.parse(line); } catch { continue; }
  if (ev.type === 'system' && ev.subtype === 'init') {
    model = ev.model || null;
  }
  if (ev.type === 'tool_call' && ev.subtype === 'started' && ev.tool_call) {
    const name = toolName(ev.tool_call);
    toolCalls.push(`${name}${toolDetail(name, ev.tool_call)}`);
  }
  if (ev.type === 'result') result = ev;
}

const counts = {};
for (const tc of toolCalls) {
  const n = tc.split(' ')[0];
  counts[n] = (counts[n] || 0) + 1;
}
const codegraphCalls = toolCalls.filter((t) => /codegraph/i.test(t)).length;
const reads = counts.Read || 0;
const greps = (counts.Grep || 0) + (counts.grep || 0);

console.log(`\n=== ${file.split(/[/\\]/).pop()} ===`);
console.log(`model: ${model ?? '?'}`);
console.log(`\nTool calls (${toolCalls.length}):`);
console.log('  by type:', JSON.stringify(counts));
console.log(`  codegraph: ${codegraphCalls} | Read: ${reads} | Grep: ${greps}`);
toolCalls.forEach((tc, i) => console.log(`  ${i + 1}. ${tc}`));

if (result) {
  const secs = ((result.duration_ms || 0) / 1000).toFixed(0);
  console.log(`\nResult: ${result.subtype} | duration ${secs}s | error=${!!result.is_error}`);
}
