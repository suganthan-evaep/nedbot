/**
 * `npm run speech:setup` — one-time install for voice notes: a private Python environment in
 * speech/.venv and the Whisper model in speech/models. Safe to run again.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { PROJECT_ROOT } from "../config.ts";
import { VENV_PYTHON } from "./service.ts";

const MIN_PYTHON_MINOR = 12;
const speechDir = path.join(PROJECT_ROOT, "speech");

function run(command: string, args: string[]): void {
  const { status, error } = spawnSync(command, args, { cwd: speechDir, stdio: "inherit" });
  if (status !== 0) {
    console.error(`Setup failed${error ? `: ${error.message}` : ""}. Command: ${command} ${args.join(" ")}`);
    process.exit(1);
  }
}

/** The first Python that is new enough. Windows' "python" can be a stub that only opens the Store. */
function findPython(): string[] | undefined {
  const check = `import sys; sys.exit(sys.version_info < (3, ${MIN_PYTHON_MINOR}))`;
  const candidates = process.platform === "win32" ? [["py", "-3"], ["python"]] : [["python3"], ["python"]];
  return candidates.find(([command, ...args]) => spawnSync(command, [...args, "-c", check], { stdio: "ignore" }).status === 0);
}

if (!fs.existsSync(VENV_PYTHON)) {
  const python = findPython();
  if (!python) {
    console.error(`Python 3.${MIN_PYTHON_MINOR} or newer was not found. Install it from https://www.python.org/downloads/, open a new terminal, and try again.`);
    process.exit(1);
  }
  console.log("Creating speech/.venv ...");
  run(python[0], [...python.slice(1), "-m", "venv", ".venv"]);
}

console.log("Installing Python packages ...");
run(VENV_PYTHON, ["-m", "pip", "install", "--quiet", "--disable-pip-version-check", "--no-deps", "--only-binary=:all:", "-r", "requirements.txt"]);
run(VENV_PYTHON, ["download_model.py"]);
console.log("Voice notes are ready. Restart the assistant if it is running.");
