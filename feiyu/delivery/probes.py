"""Fixed adapters passed to system runtimes. No generated code, shell or eval.

Input over stdin contains only the target and arguments. Expected results, plans,
case labels and previous outcomes remain in the parent. No stdout regexes.
"""

# Compile package sources without importing them. The compiler has the same
# read-only mounts as a check, an empty /job, and no project on sys.path.
# Return length-prefixed checked-hash caches, never paths or pickled objects.
BYTECODE = r"""
import json, os, py_compile, sys

out = sys.stdout.buffer
out.write(sys.implementation.cache_tag.encode('ascii') + b'\n')
cache = '/tmp/package.pyc'
for name in json.load(sys.stdin):
    payload = b''
    try:
        py_compile.compile('/adapter/packages/' + name, cfile=cache, doraise=True,
                           invalidation_mode=py_compile.PycInvalidationMode.CHECKED_HASH)
        with open(cache, 'rb') as f:
            payload = f.read()
        os.unlink(cache)
    except py_compile.PyCompileError:
        # The package may include syntax for a different Python version.
        # Let an actual import decide, exactly as for an uncached source.
        pass
    out.write(len(payload).to_bytes(4, 'big'))
    out.write(payload)
"""

PYTHON = r"""
import asyncio, importlib.util, inspect, json, linecache
import errno, os, re, subprocess, sys, unittest
from unittest.mock import NonCallableMock, AsyncMockMixin

spec = json.load(sys.stdin)
shared = frozenset('/job/' + p for p in spec.get('shared', ()))
# Match actual standard-library methods, never a user-defined assert_* name.
mock_checks = frozenset(
    id(fn.__code__) for cls in (NonCallableMock, AsyncMockMixin)
    for name, fn in vars(cls).items()
    if name.startswith('assert_') and inspect.isfunction(fn)
)
out = os.dup(1)
os.dup2(os.open(os.devnull, os.O_WRONLY), 1)
write, dumps = os.write, json.dumps
target = os.path.join('/job', spec['path'])
sys.path.insert(0, '/job')
sys.path.insert(1, os.path.dirname(target))
if os.path.isdir('/adapter/packages/python'):
    sys.path.append('/adapter/packages/python')

def load():
    parent = os.path.dirname(target)
    pieces = [os.path.splitext(os.path.basename(target))[0]]
    while parent != '/job' and os.path.isfile(os.path.join(parent, '__init__.py')):
        pieces.insert(0, os.path.basename(parent))
        parent = os.path.dirname(parent)
    sys.path.insert(0, parent)
    name = '.'.join(pieces)
    if not all(s.isidentifier() for s in pieces) or name in sys.modules:
        name = '_biscuit_subject'
    mod = importlib.util.spec_from_file_location(name, target)
    user = importlib.util.module_from_spec(mod)
    sys.modules[mod.name] = user
    mod.loader.exec_module(user)
    return user

def safe(value, depth=0):
    if depth > 16:
        return False
    if type(value) is list:
        return all(safe(el, depth+1) for el in value)
    if type(value) is dict:
        return all(type(k) is str and safe(v, depth+1) for k,v in value.items())
    return type(value) in (str, bool, int, float, type(None))

def example(mod):
    fn = vars(mod).get(spec['symbol'])
    if not callable(fn):
        return {'problem': 'target'}
    actual = fn(*spec['args'])
    if inspect.isawaitable(actual):
        actual = asyncio.run(actual)
    if not safe(actual):
        return {'problem':'format'}
    return {'actual': actual}

def import_problem(exc):
    path = getattr(exc, 'path', None)
    if isinstance(path, str) and path.startswith('/job/'):
        return 'interface'
    name = getattr(exc, 'name', None)
    if isinstance(name, str) and '.' in name:
        root = sys.modules.get(name.partition('.')[0])
        if str(getattr(root, '__file__', '')).startswith('/job/'):
            return 'module'
    return 'dependency'

class Observed(unittest.TestResult):
    def __init__(self):
        super().__init__()
        self.cases = []
        self.start_count = 0
        self.empty = 0
        self.assertions = 0
        self.unrelated = False
        self.inside = False
        self.inner_process = None
        self.issues = {}
        self.spawn = getattr(subprocess.Popen.__init__, '__code__', None)
        self.helpers = set()
        self.current = None
        self.shared_checks = self.mock_checks = 0

    def record(self, problem, case):
        names = self.issues.setdefault(problem, [])
        if len(names) < 5 and case not in names:
            names.append(case)

    @property
    def nested(self):
        return self.inner_process is not None and getattr(self.inner_process, 'returncode', None) != 0

    def startTest(self, test):
        if len(self.cases) >= 2000:
            raise OverflowError
        super().startTest(test)
        self.cases.append([test.id(), 'passed'])
        self.start_count = self.assertions
        self.inner_process = None
        self.current = test
        # Reused TestCase methods must belong to a class declared in the
        # selected test. A module merely called by the implementation is not
        # evidence. Only unchanged test sources on both sides are eligible.
        if shared and getattr(sys.modules.get(type(test).__module__), '__file__', None) == target:
            self.helpers = {id(fn.__code__) for fn in vars(type(test)).values()
                if inspect.isfunction(fn) and fn.__code__.co_filename in shared}
        self.inside = True
        sys.settrace(self.trace)

    def shared_caller(self, caller):
        if not caller or caller.f_code.co_filename not in shared or not caller.f_code.co_argcount:
            return False
        parent = caller.f_back
        if not parent or parent.f_code.co_filename != target:
            return False
        code = caller.f_code
        instance = caller.f_locals.get(code.co_varnames[0])
        if instance is self.current:
            return id(code) in self.helpers
        # A test can explicitly delegate to another immutable unittest case.
        # Check the receiver and the actual selected method, not just the path.
        if not code.co_name.startswith('test') or not isinstance(instance, unittest.TestCase):
            return False
        method = vars(type(instance)).get(code.co_name)
        return (inspect.isfunction(method) and method.__code__ is code and
                vars(instance).get('_testMethodName') == code.co_name)

    def trace(self, frame, event, arg):
        code = frame.f_code
        if event == 'call':
            if code is self.spawn:
                # Attribute only a failed case. Never collect commands, arguments or environment.
                cmd = frame.f_locals.get('args')
                exe = cmd[0] if isinstance(cmd, (list, tuple)) and cmd else cmd
                if isinstance(exe, (str, bytes, os.PathLike)) and os.path.basename(os.fsdecode(exe)) == 'bwrap':
                    self.inner_process = frame.f_locals.get('self')
            mock = id(code) in mock_checks
            if mock or (code.co_filename == unittest.case.__file__ and (
                code.co_name.startswith('assert') or code.co_name == 'fail')):
                caller = frame.f_back
                helper = caller is not None and caller.f_code.co_filename != target and self.shared_caller(caller)
                if helper or (caller and caller.f_code.co_filename == target):
                    self.assertions += 1
                    self.mock_checks += int(mock)
                    self.shared_checks += int(helper)
            if code.co_filename != target:
                return None
        if event == 'line' and code.co_filename == target:
            if re.match(r'^\s*assert\b', linecache.getline(target, frame.f_lineno)):
                self.assertions += 1
        return self.trace

    def stopTest(self, test):
        sys.settrace(None)
        self.inside = False
        self.current = None
        self.helpers.clear()
        self.inner_process = None
        if self.assertions == self.start_count:
            self.empty += 1
            self.record('no_assert', test.id())
        super().stopTest(test)

    def addSkip(self, test, reason):
        self.record('skipped', test.id())
        super().addSkip(test, reason)

    def addExpectedFailure(self, test, err):
        self.record('skipped', test.id())
        super().addExpectedFailure(test, err)

    def addUnexpectedSuccess(self, test):
        self.record('skipped', test.id())
        super().addUnexpectedSuccess(test)

    def addError(self, test, err):
        self.diagnose(err[1], test.id())
        super().addError(test, err)

    def diagnose(self, error, case):
        issue = 'error'
        if isinstance(error, ImportError):
            issue = import_problem(error)
        elif isinstance(error, OSError) and error.errno in (errno.EFBIG, errno.EMFILE, errno.ENOSPC):
            issue = 'resource'
        elif isinstance(error, subprocess.CalledProcessError):
            cmd = error.cmd
            if (isinstance(cmd, (list, tuple)) and len(cmd) >= 2 and
                    isinstance(cmd[0], str) and os.path.basename(cmd[0]) == 'git' and
                    cmd[1] in ('ls-tree', 'ls-files', 'show', 'rev-parse', 'log', 'diff', 'status')):
                issue = 'metadata'
        self.record('sandbox' if self.nested else issue, case)

    def addFailure(self, test, err):
        self.mark(err)
        super().addFailure(test, err)

    def addSubTest(self, test, sub, err):
        if err is not None:
            self.mark(err)
        super().addSubTest(test, sub, err)

    def mark(self, err):
        if self.nested or not issubclass(err[0], AssertionError):
            self.diagnose(err[1], self.cases[-1][0])
        tb, last = err[2], ''
        while tb:
            src = tb.tb_frame.f_code.co_filename
            if src.startswith('/job/'):
                last = src
            tb = tb.tb_next
        if last != target or not self.inside or not issubclass(err[0], AssertionError):
            self.unrelated = True
            self.record('error', self.cases[-1][0])
        else:
            self.cases[-1][1] = 'failed'

def suite(mod):
    runner = Observed()
    suite = unittest.TestLoader().loadTestsFromModule(mod)
    suite.run(runner)
    skipped = len(runner.skipped)+len(runner.expectedFailures)+len(runner.unexpectedSuccesses)
    issue = ''
    if runner.errors or runner.unrelated or 'sandbox' in runner.issues:
        kinds = ('sandbox','metadata','resource','module','interface','dependency')
        issue = next((k for k in kinds if k in runner.issues), 'error')
    elif skipped:
        issue = 'skipped'
    elif not runner.cases:
        issue = 'empty'
    elif runner.empty:
        issue = 'no_assert'
    elif runner.shouldStop or len(runner.cases) != runner.testsRun:
        issue = 'incomplete'
    return dict(cases=runner.cases, assertions=runner.assertions, skipped=skipped,
                without_assertion=runner.empty,
                shared_checks=runner.shared_checks, mock_checks=runner.mock_checks,
                problem=issue, affected=runner.issues.get(issue, []))

try:
    if not os.path.isfile(target):
        result = {'problem':'target'}
    else:
        result = (example if spec['kind'] == 'example' else suite)(load())
except ImportError as exc:
    result = {'problem':import_problem(exc)}
except BaseException:
    result = {'problem':'error'}

try:
    encoded = dumps(result, allow_nan=False, ensure_ascii=True, separators=(',',':')).encode()
except BaseException:
    encoded = b'{"problem":"format"}'
write(out, encoded)
"""

_NODE_IMPORT = r"""
function importProblem(e) {
  if (['ERR_MODULE_NOT_FOUND','MODULE_NOT_FOUND','ERR_PACKAGE_PATH_NOT_EXPORTED'].includes(e?.code)) {
    if (String(e.url || '').startsWith('file:///job/') ||
        /^Cannot find module ['"](?:\.{1,2}\/|\/job\/)/.test(e.message)) return 'module';
    return 'dependency';
  }
  if (e?.name === 'SyntaxError' && /does not provide an export named|Named export .* not found/.test(e.message))
    return 'interface';
  return '';
}
"""

# This preload runs only in the child Node spawns for node:test. Count calls to
# the public assertion API, including ESM named imports, without changing results.
COUNT_JS = _NODE_IMPORT + r"""
// node:test loads us before project code. Keep the exclusive-write receipt
// private to this test process, even when a test starts another Node runtime.
const receipt = process.env.BISCUIT_COUNTER;
delete process.env.BISCUIT_COUNTER;
if (process.env.NODE_OPTIONS === '--require=/adapter/counter.cjs') delete process.env.NODE_OPTIONS;
if (!receipt || !require('node:worker_threads').isMainThread) return;
const fs = require('node:fs');
const strict = require('node:assert/strict'), loose = require('node:assert');
const {beforeEach, afterEach} = require('node:test');
const current = require('node:url').pathToFileURL(process.argv[1]).href + ':';
const local = line => line.includes('/job/');
const belongs = line => line.includes(current) || line.includes(process.argv[1] + ':');
const wrap = fn => new Proxy(fn, {apply(target, self, args) {
  // A check inside the code being tested does not count as a test assertion.
  const call = String(new Error().stack).split('\n').find(local);
  if (call && belongs(call)) count++;
  return Reflect.apply(target, self, args);
}});
let count = 0, observed = 0, empty = 0, active = false, start = 0, ambiguous = false;
const affected = [];
process.on('uncaughtExceptionMonitor', (e) => {
  // Some node:test versions abort module loading before exit listeners run.
  // Save only a diagnostic tag. It cannot substitute for the assertion receipt.
  const issue = importProblem(e);
  if (issue) {
    try { fs.writeFileSync(receipt + '.diagnosis', issue, {flag:'wx'}); } catch {}
  }
});
beforeEach(() => {
  if (active) ambiguous = true;
  active = true;
  start = count;
});
afterEach((context) => {
  if (!active) ambiguous = true;
  active = false;
  observed++;
  if (count === start) {
    empty++;
    if (affected.length < 5) affected.push(context.name);
  }
});
for (const mod of new Set([strict, loose])) {
  for (const key of Object.keys(mod)) {
    if (/^(?:ok|fail|ifError|(?:not)?(?:deep)?(?:strict)?equal|throws|doesNotThrow|rejects|doesNotReject|match|doesNotMatch|partialDeepStrictEqual)$/i.test(key)
        && typeof mod[key] === 'function') mod[key] = wrap(mod[key]);
  }
}
require('node:module').syncBuiltinESMExports();
process.once('exit', () => fs.writeFileSync(receipt,
  JSON.stringify({count,observed,empty,ambiguous,affected}), {flag:'wx'}));
"""

NODE = _NODE_IMPORT + r"""
const fs = require('node:fs'), crypto = require('node:crypto');
const {pathToFileURL} = require('node:url');
const {run} = require('node:test');
const spec = JSON.parse(fs.readFileSync(0, 'utf8'));
const file = '/job/' + spec.path;
const write = fs.writeSync.bind(fs,1);
const stringify = JSON.stringify;
process.stdout.write = () => true;

function safe(x, depth=0) {
  if (depth > 16) return false;
  if (x === null || typeof x === 'string' || typeof x === 'boolean') return true;
  if (typeof x === 'number') return Number.isFinite(x) && Math.abs(x) <= Number.MAX_SAFE_INTEGER;
  if (typeof x !== 'object' || Object.getOwnPropertySymbols(x).length) return false;
  if (Array.isArray(x)) return x.length === Object.keys(x).length &&
    Array.from(x).every(v => safe(v,depth+1));
  return [Object.prototype, null].includes(Object.getPrototypeOf(x)) &&
    Reflect.ownKeys(x).length === Object.keys(x).length &&
    Object.values(x).every(v => safe(v,depth+1));
}

async function example() {
  const mod = await import(pathToFileURL(file).href);
  const key = spec.symbol;
  const owner = Object.hasOwn(mod, key) ? mod : mod.default;
  if (!owner || !Object.hasOwn(owner,key) || typeof owner[key] !== 'function')
    return {problem:'target'};
  const actual = await owner[key](...spec.args);
  return safe(actual) ? {actual} : {problem:'format'};
}

function suite() {
  const counter = '/tmp/observed-' + crypto.randomUUID();
  process.env.NODE_OPTIONS = '--require=/adapter/counter.cjs';
  process.env.BISCUIT_COUNTER = counter;
  return new Promise((resolve,reject) => {
    const cases = [], skippedNames = [];
    let issue = '', summary = null;
    const runner = run({files:[file],concurrency:1});
    function observe(e,fail) {
      const err = e.details?.error;
      if (e.details?.type === 'suite' || err?.failureType === 'subtestsFailed') return;
      const origin = String(err?.cause?.stack || '').split('\n')
        .find(line => /^\s+at /.test(line) && line.includes('/job/'));
      if (fail && (err?.failureType !== 'testCodeFailure' || err.cause?.code !== 'ERR_ASSERTION' ||
          !origin || !(origin.includes(pathToFileURL(file).href + ':') || origin.includes(file + ':')))) {
        issue = importProblem(err?.cause) || 'error';
        return;
      }
      if (e.name === file && e.line === 1 && e.column === 1 && !e.entryFile) return;
      if (e.skip || e.todo) {
        if (skippedNames.length < 5) skippedNames.push(e.name);
        return;
      }
      if (cases.length >= 2000) {issue='incomplete';return;}
      cases.push([stringify([e.name,e.nesting,e.line,e.column]),fail?'failed':'passed']);
    }
    runner.on('test:pass', e => observe(e,false));
    runner.on('test:fail', e => observe(e,true));
    runner.on('test:summary', e => { if (!e.file) summary=e; });
    runner.on('error',reject);
    runner.on('end',() => {
      const counts = summary?.counts;
      const failed = cases.filter(row=>row[1]==='failed').length;
      let observation = {};
      try { observation = JSON.parse(fs.readFileSync(counter,'utf8')); } catch {}
      const assertions = observation.count || 0;
      const skipped = (counts?.skipped||0) + (counts?.todo||0);
      if (!issue) {
        if (!counts || counts.cancelled) issue='incomplete';
        else if (skipped) issue='skipped';
        else if (!cases.length) issue='empty';
        else if (counts.tests !== cases.length || counts.failed !== failed ||
            summary.success !== (failed===0)) issue='incomplete';
        else if (observation.ambiguous || observation.observed !== cases.length) issue='incomplete';
        else if (observation.empty || !Number.isSafeInteger(assertions) || assertions < cases.length) issue='no_assert';
      }
      if (issue === 'error') {
        try {
          const tag = fs.readFileSync(counter + '.diagnosis','utf8');
          if (['dependency','module','interface'].includes(tag)) issue = tag;
        } catch {}
      }
      const affected = issue === 'no_assert' ? observation.affected : issue === 'skipped' ? skippedNames : [];
      resolve({cases,assertions,skipped,problem:issue,affected,without_assertion:observation.empty});
    });
    runner.resume();
  });
}

(async () => {
  try {
    if (!fs.existsSync(file)) return {problem:'target'};
    return await (spec.kind === 'suite' ? suite() : example());
  } catch (e) {
    return {problem:importProblem(e) || 'error'};
  }
})().then(r => write(stringify(r)));
"""
