/**
 * What one repo holds, for the Work page: worktrees, local branches and
 * whether they were pushed, the GitHub identities of its remotes, its PR
 * drafts, and the stack each worktree has checked out. Facts only; the
 * page decides what is work (docs/work-page.md §5.1).
 *
 * Every git spawn goes through the worktree listing's pool, so a scan of
 * forty repos does not block other requests. Git runs with optional locks
 * off, so a scan never rewrites an index.
 *
 * A plain file edit moves no HEAD or reflog, so a worktree being edited
 * right now can look months old by `lastActivity`. `changedAt` is the
 * newest mtime of its uncommitted paths, from at most MAX_CHANGED_STATS
 * lstats per worktree.
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { GIT_PREFIX, execGitBytes } from './gitClient.js';
import { mainlinesOf, type RemoteRef } from './diff.js';
import { getStack } from './stack.js';
import {
  countNotOn,
  listWorktreesRaw,
  resolveGitDirs,
  runGitPooled,
  withBaseCounts,
  type RawWorktreeInfo,
  type WorktreeWithBase,
} from './worktree.js';
import { listDrafts } from './prDraft.js';
import { loadBaseBranchChoices } from '../utils/baseBranchCache.js';
import { githubIdentity, parseGithubRemote } from '../utils/githubRemote.js';
import * as logger from '../utils/logger.js';
import type { WorkBranch, WorkLocalStack, WorkRepoFacts, WorkWorktree } from '../types/work.js';

/** At most this many local branches per repo. */
export const MAX_WORK_BRANCHES = 500;

/** At most this many uncommitted paths per worktree are read for `changedAt`. */
export const MAX_CHANGED_STATS = 200;

const STATUS_MAX_BYTES = 16 * 1024 * 1024;
const REFS_MAX_BYTES = 16 * 1024 * 1024;
const SMALL_MAX_BYTES = 1024 * 1024;

const LOCAL_PREFIX = 'refs/heads/';
const REMOTE_PREFIX = 'refs/remotes/';

/** A copy that shares no memory with the git output it was cut from. */
function owned(text: string): string {
  return Buffer.from(text, 'utf8').toString('utf8');
}

function git(cwd: string, args: string[], maxBuffer: number): Promise<string> {
  return runGitPooled(async () =>
    (await execGitBytes(cwd, [...GIT_PREFIX, ...args], maxBuffer)).toString('utf8')
  );
}

/** One path per entry of `git status --porcelain -z` output, relative to the worktree. Pure. */
export function porcelainPaths(out: string): string[] {
  const fields = out.split('\0');
  const paths: string[] = [];
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i];
    if (field.length < 3) continue;
    paths.push(field.slice(3));
    // A rename or copy is followed by its old path, which is not an entry.
    if (/[RC]/.test(field.slice(0, 2))) i++;
  }
  return paths;
}

/** A path status lists but that is not on disk: a deleted file, or a parent that became a file. */
function isExpectedMiss(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/** Newest mtime of the first MAX_CHANGED_STATS paths; null when none could be read. */
async function newestMtime(worktreePath: string, paths: readonly string[]): Promise<number | null> {
  const files = paths.slice(0, MAX_CHANGED_STATS).map((rel) => path.join(worktreePath, rel));
  const stats = await Promise.allSettled(files.map((file) => fs.promises.lstat(file)));
  let newest: number | null = null;
  let failure: { file: string; err: unknown } | null = null;
  for (let i = 0; i < stats.length; i++) {
    const result = stats[i];
    if (result.status === 'fulfilled') {
      if (newest === null || result.value.mtimeMs > newest) newest = result.value.mtimeMs;
    } else if (!isExpectedMiss(result.reason) && failure === null) {
      failure = { file: files[i], err: result.reason };
    }
  }
  if (failure !== null) {
    logger.warn('Work scan: cannot read a changed file', failure.err, {
      worktree: worktreePath,
      file: failure.file,
    });
  }
  return newest;
}

interface WorktreeChanges {
  uncommitted: number | null;
  changedAt: number | null;
}

async function worktreeChanges(worktree: RawWorktreeInfo): Promise<WorktreeChanges> {
  if (worktree.isBare || !fs.existsSync(worktree.path))
    return { uncommitted: null, changedAt: null };
  let out: string;
  try {
    out = await git(
      worktree.path,
      ['status', '--porcelain', '-z', '--untracked-files=all'],
      STATUS_MAX_BYTES
    );
  } catch (err) {
    logger.warn('Work scan: status failed', err, { worktree: worktree.path });
    return { uncommitted: null, changedAt: null };
  }
  const paths = porcelainPaths(out);
  if (paths.length === 0) return { uncommitted: 0, changedAt: null };
  // The lstats take a slot of the git pool, so a scan's file reads share its budget.
  const changedAt = await runGitPooled(() => newestMtime(worktree.path, paths));
  return { uncommitted: paths.length, changedAt };
}

/** The label for a repo: its main worktree's name, or the bare dir's parent for `.bare`. */
function repoName(main: RawWorktreeInfo): string {
  const base = path.basename(main.path);
  return main.isBare && base.startsWith('.') ? path.basename(path.dirname(main.path)) : base;
}

interface LocalRef {
  name: string;
  tip: string;
  committedAt: number | null;
}

interface Refs {
  /** The local branches, sorted by name. */
  locals: LocalRef[];
  /** Branch name to the tips of its remote-tracking copies. */
  copies: Map<string, string[]>;
  /** Every ref under `refs/remotes/` by full name, symrefs too: the mainlines come from these. */
  remotes: Map<string, RemoteRef>;
  /** Changes whenever any branch or remote-tracking ref moves. */
  digest: string;
}

function compareNames(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/** Unix seconds as git prints them, to epoch ms; null when empty or not a number. */
function epochMs(seconds: string): number | null {
  const value = Number(seconds);
  return seconds === '' || !Number.isFinite(value) ? null : value * 1000;
}

async function readRefs(root: string): Promise<Refs> {
  const out = await git(
    root,
    [
      'for-each-ref',
      '--format=%(objectname) %(committerdate:unix) %(refname) %(symref)',
      'refs/heads',
      'refs/remotes',
    ],
    REFS_MAX_BYTES
  );
  const locals: LocalRef[] = [];
  const copies = new Map<string, string[]>();
  const remotes = new Map<string, RemoteRef>();
  for (const line of out.split('\n')) {
    if (!line) continue;
    // A ref name cannot hold a space, so the split is exact.
    const [tip, date, refname, symref = ''] = line.split(' ');
    if (refname.startsWith(REMOTE_PREFIX)) remotes.set(refname, { commit: tip, symref });
    if (symref) continue;
    if (refname.startsWith(LOCAL_PREFIX)) {
      locals.push({
        name: owned(refname.slice(LOCAL_PREFIX.length)),
        tip: owned(tip),
        committedAt: epochMs(date),
      });
    } else if (refname.startsWith(REMOTE_PREFIX)) {
      // The remote is the first path segment, as in stack.ts.
      const short = refname.slice(REMOTE_PREFIX.length);
      const name = owned(short.slice(short.indexOf('/') + 1));
      const tips = copies.get(name) ?? [];
      tips.push(owned(tip));
      copies.set(name, tips);
    }
  }
  locals.sort((a, b) => compareNames(a.name, b.name));
  const digest = createHash('sha256').update(out).digest('hex');
  return { locals, copies, remotes, digest };
}

/** Commits on `tip` that are on none of the copies. Hashes only, never names. */
async function unpushedCount(root: string, tip: string, copyTips: string[]): Promise<number> {
  if (copyTips.includes(tip)) return 0;
  return countNotOn(root, tip, copyTips);
}

interface Branches {
  branches: WorkBranch[];
  capped: boolean;
}

async function readBranches(root: string, { locals, copies }: Refs): Promise<Branches> {
  const kept = locals.slice(0, MAX_WORK_BRANCHES);
  const branches = await Promise.all(
    kept.map(async ({ name, tip, committedAt }): Promise<WorkBranch> => {
      const copyTips = copies.get(name);
      if (copyTips === undefined) {
        return { name, tip, remoteCopy: false, unpushed: null, committedAt };
      }
      const unpushed = await unpushedCount(root, tip, copyTips);
      return { name, tip, remoteCopy: true, unpushed, committedAt };
    })
  );
  return { branches, capped: locals.length > kept.length };
}

/** `owner/name` of every GitHub remote, lowercased, no repeats. */
export async function readGithubIdentities(repoPath: string): Promise<string[]> {
  let out: string;
  try {
    out = await git(repoPath, ['config', '--get-regexp', '^remote\\..*\\.url$'], SMALL_MAX_BYTES);
  } catch (err) {
    const failed = err as { code?: unknown; stdout?: Buffer };
    // Exit 1 with nothing printed: no remote has a URL.
    if (failed.code === 1 && (failed.stdout?.length ?? 0) === 0) return [];
    throw err;
  }
  const identities = new Set<string>();
  for (const line of out.split('\n')) {
    const space = line.indexOf(' ');
    if (space === -1) continue;
    const repo = parseGithubRemote(line.slice(space + 1));
    if (repo !== null) identities.add(githubIdentity(repo));
  }
  return [...identities];
}

/** The remote names; null when they cannot be listed, logged. */
async function readRemoteNames(repoPath: string): Promise<string[] | null> {
  try {
    return (await git(repoPath, ['remote'], SMALL_MAX_BYTES)).split('\n').filter(Boolean);
  } catch (err) {
    logger.warn('default base-branch discovery failed', err, { repo: repoPath });
    return null;
  }
}

interface Counts {
  counted: WorktreeWithBase[];
  branches: Branches;
  refs: Refs;
}

/** One ref read gives both the mainlines, for the ahead-of-base counts, and the branches. */
async function readCounts(
  repoPath: string,
  listed: RawWorktreeInfo[],
  savedBase: (worktreePath: string) => string | undefined
): Promise<Counts> {
  const [refs, remotes] = await Promise.all([readRefs(repoPath), readRemoteNames(repoPath)]);
  const mainlines = remotes === null ? null : mainlinesOf(remotes, refs.remotes);
  const [counted, branches] = await Promise.all([
    withBaseCounts(listed, mainlines, savedBase),
    readBranches(repoPath, refs),
  ]);
  return { counted, branches, refs };
}

/** At most this many stack reads are kept. */
export const MAX_KEPT_STACKS = 1024;

/**
 * Stack reads by worktree, its branch, trunk, HEAD and the state of every
 * ref: the topology of the same commits never changes. The least recently used
 * goes first past the limit. null: fewer than two layers.
 */
const keptStacks = new Map<string, string[] | null>();

/** Drop every kept stack read (tests). */
export function clearKeptStacks(): void {
  keptStacks.clear();
}

/**
 * A worktree on a branch that is not its base's, with commits over the
 * base: the one kind that can sit on a stack. With none, HEAD is at the
 * merge-base, and every unmerged branch would read as a layer above it.
 */
function stackReadable(wt: WorktreeWithBase): wt is WorktreeWithBase & {
  branch: string;
  head: string;
  baseBranch: string;
} {
  if (wt.isBare || wt.branch === null || wt.head === null || wt.baseBranch === null) return false;
  if (wt.aheadOfBase === 0) return false;
  return wt.branch !== wt.baseBranch.slice(wt.baseBranch.indexOf('/') + 1);
}

/**
 * The layers of a stack as branch names, bottom first. A layer is named by
 * a local branch when one is there; else by a remote-tracking ref, minus
 * its remote, as in stack.ts. Copies: a kept name must not pin git output.
 */
function layerNames(layers: readonly { name: string; tip: string }[], refs: Refs): string[] {
  const localTips = new Map(refs.locals.map((local) => [local.name, local.tip]));
  const names = new Set<string>();
  for (const layer of layers) {
    const local = localTips.get(layer.name) === layer.tip;
    names.add(owned(local ? layer.name : layer.name.slice(layer.name.indexOf('/') + 1)));
  }
  return [...names];
}

/**
 * The stack the worktree has checked out, read the way Compare's strip
 * reads it, against the worktree's base. null with fewer than two layers,
 * and when the read fails (logged).
 */
async function worktreeStack(wt: WorktreeWithBase, refs: Refs): Promise<string[] | null> {
  if (!stackReadable(wt)) return null;
  const key = owned([wt.path, wt.branch, wt.baseBranch, wt.head, refs.digest].join('\n'));
  const hit = keptStacks.get(key);
  if (hit !== undefined) {
    keptStacks.delete(key);
    keptStacks.set(key, hit);
    return hit;
  }
  let layers: string[] | null;
  try {
    const names = layerNames(
      (await getStack(wt.path, wt.baseBranch, { pooled: true })).layers,
      refs
    );
    layers = names.length < 2 ? null : names;
  } catch (err) {
    logger.warn('Work scan: stack read failed', err, { worktree: wt.path });
    return null;
  }
  keptStacks.set(key, layers);
  if (keptStacks.size > MAX_KEPT_STACKS) {
    const oldest = keptStacks.keys().next().value;
    if (oldest !== undefined) keptStacks.delete(oldest);
  }
  return layers;
}

async function readStacks(counted: WorktreeWithBase[], refs: Refs): Promise<WorkLocalStack[]> {
  const read = await Promise.all(counted.map((wt) => worktreeStack(wt, refs)));
  const stacks: WorkLocalStack[] = [];
  read.forEach((layers, i) => {
    if (layers !== null) stacks.push({ worktree: counted[i].path, layers });
  });
  return stacks;
}

function commonDirOf(main: RawWorktreeInfo, repoPath: string): string {
  if (main.isBare) return main.path;
  const dirs = resolveGitDirs(main.path) ?? resolveGitDirs(repoPath);
  if (dirs === null) throw new Error(`Cannot find the git dir of ${repoPath}`);
  return dirs.commonDir;
}

/** null when the path is not a git repo. */
export async function scanWorkRepo(repoPath: string): Promise<WorkRepoFacts | null> {
  const listed = await listWorktreesRaw(repoPath, { pooled: true });
  if (listed.length === 0) return null;
  const main = listed.find((wt) => wt.isMain) ?? listed[0];
  const root = main.path;
  const commonDir = commonDirOf(main, repoPath);

  // Refs and config are shared by every worktree; the asked path exists.
  const [changes, { counted, branches: read, refs }, identities, drafts] = await Promise.all([
    Promise.all(listed.map(worktreeChanges)),
    readCounts(repoPath, listed, loadBaseBranchChoices()),
    readGithubIdentities(repoPath),
    listDrafts(commonDir),
  ]);
  const stacks = await readStacks(counted, refs);

  const worktrees = counted.map((wt, i): WorkWorktree => ({
    path: wt.path,
    branch: wt.branch,
    head: wt.head,
    isMain: wt.isMain,
    isBare: wt.isBare,
    lastActivity: wt.lastActivity,
    changedAt: changes[i].changedAt,
    aheadOfBase: wt.aheadOfBase,
    base: wt.baseBranch,
    uncommitted: changes[i].uncommitted,
  }));

  return {
    path: repoPath,
    root,
    name: repoName(main),
    worktrees,
    branches: read.branches,
    branchesCapped: read.capped,
    identities,
    drafts,
    stacks,
  };
}
