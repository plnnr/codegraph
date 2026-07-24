# tree-sitter-sql.wasm — provenance & rebuild

`src/extraction/wasm/tree-sitter-sql.wasm` is built, unpatched, from
[DerekStride/tree-sitter-sql](https://github.com/DerekStride/tree-sitter-sql)
(MIT) at commit `c2e1e08db1ea20dc23bdb8d228a81a8756e9c450` — the
community-default SQL grammar (also used by nvim-treesitter's `sql` parser).
No prebuilt wasm exists anywhere for this grammar: `tree-sitter-wasms`
doesn't ship SQL, and the npm package publishes no wasm, so codegraph vendors
its own build.

## Why this commit

Pinned to the first commit **after** upstream `f548094` (Feb 11 2026), which
added `create_procedure` support. An earlier vendoring attempt (closed PR
[#95](https://github.com/colbymchenry/codegraph/pull/95)) used the older
v0.3.11 release and had to document stored procedures as an unsupported gap —
pinning past `f548094` closes that gap outright.

## Multi-dialect coverage

One grammar covers ANSI SQL plus PostgreSQL, MySQL, SQLite, and T-SQL
extensions (dollar-quoted PL/pgSQL bodies, `IDENTITY` columns, backtick/
bracket-ish quoting, etc.) — dialect detection is not needed at the extraction
layer. The grammar has a C **external scanner** (`src/scanner.c`, handles
Postgres dollar-quoting) but no C++, so `build --wasm` is routine (no
Docker/emscripten quirks beyond the usual wasm toolchain requirement).

## Known grammar gaps (documented, non-fatal)

Each degrades gracefully — the containing symbol still extracts, just without
the specific detail. Also documented in the module comment at the top of
`src/extraction/languages/sql.ts`:

- **Named FK table constraints** — `CONSTRAINT <name> FOREIGN KEY (...)
  REFERENCES ...` parses the `CONSTRAINT <name>` prefix as an `ERROR` (the
  grammar's `_key_constraint` rule doesn't accept a name in this position),
  but the `FOREIGN KEY (...) REFERENCES ...` remainder still parses as a
  sibling node — the extractor's FK scan finds it via BFS rather than
  requiring a specific constraint AST shape, so the FK edge survives.
- **`CALL proc(...)` / T-SQL `EXEC`/`EXECUTE proc`** are not modeled as
  statement nodes by this grammar (they collapse to `ERROR`). The extractor
  recovers static callees with a bounded, comment/string-aware lexical scan
  over routine-body (and ERROR-recovered) text — dynamic `EXEC(@sql)` /
  `EXEC @var` forms are skipped.
- **`CREATE TRIGGER` requires the Postgres shape** (`BEFORE/AFTER … ON …
  [FOR EACH ROW] EXECUTE FUNCTION|PROCEDURE fn()`). MySQL/T-SQL
  `BEGIN…END`-bodied triggers don't match `create_trigger` at all and the
  whole statement — sometimes several subsequent statements too, since
  tree-sitter's error recovery can swallow multiple top-level statements into
  one `ERROR` node before it resyncs — falls to the extractor's ERROR-header
  regex recovery (symbol + lexical CALL/EXEC scan; structured body table refs
  are not scanned).
- **Bracket-quoted identifiers** — the grammar does not treat `[`/`]` as
  identifier delimiters. The extractor's `preParse` rewrites T-SQL
  `[bracket]` forms to double quotes (same byte length) before parse, so
  multi-word names like `[Order Items]` extract cleanly.
- Real-world PL/pgSQL bodies using `PERFORM`/`:=`/`%TYPE` can still collapse
  to `ERROR` on this grammar version (observed downstream, July 2026) — the
  same ERROR-header recovery catches the `CREATE FUNCTION`/`CREATE PROCEDURE`
  symbol even when structured body references can't be scanned.

## Rebuild

```bash
git clone https://github.com/DerekStride/tree-sitter-sql
cd tree-sitter-sql
git checkout c2e1e08db1ea20dc23bdb8d228a81a8756e9c450
npm install tree-sitter-cli@0.25.10
npx tree-sitter generate               # regenerates parser.c at ABI 15
npx tree-sitter build --wasm -o tree-sitter-sql.wasm   # needs emscripten or Docker
```

`check-grammar.mjs` (the repo's multi-grammar heap-corruption probe) gates any
new vendored wasm — run it against a real `.sql` sample before shipping:

```bash
node scripts/add-lang/check-grammar.mjs src/extraction/wasm/tree-sitter-sql.wasm samples/postgres.sql
```
