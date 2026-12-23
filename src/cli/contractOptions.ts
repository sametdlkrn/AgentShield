import { Command } from "commander";
import { requireReason } from "../core/claims";
import { CreateTaskInput } from "../core/tasks";
import { BehaviorTest } from "../core/types";

export const collect = (value: string, previous: string[]): string[] => [...previous, value];

/** Values of the options below, as commander passes them. */
export interface ContractOptions {
  agent: string;
  scope: string;
  files: string;
  summary: string;
  preserve: string[];
  accept: string[];
  behaviorTest: string[];
  behaviorCommand: string[];
  allowDependency: string[];
  allowTestCheck: string[];
  allowUntested: string[];
}

/** Adds the options that describe a task contract. Without `required`, the command itself asks for what is missing. */
export function contractOptions(command: Command, required: boolean): Command {
  const option = (flags: string, description: string) =>
    (required ? command.requiredOption(flags, description) : command.option(flags, description));
  option("--scope <scope>", "Task scope");
  option("--files <patterns>", "Comma-separated allowed file globs");
  if (required) option("--agent <name>", "Agent name");
  else command.option("--agent <name>", "Agent name", "agent");
  return command
    .option("--preserve <behavior>", "Behavior that must keep working (repeatable)", collect, [])
    .option("--accept <command>", "Command that must pass before the task is done (repeatable)", collect, [])
    .option("--behavior-test <link>", "Test files for a behavior, e.g. \"1: src/auth/**/*.test.ts\" for the first --preserve (repeatable)", collect, [])
    .option("--behavior-command <link>", "Acceptance command that tests a behavior, e.g. \"1: 2\" for the first --preserve and second --accept (repeatable)", collect, [])
    .option("--allow-dependency <dependency>", "Dependency the agent may add, with the reason, e.g. \"zod: validates the form\" (repeatable)", collect, [])
    .option("--allow-test-check <file>", "File whose changed code may look at whether a test is running, with the reason, e.g. \"src/log.ts: no logging in tests\" (repeatable)", collect, [])
    .option("--allow-untested <file>", "File or glob whose changed code you accept without a test that notices it, with the reason, e.g. \"src/list.ts: only tidied up\" (repeatable)", collect, [])
    .option("--summary <summary>", "Task summary", "");
}

/** Reads "2: value" options that point at the second item of another option. */
function numbered(values: string[], option: string, count: number): [index: number, value: string][] {
  return values.map((value) => {
    const match = value.match(/^\s*(\d+)\s*:\s*(\S.*)$/);
    const index = match ? Number(match[1]) - 1 : -1;
    if (!match || index < 0 || index >= count) {
      throw new Error(`${option} "${value}" must start with the number of a --preserve behavior, for example "1: ...".`);
    }
    return [index, match[2].trim()];
  });
}

function linkBehaviorTests(behaviors: string[], commands: string[], files: string[], links: string[]): BehaviorTest[] {
  const fileLinks = numbered(files, "--behavior-test", behaviors.length);
  const commandLinks = new Map(numbered(links, "--behavior-command", behaviors.length).map(([index, value]) => {
    const command = /^\d+$/.test(value) ? commands[Number(value) - 1] : undefined;
    if (command === undefined) {
      throw new Error(`--behavior-command "${index + 1}: ${value}" must end with the number of an --accept command.`);
    }
    return [index, command];
  }));
  return behaviors.flatMap((behavior, index) => {
    const patterns = fileLinks.filter(([item]) => item === index).flatMap(([, value]) => value.split(",").map((item) => item.trim()).filter(Boolean));
    const command = commandLinks.get(index);
    return patterns.length || command !== undefined
      ? [{ behavior, files: patterns, ...(command === undefined ? {} : { command }) }]
      : [];
  });
}

export function readContract(options: ContractOptions): CreateTaskInput {
  const clean = (values: string[]) => values.map((value) => value.replace(/\s+/g, " ").trim()).filter(Boolean);
  const behaviors = clean(options.preserve);
  const commands = options.accept.map((value) => value.trim()).filter(Boolean);
  const named = (values: string[], option: string) => values.map((value) => {
    const { subject, text } = requireReason(value, option);
    return { name: subject, reason: text };
  });
  const namedFiles = (values: string[], option: string) => named(values, option).map((item) => ({ ...item, name: item.name.replace(/\\/g, "/").replace(/^\.\//, "") }));
  return {
    agentName: options.agent,
    scope: options.scope,
    summary: options.summary,
    allowedFiles: options.files.split(",").map((item) => item.trim()).filter(Boolean),
    protectedBehaviors: behaviors,
    acceptanceCommands: commands,
    behaviorTests: linkBehaviorTests(behaviors, commands, options.behaviorTest, options.behaviorCommand),
    allowedDependencies: named(options.allowDependency, "--allow-dependency"),
    allowedTestChecks: namedFiles(options.allowTestCheck, "--allow-test-check"),
    allowedUntested: namedFiles(options.allowUntested, "--allow-untested")
  };
}
