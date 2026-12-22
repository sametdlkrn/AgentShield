import readline from "node:readline/promises";

/** True when a person can answer a question. */
export function canAsk(): boolean {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

export async function ask(question: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

export async function askRequired(question: string): Promise<string> {
  let answer = "";
  while (!answer) {
    answer = await ask(question);
  }
  return answer;
}

/** One answer per line, until an empty one. */
export async function askList(question: string): Promise<string[]> {
  console.log(question);
  const answers: string[] = [];
  for (;;) {
    const answer = await ask(`  ${answers.length + 1}: `);
    if (!answer) {
      return answers;
    }
    answers.push(answer);
  }
}

export async function confirm(question: string): Promise<boolean> {
  return /^y(es)?$/i.test(await ask(`${question} [y/N] `));
}
