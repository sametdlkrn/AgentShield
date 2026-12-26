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

/** A numbered menu. Returns undefined when the user stops. */
export async function choose<T extends string>(items: [T, string][], usual?: T): Promise<T | undefined> {
  items.forEach(([, text], index) => console.log(`  ${index + 1}. ${text}`));
  const number = items.findIndex(([name]) => name === usual) + 1;
  for (;;) {
    const answer = await ask(number ? `Number, Enter for ${number}, or q to stop: ` : "Number, or Enter to stop: ");
    if (!answer) return usual;
    if (/^q(uit)?$/i.test(answer)) return undefined;
    const item = /^\d+$/.test(answer) ? items[Number(answer) - 1] : undefined;
    if (item) return item[0];
    console.log(`Enter a number from 1 to ${items.length}.`);
  }
}
