// Tools some tests need from the machine. A test that needs one this machine
// lacks is skipped with a "requirement missing" reason naming it, instead of
// failing; requirements.test.mjs lists every missing one at the end of
// a run.
//
//   test("…", { skip: missingRequirement("git-bash") }, async () => { … });
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { findWindowsShellExe, listWslDistros, resolveGitBashExe } from "../environments.mjs";

const windows = process.platform === "win32";

function onPath(command) {
  try {
    execFileSync(windows ? "where.exe" : "which", [command], { stdio: "ignore", windowsHide: true, timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

function globalPackage(name) {
  try {
    const root = execFileSync(windows ? "npm.cmd" : "npm", ["root", "-g"], {
      encoding: "utf8",
      shell: windows,
      windowsHide: true,
      timeout: 15000,
    }).trim();
    return fs.existsSync(path.join(root, name, "package.json"));
  } catch {
    return false;
  }
}

export const TEST_REQUIREMENTS = Object.freeze({
  "git-bash": {
    label: "Git Bash (Git for Windows)",
    install: "winget install Git.Git, or set HOST_GIT_BASH_EXE",
    windowsOnly: true,
    check: () => {
      try {
        resolveGitBashExe();
        return true;
      } catch {
        return false;
      }
    },
  },
  pwsh: {
    label: "PowerShell 7 (pwsh.exe)",
    install: "winget install Microsoft.PowerShell, or set HOST_PWSH_EXE",
    windowsOnly: true,
    check: () => Boolean(findWindowsShellExe()),
  },
  wsl: {
    label: "a WSL distribution",
    install: "wsl --install -d Ubuntu",
    windowsOnly: true,
    check: () => listWslDistros().length > 0,
  },
  git: {
    label: "git on PATH",
    install: "winget install Git.Git",
    check: () => onPath("git"),
  },
  ffmpeg: {
    label: "ffmpeg on PATH or at HOST_FFMPEG_EXE",
    install: "winget install Gyan.FFmpeg",
    check: () => (process.env.HOST_FFMPEG_EXE?.trim() ? fs.existsSync(process.env.HOST_FFMPEG_EXE.trim()) : onPath("ffmpeg")),
  },
  "npm-global-sharp": {
    label: "sharp installed globally with npm",
    install: "npm install -g sharp",
    check: () => globalPackage("sharp"),
  },
});

const results = new Map();

function present(key) {
  const requirement = TEST_REQUIREMENTS[key];
  if (!requirement) throw new Error(`unknown test requirement ${JSON.stringify(key)}`);
  if (!results.has(key)) results.set(key, (!requirement.windowsOnly || windows) && requirement.check());
  return results.get(key);
}

/**
 * false when every named requirement is present; otherwise the skip reason,
 * for example "requirement missing: Git Bash (Git for Windows) (install: …)".
 */
export function missingRequirement(...keys) {
  const missing = keys.filter((key) => !present(key));
  if (missing.length === 0) return false;
  return `requirement missing: ${missing
    .map((key) => {
      const { label, install, windowsOnly } = TEST_REQUIREMENTS[key];
      return windowsOnly && !windows ? `${label} (Windows only)` : `${label} (install: ${install})`;
    })
    .join("; ")}`;
}

/** Every requirement this machine lacks, as { key, label, install }. */
export function listMissingRequirements() {
  return Object.keys(TEST_REQUIREMENTS)
    .filter((key) => !present(key))
    .map((key) => ({ key, label: TEST_REQUIREMENTS[key].label, install: TEST_REQUIREMENTS[key].install }));
}
