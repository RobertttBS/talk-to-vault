import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalizePath } from "../src/tools/vault.ts";
import type { VaultIO } from "../src/tools/vault.ts";

export class NodeVaultIO implements VaultIO {
  private readonly rootDir: string;

  constructor(rootDir: string) {
    this.rootDir = path.resolve(rootDir);
  }

  private resolveSafe(relPath: string): string {
    const clean = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
    const abs = path.resolve(this.rootDir, clean);
    if (abs !== this.rootDir && !abs.startsWith(this.rootDir + path.sep)) {
      throw new Error(`Path escapes vault root: ${relPath}`);
    }
    return abs;
  }

  async listMarkdown(): Promise<{ path: string; mtime: number }[]> {
    const results: { path: string; mtime: number }[] = [];

    const walk = (dir: string, relPrefix: string): void => {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.name === ".obsidian") continue;
        const abs = path.join(dir, entry.name);
        const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          walk(abs, rel);
        } else if (entry.isFile() && entry.name.endsWith(".md")) {
          const stat = fs.statSync(abs);
          results.push({ path: rel, mtime: stat.mtimeMs });
        }
      }
    };

    walk(this.rootDir, "");
    return results;
  }

  async read(relPath: string): Promise<string> {
    return fs.readFileSync(this.resolveSafe(relPath), "utf8");
  }

  async write(relPath: string, data: string): Promise<void> {
    const abs = this.resolveSafe(relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, data, "utf8");
  }

  async create(relPath: string, data: string): Promise<void> {
    const abs = this.resolveSafe(relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, data, { encoding: "utf8", flag: "wx" });
  }

  async process(relPath: string, change: (data: string) => string): Promise<void> {
    const abs = this.resolveSafe(relPath);
    fs.writeFileSync(abs, change(fs.readFileSync(abs, "utf8")), "utf8");
  }

  async rename(fromRelPath: string, toRelPath: string): Promise<{ awaitingUser?: boolean }> {
    const fromAbs = this.resolveSafe(fromRelPath);
    const toAbs = this.resolveSafe(toRelPath);
    fs.mkdirSync(path.dirname(toAbs), { recursive: true });
    fs.renameSync(fromAbs, toAbs);
    return {};
  }

  async resolveFolderCase(relPath: string): Promise<string> {
    const norm = normalizePath(relPath);
    const parts = norm.split("/");
    if (parts.length <= 1) return norm;
    const filename = parts.pop()!;
    const resolved: string[] = [];
    let curDir: string | null = this.rootDir;
    for (const seg of parts) {
      if (!curDir) {
        resolved.push(seg);
        continue;
      }
      const dirNames = fs
        .readdirSync(curDir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && e.name !== ".obsidian")
        .map((e) => e.name);
      const segFolded = seg.normalize("NFC").toLowerCase();
      const match =
        dirNames.find((n) => n === seg) ??
        dirNames.find((n) => n.normalize("NFC").toLowerCase() === segFolded);
      if (match) {
        resolved.push(match);
        curDir = path.join(curDir, match);
      } else {
        resolved.push(seg);
        curDir = null;
      }
    }
    resolved.push(filename);
    return resolved.join("/");
  }

  async trash(relPath: string): Promise<void> {
    const abs = this.resolveSafe(relPath);
    if (fs.existsSync(abs)) {
      fs.unlinkSync(abs);
    }
  }

  async exists(relPath: string): Promise<boolean> {
    return fs.existsSync(this.resolveSafe(relPath));
  }

  async listDir(dir: string): Promise<string[]> {
    const abs = this.resolveSafe(dir);
    if (!fs.existsSync(abs)) return [];
    const normDir = dir.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    const entries = fs.readdirSync(abs, { withFileTypes: true });
    return entries
      .filter((e) => e.isFile())
      .map((e) => (normDir ? `${normDir}/${e.name}` : e.name));
  }

  async remove(relPath: string): Promise<void> {
    const abs = this.resolveSafe(relPath);
    if (fs.existsSync(abs)) {
      fs.unlinkSync(abs);
    }
  }
}

export function createTempVaultCopy(): {
  vaultDir: string;
  io: NodeVaultIO;
  cleanup: () => void;
} {
  const srcVault = path.resolve(process.cwd(), "test-vault");
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "talk-to-vault-test-"));
  const vaultDir = path.join(tmpBase, "vault");
  const backupsDir = path.join(srcVault, ".obsidian", "plugins", "talk-to-vault", "backups");
  fs.cpSync(srcVault, vaultDir, {
    recursive: true,
    filter: (src) => src !== backupsDir && !src.startsWith(backupsDir + path.sep),
  });

  return {
    vaultDir,
    io: new NodeVaultIO(vaultDir),
    cleanup: () => {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    },
  };
}

export function hashVaultFiles(
  vaultDir: string,
  excludeRelPaths: readonly string[] = [],
): Map<string, string> {
  const excluded = new Set(
    excludeRelPaths.map((p) => p.replace(/\\/g, "/").replace(/^\/+/, "")),
  );
  const hashes = new Map<string, string>();

  const walk = (dir: string, relPrefix: string): void => {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === ".obsidian") continue;
      const abs = path.join(dir, entry.name);
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(abs, rel);
      } else if (entry.isFile() && !excluded.has(rel)) {
        const buf = fs.readFileSync(abs);
        const digest = crypto.createHash("sha256").update(buf).digest("hex");
        hashes.set(rel, digest);
      }
    }
  };

  walk(vaultDir, "");
  return hashes;
}
