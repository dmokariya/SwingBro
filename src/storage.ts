import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import { dirname, join } from "path";

// All persistent state lives in one directory. Files may hold an access token,
// so writes are 0600 and the parent directory is created lazily.
export const DATA_DIR = join(process.env.HOME || "/tmp", ".swingbro");

export function dataFile(name: string): string {
  return join(DATA_DIR, name);
}

export function readJson<T>(file: string, fallback: T): T {
  if (!existsSync(file)) return fallback;
  try {
    return JSON.parse(readFileSync(file, "utf-8")) as T;
  } catch {
    return fallback;
  }
}

export function writeJson(file: string, data: unknown): void {
  const dir = dirname(file);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });

  // Write to a temp file and rename, so a crash mid-write can never leave a
  // truncated JSON file that then fails to parse on the next read.
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  renameSync(tmp, file);
}
