#!/usr/bin/env node
// Puts the preserved installers into the local Git LFS store from the public
// URLs pinned in artifacts.json, so CI does not spend the repository's LFS
// bandwidth. A file is stored only if its size and SHA-256 match the manifest,
// which is exactly what LFS itself would check. `git lfs pull` then finds the
// objects locally, and still downloads whatever this script could not get.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readFile, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function lfsObjectPath(store, sha256) {
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error(`Not a SHA-256: ${sha256}`);
  return path.join(store, "objects", sha256.slice(0, 2), sha256.slice(2, 4), sha256);
}

async function matches(file, artifact) {
  const metadata = await stat(file).catch(() => null);
  if (!metadata?.isFile() || metadata.size !== artifact.bytes) return false;
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex") === artifact.sha256;
}

/** Returns "present" or "downloaded"; throws, leaving nothing behind, if the bytes are not the pinned ones. */
export async function storeArtifact(artifact, store, fetchImpl = fetch) {
  const target = lfsObjectPath(store, artifact.sha256);
  if (await matches(target, artifact)) return "present";
  const response = await fetchImpl(artifact.sourceUrl, { signal: AbortSignal.timeout(5 * 60_000) });
  if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
  await mkdir(path.dirname(target), { recursive: true });
  const temporary = `${target}.${process.pid}.tmp`;
  try {
    await pipeline(Readable.fromWeb(response.body), createWriteStream(temporary));
    if (!(await matches(temporary, artifact))) throw new Error("size or SHA-256 does not match the manifest");
    await rename(temporary, target);
  } finally {
    await rm(temporary, { force: true });
  }
  return "downloaded";
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const manifest = JSON.parse(await readFile(path.join(repoRoot, "research-archives/original/0.18.0/artifacts.json"), "utf8"));
  const gitDirectory = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: repoRoot, encoding: "utf8" }).trim();
  for (const artifact of manifest.artifacts) {
    try {
      console.log(`${artifact.path}: ${await storeArtifact(artifact, path.join(gitDirectory, "lfs"))}`);
    } catch (error) {
      // Not fatal here: `git lfs pull` runs next and fails the job if the object is still missing.
      console.warn(`${artifact.path}: not fetched from its source (${error instanceof Error ? error.message : error})`);
    }
  }
}
