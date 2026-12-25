import os from "node:os";
import path from "node:path";

/** `ps` is PowerShell, `cmd` the text after "cmd /c". */
export type Shell = "sh" | "ps" | "cmd";

/** A file that a command names as something it changes. Paths are absolute. */
export interface ShellChange {
  how: "write" | "create" | "delete" | "copy";
  path: string;
  /** Only for "copy": the files that go to `path`, which may be a folder. Undefined where a name is not known. */
  sources?: (string | undefined)[];
}

/** One argument. `text` is undefined when its value is only known once the command runs, as with "$name" or "*.js". */
interface Word {
  text?: string;
  /** As it stands in the command. */
  raw?: string;
  /** Follows a comma, so in PowerShell it belongs to the same list as the word before. */
  listed?: boolean;
}

/** The folder a command runs in. Undefined after a "cd" to a place that is not known beforehand. */
interface Place { folder?: string }

const isStatic = (word: Word | undefined): word is Word & { text: string } => word?.text !== undefined;

/** Words that may stand before the command itself. */
const PREFIXES = new Set(["if", "then", "elif", "else", "while", "until", "do", "!", "{", "sudo", "env", "command", "exec", "time", "nohup"]);

/** Reads the parameters of a PowerShell command. Only a few names are switches; every other one takes a value. */
function readParameters(words: Word[]): { named: (name: string) => Word[] | undefined; has: (name: string) => boolean; positional: Word[][] } {
  const switches = ["recurse", "force", "append", "nonewline", "confirm", "verbose", "passthru", "whatif"];
  const named = new Map<string, Word[]>();
  const positional: Word[][] = [];
  let current: Word[] | undefined;
  for (const word of words) {
    // The value of "-Confirm:$false" is not known, but its name is.
    const option = /^-([a-z]+)(?::(.*))?$/i.exec(word.text ?? /^-[a-z]+:/i.exec(word.raw ?? "")?.[0] ?? "");
    if (option) {
      const name = option[1].toLowerCase();
      const joined = option[2] !== undefined;
      current = joined ? [{ text: option[2] || undefined }] : [];
      named.set(name, current);
      if (joined || switches.some((item) => item.startsWith(name))) current = undefined;
    } else if (word.listed && (current ?? positional[positional.length - 1])) {
      (current ?? positional[positional.length - 1]).push(word);
    } else if (current && !current.length) {
      current.push(word);
    } else {
      current = undefined;
      positional.push([word]);
    }
  }
  // PowerShell accepts the start of a name.
  const find = (name: string) => [...named].find(([given]) => given.length > 1 && name.startsWith(given))?.[1];
  return { named: find, has: (name) => find(name) !== undefined, positional };
}

/** Splits options from other arguments, as the usual Unix tools do. */
function readArguments(words: Word[]): { options: string[]; positional: Word[] } {
  const end = words.findIndex((word) => word.text === "--");
  const before = end === -1 ? words : words.slice(0, end);
  const isOption = (word: Word) => /^-./.test(word.text ?? "");
  return {
    options: before.filter(isOption).map((word) => word.text!),
    positional: [...before.filter((word) => !isOption(word)), ...(end === -1 ? [] : words.slice(end + 1))]
  };
}

class Reader {
  readonly changes: ShellChange[] = [];
  private at = 0;
  private hereDocuments: { end: string; indented: boolean }[] = [];

  constructor(private readonly text: string, private readonly shell: Shell) {}

  /** Reads commands up to `end`, or to the end of the text. */
  read(place: Place, end?: ")" | "}"): void {
    let words: Word[] = [];
    const finish = () => {
      this.command(words, place);
      words = [];
    };
    for (;;) {
      this.skipBlanks();
      const rest = this.text.slice(this.at, this.at + 3);
      const char = rest[0];
      if (char === undefined) {
        if (end) throw new Error("The command is not complete.");
        return finish();
      }
      if (char === end) {
        this.at += 1;
        return finish();
      }
      if (char === "\n") {
        this.at += 1;
        this.skipHereDocuments();
        finish();
      } else if (this.shell === "ps" && rest.startsWith("<#")) {
        this.skipPast("#>");
      } else if (char === "#" && this.shell !== "cmd") {
        while (this.at < this.text.length && this.text[this.at] !== "\n") this.at += 1;
      } else if (this.shell === "sh" && !words.length && rest.startsWith("((")) {
        this.skipPast("))");
      } else if (this.shell === "sh" && !words.length && /^\[\[\s/.test(rest)) {
        // ">" compares here.
        this.skipPast("]]");
      } else if (char === ">" || (this.shell === "sh" && rest.startsWith("&>"))) {
        this.output(place, words);
      } else if (char === "<") {
        this.input(place, words);
      } else if (char === "(") {
        this.at += 1;
        // A subshell keeps its "cd" to itself.
        this.read(this.shell === "sh" ? { ...place } : place, ")");
        words.push({});
      } else if (char === "{" && this.shell === "ps") {
        this.at += 1;
        this.read(place, "}");
        words.push({});
      } else if (";|&)".includes(char) || (char === "}" && this.shell === "ps")) {
        this.at += 1;
        finish();
      } else if (char === "," && this.shell === "ps") {
        this.at += 1;
        this.skipBlanks();
        if (!/[\s;|&(){}<>,]/.test(this.text[this.at] ?? ";")) words.push({ ...this.word(place), listed: true });
      } else {
        const start = this.at;
        const word = this.word(place);
        // The number in "2>file", and the star in PowerShell's "*>file".
        const stream = /^(?:\d+|\*)$/.test(this.text.slice(start, this.at)) && this.text[this.at] === ">";
        if (!stream) words.push(word);
      }
    }
  }

  private skipBlanks(): void {
    for (;;) {
      const char = this.text[this.at];
      const continued = char === this.escape && /^\r?\n/.exec(this.text.slice(this.at + 1, this.at + 3));
      if (char === " " || char === "\t" || char === "\r") this.at += 1;
      else if (continued) this.at += 1 + continued[0].length;
      else return;
    }
  }

  private get escape(): string {
    return { sh: "\\", ps: "`", cmd: "^" }[this.shell];
  }

  private skipPast(mark: string): void {
    const found = this.text.indexOf(mark, this.at);
    if (found === -1) throw new Error("The command is not complete.");
    this.at = found + mark.length;
  }

  private skipHereDocuments(): void {
    for (const { end, indented } of this.hereDocuments) {
      for (;;) {
        if (this.at >= this.text.length) break;
        const stop = this.text.indexOf("\n", this.at);
        const line = this.text.slice(this.at, stop === -1 ? undefined : stop).replace(/\r$/, "");
        this.at = stop === -1 ? this.text.length : stop + 1;
        if ((indented ? line.replace(/^\t+/, "") : line) === end) break;
      }
    }
    this.hereDocuments = [];
  }

  private output(place: Place, words: Word[]): void {
    this.at += /^&?>[>|]?/.exec(this.text.slice(this.at, this.at + 3))![0].length;
    if (this.text[this.at] === "(") {
      // ">(command)" stands for a file that the command reads.
      this.at += 1;
      this.read({ ...place }, ")");
      words.push({});
      return;
    }
    const copies = this.text[this.at] === "&";
    if (copies) this.at += 1;
    this.skipBlanks();
    const target = this.word(place);
    // "2>&1" only joins two streams.
    if (!(copies && /^(\d+|-)$/.test(target.text ?? ""))) this.add("write", target, place);
  }

  private input(place: Place, words: Word[]): void {
    const mark = /^<(?:<<|<-|<|&|>|\()?/.exec(this.text.slice(this.at, this.at + 3))![0];
    this.at += mark.length;
    if (mark === "<(") {
      this.read({ ...place }, ")");
      words.push({});
      return;
    }
    this.skipBlanks();
    const start = this.at;
    const word = this.word(place);
    if (mark === "<<" || mark === "<<-") {
      this.hereDocuments.push({ end: this.text.slice(start, this.at).replace(/["'\\]/g, ""), indented: mark === "<<-" });
    }
  }

  private word(place: Place): Word {
    const start = this.at;
    let text = "";
    let known = true;
    for (;;) {
      const char = this.text[this.at];
      if (char === undefined || /[\s;|&()<>]/.test(char) || (this.shell === "ps" && /[{},]/.test(char))) break;
      if (this.shell === "ps" && this.at === start) {
        const block = /^@(['"])[ \t]*\r?\n/.exec(this.text.slice(this.at, this.at + 40));
        if (block) {
          this.skipPast(`\n${block[1]}@`);
          return {};
        }
        // Codex often writes files this way on Windows.
        const call = /^\[(?:System\.)?IO\.File\]::(?:Write|Append)All\w+\(\s*(?:'([^']*)'|"([^"$`]*)")\s*,/i.exec(this.text.slice(this.at, this.at + 1000));
        if (call) this.add("write", { text: call[1] ?? call[2] }, place);
      }
      this.at += 1;
      if (char === this.escape) {
        const next = /^(?:\r?\n|[^])?/.exec(this.text.slice(this.at, this.at + 2))![0];
        text += next.endsWith("\n") ? "" : next;
        this.at += next.length;
      } else if (char === "'" && this.shell !== "cmd") {
        const quoted = (this.shell === "ps" ? /(?:[^']|'')*'/y : /[^']*'/y);
        quoted.lastIndex = this.at;
        const found = quoted.exec(this.text);
        if (!found) throw new Error("The command is not complete.");
        this.at += found[0].length;
        text += found[0].slice(0, -1).replace(/''/g, "'");
      } else if (char === "\"") {
        const quoted = this.quoted(place);
        if (quoted === undefined) known = false;
        text += quoted ?? "";
      } else if ((char === "$" && this.shell !== "cmd") || (char === "`" && this.shell === "sh")) {
        known = this.expansion(char, place) && known;
        text += char;
      } else {
        if (/[*?[]/.test(char) || (this.shell === "sh" && char === "{")) known = false;
        text += char;
      }
    }
    if (this.at === start) {
      // Nothing that belongs to a word stands here, as after a lone ">".
      return {};
    }
    // PowerShell reads patterns inside quotes too.
    const raw = this.text.slice(start, this.at);
    if (this.shell === "sh" && raw === "{") return { text, raw };
    if ((this.shell === "ps" && (/[*?[]/.test(text) || raw === "@")) || (this.shell === "cmd" && text.includes("%"))) known = false;
    if (/^~(?![^\\/])/.test(raw)) text = os.homedir() + text.slice(1);
    return known ? { text, raw } : { raw };
  }

  /** The text up to the closing quote, or undefined when a part of it is not known beforehand. */
  private quoted(place: Place): string | undefined {
    let text = "";
    let known = true;
    for (;;) {
      const char = this.text[this.at];
      const next = this.text[this.at + 1];
      if (char === undefined) throw new Error("The command is not complete.");
      this.at += 1;
      if (char === "\"") {
        if (this.shell !== "ps" || next !== "\"") return known ? text : undefined;
        this.at += 1;
        text += char;
      } else if (char === this.escape && (this.shell === "ps" || (this.shell === "sh" && /[$`"\\\n]/.test(next ?? "")))) {
        this.at += 1;
        text += next === "\n" ? "" : next ?? "";
      } else if ((char === "$" && next !== "\"" && this.shell !== "cmd") || (char === "`" && this.shell === "sh")) {
        known = this.expansion(char, place) && known;
        text += char;
      } else {
        text += char;
      }
    }
  }

  /** Skips what follows "$" or a backtick. False when a value takes its place, true for a plain "$". */
  private expansion(char: string, place: Place): boolean {
    const rest = this.text.slice(this.at, this.at + 2);
    if (char === "`") {
      this.skipPast("`");
    } else if (this.shell === "sh" && rest === "((") {
      this.skipPast("))");
    } else if (rest[0] === "(") {
      this.at += 1;
      this.read(this.shell === "sh" ? { ...place } : place, ")");
    } else if (rest[0] === "{") {
      this.skipPast("}");
    } else {
      return !/[\w:?!@*#$'"-]/.test(rest[0] ?? " ");
    }
    return false;
  }

  private resolve(word: Word | undefined, place: Place): string | undefined {
    if (!isStatic(word) || !word.text) return undefined;
    let file = word.text;
    if (process.platform === "win32") {
      if (/^nul$/i.test(file)) return undefined;
      // Git Bash writes C:\ as /c/.
      if (this.shell === "sh") file = file.replace(/^\/([a-z])(?=\/|$)/i, "$1:");
    }
    if (path.isAbsolute(file)) return path.normalize(file);
    return place.folder === undefined ? undefined : path.resolve(place.folder, file);
  }

  private add(how: "write" | "create" | "delete", word: Word | undefined, place: Place): void {
    const file = this.resolve(word, place);
    if (file) this.changes.push({ how, path: file });
  }

  private addCopy(sources: Word[], target: Word | undefined, place: Place, moves: boolean): void {
    if (moves) sources.forEach((source) => this.add("delete", source, place));
    const file = this.resolve(target, place);
    if (file && sources.length) {
      this.changes.push({ how: "copy", path: file, sources: sources.map((source) => this.resolve(source, place)) });
    }
  }

  private nested(text: string, shell: Shell, place: Place): void {
    const reader = new Reader(text, shell);
    reader.read({ ...place });
    this.changes.push(...reader.changes);
  }

  private command(words: Word[], place: Place): void {
    let first = 0;
    while (isStatic(words[first]) && (PREFIXES.has(words[first].text!) || /^\w+=/.test(words[first].text!))) first += 1;
    const name = words[first]?.text?.replace(/^.*[\\/]/, "").replace(/\.exe$/i, "").toLowerCase();
    if (!name) return;
    const args = words.slice(first + 1);

    if (["cd", "chdir", "pushd", "set-location", "sl", "push-location"].includes(name)) {
      const target = args.find((word) => !/^(-[a-z]+|--|\/d)$/i.test(word.text ?? ""));
      place.folder = target?.text === "-" ? undefined : args.length ? this.resolve(target, place) : os.homedir();
    } else if (["popd", "pop-location"].includes(name)) {
      place.folder = undefined;
    } else if (["bash", "sh", "zsh", "dash"].includes(name)) {
      const script = args[args.findIndex((word) => /^-[a-z]*c$/.test(word.text ?? "")) + 1];
      if (args.length > 1 && isStatic(script) && script !== args[0]) this.nested(script.text, "sh", place);
    } else if (["powershell", "pwsh", "cmd"].includes(name)) {
      const start = args.findIndex((word) => (name === "cmd" ? /^\/c$/i : /^-c(ommand)?$/i).test(word.text ?? ""));
      const script = args.slice(start + 1);
      if (start !== -1 && script.every(isStatic)) {
        this.nested(script.map((word) => word.text).join(" "), name === "cmd" ? "cmd" : "ps", place);
      }
    } else if (this.shell === "sh") {
      this.unixTool(name, args, place);
    } else {
      this.windowsTool(name, this.shell === "cmd" ? args.filter((word) => !/^\/\w/.test(word.text ?? "")) : args, place);
    }
  }

  private unixTool(name: string, args: Word[], place: Place): void {
    const { options, positional } = readArguments(args);
    if (name === "tee") {
      positional.forEach((word) => this.add("write", word, place));
    } else if (name === "touch") {
      // A date or a reference file would look like a file to touch.
      if (options.every((option) => /^-[acm]+$/.test(option)) && !options.some((option) => option.includes("c"))) {
        positional.forEach((word) => this.add("create", word, place));
      }
    } else if (name === "rm" || name === "unlink") {
      positional.forEach((word) => this.add("delete", word, place));
    } else if (name === "cp" || name === "mv") {
      if (!options.some((option) => /^(-[a-zA-Z]*[tS]|--(target|suffix).*)/.test(option))) {
        this.addCopy(positional.slice(0, -1), positional[positional.length - 1], place, name === "mv");
      }
    } else if (name === "sed" || name === "perl") {
      const inPlace = name === "sed" ? /^(-[nrEsz]*i|--in-place)/ : /^-[pnlaw0-7]*i/;
      if (!options.some((option) => inPlace.test(option))) return;
      // These options take the next argument. Without them, the first argument is the script.
      const takesNext = (word: Word) => (name === "sed" ? /^(-[nrEsz]*[ef]|--expression|--file)$/ : /^-[pnlaw0-7]*(i[.\w]*)?[eE]$/).test(word.text ?? "");
      const hasScript = args.some((word) => takesNext(word) || /^--(expression|file)=/.test(word.text ?? ""));
      const files = args.filter((word, index) => !(index && takesNext(args[index - 1])) && !/^-./.test(word.text ?? "") && word.text !== "");
      files.slice(hasScript ? 0 : 1).forEach((word) => this.add("write", word, place));
    }
  }

  private windowsTool(name: string, args: Word[], place: Place): void {
    const { named, has, positional } = readParameters(args);
    if (has("whatif")) return;
    const given = named("path") ?? named("literalpath") ?? named("filepath");
    const target = given ?? positional[0] ?? [];
    // The place of the argument after the path moves up when the path is named.
    const second = positional[given ? 0 : 1]?.[0];
    if (["set-content", "sc", "add-content", "ac", "clear-content", "clc", "out-file", "tee-object", "tee"].includes(name)) {
      target.forEach((word) => this.add("write", word, place));
    } else if (["remove-item", "ri", "rm", "del", "erase", "rd", "rmdir"].includes(name)) {
      // The Unix-like "rm a b" is an error in PowerShell, but not in cmd.
      (this.shell === "cmd" ? positional.flat() : target).forEach((word) => this.add("delete", word, place));
    } else if (["copy-item", "cpi", "cp", "copy", "move-item", "mi", "mv", "move"].includes(name)) {
      this.addCopy(target, named("destination")?.[0] ?? second, place, name.startsWith("m"));
    } else if (["rename-item", "rni", "ren", "rename"].includes(name)) {
      const from = this.resolve(target[0], place);
      const to = named("newname")?.[0] ?? second;
      this.add("delete", target[0], place);
      if (from && isStatic(to)) this.changes.push({ how: "write", path: path.resolve(path.dirname(from), to.text) });
    } else if (name === "new-item" || name === "ni") {
      const kind = (named("itemtype") ?? named("type"))?.[0];
      if (kind && !/^file$/i.test(kind.text ?? "")) return;
      const inside = named("name")?.[0];
      const folder = this.resolve(target[0] ?? { text: "." }, place);
      if (!inside) target.forEach((word) => this.add("create", word, place));
      else if (folder && isStatic(inside)) this.changes.push({ how: "create", path: path.resolve(folder, inside.text) });
    }
  }
}

/**
 * The files that a command openly names as changed: "> file", tee, sed -i, cp, mv, rm and the like, and the same in
 * PowerShell. It is a guess from the text. What a script or another program writes does not show here, and neither does
 * a name that is only known when the command runs. Such a file is left out, never guessed.
 */
export function readShellChanges(command: string, cwd: string, shell: Shell): ShellChange[] {
  const reader = new Reader(command, shell);
  try {
    reader.read({ folder: cwd });
  } catch {
    // Text that is not understood says nothing reliable. The files are compared after the command.
    return [];
  }
  return reader.changes;
}
