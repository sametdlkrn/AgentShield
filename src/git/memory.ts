/**
 * What git already answered during one command line call, so that it is not asked again. Starting git takes long on
 * Windows, and a report needs the same facts many times. Nothing is kept outside `withGitMemory`.
 */
interface Memory {
  /** Facts about the repository as it is now. Anything that runs code may change them. */
  state: Map<string, Promise<unknown>>;
  /** Content of commits and files named by their full id. It can never change. */
  objects: Map<string, Promise<unknown>>;
}

let memory: Memory | undefined;

export async function withGitMemory<T>(action: () => Promise<T>): Promise<T> {
  const outer = memory;
  memory = { state: new Map(), objects: new Map() };
  try {
    return await action();
  } finally {
    memory = outer;
  }
}

/** Call this before and after running anything that could change the repository or its settings. */
export function forgetGitState(): void {
  memory?.state.clear();
}

function recall<T>(answers: Map<string, Promise<unknown>> | undefined, key: string, read: () => Promise<T>): Promise<T> {
  const known = answers?.get(key) as Promise<T> | undefined;
  if (known || !answers) {
    return known ?? read();
  }
  const answer = read();
  answers.set(key, answer);
  // A failure is not kept: what is missing now may be there later.
  answer.catch(() => answers.delete(key));
  return answer;
}

export const rememberState = <T>(key: string, read: () => Promise<T>): Promise<T> => recall(memory?.state, key, read);

export const rememberObject = <T>(key: string, read: () => Promise<T>): Promise<T> => recall(memory?.objects, key, read);
