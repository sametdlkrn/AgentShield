/** The files that check pull requests on GitHub, for a project that uses AgentShield from npm. */

export const SCOPE_FILE = ".github/workflows/agentshield-scope.yml";
export const REPORT_FILE = ".github/workflows/agentshield-report.yml";
export const RULESET_FILE = ".github/agentshield-ruleset.json";

const PACKAGE = "agentshield-contract";
// Full commit ids, because a tag can be moved.
const CHECKOUT = "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1";
const SETUP_NODE = "actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0";
const SETUP_PYTHON = "actions/setup-python@6d4fd22b20465ccc0f7354476588e8df7c9ca0e0 # v7.1.0";

/** What has to run before the project's commands work. */
export interface ProjectSetup {
  commands: string[];
  python: boolean;
}

/**
 * --before also fixes the packages AgentShield itself needs: npm takes none that was published later.
 * --ignore-scripts keeps all of them from running code during the installation.
 */
export function installCommand(version: string, before: Date): string {
  return `npm install --global --ignore-scripts --before=${before.toISOString()} ${PACKAGE}@${version}`;
}

const INSTALL = new RegExp(`npm install --global --ignore-scripts --before=\\S+ ${PACKAGE}@(\\d+\\.\\d+\\.\\d+)`, "g");

/** Version that a workflow installs, or undefined for a file that this command did not write. */
export function installedVersion(content: string): string | undefined {
  return [...content.matchAll(INSTALL)][0]?.[1];
}

/** Changes only the installation, so that the user's own edits stay. */
export function withVersion(content: string, version: string, before: Date): string {
  return content.replace(INSTALL, installCommand(version, before));
}

export function isNewer(version: string, than: string): boolean {
  const [left, right] = [version, than].map((value) => value.split(".").map(Number));
  const index = left.findIndex((part, position) => part !== right[position]);
  return index >= 0 && left[index] > right[index];
}

const head = (install: string) => `    runs-on: ubuntu-latest
    env:
      NO_COLOR: "1"
    steps:
      - uses: ${SETUP_NODE}
        with:
          node-version: 22
          package-manager-cache: false
      # Comes before the pull request, so that no file in it can change what is installed.
      - name: Install AgentShield
        run: ${install}
`;

const checkout = `      - uses: ${CHECKOUT}
        with:
          ref: \${{ github.event.pull_request.head.sha }}
          fetch-depth: 0
          persist-credentials: false
`;

const check = (name: string) => `      - run: agentshield github ${name}
        env:
          AGENTSHIELD_APPROVALS: \${{ vars.AGENTSHIELD_APPROVALS }}
`;

// The scope check has a file of its own. In one file with the report, GitHub would list it as "skipped" for the
// other event, and a skipped check counts as passed where it is required.
export function scopeWorkflow(install: string): string {
  return `name: AgentShield scope

# Written by "agentshield github". Checks that a pull request changes only what its approved task allows.
# pull_request_target always uses this file from the default branch, so a pull request cannot change its own check.
# Never add a step that installs, builds or runs anything from the pull request. It is only read here.
on:
  pull_request_target:
    types: [opened, synchronize, reopened]

permissions:
  contents: read

jobs:
  scope:
    name: AgentShield scope
    timeout-minutes: 10
${head(install)}      # Refuses pull requests from forks, which this check does not support.
${checkout}${check("scope")}`;
}

function setupSteps({ commands, python }: ProjectSetup): string {
  return `${python ? `      - uses: ${SETUP_PYTHON}
        with:
          python-version: "3.13"
` : ""}      # Everything your commands need. Change it when they need more, such as another version or a browser.
      - name: Install the project
        run: |
${(commands.length ? commands : ["echo \"Nothing to install\""]).map((line) => `          ${line}`).join("\n")}
`;
}

export function reportWorkflow(install: string, setup: ProjectSetup): string {
  const job = (id: string) => `  ${id}:
    name: AgentShield ${id}
    timeout-minutes: 60
${head(install)}${checkout}${setupSteps(setup)}${check(id)}`;
  return `name: AgentShield report

# Written by "agentshield github". Runs the commands of the task, and so code from the pull request. That is why it
# uses pull_request, with no write access or secrets. A pull request can change this file; "AgentShield scope" then
# reports it as outside the task.
on:
  pull_request:
    types: [opened, synchronize, reopened]

permissions:
  contents: read

jobs:
${job("report")}
  # Tries the pull request together with each other open branch that has an approval line. Do not make it a required
  # check: two pull requests that break each other would then both be blocked.
${job("premerge")}`;
}

/** GitHub's own app for Actions. Only its results count, not those that something else reports under the same name. */
const ACTIONS_APP = 15368;

/** Rules for the default branch, in the format that GitHub imports. */
export function ruleset(): string {
  return `${JSON.stringify({
    name: "AgentShield",
    target: "branch",
    enforcement: "active",
    conditions: { ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] } },
    bypass_actors: [],
    rules: [
      { type: "deletion" },
      { type: "non_fast_forward" },
      {
        type: "pull_request",
        parameters: {
          required_approving_review_count: 0,
          dismiss_stale_reviews_on_push: false,
          require_code_owner_review: false,
          require_last_push_approval: false,
          required_review_thread_resolution: false
        }
      },
      {
        type: "required_status_checks",
        parameters: {
          strict_required_status_checks_policy: true,
          do_not_enforce_on_create: false,
          required_status_checks: ["AgentShield scope", "AgentShield report"].map((context) => ({ context, integration_id: ACTIONS_APP }))
        }
      }
    ]
  }, null, 2)}\n`;
}
