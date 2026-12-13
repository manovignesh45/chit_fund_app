// node tests/test-audit-coverage.js [--root=<extra dir>]...   (or AUDIT_COVERAGE_EXTRA_ROOTS=dir1:dir2)
//
// Audit log coverage gate (plan: ~/.claude/plans/audit-log-plan.md, Phase 4). STATIC: reads source
// files only, needs no database. Every row change on an audited table is logged by a DB trigger;
// a write made without audit context is logged with source='db', which means an unwired handler.
// This test finds such writes in the code before they ship.
//
// What is scanned: every .ts/.tsx/.js file under app/ and lib/ (not node_modules, .next, tests,
// scripts), plus any extra roots given on the command line / in the env (used to prove the gate
// catches a regression on a modified copy of a file, without touching the repo).
//
// What counts as an audited write:
//   <client>.<model>.<create|createMany|update|updateMany|upsert|delete|deleteMany>(
//   for the audited models (AUDITED_MODELS below), and <client>.$executeRaw / $executeRawUnsafe /
//   $queryRaw* whose SQL has INSERT INTO / UPDATE / DELETE FROM on an audited table.
//
// The heuristic, in short:
//   1. A write on the GLOBAL client (`prisma`, `prismaAny`, `(prisma as any)`, or any alias of the
//      lib/prisma default import, e.g. `const prismaAny = prisma as any`) is never attributed.
//   2. A write on any other client `X` is covered when, walking outwards from the call, the first
//      enclosing audited scope is `withAudit(ctx, (X) => ...)` or `<db>.$transaction((X) => ...)`
//      whose argument text contains `setAuditContext(X`. (A $transaction without it, or a client
//      that is not that callback's parameter, is a violation.)
//   3. If instead `X` is a parameter of an enclosing named function (a "tx helper", e.g.
//      replayBalances(tx, ...) or ensurePartnerLoginUser(partnerId, db = prisma)), the write is covered
//      only if EVERY call site of that function (in its own file and the files that import it)
//      passes, in that position, a client that is itself covered by rules 2/3. Omitted arguments
//      (falling back to a `= prisma` default) and global clients fail. No call sites fails.
//   4. Anything else is a violation unless ALLOWLIST (below) lists it by file + function + write,
//      with a reason. Noise-only entries also name the columns the write may set: the `data: {...}`
//      literal of each matched call must set only those. Entries that match nothing are STALE
//      (test fails), and `dead: true` entries must have no callers outside other dead code.
//   5. Every app/api route file that exports POST/PUT/PATCH/DELETE and writes an audited model
//      (directly or through a lib function that does) must import from lib/audit.
//   6. Ledger gate (bottom of this file): app code never deletes ledger entries ("Transaction") or
//      changes their money columns; known balance / category / link writers are in LEDGER_ALLOWLIST.
// Limits: textual analysis (comments, JSX text and literals are masked with the TypeScript parser, brackets matched); dynamic
// model access (prisma[model]) and SQL built at runtime are not seen. The integration suites
// (run-audit-suite.sh + test-audit-no-db-source.js) back this up at runtime.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const ts = require('typescript');

const APP_ROOT = path.resolve(__dirname, '..');
const SCAN_ROOTS = ['app', 'lib'];
const SKIP_DIRS = new Set(['node_modules', '.next', 'tests', 'scripts']);
const EXTENSIONS = new Set(['.ts', '.tsx', '.js']);

const AUDITED_MODELS = ['transaction', 'loan', 'repayment', 'chitFund', 'contribution', 'auction', 'member',
  'globalMember', 'auctionBooking', 'chitFundFixedAmount', 'chitFundTemplate', 'paymentSchedule', 'partner',
  'user', 'loanRecoveryEvent', 'loanTopUp'];
const AUDITED_TABLES = AUDITED_MODELS.map(m => m[0].toUpperCase() + m.slice(1));
const WRITE_METHODS = ['create', 'createMany', 'update', 'updateMany', 'upsert', 'delete', 'deleteMany'];
const GLOBAL_NAMES = ['prisma', 'prismaAny'];

/**
 * Intentionally unattributed writes. Keyed by file + enclosing function + write (model.method or
 * raw:Table), never by line number. `noise`: the only columns the write may set (checked against
 * the call's `data: {...}` literal; `opaqueData` explains a non-literal `data`). `dead`: the
 * function must have no callers outside other dead functions.
 */
const ALLOWLIST = [
  { file: 'lib/timeUtils.ts', fn: 'recalculateCurrentMonths', writes: ['chitFund.update', 'loan.update'], noise: ['currentMonth'],
    reason: 'derived currentMonth, rewritten during reads; a noise column on ChitFund and Loan (trigger logs nothing)' },
  { file: 'lib/balanceCalculator.ts', fn: 'recalculateBalancesAfterDeletion', writes: ['transaction.update'], noise: ['partnerBalance', 'totalBalance'],
    reason: 'running-balance replay; partnerBalance/totalBalance are noise columns on Transaction' },
  { file: 'lib/balanceCalculator.ts', fn: 'recalculateAllBalances', writes: ['transaction.update'], noise: ['partnerBalance', 'totalBalance'],
    reason: 'running-balance replay; partnerBalance/totalBalance are noise columns on Transaction' },
  { file: 'app/api/recalculate-balances/route.ts', fn: 'POST', writes: ['transaction.update'], noise: ['partnerBalance', 'totalBalance'],
    reason: 'full-ledger running-balance replay, one commit per row on purpose (a single transaction would lock every Transaction row and roll back as a whole on a large ledger); noise columns only, and the route records a transactions.recalculate-balances event' },
  { file: 'lib/paymentSchedule.ts', fn: 'updateOverdueAmountFromRepayments', writes: ['loan.update'], noise: ['overdueAmount', 'missedPayments'],
    opaqueData: '`data: result` is built two lines above from computeLoanDuePeriods as { overdueAmount, missedPayments }',
    reason: 'derived overdue columns, recomputed on page loads (update-overdue); noise columns on Loan' },
  { file: 'app/api/loans/consolidated/route.ts', fn: 'updateLoan', writes: ['loan.update'], noise: ['nextPaymentDate'],
    reason: 'derived nextPaymentDate after the audited edit; a noise column on Loan' },
  { file: 'lib/paymentSchedule.ts', fn: 'updateOverdueAmount', writes: ['loan.update'], noise: ['overdueAmount', 'missedPayments'], dead: true,
    reason: 'derived overdue columns; only called from the dead functions below' },
  { file: 'lib/paymentSchedule.ts', fn: 'recordPaymentForPeriod', writes: ['repayment.create', 'loan.update'], dead: true,
    reason: 'dead code: no callers (plan §7); would need withAudit if revived' },
  { file: 'lib/paymentSchedule.ts', fn: 'updatePaymentScheduleStatus', writes: ['repayment.create', 'repayment.update', 'repayment.delete', 'loan.update'], dead: true,
    reason: 'dead code: no callers (plan §7); would need withAudit if revived' },
  { file: 'lib/paymentSchedule.ts', fn: 'linkRepaymentToPeriod', writes: ['repayment.update'], dead: true,
    reason: 'dead code: no callers (plan §7); would need withAudit if revived' },
];

// ---------------------------------------------------------------------------------------------
// Source preparation: mask comments and string contents (same length, newlines kept), match brackets.
// ---------------------------------------------------------------------------------------------

/**
 * Comments, JSX text and the contents of string / template / regex literals blanked out (same
 * length, newlines kept), using the TypeScript parser so JSX, regexes and nested templates are
 * handled exactly. Template `${...}` expressions stay visible as code.
 */
function mask(src, fileName = 'file.tsx') {
  const kind = /\.tsx$/.test(fileName) ? ts.ScriptKind.TSX : /\.jsx?$/.test(fileName) ? ts.ScriptKind.JSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(fileName, src, ts.ScriptTarget.Latest, true, kind);
  const out = src.replace(/[^\n]/g, ' ').split('');
  const copy = (from, to) => { for (let i = from; i < to; i++) out[i] = src[i]; };
  const K = ts.SyntaxKind;
  const visit = (node) => {
    if (node.kind >= K.FirstJSDocNode && node.kind <= K.LastJSDocNode) return; // doc comments
    const kids = node.getChildren(sf);
    if (kids.length) { kids.forEach(visit); return; }
    const start = node.getStart(sf), end = node.end;
    switch (node.kind) {
      case K.JsxText: case K.JsxTextAllWhiteSpaces: return;
      case K.StringLiteral: case K.NoSubstitutionTemplateLiteral: out[start] = src[start]; out[end - 1] = src[end - 1]; return;
      case K.TemplateHead: out[start] = src[start]; copy(end - 2, end); return;
      case K.TemplateMiddle: out[start] = src[start]; copy(end - 2, end); return;
      case K.TemplateTail: out[start] = src[start]; out[end - 1] = src[end - 1]; return;
      case K.RegularExpressionLiteral: out[start] = src[start]; copy(src.lastIndexOf('/', end - 1), end); return;
      default: copy(start, end);
    }
  };
  visit(sf);
  return out.join('');
}

/** Map of opening bracket index -> closing index (and back) for (), [], {}. */
function matchBrackets(masked) {
  const pairs = new Map();
  const stack = [];
  const closer = { ')': '(', ']': '[', '}': '{' };
  for (let i = 0; i < masked.length; i++) {
    const c = masked[i];
    if (c === '(' || c === '[' || c === '{') stack.push(i);
    else if (c in closer) {
      // tolerate mismatches (e.g. masking edge cases) by unwinding to the matching opener kind
      while (stack.length && masked[stack[stack.length - 1]] !== closer[c]) stack.pop();
      const open = stack.pop();
      if (open !== undefined) { pairs.set(open, i); pairs.set(i, open); }
    }
  }
  return pairs;
}

/** Split `text` at top-level commas (ignoring nested brackets and <...> type args). */
function splitTopLevel(text) {
  const parts = [];
  let depth = 0, angle = 0, start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) depth--;
    else if (c === '<' && /[\w$\s]/.test(text[i - 1] || '') && /[\w${(\s]/.test(text[i + 1] || '')) angle++;
    else if (c === '>' && angle > 0 && text[i - 1] !== '=') angle--;
    else if (c === ',' && depth === 0 && angle === 0) { parts.push(text.slice(start, i)); start = i + 1; }
  }
  if (text.slice(start).trim()) parts.push(text.slice(start));
  return parts;
}

function parseParams(text) {
  return splitTopLevel(text).map(p => {
    const m = /^\s*(?:\.\.\.)?\s*([A-Za-z_$][\w$]*)/.exec(p);
    if (!m) return { name: null, default: null };
    const eq = /=(?!>)([\s\S]*)$/.exec(stripType(p));
    return { name: m[1], default: eq ? eq[1].trim() : null };
  });
}
// `db: Db = prisma` -> `db = prisma` (drop a type annotation before a default)
function stripType(p) {
  const m = /^\s*(?:\.\.\.)?\s*([A-Za-z_$][\w$]*)\s*\??\s*:\s*[^=]*?(=(?!>)[\s\S]*)?$/.exec(p);
  return m ? `${m[1]} ${m[2] || ''}` : p;
}

const KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'with', 'return', 'function', 'typeof', 'await', 'new', 'else', 'do', 'try']);

/**
 * Functions with a block body: { name, params, open, close, anonymous }. Arrow callbacks passed
 * to a call are anonymous; `const f = (...) => {`, `function f(...) {` and methods `f(...) {` are named.
 */
function findFunctions(masked, pairs) {
  const fns = [];
  for (let b = 0; b < masked.length; b++) {
    if (masked[b] !== '{' || !pairs.has(b)) continue;
    let j = b - 1;
    while (j >= 0 && /\s/.test(masked[j])) j--;
    let paramsOpen = null, paramsClose = null, singleParam = null, arrow = false;
    if (masked[j] === '>' && masked[j - 1] === '=') { // arrow
      arrow = true;
      j -= 2;
      while (j >= 0 && /\s/.test(masked[j])) j--;
      // optional return type `(...): T =>` - find a ')' within a short window before
      let k = j;
      if (masked[k] !== ')' && !/[\w$]/.test(masked[k])) continue;
      if (masked[k] !== ')') {
        const typed = /\)\s*:[^=;{}]*$/.exec(masked.slice(Math.max(0, k - 120), k + 1));
        if (typed) k = k - (typed[0].length - 1);
      }
      if (masked[k] === ')') { paramsClose = k; paramsOpen = pairs.get(k); }
      else { const m = /([A-Za-z_$][\w$]*)$/.exec(masked.slice(Math.max(0, k - 60), k + 1)); if (!m) continue; singleParam = m[1]; paramsOpen = k - m[1].length + 1; }
    } else {
      let k = j;
      if (masked[k] !== ')') { // return type annotation: walk back to `): ` at depth 0
        let depth = 0, found = -1;
        for (let x = k; x >= Math.max(0, k - 400); x--) {
          const c = masked[x];
          if ('>}])'.includes(c) && !(c === '>' && masked[x - 1] === '=')) depth++;
          else if ('<{[('.includes(c)) depth--;
          else if (depth === 0 && (c === ';' || (c === '=' && masked[x + 1] !== '>'))) break;
          if (depth < 0) break;
          if (depth === 0 && c === ':') { let y = x - 1; while (y >= 0 && /\s/.test(masked[y])) y--; if (masked[y] === ')') found = y; break; }
        }
        if (found < 0) continue;
        k = found;
      }
      paramsClose = k; paramsOpen = pairs.get(k);
      if (paramsOpen === undefined) continue;
    }
    if (paramsOpen === undefined || paramsOpen === null) continue;
    const params = singleParam ? [{ name: singleParam, default: null }] : parseParams(masked.slice(paramsOpen + 1, paramsClose));
    // name
    const before = masked.slice(Math.max(0, paramsOpen - 200), paramsOpen);
    let name = null, anonymous = false;
    if (arrow) {
      const m = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]*)?=\s*(?:async\s*)?$/.exec(before) || /([A-Za-z_$][\w$]*)\s*:\s*(?:async\s*)?$/.exec(before);
      if (m && !/[(,]\s*$/.test(before.slice(0, before.length - m[0].length))) name = m[1];
      else if (m) name = m[1];
      else anonymous = true;
    } else {
      const m = /(?:function\s*\*?\s*)?([A-Za-z_$][\w$]*)\s*(?:<[^()]*>)?\s*$/.exec(before);
      if (!m || KEYWORDS.has(m[1])) continue;
      name = m[1];
      const fm = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?function\s*$/.exec(before.slice(0, before.length - m[0].length) + 'function');
      if (m[1] === 'function' && fm) name = fm[1];
    }
    fns.push({ name, params, open: b, close: pairs.get(b), anonymous, paramsOpen });
  }
  return fns;
}

function lineOf(src, idx) { let n = 1; for (let i = 0; i < idx && i < src.length; i++) if (src[i] === '\n') n++; return n; }

// ---------------------------------------------------------------------------------------------
// Per-file model
// ---------------------------------------------------------------------------------------------

function loadFile(abs, key) {
  const src = fs.readFileSync(abs, 'utf8');
  const masked = mask(src, abs);
  const pairs = matchBrackets(masked);
  const functions = findFunctions(masked, pairs);
  // global client names: default import / require of lib/prisma, plus aliases of those.
  const globals = new Set(GLOBAL_NAMES);
  const importRe = /import\s+([A-Za-z_$][\w$]*)\s*(?:,\s*\{[^}]*\})?\s+from\s+['"]([^'"]+)['"]/g;
  let m;
  while ((m = importRe.exec(src))) if (/(^|\/)prisma(\.[jt]s)?$/.test(m[2])) globals.add(m[1]);
  const namedRe = /import\s+\{([^}]*)\}\s+from\s+['"]([^'"]+)['"]/g;
  while ((m = namedRe.exec(src))) if (/(^|\/)prisma(\.[jt]s)?$/.test(m[2])) for (const part of m[1].split(',')) { const a = /(?:default|prisma)\s+as\s+([\w$]+)|^\s*(prisma)\s*$/.exec(part); if (a) globals.add(a[1] || a[2]); }
  const reqRe = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\(\s*['"]([^'"]+)['"]\s*\)(?:\.default)?/g;
  while ((m = reqRe.exec(src))) if (/(^|\/)prisma(\.[jt]s)?$/.test(m[2])) globals.add(m[1]);
  for (let changed = true; changed;) { // aliases: const x = prisma as any / const x: any = prisma / = (prisma as any)
    changed = false;
    const aliasRe = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*\(?\s*([A-Za-z_$][\w$]*)\s*(?:as\s+[\w<>\s.]+)?\)?\s*;/g;
    while ((m = aliasRe.exec(masked))) if (globals.has(m[2]) && !globals.has(m[1])) { globals.add(m[1]); changed = true; }
  }
  const imports = new Set();
  const impAll = /import\s+(?:[\w$]+\s*,\s*)?\{([^}]*)\}\s+from/g;
  while ((m = impAll.exec(src))) for (const part of m[1].split(',')) { const nm = /([\w$]+)\s*(?:as\s+[\w$]+)?\s*$/.exec(part.trim()); if (nm) imports.add(part.trim().split(/\s+as\s+/)[0].trim()); }
  return { abs, key, src, masked, pairs, functions, globals, imports };
}

/** Enclosing brackets of position p, innermost first: [{ open, close, char }]. */
function enclosing(file, p) {
  const out = [];
  for (const [open, close] of file.pairs) if (open < close && open < p && p < close) out.push({ open, close, char: file.masked[open] });
  return out.sort((a, b) => b.open - a.open);
}

function namedFunctionAt(file, p) {
  let best = null;
  for (const f of file.functions) if (!f.anonymous && f.open < p && p < f.close && (!best || f.open > best.open)) best = f;
  return best;
}

function calleeBefore(file, parenOpen) {
  const m = /([A-Za-z_$][\w$.]*|\))\s*(?:<[^()]*>)?\s*$/.exec(file.masked.slice(Math.max(0, parenOpen - 200), parenOpen));
  return m ? m[1] : '';
}

/** First callback parameter in a call's argument text: `ctx, async (tx) => ...` -> 'tx'. */
function callbackParam(text) {
  const m = /(?:async\s*)?\(\s*([A-Za-z_$][\w$]*)\s*(?::[^)]*)?\)\s*(?::[^=]*)?=>|(?:^|[,(\s])(?:async\s+)?([A-Za-z_$][\w$]*)\s*=>/.exec(text);
  return m ? (m[1] || m[2]) : null;
}

function normalizeReceiver(raw) {
  const r = raw.trim();
  const m = /^\(\s*([A-Za-z_$][\w$]*)\s+as\s+[^)]*\)$/.exec(r) || /^\(\s*([A-Za-z_$][\w$]*)\s*\)$/.exec(r);
  return m ? m[1] : r;
}

/** Audited write calls in a file: { pos, receiver, write, model, method, raw }. */
function findWrites(file) {
  const writes = [];
  const { masked, src } = file;
  const re = new RegExp(String.raw`(\(\s*[A-Za-z_$][\w$]*\s+as\s+[^()]*\)|\(\s*[A-Za-z_$][\w$]*\s*\)|[A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*?)\s*\.\s*(${AUDITED_MODELS.join('|')})\s*\.\s*(${WRITE_METHODS.join('|')})\s*\(`, 'g');
  let m;
  while ((m = re.exec(masked))) {
    const before = masked[m.index - 1];
    if (before && /[\w$.]/.test(before)) continue; // part of a longer chain we did not anchor on
    const parenOpen = m.index + m[0].length - 1;
    writes.push({ pos: m.index, receiver: normalizeReceiver(m[1]), model: m[2], method: m[3], write: `${m[2]}.${m[3]}`, parenOpen });
  }
  const rawRe = /(\(\s*[A-Za-z_$][\w$]*\s+as\s+[^()]*\)|[A-Za-z_$][\w$]*)\s*\.\s*\$(executeRaw|executeRawUnsafe|queryRaw|queryRawUnsafe)\b\s*(\(|`)/g;
  while ((m = rawRe.exec(masked))) {
    const start = m.index + m[0].length - 1;
    let end;
    if (m[3] === '(') end = file.pairs.get(start) ?? start + 2000;
    else { end = start + 1; while (end < src.length && src[end] !== '`') { if (src[end] === '\\') end++; end++; } }
    const sql = src.slice(start, end + 1);
    const t = new RegExp(String.raw`\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+(?:"?public"?\.)?"?(${AUDITED_TABLES.join('|')})"?(?![\w$])`, 'i').exec(sql);
    if (!t) continue;
    const table = AUDITED_TABLES.find(x => x.toLowerCase() === t[1].toLowerCase());
    writes.push({ pos: m.index, receiver: normalizeReceiver(m[1]), model: table, method: 'raw', write: `raw:${table}`, parenOpen: start, raw: true });
  }
  return writes;
}

// ---------------------------------------------------------------------------------------------
// Coverage
// ---------------------------------------------------------------------------------------------

function createScanner(files) {
  const byKey = new Map(files.map(f => [f.key, f]));
  const helperMemo = new Map();

  /** Call sites of function `name` defined in `defFile`: { file, pos, parenOpen }. */
  function callSites(defFile, name, defOpen) {
    const sites = [];
    const candidates = files.filter(f => f === defFile || f.imports.has(name));
    const re = new RegExp(String.raw`(?<![\w$])${name.replace(/\$/g, '\\$')}\s*(?:<[^()]*>)?\s*\(`, 'g');
    for (const f of candidates) {
      let m;
      while ((m = re.exec(f.masked))) {
        const prefix = f.masked.slice(Math.max(0, m.index - 30), m.index);
        if (/function\s*\*?\s*$/.test(prefix)) continue; // the declaration
        const parenOpen = m.index + m[0].length - 1;
        if (f === defFile && f.functions.some(fn => fn.paramsOpen === parenOpen)) continue; // method definition
        sites.push({ file: f, pos: m.index, parenOpen });
      }
    }
    return sites;
  }

  /**
   * Is a write through client expression `receiver` at position p in `file` attributed?
   * Returns { ok, how } (how: explanation).
   */
  function covered(file, p, receiver, depth = 0) {
    if (file.globals.has(receiver)) return { ok: false, how: `global client \`${receiver}\`` };
    if (!/^[A-Za-z_$][\w$]*$/.test(receiver)) return { ok: false, how: `unknown client expression \`${receiver}\`` };
    if (depth > 8) return { ok: false, how: 'helper chain too deep' };
    const fnsAround = file.functions.filter(f => f.open < p && p < f.close);
    for (const br of enclosing(file, p)) {
      if (br.char === '(') {
        const callee = calleeBefore(file, br.open);
        const args = file.masked.slice(br.open + 1, br.close);
        if (/(^|\.)withAudit$/.test(callee)) {
          const param = callbackParam(args);
          return param === receiver ? { ok: true, how: 'withAudit callback' } : { ok: false, how: `\`${receiver}\` inside withAudit is not its transaction client (\`${param}\`)` };
        }
        if (/(^|\.)\$transaction$/.test(callee)) {
          const param = callbackParam(args);
          if (param !== receiver) return { ok: false, how: `\`${receiver}\` inside $transaction is not its transaction client (\`${param}\`)` };
          return new RegExp(String.raw`setAuditContext\(\s*${receiver}\b`).test(args)
            ? { ok: true, how: '$transaction + setAuditContext' }
            : { ok: false, how: '$transaction without setAuditContext' };
        }
      }
      if (br.char === '{') {
        const fn = fnsAround.find(f => f.open === br.open);
        if (fn && !fn.anonymous) {
          const idx = fn.params.findIndex(x => x.name === receiver);
          if (idx >= 0) return helperCovered(file, fn, idx, depth);
          // a named function boundary that does not take the client: the client must come from outer scope
        }
      }
    }
    return { ok: false, how: `client \`${receiver}\` is not from an audited transaction` };
  }

  function helperCovered(file, fn, idx, depth) {
    const memoKey = `${file.key}#${fn.name}#${fn.open}#${idx}`;
    if (helperMemo.has(memoKey)) return helperMemo.get(memoKey) || { ok: true, how: 'recursive helper' };
    helperMemo.set(memoKey, null);
    const sites = callSites(file, fn.name, fn.open);
    let result;
    if (!sites.length) result = { ok: false, how: `tx helper ${fn.name}() has no call sites` };
    else {
      const bad = [];
      for (const s of sites) {
        const args = splitTopLevel(s.file.masked.slice(s.parenOpen + 1, s.file.pairs.get(s.parenOpen)));
        const arg = args[idx]?.trim();
        if (!arg) { bad.push(`${s.file.key}:${lineOf(s.file.src, s.pos)} omits the client argument${fn.params[idx].default ? ` (default ${fn.params[idx].default})` : ''}`); continue; }
        const r = covered(s.file, s.pos, normalizeReceiver(arg), depth + 1);
        if (!r.ok) bad.push(`${s.file.key}:${lineOf(s.file.src, s.pos)} passes ${arg}: ${r.how}`);
      }
      result = bad.length ? { ok: false, how: `tx helper ${fn.name}() has uncovered call sites: ${bad.join('; ')}` } : { ok: true, how: `tx helper ${fn.name}() (${sites.length} covered call site${sites.length > 1 ? 's' : ''})` };
    }
    helperMemo.set(memoKey, result);
    return result;
  }

  /** Top-level keys of the `data: {...}` literal in a write call, or null if data is not a literal. */
  function dataKeys(file, w) {
    const close = file.pairs.get(w.parenOpen);
    if (close === undefined) return null;
    const argText = file.masked.slice(w.parenOpen + 1, close);
    const dm = /(?:^|[\s,{])data\s*:\s*/.exec(argText);
    if (!dm) return null;
    const start = w.parenOpen + 1 + dm.index + dm[0].length;
    if (file.masked[start] !== '{') return null;
    const end = file.pairs.get(start);
    return splitTopLevel(file.masked.slice(start + 1, end)).map(p => (/^\s*(?:\.\.\.)?\s*([A-Za-z_$][\w$]*)/.exec(p) || [])[1]).filter(Boolean)
      .concat(/(^|,)\s*\.\.\./.test(file.masked.slice(start + 1, end)) ? ['...spread'] : []);
  }

  function analyze() {
    const results = [];
    for (const file of files) {
      for (const w of findWrites(file)) {
        const fn = namedFunctionAt(file, w.pos);
        const r = covered(file, w.pos, w.receiver);
        results.push({ ...w, file, fn: fn ? fn.name : '<module>', line: lineOf(file.src, w.pos), ...r, data: dataKeys(file, w) });
      }
    }
    return results;
  }

  return { analyze, callSites, byKey };
}

// ---------------------------------------------------------------------------------------------
// Files, allowlist, route check
// ---------------------------------------------------------------------------------------------

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) { if (!SKIP_DIRS.has(entry.name)) walk(path.join(dir, entry.name), out); }
    else if (EXTENSIONS.has(path.extname(entry.name)) && !entry.name.endsWith('.d.ts')) out.push(path.join(dir, entry.name));
  }
  return out;
}

function extraRoots() {
  const fromArgs = process.argv.filter(a => a.startsWith('--root=')).map(a => a.slice(7));
  const fromEnv = (process.env.AUDIT_COVERAGE_EXTRA_ROOTS || '').split(':').filter(Boolean);
  return [...fromArgs, ...fromEnv].map(r => path.resolve(r));
}

function loadAll() {
  const files = [];
  for (const root of SCAN_ROOTS) for (const abs of walk(path.join(APP_ROOT, root))) files.push(loadFile(abs, path.relative(APP_ROOT, abs).split(path.sep).join('/')));
  for (const root of extraRoots()) for (const abs of walk(root)) files.push(loadFile(abs, `extra:${path.relative(root, abs).split(path.sep).join('/')}`));
  return files;
}

function applyAllowlist(results, files, scanner) {
  const used = new Map(ALLOWLIST.map(e => [e, new Set()]));
  const violations = [];
  const allowed = [];
  for (const r of results) {
    if (r.ok) continue;
    const entry = ALLOWLIST.find(e => e.file === r.file.key && e.fn === r.fn && e.writes.includes(r.write));
    if (!entry) { violations.push(r); continue; }
    if (entry.noise) {
      if (r.data === null && !entry.opaqueData) { violations.push({ ...r, how: `${r.how}; allowlisted as noise-only but \`data\` is not an object literal` }); continue; }
      const extra = (r.data || []).filter(k => !entry.noise.includes(k));
      if (extra.length && !entry.dead) { violations.push({ ...r, how: `${r.how}; allowlisted as noise-only (${entry.noise.join(', ')}) but also sets ${extra.join(', ')}` }); continue; }
    }
    used.get(entry).add(r.write);
    allowed.push({ ...r, entry });
  }
  const stale = [];
  for (const [entry, writes] of used) {
    if (!files.some(f => f.key === entry.file)) { stale.push(`${entry.file} ${entry.fn}: file not found`); continue; }
    const missing = entry.writes.filter(w => !writes.has(w));
    if (missing.length) stale.push(`${entry.file} ${entry.fn}: no unattributed ${missing.join(', ')} found (remove or update the entry)`);
  }
  // dead code: no callers outside other dead functions (exported names: any scanned file importing them)
  const deadProblems = [];
  const deadEntries = ALLOWLIST.filter(e => e.dead);
  for (const entry of deadEntries) {
    const file = files.find(f => f.key === entry.file);
    if (!file) continue;
    const fn = file.functions.find(f => f.name === entry.fn && !f.anonymous);
    if (!fn) { deadProblems.push(`${entry.file} ${entry.fn}: function not found`); continue; }
    for (const s of scanner.callSites(file, entry.fn, fn.open)) {
      const caller = namedFunctionAt(s.file, s.pos);
      const callerDead = caller && deadEntries.some(d => d.file === s.file.key && d.fn === caller.name);
      if (!callerDead) deadProblems.push(`${entry.file} ${entry.fn}() is marked dead but is called from ${s.file.key}:${lineOf(s.file.src, s.pos)} (${caller ? caller.name : '<module>'})`);
    }
  }
  return { violations, allowed, stale, deadProblems };
}

const MUTATING_EXPORT = /export\s+(?:async\s+)?function\s+(POST|PUT|PATCH|DELETE)\b|export\s+const\s+(POST|PUT|PATCH|DELETE)\b|export\s*\{[^}]*\b(POST|PUT|PATCH|DELETE)\b[^}]*\}/;
const AUDIT_IMPORT = /from\s+['"](?:@\/lib\/audit|[^'"]*\/audit\/(?:withAudit|context))['"]|from\s+['"][^'"]*lib\/audit['"]/;

function routeImportProblems(files, results, allowedSet) {
  // lib functions that write audited models (other than allowlisted noise / dead writes)
  const writers = new Map(); // name -> lib file key
  for (const r of results) if (!r.file.key.includes('app/api/') && r.fn !== '<module>' && !allowedSet.has(r)) writers.set(r.fn, r.file.key);
  const problems = [];
  for (const f of files) {
    if (!/(^|\/)app\/api\/.*route\.[jt]sx?$/.test(f.key) && !/^extra:.*route\.[jt]sx?$/.test(f.key)) continue;
    if (!MUTATING_EXPORT.test(f.masked)) continue;
    const direct = results.some(r => r.file === f && !allowedSet.has(r));
    const via = [...writers.keys()].filter(name => f.imports.has(name) && new RegExp(String.raw`(?<![\w$.])${name}\s*\(`).test(f.masked));
    if ((direct || via.length) && !AUDIT_IMPORT.test(f.src)) problems.push(`${f.key}: exports a mutating handler and writes audited models${via.length ? ` (via ${via.join(', ')})` : ''} but does not import lib/audit`);
  }
  return problems;
}

function runGate(files) {
  const scanner = createScanner(files);
  const results = scanner.analyze();
  const gate = applyAllowlist(results, files, scanner);
  const allowedSet = new Set(gate.allowed.map(a => results.find(r => r.file === a.file && r.pos === a.pos)));
  gate.routeProblems = routeImportProblems(files, results, allowedSet);
  gate.results = results;
  return gate;
}

const fmt = (r) => `${r.file.key}:${r.line} ${r.fn}() ${r.receiver}.${r.raw ? `$executeRaw ${r.write}` : r.write}: ${r.how}`;

// ---------------------------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------------------------

/** In-memory files for the self-test of the heuristic (no disk). */
function virtualFiles(map) {
  return Object.entries(map).map(([key, src]) => {
    const masked = mask(src, key);
    const pairs = matchBrackets(masked);
    const f = { abs: key, key, src, masked, pairs, functions: findFunctions(masked, pairs), globals: new Set(GLOBAL_NAMES), imports: new Set() };
    // reuse loadFile's import parsing on the virtual source
    const tmp = path.join(require('node:os').tmpdir(), `audit-cov-${process.pid}-${Math.random().toString(36).slice(2)}.ts`);
    fs.writeFileSync(tmp, src);
    try { const real = loadFile(tmp, key); f.globals = real.globals; f.imports = real.imports; } finally { fs.unlinkSync(tmp); }
    return f;
  });
}

test('heuristic self-test: covered and uncovered patterns', () => {
  const files = virtualFiles({
    'lib/helpers.ts': `import prisma from './prisma';
      import { withAudit, setAuditContext } from './audit/withAudit';
      export async function helper(tx: any, id: number) { await tx.loan.update({ where: { id }, data: { status: 'Closed' } }); }
      export async function defaulted(id: number, db: any = prisma) { await db.partner.create({ data: { name: 'x' } }); }
      export async function orphanHelper(tx: any) { await tx.member.delete({ where: { id: 1 } }); }
      export async function rawWrite(tx: any) { await tx.$executeRaw\`UPDATE "Loan" SET status = 'x'\`; }`,
    'app/api/x/route.ts': `import prisma from '../../../lib/prisma';
      import { helper, defaulted, rawWrite } from '../../../lib/helpers';
      import { withAudit, setAuditContext } from '../../../lib/audit/withAudit';
      const prismaAny = prisma as any;
      export async function POST(req: Request) {
        // prisma.loan.delete({ where: { id: 1 } })  <- comment, ignored
        const s = "prisma.loan.delete(";            // string, ignored
        await withAudit(ctx, (tx) => tx.loan.create({ data: {} }));                    // covered
        await withAudit(ctx, async (tx) => { await helper(tx, 1); await rawWrite(tx); }); // covered helpers
        await prisma.$transaction(async (tx) => { await setAuditContext(tx, ctx); await tx.repayment.delete({ where: { id: 1 } }); }); // covered
        await prisma.$transaction(async (tx) => { await tx.repayment.create({ data: {} }); });  // V1: no setAuditContext
        await prismaAny.contribution.update({ where: { id: 1 }, data: { amount: 1 } });          // V2: global alias
        await (prisma as any).auction.deleteMany({});                                          // V3: global cast
        await withAudit(ctx, async (tx) => { await prisma.member.create({ data: {} }); });     // V4: global inside withAudit
        await defaulted(1);                                                                     // V5 (in lib): default prisma
        await prisma.$executeRawUnsafe('DELETE FROM "Transaction" WHERE id = 1');             // V6: raw global
        await helper(prisma, 2);                                                                // V7 (in lib): helper given prisma
      }`,
  });
  const results = createScanner(files).analyze();
  const bad = results.filter(r => !r.ok).map(r => `${r.file.key}|${r.fn}|${r.write}`).sort();
  assert.deepEqual(bad, [
    'app/api/x/route.ts|POST|auction.deleteMany',
    'app/api/x/route.ts|POST|contribution.update',
    'app/api/x/route.ts|POST|member.create',
    'app/api/x/route.ts|POST|raw:Transaction',
    'app/api/x/route.ts|POST|repayment.create',
    'lib/helpers.ts|defaulted|partner.create',
    'lib/helpers.ts|helper|loan.update',   // one call site passes the global client
    'lib/helpers.ts|orphanHelper|member.delete',
  ].sort());
  const good = results.filter(r => r.ok).map(r => `${r.fn}|${r.write}|${r.how}`).sort();
  assert.deepEqual(good, [
    'POST|loan.create|withAudit callback',
    'POST|repayment.delete|$transaction + setAuditContext',
    'rawWrite|raw:Loan|tx helper rawWrite() (1 covered call site)',
  ].sort());
});

test('heuristic self-test: route without lib/audit import is reported', () => {
  const files = virtualFiles({
    'app/api/y/route.ts': `import prisma from '../../../lib/prisma';
      export async function DELETE() { await prisma.partner.delete({ where: { id: 1 } }); }`,
  });
  const gate = runGate(files);
  assert.equal(gate.violations.length, 1);
  assert.equal(gate.routeProblems.length, 1);
});

const files = loadAll();
const gate = runGate(files);
const extra = extraRoots();

test('scanner sees the codebase', () => {
  assert.ok(files.length > 50, `scanned ${files.length} files`);
  const covered = gate.results.filter(r => r.ok);
  assert.ok(covered.length >= 60, `found ${covered.length} attributed writes (sanity: the scanner must see the wired write paths)`);
  const byHow = {};
  for (const r of gate.results) { const k = r.ok ? r.how.replace(/ \(\d+ covered call sites?\)/, '') : 'allowlisted/violation'; byHow[k] = (byHow[k] || 0) + 1; }
  console.log(`# audit coverage: ${files.length} files${extra.length ? ` (extra roots: ${extra.join(', ')})` : ''}, ${gate.results.length} audited writes`);
  for (const [k, v] of Object.entries(byHow).sort()) console.log(`#   ${String(v).padStart(3)}  ${k}`);
  for (const a of gate.allowed) console.log(`#   allowlisted: ${a.file.key}:${a.line} ${a.fn}() ${a.write} - ${a.entry.reason}`);
});

test('every audited write runs with audit context (or is allowlisted)', () => {
  assert.deepEqual(gate.violations.map(fmt), [], 'unattributed writes: wrap them in withAudit(ctx, tx => ...) or call setAuditContext(tx, ctx) in their $transaction');
});

test('allowlist has no stale entries', () => {
  assert.deepEqual(gate.stale, []);
});

test('dead-code allowlist entries have no live callers', () => {
  assert.deepEqual(gate.deadProblems, []);
});

test('mutating routes that write audited models import lib/audit', () => {
  assert.deepEqual(gate.routeProblems, []);
});

// ---------------------------------------------------------------------------------------------
// Ledger gate (plan: ~/.claude/plans/ledger-corrections-plan.md, section 3.5 and Phase 4;
// docs/ledger-rules.md). The ledger ("Transaction") is append-only for money: a correction is a
// new entry (lib/ledger reverseEntry / postAdjustment / postLoanTopUp). The database refuses the
// rest (ledger_transaction_guard); this static check finds such code before it ships. In app/
// and lib/ it fails on:
//   - <client>.transaction.delete / deleteMany / upsert (no allowlist: never allowed);
//   - <client>.transaction.update / updateMany not named in LEDGER_ALLOWLIST, or whose `data`
//     is not an object literal, or sets a column the entry does not list, or any protected column;
//   - a nested write through a relation to Transaction (e.g. loan.update({ data: { transaction:
//     { update | upsert | delete | deleteMany | updateMany } } })), and the relation forms of the
//     protected columns (createdBy / fromPartner / toPartner / reverses / reversedBy) inside a
//     transaction.update;
//   - raw SQL that runs UPDATE / DELETE FROM / TRUNCATE on "Transaction".
// ---------------------------------------------------------------------------------------------

/** Columns of a posted entry that never change (the DB guard refuses them too). */
const LEDGER_PROTECTED = ['amount', 'type', 'date', 'createdById', 'createdAt', 'reversesId', 'entryKind',
  'from_partner_id', 'to_partner_id', 'from_partner', 'to_partner',
  // relation forms of the same columns
  'createdBy', 'fromPartner', 'toPartner', 'reverses', 'reversedBy'];

/** Known ledger UPDATE paths, by file + enclosing function + write, with the only columns they may set. */
const LEDGER_ALLOWLIST = [
  { file: 'lib/balanceCalculator.ts', fn: 'recalculateBalancesAfterDeletion', write: 'transaction.update', columns: ['partnerBalance', 'totalBalance'],
    reason: 'running-balance replay: stored balances only (derived columns, free under the guard)' },
  { file: 'lib/balanceCalculator.ts', fn: 'recalculateAllBalances', write: 'transaction.update', columns: ['partnerBalance', 'totalBalance'],
    reason: 'running-balance replay: stored balances only' },
  { file: 'app/api/recalculate-balances/route.ts', fn: 'POST', write: 'transaction.update', columns: ['partnerBalance', 'totalBalance'],
    reason: 'admin repair tool "Recalculate balances": stored balances only' },
  { file: 'app/api/transactions/classify/route.ts', fn: 'PATCH', write: 'transaction.updateMany', columns: ['category'],
    reason: 'tax-report classification of Record Amount entries: category only' },
  { file: 'lib/ledger/edits.ts', fn: 'correctLoanLedger', write: 'transaction.update', columns: ['loanId'],
    reason: 'links an older, unlinked document charge entry to its loan before correcting it (a link, not a money column)' },
];

/** Relation fields (any model) whose target is Transaction, from prisma/schema.prisma. */
function transactionRelationFields() {
  const schema = fs.readFileSync(path.join(APP_ROOT, 'prisma', 'schema.prisma'), 'utf8');
  const names = new Set();
  for (const m of schema.matchAll(/^model\s+\w+\s*\{([\s\S]*?)^\}/gm)) {
    for (const line of m[1].split('\n')) {
      const f = /^\s*([A-Za-z_]\w*)\s+Transaction(\[\]|\?)?(\s|$)/.exec(line);
      if (f) names.add(f[1]);
    }
  }
  return [...names];
}

function ledgerGate(files, relationFields = transactionRelationFields()) {
  const scanner = createScanner(files);
  const results = scanner.analyze();
  const violations = [];
  const allowed = [];
  const used = new Set();
  const at = (file, pos) => `${file.key}:${lineOf(file.src, pos)} ${(namedFunctionAt(file, pos) || { name: '<module>' }).name}()`;

  for (const r of results.filter((x) => x.model === 'transaction')) {
    const where = `${r.file.key}:${r.line} ${r.fn}() ${r.receiver}.${r.write}`;
    if (['delete', 'deleteMany', 'upsert'].includes(r.method)) {
      violations.push(`${where}: ledger entries are never deleted or upserted; post a reversal (lib/ledger reverseEntry / reverseRecordEntries)`);
      continue;
    }
    if (!['update', 'updateMany'].includes(r.method)) continue;
    const entry = LEDGER_ALLOWLIST.find((e) => e.file === r.file.key && e.fn === r.fn && e.write === r.write);
    if (r.data === null) { violations.push(`${where}: \`data\` is not an object literal, so its columns cannot be checked`); continue; }
    const protectedKeys = r.data.filter((k) => LEDGER_PROTECTED.includes(k));
    if (protectedKeys.length) { violations.push(`${where}: changes protected ledger column(s) ${protectedKeys.join(', ')}; post a reversal or an adjustment instead`); continue; }
    if (!entry) { violations.push(`${where}: ledger update not in LEDGER_ALLOWLIST (sets ${r.data.join(', ')}); add it with a reason if it only sets free columns`); continue; }
    const extra = r.data.filter((k) => !entry.columns.includes(k));
    if (extra.length) { violations.push(`${where}: allowlisted for ${entry.columns.join(', ')} but also sets ${extra.join(', ')}`); continue; }
    used.add(entry);
    allowed.push({ where, entry });
  }

  for (const file of files) {
    // nested writes through a relation to Transaction
    if (relationFields.length) {
      const re = new RegExp(String.raw`(?<![\w$.])(${relationFields.join('|')})\s*:\s*\{\s*(update|updateMany|upsert|delete|deleteMany)\b`, 'g');
      let m;
      while ((m = re.exec(file.masked))) violations.push(`${at(file, m.index)}: nested ${m[1]}.${m[2]} writes ledger entries through a relation`);
    }
    // raw SQL on "Transaction"
    const rawRe = /(\(\s*[A-Za-z_$][\w$]*\s+as\s+[^()]*\)|[A-Za-z_$][\w$]*)\s*\.\s*\$(executeRaw|executeRawUnsafe|queryRaw|queryRawUnsafe)\b\s*(\(|`)/g;
    let m;
    while ((m = rawRe.exec(file.masked))) {
      const start = m.index + m[0].length - 1;
      let end;
      if (m[3] === '(') end = file.pairs.get(start) ?? start + 2000;
      else { end = start + 1; while (end < file.src.length && file.src[end] !== '`') { if (file.src[end] === '\\') end++; end++; } }
      const sql = file.src.slice(start, end + 1);
      const T = String.raw`(?:"?public"?\.)?"?Transaction"?(?![\w$])`;
      if (new RegExp(String.raw`\b(?:UPDATE(?:\s+ONLY)?|DELETE\s+FROM(?:\s+ONLY)?)\s+${T}`, 'i').test(sql)
        || new RegExp(String.raw`\bTRUNCATE\b[^;]*?${T}`, 'i').test(sql)) {
        violations.push(`${at(file, m.index)}: raw SQL updates, deletes or truncates "Transaction"`);
      }
    }
  }

  const stale = LEDGER_ALLOWLIST.filter((e) => !used.has(e)).map((e) => `${e.file} ${e.fn} ${e.write}: no matching ledger update found (remove or update the entry)`);
  return { violations, allowed, stale };
}

test('ledger gate self-test: refused and allowed patterns', () => {
  const files = virtualFiles({
    'lib/balanceCalculator.ts': `import prisma from './prisma';
      export async function recalculateAllBalances() { await prisma.transaction.update({ where: { id: 1 }, data: { partnerBalance: 1, totalBalance: 2 } }); }`,
    'lib/bad.ts': `import prisma from './prisma';
      export async function a(tx: any) { await tx.transaction.delete({ where: { id: 1 } }); }
      export async function b(tx: any) { await tx.transaction.deleteMany({ where: { loanId: 1 } }); }
      export async function c(tx: any) { await tx.transaction.update({ where: { id: 1 }, data: { amount: 5 } }); }
      export async function d(tx: any) { await tx.transaction.updateMany({ where: { id: 1 }, data: { note: 'x' } }); }
      export async function e(tx: any, data: any) { await tx.transaction.update({ where: { id: 1 }, data }); }
      export async function f(tx: any) { await tx.transaction.upsert({ where: { id: 1 }, create: {}, update: {} }); }
      export async function g(tx: any) { await tx.loan.update({ where: { id: 1 }, data: { transaction: { update: { amount: 1 } } } }); }
      export async function h(tx: any) { await tx.$executeRaw\`DELETE FROM "Transaction" WHERE id = 1\`; }
      export async function i(tx: any) { await tx.$executeRawUnsafe('TRUNCATE "Loan", "Transaction" CASCADE'); }
      export async function j(tx: any) { await tx.transaction.update({ where: { id: 1 }, data: { fromPartner: { connect: { id: 2 } } } }); }
      export async function k(tx: any) { await tx.$executeRaw\`UPDATE "Transaction" SET amount = 1\`; }
      // tx.transaction.delete({ where: { id: 1 } })  <- comment, ignored
      export async function ok(tx: any) { await tx.transaction.create({ data: { amount: 1 } }); await tx.$queryRaw\`SELECT * FROM "Transaction"\`; }`,
  });
  const gate = ledgerGate(files, ['transaction', 'transactions']);
  const fns = gate.violations.map((v) => /^lib\/bad\.ts:\d+ (\w+)\(\)/.exec(v)?.[1] ?? v).sort();
  assert.deepEqual(fns, ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k']);
  assert.match(gate.violations.find((v) => / c\(\)/.test(v)), /protected ledger column\(s\) amount/);
  assert.match(gate.violations.find((v) => / d\(\)/.test(v)), /not in LEDGER_ALLOWLIST/);
  assert.equal(gate.allowed.length, 1);
});

test('ledger gate: app code never deletes ledger entries or changes their money columns', () => {
  const relations = transactionRelationFields();
  assert.ok(relations.includes('transaction') && relations.includes('reverses'), `relation fields to Transaction: ${relations.join(', ')}`);
  const gate = ledgerGate(files, relations);
  for (const a of gate.allowed) console.log(`#   ledger allowlisted: ${a.where} (${a.entry.columns.join(', ')}) - ${a.entry.reason}`);
  assert.deepEqual(gate.violations, [], 'ledger writes: post a reversal / adjustment (lib/ledger) instead; see docs/ledger-rules.md');
  assert.deepEqual(gate.stale, []);
});
