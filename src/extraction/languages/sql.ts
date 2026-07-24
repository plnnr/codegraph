import type { Node as SyntaxNode } from 'web-tree-sitter';
import { getNodeText } from '../tree-sitter-helpers';
import type { LanguageExtractor, ExtractorContext } from '../tree-sitter-types';

// Grammar: tree-sitter-sql (vendored at src/extraction/wasm/tree-sitter-sql.wasm,
// built from DerekStride/tree-sitter-sql, MIT — see docs/grammars/tree-sitter-sql.md
// for the pinned commit/build provenance). Multi-dialect ANSI + Postgres/MySQL/
// SQLite/T-SQL grammar; everything is driven by visitNode below (like
// terraform.ts) rather than the generic functionTypes/classTypes walker,
// because DDL statements carry SQL-specific structure (columns, constraints,
// dialect-specific bodies) the generic dispatcher has no model for.
//
// NodeKind mapping (reuses the existing NodeKind set — see plan "Design
// decisions"): table/view → class; function/procedure/trigger → function;
// `CREATE TYPE … AS ENUM` → enum; other `CREATE TYPE` → type_alias;
// `CREATE SCHEMA` → namespace; columns → field (contains-edged under the
// table). `signature` carries the SQL-specific identity (`CREATE TABLE …`).
//
// Grammar gaps discovered pinning the AST (Step 0) and left as documented,
// non-fatal limitations (each degrades gracefully — the containing symbol
// still extracts, just without the specific detail):
//   - `CONSTRAINT <name> FOREIGN KEY (...) REFERENCES ...` (the named-FK table
//     constraint form) parses the CONSTRAINT/name pair as an ERROR, but the
//     KEY/REFERENCES/object_reference remainder still parses as a sibling
//     `constraint` node — scanForeignKeys still finds it (BFS, not gated on a
//     specific constraint shape).
//   - `CALL proc(...)` / T-SQL `EXEC`/`EXECUTE proc` are not modeled as
//     statement nodes by this grammar (they collapse to ERROR). Routine-body
//     scanning therefore uses a bounded, comment/string-aware, statement-
//     position lexical fallback for static callees only — privilege forms
//     (`GRANT EXECUTE ON`), impersonation (`EXECUTE AS USER`),
//     `EXECUTE IMMEDIATE`, and dynamic `EXEC(@sql)` / `EXEC @var` are skipped.
//   - T-SQL `[bracket]` identifiers are normalized to double quotes in
//     preParse (byte-length preserving) so multi-word names like
//     `[Order Items]` extract cleanly.
//   - `create_trigger` requires the Postgres shape (`BEFORE/AFTER … ON …
//     [FOR EACH ROW] EXECUTE FUNCTION|PROCEDURE fn()`). MySQL/T-SQL
//     `BEGIN…END`-bodied triggers don't match and fall through to the
//     ERROR-header recovery below (symbol + lexical CALL/EXEC scan) — and
//     because tree-sitter's error-recovery can swallow several subsequent
//     top-level statements into the SAME ERROR node before it resyncs, the
//     header regex is applied with a global/multiline match so every
//     recoverable `CREATE …` / `ALTER …` line inside a big ERROR blob still
//     yields its symbol.
//   - T-SQL's common "stub CREATE + `ALTER PROCEDURE`" and `CREATE OR ALTER
//     PROCEDURE` forms aren't first-class in this grammar: `ALTER PROCEDURE`
//     collapses to ERROR (often with the preceding `IF OBJECT_ID…EXEC(…)`
//     preamble), and `CREATE OR ALTER` leaves an ERROR on the `OR` token but
//     still yields a usable `create_procedure` node. Header recovery matches
//     both, and when the body lands in a sibling `block` (not inside the
//     ERROR), we scan that sibling for table/call refs.

/** Built-in functions that should never resolve to a project symbol (COUNT(*), NOW(), …). */
const SQL_BUILTINS = new Set([
  'count', 'sum', 'min', 'max', 'avg', 'coalesce', 'nullif', 'now', 'concat', 'cast', 'convert',
  'getdate', 'nextval', 'currval', 'setval', 'upper', 'lower', 'trim', 'ltrim', 'rtrim', 'length',
  'len', 'substring', 'substr', 'replace', 'position', 'char_length', 'character_length', 'extract',
  'date_part', 'date_trunc', 'to_char', 'to_date', 'to_timestamp', 'to_number', 'current_date',
  'current_time', 'current_timestamp', 'current_user', 'session_user', 'localtime', 'localtimestamp',
  'abs', 'round', 'ceil', 'ceiling', 'floor', 'power', 'pow', 'sqrt', 'mod', 'random', 'rand',
  'greatest', 'least', 'array_agg', 'string_agg', 'group_concat', 'listagg', 'json_agg',
  'json_build_object', 'json_object', 'jsonb_build_object', 'row_number', 'rank', 'dense_rank',
  'lag', 'lead', 'ntile', 'first_value', 'last_value', 'exists', 'cardinality', 'unnest',
  'generate_series', 'isnull', 'ifnull', 'nvl', 'decode', 'md5', 'sha1', 'sha256', 'uuid',
  'gen_random_uuid', 'newid', 'left', 'right', 'repeat', 'reverse', 'lpad', 'rpad', 'split_part',
  'regexp_replace', 'regexp_matches', 'format', 'printf', 'datediff', 'dateadd', 'datepart', 'year',
  'month', 'day', 'hour', 'minute', 'second', 'timestampdiff', 'timestampadd', 'char', 'ascii',
  'chr', 'initcap', 'translate', 'quote_ident', 'quote_literal', 'pg_typeof', 'current_schema',
  'version', 'object_id', 'iif', 'try_cast', 'try_convert',
]);

/** Blank a matched span while preserving byte length/newlines (offset-preserving transform contract). */
function blankSpan(text: string): string {
  return text.replace(/[^\n]/g, ' ');
}

/**
 * Blank `{{ … }}` / `{% … %}` / `{# … #}` Jinja spans so dbt model files parse
 * as plain SQL. Not comment/string-aware in v1 — a literal `{{` inside a SQL
 * string is vanishingly rare, and a blanked one just degrades to a harmless
 * literal change in an expression codegraph doesn't model.
 */
function blankJinjaSpans(source: string): string {
  let out = source;
  for (const [open, close] of [['{{', '}}'], ['{%', '%}'], ['{#', '#}']] as const) {
    let from = 0;
    for (;;) {
      const start = out.indexOf(open, from);
      if (start < 0) break;
      const end = out.indexOf(close, start + open.length);
      if (end < 0) break;
      const spanEnd = end + close.length;
      out = out.slice(0, start) + blankSpan(out.slice(start, spanEnd)) + out.slice(spanEnd);
      from = spanEnd;
    }
  }
  return out;
}

/** Blank T-SQL `GO` batch separators and psql `\` meta-commands (own-line only). */
function blankLineDirectives(source: string): string {
  const lines = source.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^\s*GO\s*;?\s*$/i.test(line) || /^\s*\\[a-z].*$/i.test(line)) {
      lines[i] = blankSpan(line);
    }
  }
  return lines.join('\n');
}

/**
 * MySQL `DELIMITER $$ … END$$ DELIMITER ;` regions: without this, the custom
 * terminator is invisible to the grammar (which only knows `;`) and error
 * recovery doesn't just lose the one statement — it can cascade and swallow
 * every subsequent top-level statement in the file into one ERROR node
 * (verified against the vendored grammar in Step 0). Blank the `DELIMITER …`
 * lines and rewrite the custom terminator back to `;` at end-of-statement,
 * padded to the same byte length so offsets stay correct.
 */
function normalizeCustomDelimiters(source: string): string {
  const lines = source.split('\n');
  let customDelim: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const directive = line.match(/^(\s*)DELIMITER\s+(\S+)\s*$/i);
    if (directive) {
      lines[i] = blankSpan(line);
      customDelim = directive[2] === ';' ? null : directive[2]!;
      continue;
    }
    if (customDelim) {
      const escaped = customDelim.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const match = line.match(new RegExp(`${escaped}\\s*$`));
      if (match) {
        const replacement = ';' + ' '.repeat(Math.max(0, match[0].length - 1));
        lines[i] = line.slice(0, match.index) + replacement;
      }
    }
  }
  return lines.join('\n');
}

/**
 * T-SQL bracket-quoted identifiers → double-quoted form the grammar already
 * understands. Byte-length preserving (`[`/`]` → `"`/`"`), comment/string-aware
 * so array-ish or comment text is left alone. Enables `CREATE TABLE [Order Items]`.
 */
function normalizeBracketQuotedIdentifiers(source: string): string {
  const out = source.split('');
  let i = 0;
  while (i < source.length) {
    const ch = source[i]!;
    const next = source[i + 1];

    // Line comment — leave intact
    if (ch === '-' && next === '-') {
      while (i < source.length && source[i] !== '\n') i++;
      continue;
    }
    // Block comment
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i++;
      i = Math.min(i + 2, source.length);
      continue;
    }
    // Single-quoted string
    if (ch === "'") {
      i++;
      while (i < source.length) {
        if (source[i] === "'" && source[i + 1] === "'") {
          i += 2;
          continue;
        }
        if (source[i] === "'") {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    // Double-quoted / backtick identifiers — skip
    if (ch === '"' || ch === '`') {
      const close = ch;
      i++;
      while (i < source.length && source[i] !== close) i++;
      if (i < source.length) i++;
      continue;
    }

    if (ch === '[') {
      const close = source.indexOf(']', i + 1);
      if (close > i + 1) {
        const inner = source.slice(i + 1, close);
        // Identifier-ish: letters/digits/underscore/space/$/#/@, at least one non-space.
        if (/^[A-Za-z_@#][\w @#$]*$/.test(inner) && /\S/.test(inner)) {
          out[i] = '"';
          out[close] = '"';
          i = close + 1;
          continue;
        }
      }
    }
    i++;
  }
  return out.join('');
}

function preParseSqlSource(source: string): string {
  let out = source;
  out = blankJinjaSpans(out);
  out = blankLineDirectives(out);
  out = normalizeCustomDelimiters(out);
  out = normalizeBracketQuotedIdentifiers(out);
  return out;
}

/** Strip `"…"` / `` `…` `` / `[…]` quoting from a single identifier segment. */
function stripQuoting(text: string): string {
  const t = text.trim();
  if (t.length >= 2) {
    const first = t[0];
    const last = t[t.length - 1];
    if ((first === '"' && last === '"') || (first === '`' && last === '`') || (first === '[' && last === ']')) {
      return t.slice(1, -1);
    }
  }
  return t;
}

interface QualifiedName {
  /** Bare unquoted identifier — last segment. */
  name: string;
  /** Dotted form as written (quoting stripped per segment). */
  qualifiedName: string;
}

/**
 * Read an `object_reference` node's `database`/`schema`/`name` fields, joined
 * with `.` after stripQuoting. Falls back to the node's raw text (some
 * grammar shapes surface plain text instead of the field structure — #95 hit
 * this) when no fields are present.
 */
function readQualifiedName(node: SyntaxNode, source: string): QualifiedName {
  const segments: string[] = [];
  for (const field of ['database', 'schema', 'name']) {
    const child = node.childForFieldName(field);
    if (child) segments.push(stripQuoting(getNodeText(child, source)));
  }
  if (segments.length === 0) {
    const raw = stripQuoting(getNodeText(node, source).trim());
    const parts = raw.split('.').map(stripQuoting).filter(Boolean);
    return parts.length > 0 ? { name: parts[parts.length - 1]!, qualifiedName: parts.join('.') } : { name: raw, qualifiedName: raw };
  }
  return { name: segments[segments.length - 1]!, qualifiedName: segments.join('.') };
}

/** First `object_reference` DIRECT child of `parent` positioned after the first child of type `markerType`. */
function findObjectRefAfter(parent: SyntaxNode, markerType: string): SyntaxNode | null {
  let sawMarker = false;
  for (const child of parent.namedChildren) {
    if (!child) continue;
    if (child.type === markerType) {
      sawMarker = true;
      continue;
    }
    if (sawMarker && child.type === 'object_reference') return child;
  }
  return null;
}

/** First direct named child of `parent` matching `type`. */
function firstChildOfType(parent: SyntaxNode, type: string): SyntaxNode | null {
  for (const child of parent.namedChildren) {
    if (child && child.type === type) return child;
  }
  return null;
}

type Ctx = ExtractorContext;

function addRef(
  ctx: Ctx,
  fromNodeId: string,
  target: SyntaxNode,
  qname: string,
  kind: 'references' | 'calls'
): void {
  ctx.addUnresolvedReference({
    fromNodeId,
    referenceName: qname,
    referenceKind: kind,
    line: target.startPosition.row + 1,
    column: target.startPosition.column,
  });
}

/** Emit a ref at a synthetic source position (lexical CALL/EXEC fallback). */
function addRefAt(
  ctx: Ctx,
  fromNodeId: string,
  qname: string,
  kind: 'references' | 'calls',
  line: number,
  column: number
): void {
  ctx.addUnresolvedReference({
    fromNodeId,
    referenceName: qname,
    referenceKind: kind,
    line,
    column,
  });
}

/**
 * BFS every `keyword_references`-followed `object_reference` under a table's
 * `column_definitions` — covers both inline column FKs (`col INT REFERENCES
 * t(id)`) and table-level `constraint` FKs (named or unnamed). Runs over the
 * raw tree (not gated on a clean `constraint` node shape) so it still finds
 * the reference even where the CONSTRAINT-name prefix itself misparses (see
 * module doc: the KEY/REFERENCES remainder survives as a sibling node).
 */
function scanForeignKeys(root: SyntaxNode, ctx: Ctx, fromNodeId: string): void {
  const seen = new Set<string>();
  const queue: SyntaxNode[] = [root];
  while (queue.length) {
    const n = queue.shift()!;
    if (n.type === 'keyword_references') {
      const sib = n.nextNamedSibling;
      if (sib && sib.type === 'object_reference') {
        const { qualifiedName } = readQualifiedName(sib, ctx.source);
        const key = qualifiedName.toLowerCase();
        if (qualifiedName && !seen.has(key)) {
          seen.add(key);
          addRef(ctx, fromNodeId, sib, qualifiedName, 'references');
        }
      }
    }
    for (const c of n.namedChildren) if (c) queue.push(c);
  }
}

/**
 * Statement-specific write/DDL targets shared by file-level migration refs
 * and routine-body scanning. Handles grammar quirks:
 *   - `delete`: `from` is often a *sibling* of the `delete` node under
 *     `statement`, not a child
 *   - `truncate`: frequently emitted as bare `keyword_truncate` +
 *     `object_reference` under `statement` (no `truncate` wrapper node)
 */
function findStatementTargets(node: SyntaxNode): SyntaxNode[] {
  switch (node.type) {
    case 'create_index': {
      const ref = findObjectRefAfter(node, 'keyword_on');
      return ref ? [ref] : [];
    }
    case 'update': {
      const relation = firstChildOfType(node, 'relation');
      const ref = relation ? firstChildOfType(relation, 'object_reference') : null;
      return ref ? [ref] : [];
    }
    case 'delete': {
      let from = firstChildOfType(node, 'from');
      if (!from && node.nextNamedSibling?.type === 'from') {
        from = node.nextNamedSibling;
      }
      const ref = from ? firstChildOfType(from, 'object_reference') : null;
      return ref ? [ref] : [];
    }
    case 'truncate':
      return node.namedChildren.filter((c): c is SyntaxNode => c?.type === 'object_reference');
    case 'statement': {
      // Bare TRUNCATE (no wrapper node): keyword_truncate + object_reference.
      const hasTruncate = node.namedChildren.some((c) => c?.type === 'keyword_truncate');
      if (hasTruncate) {
        return node.namedChildren.filter((c): c is SyntaxNode => c?.type === 'object_reference');
      }
      return [];
    }
    case 'insert':
    case 'alter_table':
    case 'drop_table':
    case 'drop_view':
    case 'drop_materialized_view':
    case 'drop_type':
    case 'drop_function':
    case 'drop_procedure': {
      const ref = firstChildOfType(node, 'object_reference');
      return ref ? [ref] : [];
    }
    default:
      return [];
  }
}

function cteAliasName(cte: SyntaxNode, source: string): string {
  const id = firstChildOfType(cte, 'identifier');
  return id ? stripQuoting(getNodeText(id, source)).toLowerCase() : '';
}

function isCteAlias(qname: string, cteAliases: ReadonlySet<string>): boolean {
  // Only unqualified names can be CTE aliases — `schema.recent` is physical.
  const lower = qname.toLowerCase();
  return !lower.includes('.') && cteAliases.has(lower);
}

/**
 * Walk a query/body subtree emitting table read + write `references`.
 *
 * CTE visibility follows SQL rules:
 *   - non-recursive WITH: each CTE body sees only inherited aliases plus
 *     previously declared sibling aliases (forward names are physical)
 *   - WITH RECURSIVE: every alias in that WITH (including self) is visible
 *     in every CTE body
 *   - the final query sees every alias declared by that WITH
 *
 * DML targets (INSERT/UPDATE/DELETE/TRUNCATE) share findStatementTargets with
 * file-level migration refs.
 */
function scanQueryReferences(root: SyntaxNode, ctx: Ctx, fromNodeId: string): void {
  const seen = new Set<string>();

  const emitTableRef = (refNode: SyntaxNode, qname: string, cteAliases: ReadonlySet<string>): void => {
    if (!qname || isCteAlias(qname, cteAliases)) return;
    const key = qname.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    addRef(ctx, fromNodeId, refNode, qname, 'references');
  };

  const walk = (n: SyntaxNode, cteAliases: ReadonlySet<string>): void => {
    const cteChildren = n.namedChildren.filter((c): c is SyntaxNode => c?.type === 'cte');
    if (cteChildren.length > 0) {
      const isRecursive = n.namedChildren.some((c) => c?.type === 'keyword_recursive');
      const allAliases = cteChildren.map((c) => cteAliasName(c, ctx.source)).filter(Boolean);
      const declared: string[] = [];

      for (const cte of cteChildren) {
        const alias = cteAliasName(cte, ctx.source);
        const bodyScope = isRecursive
          ? new Set([...cteAliases, ...allAliases])
          : new Set([...cteAliases, ...declared]);
        for (const child of cte.namedChildren) {
          if (child) walk(child, bodyScope);
        }
        if (!isRecursive && alias) declared.push(alias);
      }

      const finalScope = new Set([...cteAliases, ...allAliases]);
      for (const child of n.namedChildren) {
        if (!child || child.type === 'cte') continue;
        walk(child, finalScope);
      }
      return;
    }

    // Claim statement-specific write targets before descending so we don't
    // double-count their relation/object_reference descendants as reads.
    const writeTargets = findStatementTargets(n);
    if (writeTargets.length > 0) {
      for (const target of writeTargets) {
        const { qualifiedName } = readQualifiedName(target, ctx.source);
        emitTableRef(target, qualifiedName, cteAliases);
      }
      const claimed = new Set(writeTargets);
      for (const c of n.namedChildren) {
        if (!c || claimed.has(c)) continue;
        walk(c, cteAliases);
      }
      return;
    }

    if (n.type === 'relation') {
      const ref = firstChildOfType(n, 'object_reference');
      if (ref) {
        const { qualifiedName } = readQualifiedName(ref, ctx.source);
        emitTableRef(ref, qualifiedName, cteAliases);
      }
    }

    for (const c of n.namedChildren) if (c) walk(c, cteAliases);
  };

  walk(root, new Set());
}

/** True when an expression-position call should be suppressed as a SQL builtin. */
function isUnqualifiedBuiltin(name: string, qualifiedName: string): boolean {
  return !qualifiedName.includes('.') && SQL_BUILTINS.has(name.toLowerCase());
}

/**
 * BFS for `invocation` nodes (function calls in expression position),
 * emitting a `calls` edge per distinct non-builtin callee. Qualified names
 * whose bare segment collides with a builtin (`app.count()`) are kept —
 * only unqualified builtins (`COUNT(*)`) are suppressed.
 */
function scanCalls(root: SyntaxNode, ctx: Ctx, fromNodeId: string): void {
  const seen = new Set<string>();
  const queue: SyntaxNode[] = [root];
  while (queue.length) {
    const n = queue.shift()!;
    if (n.type === 'invocation') {
      const ref = firstChildOfType(n, 'object_reference');
      if (ref) {
        const { name, qualifiedName } = readQualifiedName(ref, ctx.source);
        const key = qualifiedName.toLowerCase();
        if (qualifiedName && !isUnqualifiedBuiltin(name, qualifiedName) && !seen.has(key)) {
          seen.add(key);
          addRef(ctx, fromNodeId, ref, qualifiedName, 'calls');
        }
      }
    }
    for (const c of n.namedChildren) if (c) queue.push(c);
  }
}

/**
 * Length-preserving blank of line/block comments and single-quoted string
 * literals so a lexical CALL/EXEC scan never matches inside them.
 * Dollar-quoted bodies are left intact — routine bodies are scanned as
 * source text where dollar-quote delimiters are siblings, not string
 * wrappers, and blanking them would erase the CALL/EXEC sites we need.
 */
function blankSqlCommentsAndStrings(source: string): string {
  const out = source.split('');
  let i = 0;
  while (i < source.length) {
    const ch = source[i]!;
    const next = source[i + 1];

    // Line comment
    if (ch === '-' && next === '-') {
      while (i < source.length && source[i] !== '\n') {
        if (out[i] !== '\n') out[i] = ' ';
        i++;
      }
      continue;
    }
    // Block comment
    if (ch === '/' && next === '*') {
      out[i] = ' ';
      out[i + 1] = ' ';
      i += 2;
      while (i < source.length) {
        if (source[i] === '*' && source[i + 1] === '/') {
          out[i] = ' ';
          out[i + 1] = ' ';
          i += 2;
          break;
        }
        if (out[i] !== '\n') out[i] = ' ';
        i++;
      }
      continue;
    }
    // Single-quoted string ('' escape)
    if (ch === "'") {
      out[i] = ' ';
      i++;
      while (i < source.length) {
        if (source[i] === "'" && source[i + 1] === "'") {
          out[i] = ' ';
          out[i + 1] = ' ';
          i += 2;
          continue;
        }
        if (source[i] === "'") {
          out[i] = ' ';
          i++;
          break;
        }
        if (out[i] !== '\n') out[i] = ' ';
        i++;
      }
      continue;
    }
    i++;
  }
  return out.join('');
}

/** Map a byte offset inside `text` to 1-based line / 0-based column. */
function offsetToLineCol(
  text: string,
  offset: number,
  baseLine: number,
  baseColumn: number
): { line: number; column: number } {
  let line = baseLine;
  let column = baseColumn;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text[i] === '\n') {
      line++;
      column = 0;
    } else {
      column++;
    }
  }
  return { line, column };
}

interface SqlToken {
  kind: 'ident' | 'punct' | 'other';
  raw: string;
  lower: string;
  index: number;
}

/**
 * Tokenize comment/string-masked SQL into identifiers and punctuation.
 * Identifiers keep quoting characters so `parseQualifiedNameFromText` can
 * strip them; dotted names are one token (`dbo.DoWork`).
 */
function tokenizeSql(cleaned: string): SqlToken[] {
  const tokens: SqlToken[] = [];
  let i = 0;
  while (i < cleaned.length) {
    const ch = cleaned[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    // Quoted identifier segment or bare ident, optionally dotted.
    if (/[A-Za-z_`"\[]/.test(ch)) {
      const start = i;
      while (i < cleaned.length) {
        const c = cleaned[i]!;
        if (c === '"') {
          i++;
          while (i < cleaned.length && cleaned[i] !== '"') i++;
          if (i < cleaned.length) i++;
          continue;
        }
        if (c === '`') {
          i++;
          while (i < cleaned.length && cleaned[i] !== '`') i++;
          if (i < cleaned.length) i++;
          continue;
        }
        if (c === '[') {
          i++;
          while (i < cleaned.length && cleaned[i] !== ']') i++;
          if (i < cleaned.length) i++;
          continue;
        }
        if (/[A-Za-z0-9_$]/.test(c)) {
          i++;
          continue;
        }
        if (c === '.' && i + 1 < cleaned.length && /[A-Za-z_`"\[]/.test(cleaned[i + 1]!)) {
          i++;
          continue;
        }
        break;
      }
      const raw = cleaned.slice(start, i);
      tokens.push({ kind: 'ident', raw, lower: raw.toLowerCase(), index: start });
      continue;
    }
    // Single punctuation
    tokens.push({ kind: 'punct', raw: ch, lower: ch, index: i });
    i++;
  }
  return tokens;
}

/** Keywords after which the next statement-shaped CALL/EXEC may appear. */
const STMT_STARTERS = new Set([
  'begin', 'then', 'else', 'elsif', 'elseif', 'loop', 'do', 'repeat', 'as',
]);

/**
 * Lexical fallback for static `CALL` / `EXEC` / `EXECUTE` procedure calls.
 * Statement-position only: rejects privilege forms (`GRANT EXECUTE ON`),
 * impersonation (`EXECUTE AS USER`), `EXECUTE IMMEDIATE`, and dynamic
 * `EXEC(@sql)` / `EXEC @var`. Reference column points at the callee.
 */
function scanCallExecLexical(
  text: string,
  ctx: Ctx,
  fromNodeId: string,
  baseLine: number,
  baseColumn: number
): void {
  const cleaned = blankSqlCommentsAndStrings(text);
  const tokens = tokenizeSql(cleaned);
  const seen = new Set<string>();
  let atStatementStart = true;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;

    if (tok.kind === 'punct' && tok.raw === ';') {
      atStatementStart = true;
      continue;
    }
    if (tok.kind === 'ident' && STMT_STARTERS.has(tok.lower)) {
      // BEGIN/THEN/ELSE/AS open a new executable position for the next stmt.
      atStatementStart = true;
      continue;
    }

    const isCall = tok.kind === 'ident' && tok.lower === 'call';
    const isExec = tok.kind === 'ident' && (tok.lower === 'exec' || tok.lower === 'execute');
    if (!isCall && !isExec) {
      atStatementStart = false;
      continue;
    }
    if (!atStatementStart) {
      // Mid-statement EXECUTE (GRANT/DENY/REVOKE EXECUTE ON …).
      atStatementStart = false;
      continue;
    }

    const next = tokens[i + 1];
    if (!next) {
      atStatementStart = false;
      continue;
    }

    // Dynamic / impersonation / immediate forms.
    if (next.kind === 'punct' && next.raw === '(') {
      atStatementStart = false;
      continue;
    }
    if (next.kind === 'ident' && next.raw.startsWith('@')) {
      atStatementStart = false;
      continue;
    }
    if (isExec && next.kind === 'ident' && (next.lower === 'as' || next.lower === 'immediate')) {
      atStatementStart = false;
      continue;
    }
    if (next.kind !== 'ident') {
      atStatementStart = false;
      continue;
    }

    const { name, qualifiedName } = parseQualifiedNameFromText(next.raw);
    if (!name || !qualifiedName) {
      atStatementStart = false;
      continue;
    }
    const key = qualifiedName.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      const { line, column } = offsetToLineCol(text, next.index, baseLine, baseColumn);
      addRefAt(ctx, fromNodeId, qualifiedName, 'calls', line, column);
    }
    // Consume callee + optional (args) so the next EXEC/CALL on a following
    // line (T-SQL often omits ';') is still treated as statement-position.
    i++;
    if (tokens[i + 1]?.kind === 'punct' && tokens[i + 1]!.raw === '(') {
      let depth = 0;
      for (let j = i + 1; j < tokens.length; j++) {
        if (tokens[j]!.raw === '(') depth++;
        else if (tokens[j]!.raw === ')') {
          depth--;
          if (depth === 0) {
            i = j;
            break;
          }
        }
      }
    }
    atStatementStart = true;
  }
}

function scanRoutineBody(body: SyntaxNode, ctx: Ctx, fromNodeId: string): void {
  scanQueryReferences(body, ctx, fromNodeId);
  scanCalls(body, ctx, fromNodeId);
  const bodyText = getNodeText(body, ctx.source);
  scanCallExecLexical(
    bodyText,
    ctx,
    fromNodeId,
    body.startPosition.row + 1,
    body.startPosition.column
  );
}

function emitColumn(node: SyntaxNode, ctx: Ctx): void {
  const nameNode = node.childForFieldName('name');
  if (!nameNode) return;
  const name = stripQuoting(getNodeText(nameNode, ctx.source));
  if (!name) return;
  const typeNode = node.childForFieldName('type');
  const typeText = typeNode ? getNodeText(typeNode, ctx.source).replace(/\s+/g, ' ').trim() : '';
  ctx.createNode('field', name, node, { signature: typeText ? `${name} ${typeText}` : name });
}

function emitTable(node: SyntaxNode, ctx: Ctx): void {
  const headRef = firstChildOfType(node, 'object_reference');
  if (!headRef) return;
  const { name, qualifiedName } = readQualifiedName(headRef, ctx.source);
  if (!name) return;
  const created = ctx.createNode('class', name, node, { qualifiedName, signature: `CREATE TABLE ${qualifiedName}` });
  if (!created) return;
  const colDefs = firstChildOfType(node, 'column_definitions');
  if (!colDefs) return;
  ctx.pushScope(created.id);
  try {
    for (const child of colDefs.namedChildren) {
      if (child?.type === 'column_definition') emitColumn(child, ctx);
    }
    scanForeignKeys(colDefs, ctx, created.id);
  } finally {
    ctx.popScope();
  }
}

function emitView(node: SyntaxNode, ctx: Ctx): void {
  const headRef = firstChildOfType(node, 'object_reference');
  if (!headRef) return;
  const { name, qualifiedName } = readQualifiedName(headRef, ctx.source);
  if (!name) return;
  const isMaterialized = node.type === 'create_materialized_view';
  const created = ctx.createNode('class', name, node, {
    qualifiedName,
    signature: `CREATE ${isMaterialized ? 'MATERIALIZED VIEW' : 'VIEW'} ${qualifiedName}`,
  });
  if (!created) return;
  const query = firstChildOfType(node, 'create_query');
  if (!query) return;
  ctx.pushScope(created.id);
  try {
    scanQueryReferences(query, ctx, created.id);
  } finally {
    ctx.popScope();
  }
}

/**
 * Fallback used when the structured head `object_reference` is corrupted
 * (`headRef.hasError`) — hits T-SQL procedures/functions whose parameter
 * list omits the enclosing parens (`CREATE PROCEDURE foo.bar @p1 INT, @p2
 * INT AS ...`, the normal T-SQL param syntax), which this grammar doesn't
 * model: the schema field parses fine but the name field gets misassigned to
 * a token pulled from inside the broken parameter list (e.g. a param's
 * TYPE), silently corrupting the symbol's identity. Recover the dotted name
 * directly from the node's own leading text instead of trusting those
 * corrupted fields — same regex shape as the ERROR-header recovery below.
 */
function extractHeaderNameFallback(node: SyntaxNode, source: string): QualifiedName {
  const text = getNodeText(node, source);
  // T-SQL: CREATE OR ALTER / ALTER PROCEDURE|PROC; Postgres: CREATE OR REPLACE.
  const match = text.match(
    /^\s*(?:CREATE\s+(?:OR\s+(?:REPLACE|ALTER)\s+)?|ALTER\s+)(?:FUNCTION|PROCEDURE|PROC)\s+([A-Za-z0-9_."`[\]]+(?:\.[A-Za-z0-9_."`[\]]+)*)/i
  );
  return match ? parseQualifiedNameFromText(match[1]!) : { name: '', qualifiedName: '' };
}

function emitRoutine(node: SyntaxNode, ctx: Ctx, keyword: 'FUNCTION' | 'PROCEDURE'): void {
  const headRef = firstChildOfType(node, 'object_reference');
  if (!headRef) return;
  const { name, qualifiedName } = headRef.hasError
    ? extractHeaderNameFallback(node, ctx.source)
    : readQualifiedName(headRef, ctx.source);
  if (!name) return;
  const argsNode = firstChildOfType(node, 'function_arguments');
  const argsText = argsNode ? getNodeText(argsNode, ctx.source).replace(/\s+/g, ' ').trim() : '()';
  const created = ctx.createNode('function', name, node, {
    qualifiedName,
    signature: `CREATE ${keyword} ${qualifiedName}${argsText}`,
  });
  if (!created) return;
  const body = firstChildOfType(node, 'function_body') ?? firstChildOfType(node, 'procedure_body');
  if (!body) return;
  ctx.pushScope(created.id);
  try {
    scanRoutineBody(body, ctx, created.id);
  } finally {
    ctx.popScope();
  }
}

/**
 * Postgres-shape trigger only (`BEFORE/AFTER … ON … [FOR EACH ROW] EXECUTE
 * FUNCTION|PROCEDURE fn()`) — the grammar requires the EXECUTE clause, so a
 * MySQL/T-SQL `BEGIN…END`-bodied trigger never reaches this function (it
 * doesn't parse as `create_trigger` at all — see the ERROR-header recovery).
 */
function emitTrigger(node: SyntaxNode, ctx: Ctx): void {
  const nameRef = firstChildOfType(node, 'object_reference');
  if (!nameRef) return;
  const { name, qualifiedName } = readQualifiedName(nameRef, ctx.source);
  if (!name) return;
  const created = ctx.createNode('function', name, node, { qualifiedName, signature: `CREATE TRIGGER ${qualifiedName}` });
  if (!created) return;
  const targetRef = findObjectRefAfter(node, 'keyword_on');
  if (targetRef) {
    const { qualifiedName: targetQName } = readQualifiedName(targetRef, ctx.source);
    if (targetQName) addRef(ctx, created.id, targetRef, targetQName, 'references');
  }
  const fnRef = findObjectRefAfter(node, 'keyword_execute');
  if (fnRef) {
    const { qualifiedName: fnQName } = readQualifiedName(fnRef, ctx.source);
    if (fnQName) addRef(ctx, created.id, fnRef, fnQName, 'calls');
  }
}

function emitType(node: SyntaxNode, ctx: Ctx): void {
  const headRef = firstChildOfType(node, 'object_reference');
  if (!headRef) return;
  const { name, qualifiedName } = readQualifiedName(headRef, ctx.source);
  if (!name) return;
  const kind = firstChildOfType(node, 'enum_elements') ? 'enum' : 'type_alias';
  ctx.createNode(kind, name, node, { qualifiedName, signature: `CREATE TYPE ${qualifiedName}` });
}

function emitSchema(node: SyntaxNode, ctx: Ctx): void {
  const idNode = firstChildOfType(node, 'identifier');
  if (!idNode) return;
  const name = stripQuoting(getNodeText(idNode, ctx.source));
  if (!name) return;
  ctx.createNode('namespace', name, node, { qualifiedName: name, signature: `CREATE SCHEMA ${name}` });
}

/**
 * Migration-shape statements (ALTER/DROP/CREATE INDEX/DML): reference the
 * target table from the FILE node (`.tfvars`-assignment precedent in
 * terraform.ts) so "what touches `users`" spans the folder without declaring
 * a symbol for the statement itself.
 */
function emitFileLevelTableRef(node: SyntaxNode, ctx: Ctx): void {
  const fileNodeId = ctx.nodeStack[0];
  if (!fileNodeId) return;
  const targets = findFileLevelTargets(node);
  for (const target of targets) {
    const { qualifiedName } = readQualifiedName(target, ctx.source);
    if (qualifiedName) addRef(ctx, fileNodeId, target, qualifiedName, 'references');
  }
}

function findFileLevelTargets(node: SyntaxNode): SyntaxNode[] {
  return findStatementTargets(node);
}

/**
 * Recover a symbol from a top-level ERROR node whose text still contains a
 * recognizable `CREATE …` / `ALTER …` header — the grammar error-recovers per
 * statement (siblings still parse), but a few constructs (T-SQL/MySQL trigger
 * bodies, `@param` procedure args, T-SQL `ALTER PROCEDURE` after a stub
 * CREATE, …) make the WHOLE statement collapse to ERROR, and tree-sitter's
 * recovery can swallow several subsequent top-level statements into the SAME
 * ERROR node before it resyncs. The regex runs global+multiline over the
 * ERROR node's raw text so every recoverable header inside one big ERROR blob
 * still yields its symbol.
 *
 * Body refs: when the BEGIN…END body lands in a *sibling* `block` (typical for
 * T-SQL `ALTER PROCEDURE` — the header is ERROR, the body is a following
 * `block`), scan that sibling. Otherwise fall back to lexical CALL/EXEC over
 * the ERROR span alone.
 */
const CREATE_HEADER_RE =
  /^[ \t]*(CREATE\s+(?:OR\s+(?:REPLACE|ALTER)\s+)?|ALTER\s+)(FUNCTION|PROCEDURE|PROC|TRIGGER|TABLE|MATERIALIZED\s+VIEW|VIEW)\s+([A-Za-z0-9_."`[\]]+(?:\.[A-Za-z0-9_."`[\]]+)*)/gim;

function parseQualifiedNameFromText(raw: string): QualifiedName {
  const parts = raw.trim().split('.').map(stripQuoting).filter(Boolean);
  if (parts.length === 0) return { name: '', qualifiedName: '' };
  return { name: parts[parts.length - 1]!, qualifiedName: parts.join('.') };
}

/** Normalize grammar/T-SQL keyword aliases for NodeKind + signature display. */
function normalizeSqlObjectKeyword(keyword: string): string {
  const k = keyword.toUpperCase().replace(/\s+/g, ' ');
  return k === 'PROC' ? 'PROCEDURE' : k;
}

/**
 * T-SQL `ALTER PROCEDURE` often parses as ERROR (header+params) with the
 * BEGIN…END body as the next named sibling `block`. Walk forward past trivia
 * until we hit a body-like node or another statement boundary.
 */
function findFollowingBodySibling(errorNode: SyntaxNode): SyntaxNode | null {
  let sibling = errorNode.nextNamedSibling;
  while (sibling) {
    if (
      sibling.type === 'block' ||
      sibling.type === 'procedure_body' ||
      sibling.type === 'function_body'
    ) {
      return sibling;
    }
    if (
      sibling.type === 'statement' ||
      sibling.type === 'ERROR' ||
      sibling.type === 'create_procedure' ||
      sibling.type === 'create_function' ||
      sibling.type === 'create_table' ||
      sibling.type === 'create_view'
    ) {
      return null;
    }
    sibling = sibling.nextNamedSibling;
  }
  return null;
}

function handleErrorRecovery(node: SyntaxNode, ctx: Ctx): boolean {
  const text = getNodeText(node, ctx.source);
  const baseLine = node.startPosition.row + 1;
  const baseColumn = node.startPosition.column;

  // Collect every recoverable CREATE/ALTER header first so each declaration
  // can be scanned in isolation — tree-sitter often swallows several top-level
  // statements into one ERROR, and scanning the whole blob per symbol
  // cross-attributes every CALL/EXEC to every recovered routine.
  const headers: Array<{
    verb: string;
    keyword: string;
    name: string;
    qualifiedName: string;
    index: number;
    headerLength: number;
  }> = [];
  CREATE_HEADER_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CREATE_HEADER_RE.exec(text))) {
    const verb = match[1]!.replace(/\s+/g, ' ').trim().toUpperCase();
    const keyword = normalizeSqlObjectKeyword(match[2]!);
    const { name, qualifiedName } = parseQualifiedNameFromText(match[3]!);
    if (!name) continue;
    headers.push({
      verb,
      keyword,
      name,
      qualifiedName,
      index: match.index,
      headerLength: match[0].length,
    });
  }

  // One sibling body can only attach to one recovered routine — the last
  // procedure/function header in this ERROR (FRK-style: stub preamble + one
  // ALTER PROCEDURE, then a following block).
  const bodySibling = findFollowingBodySibling(node);
  let bodyAttached = false;

  for (let h = 0; h < headers.length; h++) {
    const header = headers[h]!;
    const spanStart = header.index;
    const spanEnd = h + 1 < headers.length ? headers[h + 1]!.index : text.length;
    const spanText = text.slice(spanStart, spanEnd);
    const { line: startLine, column: startColumn } = offsetToLineCol(
      text,
      spanStart,
      baseLine,
      baseColumn
    );
    const endOffset = Math.max(spanStart, spanEnd - 1);
    const { line: endLine, column: endColumn } = offsetToLineCol(
      text,
      endOffset,
      baseLine,
      baseColumn
    );

    const kind =
      header.keyword === 'TABLE' ||
      header.keyword === 'VIEW' ||
      header.keyword === 'MATERIALIZED VIEW'
        ? 'class'
        : 'function';
    const created = ctx.createNode(kind, header.name, node, {
      qualifiedName: header.qualifiedName,
      signature: `${header.verb} ${header.keyword} ${header.qualifiedName}`,
      docstring:
        'Recovered from a parse error — the grammar could not fully parse this statement.',
      startLine,
      endLine,
      startColumn,
      endColumn,
    });
    // CALL/EXEC collapse the enclosing CREATE to ERROR on this grammar —
    // recover static procedure-call edges from THIS declaration's span only.
    if (created && kind === 'function') {
      scanCallExecLexical(spanText, ctx, created.id, startLine, startColumn);
      // Attach a following BEGIN…END block once, to the last routine header
      // in this ERROR (matches the FRK ALTER PROCEDURE + sibling block shape).
      const isLastRoutine =
        headers.slice(h + 1).every(
          (next) =>
            next.keyword === 'TABLE' ||
            next.keyword === 'VIEW' ||
            next.keyword === 'MATERIALIZED VIEW'
        );
      if (!bodyAttached && bodySibling && isLastRoutine) {
        bodyAttached = true;
        ctx.pushScope(created.id);
        try {
          scanRoutineBody(bodySibling, ctx, created.id);
        } finally {
          ctx.popScope();
        }
      }
    }
  }
  return true;
}

export const sqlExtractor: LanguageExtractor = {
  // Everything is driven by visitNode below (like terraformExtractor) — the
  // grammar's DDL/DML node types have no generic function/class/import shape
  // the default walker could map onto.
  functionTypes: [],
  classTypes: [],
  methodTypes: [],
  interfaceTypes: [],
  structTypes: [],
  enumTypes: [],
  typeAliasTypes: [],
  importTypes: [],
  callTypes: [],
  variableTypes: [],
  nameField: '',
  bodyField: '',
  paramsField: '',

  preParse: preParseSqlSource,

  visitNode: (node, ctx) => {
    switch (node.type) {
      case 'create_table':
        emitTable(node, ctx);
        return true;
      case 'create_view':
      case 'create_materialized_view':
        emitView(node, ctx);
        return true;
      case 'create_function':
        emitRoutine(node, ctx, 'FUNCTION');
        return true;
      case 'create_procedure':
        emitRoutine(node, ctx, 'PROCEDURE');
        return true;
      case 'create_trigger':
        emitTrigger(node, ctx);
        return true;
      case 'create_type':
        emitType(node, ctx);
        return true;
      case 'create_schema':
        emitSchema(node, ctx);
        return true;
      case 'alter_table':
      case 'drop_table':
      case 'drop_view':
      case 'drop_materialized_view':
      case 'drop_type':
      case 'drop_function':
      case 'drop_procedure':
      case 'create_index':
      case 'insert':
      case 'update':
      case 'delete':
      case 'truncate':
        emitFileLevelTableRef(node, ctx);
        return true;
      case 'ERROR':
        return handleErrorRecovery(node, ctx);
      case 'statement':
        // Bare TRUNCATE often has no `truncate` wrapper — only keyword_truncate
        // + object_reference under the statement node.
        if (node.namedChildren.some((c) => c?.type === 'keyword_truncate')) {
          emitFileLevelTableRef(node, ctx);
          return true;
        }
        return false; // wrapper — descend into the real statement node
      default:
        return false;
    }
  },
};
