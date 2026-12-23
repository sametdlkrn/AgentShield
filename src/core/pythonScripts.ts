/**
 * Loaded by every Python process the commands start, as `sitecustomize`. It notes which places in the changed files
 * run, by the exact position of each instruction. The code itself stays as it is, and a coverage tool can run next to it.
 * Needs `job.json` beside it: record, files (path to number), tests (paths).
 */
export const PYTHON_LISTENER = String.raw`
import sys

def _agentshield():
    import dis, io, json, os, types
    here = os.path.dirname(os.path.abspath(__file__))
    with io.open(os.path.join(here, "job.json"), encoding="utf-8") as source:
        job = json.load(source)
    open_file, realpath, normcase = io.open, os.path.realpath, os.path.normcase
    record = job["record"]
    full = lambda name: normcase(realpath(name))
    files = {full(name): number for name, number in job["files"].items()}
    tests = {full(name) for name in job["tests"]}
    written, numbers = set(), {}

    def write(*parts):
        line = json.dumps(parts)
        if line not in written:
            written.add(line)
            try:
                with open_file(record, "a", encoding="utf-8") as out:
                    out.write(line + "\n")
            except Exception:
                pass

    def number_of(code):
        name = code.co_filename
        if name not in numbers:
            try:
                path = full(name)
            except Exception:
                path = None
            numbers[name] = files.get(path)
            if path in tests:
                write("test", sys.executable, list(sys.version_info[:2]))
        return numbers[name]

    def describe(code):
        """Position of each instruction, and what each conditional jump means when it is taken."""
        positions = list(code.co_positions())
        jumps, passed, last = {}, {}, None
        for item in dis.get_instructions(code):
            name = item.opname
            if "JUMP" in name and "_IF_" in name:
                kind = "not none" if name.endswith("NOT_NONE") else "none" if name.endswith("NONE") else "false" if "FALSE" in name else "true"
                jumps[item.offset] = (item.argval, kind)
                last = item.offset
            elif name == "NOT_TAKEN" and last is not None:
                # Python 3.14 reports this instruction reliably, but not always the jump it follows.
                passed[item.offset] = last
        return positions, jumps, passed

    opposite = {"true": "false", "false": "true", "none": "not none", "not none": "none"}

    def ran(number, info, offset):
        position = info[0][offset // 2]
        if None not in position:
            write("ran", number, position)
        if offset in info[2]:
            went(number, info, info[2][offset], None)

    def went(number, info, offset, destination):
        jump = info[1].get(offset)
        if jump:
            position = info[0][offset // 2]
            if None not in position:
                write("went", number, position, jump[1] if destination == jump[0] else opposite[jump[1]])

    if sys.version_info >= (3, 12):
        monitoring = sys.monitoring
        tool = next((item for item in (4, 3, 1, 2, 0) if monitoring.get_tool(item) is None), None)
        if tool is None:
            write("blocked")
            return
        monitoring.use_tool_id(tool, "agentshield")
        events = monitoring.events
        known = {}

        def on_instruction(code, offset):
            entry = known.get(code)
            if entry:
                ran(entry[0], entry[1], offset)
            return monitoring.DISABLE

        def on_branch(code, offset, destination):
            entry = known.get(code)
            if entry:
                went(entry[0], entry[1], offset, destination)

        wanted = events.INSTRUCTION
        monitoring.register_callback(tool, events.INSTRUCTION, on_instruction)
        for name in ("BRANCH_LEFT", "BRANCH_RIGHT") if hasattr(events, "BRANCH_LEFT") else ("BRANCH",):
            event = getattr(events, name)
            wanted |= event
            monitoring.register_callback(tool, event, on_branch)

        def watch(code):
            number = number_of(code)
            if number is None or code in known:
                return
            known[code] = (number, describe(code))
            monitoring.set_local_events(tool, code, wanted)
            for item in code.co_consts:
                if isinstance(item, types.CodeType):
                    watch(item)
    else:
        import threading
        known = {}

        def watch(code):
            number_of(code)

        def trace(frame, event, argument):
            code = frame.f_code
            number = number_of(code)
            if number is None:
                return None
            if code not in known:
                known[code] = describe(code)
            info = known[code]
            frame.f_trace_opcodes = True
            frame.f_trace_lines = False
            last = [None]

            def local(frame, event, argument):
                if event == "opcode":
                    offset = frame.f_lasti
                    if last[0] is not None:
                        went(number, info, last[0], offset)
                    ran(number, info, offset)
                    last[0] = offset
                return local
            return local

        sys.settrace(trace)
        threading.settrace(trace)

    started = [False]

    def audit(event, arguments):
        if event == "exec" and arguments and isinstance(arguments[0], types.CodeType):
            watch(arguments[0])
        elif event == "sys.settrace" and started[0] and sys.version_info < (3, 12):
            write("blocked")

    sys.addaudithook(audit)
    started[0] = True

if sys.version_info >= (3, 11):
    try:
        _agentshield()
    except Exception:
        pass
else:
    try:
        import io, json, os
        with io.open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "job.json"), encoding="utf-8") as source:
            record = json.load(source)["record"]
        with io.open(record, "a", encoding="utf-8") as out:
            out.write(json.dumps(["old", list(sys.version_info[:2])]) + "\n")
    except Exception:
        pass

# This file stands in front of a sitecustomize the environment may have, so that one is loaded now.
def _pass_on():
    import os
    here = os.path.dirname(os.path.abspath(__file__))
    sys.path[:] = [item for item in sys.path if os.path.abspath(item or ".") != here]
    own = sys.modules.pop("sitecustomize", None)
    try:
        import sitecustomize
    except ImportError:
        pass
    finally:
        sys.modules.setdefault("sitecustomize", own)

_pass_on()
`;

/**
 * Reads the changed files with Python's own parser. Prints which changed places did not run, or which packages the
 * files import and whether the project lists them. The first argument is a job file.
 */
export const PYTHON_READER = String.raw`
import ast, io, json, re, sys, types

with io.open(sys.argv[1], encoding="utf-8") as source:
    job = json.load(source)

FUNCTIONS = (ast.FunctionDef, ast.AsyncFunctionDef)
SCOPES = FUNCTIONS + (ast.Lambda,)
COMPREHENSIONS = (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)

def start(node):
    decorators = getattr(node, "decorator_list", None)
    first = decorators[0] if decorators else node
    return (first.lineno, first.col_offset)

def end(node):
    return (node.end_lineno, node.end_col_offset)

def shorten(text):
    line = " ".join(text.split())
    return line[:77] + "..." if len(line) > 80 else line


class File:
    def __init__(self, item, records):
        with io.open(item["path"], encoding="utf-8-sig", newline=None) as source:
            self.source = source.read()
        self.lines = self.source.split("\n")
        self.changed = {line for line in item["lines"] if line <= len(self.lines) and re.match(r"\s*[^\s#)\]}]", self.lines[line - 1])}
        self.tree = ast.parse(self.source)
        self.possible = []
        self.collect(compile(self.source, "file", "exec", dont_inherit=True))
        self.ran_at = [((p[0], p[2]), (p[1], p[3])) for kind, p, *_ in records if kind == "ran"]
        self.went = {}
        for kind, position, *rest in records:
            if kind == "went":
                self.went.setdefault(((position[0], position[2]), (position[1], position[3])), set()).add(rest[0])
        self.places = []

    def collect(self, code):
        for position in code.co_positions():
            if None not in position:
                self.possible.append(((position[0], position[2]), (position[1], position[3])))
        for item in code.co_consts:
            if isinstance(item, types.CodeType):
                self.collect(item)

    def within(self, spots, first, last):
        return any(first <= spot[0] and spot[1] <= last for spot in spots)

    def ran(self, first, last=None):
        if last is None:
            first, last = start(first), end(first)
        return self.within(self.ran_at, first, last)

    def can_run(self, node):
        return self.within(self.possible, start(node), end(node))

    def changed_in(self, first, last):
        return sorted(line for line in self.changed if first <= line <= last)

    def touches(self, node):
        return bool(self.changed_in(start(node)[0], node.end_lineno))

    def text(self, node):
        return '"' + shorten(ast.get_source_segment(self.source, node) or "") + '"'

    def add(self, first, last, whole, detail):
        self.places.append({"startLine": first, "endLine": last, "wholeLine": whole, "detail": detail})

    def saw(self, node, wanted, near=()):
        """
        Whether a condition was seen to be true, or false. Unknown counts as seen. Some Python versions note a short
        condition at the place of the expression around or before it.
        """
        if isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.Not):
            return self.saw(node.operand, not wanted, near)
        if isinstance(node, ast.BoolOp):
            if isinstance(node.op, ast.And) == wanted:
                return self.saw(node.values[-1], wanted, (node, node.values[-2])) and self.ran(node.values[-1])
            return any(self.saw(value, wanted, (node, node.values[index - 1]) if index else (node,)) for index, value in enumerate(node.values))
        seen = next((spots for item in (node, *near) for spots in [self.went.get((start(item), end(item)))] if spots), None)
        if not seen:
            return True
        if isinstance(node, ast.Compare) and isinstance(node.ops[0], (ast.Is, ast.IsNot)):
            negated = isinstance(node.ops[0], ast.IsNot)
            if ("not none" if negated == wanted else "none") in seen:
                return True
        return ("true" if wanted else "false") in seen

    def condition(self, test, outcomes, near=()):
        """Each outcome of a changed condition must have happened. Outcomes listed elsewhere are left out."""
        if isinstance(test, ast.Constant) or not self.touches(test):
            return
        for wanted in outcomes:
            if not self.saw(test, wanted, near):
                self.add(test.lineno, test.lineno, False, "%s was never %s" % (self.text(test), "true" if wanted else "false"))

    def expression(self, node):
        """Parts of an expression that were left out although the rest ran."""
        if node is None or not self.touches(node):
            return
        if isinstance(node, ast.Lambda):
            if self.can_run(node.body) and not self.ran(node.body):
                self.add(node.body.lineno, node.body.end_lineno, False, shorten(self.text(node.body)[1:-1]))
            else:
                self.expression(node.body)
            return
        if isinstance(node, ast.IfExp):
            for value, wanted in ((node.body, True), (node.orelse, False)):
                if not self.saw(node.test, wanted) or (self.can_run(value) and not self.ran(value) and not isinstance(value, ast.Constant)):
                    if self.touches(value) or self.touches(node.test):
                        self.add(value.lineno, value.end_lineno, False, shorten(self.text(value)[1:-1]))
                else:
                    self.expression(value)
            self.expression(node.test)
            return
        if isinstance(node, ast.BoolOp):
            self.expression(node.values[0])
            for value in node.values[1:]:
                if self.can_run(value) and not self.ran(value):
                    self.add(value.lineno, value.end_lineno, False, self.text(value) + " was never reached")
                    break
                self.expression(value)
            return
        if isinstance(node, COMPREHENSIONS):
            for generator in node.generators:
                for test in generator.ifs:
                    self.condition(test, (True, False), (node.key if isinstance(node, ast.DictComp) else node.elt,))
        for child in ast.iter_child_nodes(node):
            if isinstance(child, ast.expr):
                self.expression(child)
            elif isinstance(child, (ast.comprehension, ast.keyword, ast.FormattedValue)):
                for part in ast.iter_child_nodes(child):
                    if isinstance(part, ast.expr):
                        self.expression(part)

    def missed(self, first, last):
        lines = self.changed_in(first, last)
        if lines:
            self.add(lines[0], lines[-1], True, shorten(self.lines[lines[0] - 1]))

    def entered(self, body):
        return self.ran(start(body[0]), end(body[-1]))

    def block(self, statements):
        for node in statements:
            self.statement(node)

    def statement(self, node):
        first = start(node)[0]
        if not self.changed_in(first, node.end_lineno) or not self.can_run(node):
            return
        if not self.ran(node):
            self.missed(first, node.end_lineno)
            return
        blocks = [getattr(node, name, None) or [] for name in ("body", "orelse", "finalbody")]
        if isinstance(node, FUNCTIONS):
            code = [item for item in node.body if not (isinstance(item, ast.Expr) and isinstance(item.value, ast.Constant))]
            if code and not self.entered(code):
                self.missed(first, node.end_lineno)
                return
        elif isinstance(node, (ast.If, ast.While)):
            if isinstance(node.test, ast.Name) and node.test.id == "TYPE_CHECKING" or isinstance(node.test, ast.Attribute) and node.test.attr == "TYPE_CHECKING":
                return
            # A branch with changed lines of its own is listed below.
            listed = [bool(block) and bool(self.changed_in(start(block[0])[0], block[-1].end_lineno)) and not self.entered(block) for block in blocks[:2]]
            self.condition(node.test, [wanted for wanted, skip in ((True, listed[0]), (False, listed[1])) if not skip])
        elif isinstance(node, (ast.For, ast.AsyncFor)):
            if self.touches(node.iter) and not self.entered(node.body) and not self.changed_in(start(node.body[0])[0], node.body[-1].end_lineno):
                self.add(node.lineno, node.lineno, False, "the loop over %s was never entered" % self.text(node.iter))
        for value in ast.iter_child_nodes(node):
            if isinstance(value, ast.expr):
                self.expression(value)
            elif isinstance(value, ast.withitem):
                self.expression(value.context_expr)
        for block in blocks:
            self.block(block)
        for part in list(getattr(node, "handlers", [])) + list(getattr(node, "cases", [])):
            head = part.lineno if hasattr(part, "lineno") else part.pattern.lineno
            if self.entered(part.body):
                self.block(part.body)
            else:
                self.missed(head, part.body[-1].end_lineno)

    def unrun(self):
        self.block(self.tree.body)
        merged = []
        for place in sorted(self.places, key=lambda item: (item["startLine"], item["wholeLine"])):
            last = merged[-1] if merged else None
            between = last and self.changed_in(last["endLine"] + 1, place["startLine"] - 1)
            if last and last["wholeLine"] and place["wholeLine"] and not between and place["startLine"] - last["endLine"] <= 3:
                last["endLine"] = max(last["endLine"], place["endLine"])
            elif place not in merged:
                merged.append(place)
        return merged


def unrun_places():
    records = {}
    with io.open(job["record"], encoding="utf-8") as source:
        for line in source:
            item = json.loads(line)
            if item[0] in ("ran", "went"):
                records.setdefault(item[1], []).append([item[0]] + item[2:])
    result = []
    for item in job["files"]:
        try:
            result.append({"places": File(item, records.get(item["number"], [])).unrun()})
        except (SyntaxError, ValueError) as error:
            result.append({"error": str(error)})
    return result


def imports_of(tree):
    """Top-level names a file imports, without those it can do without or needs only for type checks."""
    found = []

    def visit(node, optional):
        if isinstance(node, ast.Import):
            found.extend((item.name.split(".")[0], node.lineno, optional) for item in node.names)
        elif isinstance(node, ast.ImportFrom) and not node.level and node.module:
            found.append((node.module.split(".")[0], node.lineno, optional))
        elif isinstance(node, ast.Try):
            caught = " ".join(ast.dump(item.type) if item.type else "Exception" for item in node.handlers)
            for child in node.body:
                visit(child, optional or bool(re.search("ImportError|ModuleNotFoundError|'Exception'|^Exception", caught)))
            for child in node.handlers + node.orelse + node.finalbody:
                visit(child, optional)
        elif isinstance(node, ast.If) and "TYPE_CHECKING" in ast.dump(node.test):
            for child in node.orelse:
                visit(child, optional)
        else:
            for child in ast.iter_child_nodes(node):
                visit(child, optional)

    visit(tree, False)
    return found

def normal(name):
    return re.sub(r"[-_.]+", "-", name).lower()

def undeclared_imports():
    from importlib import metadata
    listed = normal(job["manifests"])
    is_listed = lambda name: re.search(r"(?<![a-z0-9-])" + re.escape(normal(name)) + r"(?![a-z0-9]|-[a-z])", listed) is not None
    providers = metadata.packages_distributions()
    needs = {}
    for item in metadata.distributions():
        name = item.metadata["Name"]
        if name:
            needs[normal(name)] = [normal(re.match(r"[\w.-]+", need).group()) for need in item.requires or [] if not re.search(r"extra\s*==", need)]
    available, waiting = set(), [name for name in needs if is_listed(name)]
    while waiting:
        name = waiting.pop()
        if name not in available:
            available.add(name)
            waiting.extend(needs.get(name, []))
    known = set(job["known"]) | set(sys.stdlib_module_names) | set(sys.builtin_module_names) | {"__future__"}
    result, seen = [], set()
    for item in job["files"]:
        try:
            with io.open(item["path"], encoding="utf-8-sig") as source:
                tree = ast.parse(source.read())
        except (SyntaxError, ValueError):
            continue
        for name, line, optional in imports_of(tree):
            if name in known or name in seen or optional:
                continue
            seen.add(name)
            packages = sorted(set(providers.get(name, [])))
            if not (any(normal(package) in available for package in packages) or is_listed(name)):
                result.append({"module": name, "packages": packages, "file": item["file"], "line": line})
    return result

print(json.dumps(unrun_places() if job["kind"] == "unrun" else undeclared_imports()))
`;
