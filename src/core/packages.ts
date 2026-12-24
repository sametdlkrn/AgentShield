import path from "node:path";
import fs from "../utils/files";

/** True when the project lists packages but none are installed, so a failed command may say nothing about the code. */
export async function lacksPackages(root: string): Promise<boolean> {
  const manifest = await fs.readJson(path.join(root, "package.json")).catch(() => undefined);
  if (!Object.keys({ ...manifest?.dependencies, ...manifest?.devDependencies }).length) {
    return false;
  }
  // A workspace keeps its packages in a folder further up, and Yarn can keep them in one file.
  for (let folder = root; ; folder = path.dirname(folder)) {
    if (await fs.pathExists(path.join(folder, "node_modules")) || await fs.pathExists(path.join(folder, ".pnp.cjs"))) return false;
    if (folder === path.dirname(folder)) return true;
  }
}
