/**
 * `npm run browser:login` — open the assistant's browser profile in a normal window, so you
 * can sign in to sites by hand once. The assistant's browser then reuses those sign-ins.
 *
 * Close this window before starting the assistant: a profile can be open in one browser at a time.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { PROJECT_ROOT } from "../config.ts";

const envFile = path.join(PROJECT_ROOT, ".env");
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);

const browser = (process.env.BROWSER?.trim() || "chrome").toLowerCase();
const profileDir = path.resolve(PROJECT_ROOT, process.env.BROWSER_PROFILE_DIR?.trim() || "./browser-profile");

const programFiles = [process.env["ProgramFiles"], process.env["ProgramFiles(x86)"], process.env["LOCALAPPDATA"]].filter(Boolean) as string[];
const candidates: Record<string, string[]> = {
  chrome: programFiles.map((p) => path.join(p, "Google", "Chrome", "Application", "chrome.exe")),
  msedge: programFiles.map((p) => path.join(p, "Microsoft", "Edge", "Application", "msedge.exe")),
};

if (!candidates[browser]) {
  console.error(`BROWSER="${browser}" is not supported. Use "chrome" or "msedge".`);
  process.exit(1);
}
const exe = candidates[browser].find((p) => fs.existsSync(p));
if (!exe) {
  console.error(`Could not find ${browser}. Looked in:\n  ${candidates[browser].join("\n  ")}`);
  process.exit(1);
}

fs.mkdirSync(profileDir, { recursive: true });
const child = spawn(exe, [`--user-data-dir=${profileDir}`, "--no-first-run", "--no-default-browser-check", "about:blank"], {
  detached: true,
  stdio: "ignore",
});
child.unref();

console.log(`Opened ${browser} with the assistant's profile:\n  ${profileDir}`);
console.log("Sign in to the sites you want the assistant to use, then close the window before running `npm start`.");
