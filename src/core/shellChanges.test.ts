import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { readShellChanges, Shell } from "./shellChanges";

const cwd = path.resolve("/project");

/** The changes in a short form, such as "write a.js". Files outside the folder keep their full path. */
function changes(command: string, shell: Shell = "sh"): string[] {
  const short = (file: string | undefined) => (file?.startsWith(cwd + path.sep) ? path.relative(cwd, file).replace(/\\/g, "/") : file ?? "?");
  return readShellChanges(command, cwd, shell).map(({ how, path: target, sources }) =>
    `${how} ${sources ? `${sources.map(short).join(" ")} > ` : ""}${short(target)}`);
}

describe("Unix commands", () => {
  it.each([
    ["echo a > a.js", ["write a.js"]],
    ["echo a>>a.js;echo b >| b.js", ["write a.js", "write b.js"]],
    ["make &> all.log 2>err.log", ["write all.log", "write err.log"]],
    ["make >& all.log", ["write all.log"]],
    ["cat a | tee -a b.js c.js", ["write b.js", "write c.js"]],
    ["sed -i 's/a > b/c/' a.js b.js", ["write a.js", "write b.js"]],
    ["sed -i '' -e 's/a/b/' a.js", ["write a.js"]],
    ["sed -i --expression=s/a/b/ a.js", ["write a.js"]],
    ["perl -i.bak -pe 's/a/b/' a.js", ["write a.js"]],
    ["rm -rf a.js 'b c.js' b\\ d.js", ["delete a.js", "delete b c.js", "delete b d.js"]],
    ["rm -- -a.js", ["delete -a.js"]],
    ["cp a.js b.js lib", ["copy a.js b.js > lib"]],
    ["mv a.js \"b.js\"", ["delete a.js", "copy a.js > b.js"]],
    ["touch a.js", ["create a.js"]],
    ["cd lib && rm a.js; cd .. ; rm b.js", ["delete lib/a.js", "delete b.js"]],
    ["(cd lib; rm a.js); rm b.js", ["delete lib/a.js", "delete b.js"]],
    ["if [ -f a ]; then rm a; else { rm b; }; fi", ["delete a", "delete b"]],
    ["A=1 sudo /bin/rm \\\n  a.js", ["delete a.js"]],
    ["rm a\\\nb.js", ["delete ab.js"]],
    ["bash -lc 'cd lib && rm a.js'; rm b.js", ["delete lib/a.js", "delete b.js"]],
    ["pwsh -NoProfile -Command 'Set-Content a.js 1'", ["write a.js"]],
    ["echo $(rm a.js) \"$(rm b.js)\"", ["delete a.js", "delete b.js"]],
    ["cat a > >(tee b.js)", ["write b.js"]],
    ["cat <<EOF > a.js\nrm b.js > c.js\nEOF\nrm d.js", ["write a.js", "delete d.js"]],
    ["cat <<-'END' > a.js\n\trm b.js\n\tEND\nrm d.js", ["write a.js", "delete d.js"]],
    ["rm *.js a.js", ["delete a.js"]],
    ["cp \"$FROM\" lib", ["copy ? > lib"]],
    ["echo a > a$; echo d > \"d$ e\"; echo b > \"b$\"; echo c > c$", ["write a$", "write d$ e", "write b$", "write c$"]],
    ["rm \"a\\\"b.js\" \"c\\\nd.js\" \"e\\f.js\"", ["delete a\"b.js", "delete cd.js", "delete e/f.js"]],
    ["cat <<EOF > a.js\nrm b.js", ["write a.js"]],
    ["sed -i \"s/$A/b/\" a.js; sed -i $SCRIPT b.js", ["write a.js", "write b.js"]],
    ["bash $OPTIONS -c 'rm a.js'", ["delete a.js"]]
  ])("reads %j", (command, expected) => {
    expect(changes(command)).toEqual(expected);
  });

  it.each([
    "cat a.js 2>&1 >&2 < b.js",
    "cat a.js >&- <&3 <<< \"a > b\"",
    "node -e 'a => b' # > c.js",
    "git commit -m \"$(cat <<'EOF'\nDon't write a > b (yet)\nEOF\n)\"",
    "[[ 3 > 2 ]]; (( 3 > 2 )); echo $((3 > 2))",
    "diff <(sort a.js) <(sort b.js)",
    "sed -n '5p' a.js; sed 's/a/b/' a.js",
    "perl -MList::Util -e '1' a.js",
    "echo a > $FILE; echo a > ${FILE}; echo a > `name`; echo a > *.js",
    "cd $FOLDER && rm a.js",
    "cd - && rm a.js",
    "popd; rm a.js",
    "touch -d now a.js; touch -c b.js",
    "cp -t lib a.js",
    "rm src/{a,b}.js",
    "git restore a.js; git checkout -- b.js",
    "bash script.sh; bash; bash -c \"$SCRIPT\"",
    "echo a > 'b.js",
    "echo a > \"b.js",
    "echo a > \"b.js\\",
    "echo a > \"`name`.js\"; echo a >& $LOG",
    "cp a.js $TO; mv $FROM $TO; tee $LOG",
    "echo $(rm a.js",
    "rm a.js; (( 1",
    ">",
    ""
  ])("finds nothing in %j", (command) => {
    expect(changes(command)).toEqual([]);
  });

  it("knows the home folder and full paths", () => {
    const target = path.resolve("/other/a.js");
    expect(changes(`rm ~/a.js '${target}'; cd; rm b.js`)).toEqual([`delete ${path.join(os.homedir(), "a.js")}`, `delete ${target}`, `delete ${path.join(os.homedir(), "b.js")}`]);
    expect(changes("rm '~/a.js' ~b")).toEqual(["delete ~/a.js", "delete ~b"]);
  });
});

describe("Windows", () => {
  it("reads drives as Git Bash writes them, and knows the empty device", () => {
    const real = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...real, value: "win32" });
    try {
      const found = readShellChanges("rm /c/lib/a.js; dir > nul", cwd, "sh").map((change) => change.path.replace(/\\/g, "/"));
      expect(found).toEqual([expect.stringMatching(/(^|\/)c:\/lib\/a\.js$/)]);
    } finally {
      Object.defineProperty(process, "platform", real);
    }
  });
});

describe("PowerShell commands", () => {
  it.each([
    ["'a' > a.js", ["write a.js"]],
    ["dir *> a.log 2>$null", ["write a.log"]],
    ["Set-Content -Path a.js -Value ($text -replace 'a', 'b') -NoNewline", ["write a.js"]],
    ["Get-Content a.js | Set-Content 'b.js' -Encoding utf8", ["write b.js"]],
    ["Add-Content -Value \"$(Get-Date) > x\" -LiteralPath a.log", ["write a.log"]],
    ["@'\nrm b.js > c.js\n'@ | Out-File -FilePath:a.js", ["write a.js"]],
    ["Remove-Item a.js, b.js -Recurse -Force", ["delete a.js", "delete b.js"]],
    ["Remove-Item -Confirm:$false a.js", ["delete a.js"]],
    ["Remove-Item -Path a.js,b.js", ["delete a.js", "delete b.js"]],
    ["Copy-Item -Path a.js -Destination b.js", ["copy a.js > b.js"]],
    ["mv a.js b.js", ["delete a.js", "copy a.js > b.js"]],
    ["Rename-Item lib/a.js b.js", ["delete lib/a.js", "write lib/b.js"]],
    ["Rename-Item -Path lib/a.js -NewName b.js", ["delete lib/a.js", "write lib/b.js"]],
    ["New-Item -Path lib -Name a.js -ItemType File", ["create lib/a.js"]],
    ["ni a.js", ["create a.js"]],
    ["Rename-Item a.js $name", ["delete a.js"]],
    ["New-Item -Type file -Name a.js", ["create a.js"]],
    ["Remove-Item a.js,", ["delete a.js"]],
    ["[IO.File]::AppendAllText(\"a.js\", $text)", ["write a.js"]],
    ["pwsh $options -Command 'rm a.js'", ["delete a.js"]],
    ["cmd $options /c 'del $quiet a.js %B%'", ["delete $quiet", "delete a.js"]],
    ["[System.IO.File]::WriteAllText('a.js', $text)", ["write a.js"]],
    ["if ($a -gt 3) { Set-Location lib; rm a.js }", ["delete lib/a.js"]],
    ["\"say `\"a`\" > \"\"b\"\"\" > a.js", ["write a.js"]],
    ["rm `\n a.js <# > b.js #>", ["delete a.js"]],
    ["& 'node' a.js; Set-Content 'it''s.js' 1", ["write it's.js"]],
    ["cmd /c \"echo a > a.js & del /q b.js c.js & copy /y a.js d.js & echo > %TEMP%\\a\"", ["write a.js", "delete b.js", "delete c.js", "copy a.js > d.js"]]
  ])("reads %j", (command, expected) => {
    expect(changes(command, "ps")).toEqual(expected);
  });

  it.each([
    "Get-Content a.js | Select-String '>'",
    "New-Item -ItemType Directory lib",
    "Remove-Item a.js -WhatIf",
    "Remove-Item '*.js'; Remove-Item @('a.js'); Remove-Item $file",
    "Get-ChildItem | % { $_.Name } }",
    "\"text\" | Tee-Object -Variable copy",
    "Set-Content -Path $file -Value a.js",
    "powershell -File a.ps1; cmd /c $script",
    "New-Item a.js -ItemType $type",
    "Rename-Item $file b.js; New-Item -Path $folder -Name a.js; New-Item -Name $name",
    "Remove-Item \"a.js`",
    "'a"
  ])("finds nothing in %j", (command) => {
    expect(changes(command, "ps")).toEqual([]);
  });
});
