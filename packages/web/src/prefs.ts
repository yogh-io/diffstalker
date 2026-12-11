/**
 * Client-side preferences in localStorage — the browser analog of the
 * CLI's ~/.config/diffstalker/config.json. One JSON blob under a single
 * key; every field validates on read, so absent or corrupt storage
 * degrades to the defaults instead of throwing.
 */

import { isThemeName } from './theme/themes';
import type { ThemeName } from './theme/themes';
import { isViewName } from '@diffstalker/core/view/urlGrammar';
import type { ViewName } from '@diffstalker/core/view/urlGrammar';
import { NO_UNCOMMITTED, type UncommittedParts } from '@diffstalker/core/types/compare';

export const PREFS_KEY = 'diffstalker:prefs';

// The view names are the URL grammar's closed first segment, so core owns
// them (`diffstalker link` builds the same URLs); re-exported here because
// this is where the rest of the app already reads them from.
export { VIEW_NAMES, isViewName } from '@diffstalker/core/view/urlGrammar';
export type { ViewName } from '@diffstalker/core/view/urlGrammar';

export const DIFF_MODES = ['unified', 'split'] as const;
export type DiffMode = (typeof DIFF_MODES)[number];

export function isDiffMode(value: unknown): value is DiffMode {
  return typeof value === 'string' && (DIFF_MODES as readonly string[]).includes(value);
}

export const IMAGE_DIFF_MODES = ['side-by-side', 'swipe', 'onion'] as const;
export type ImageDiffMode = (typeof IMAGE_DIFF_MODES)[number];

export function isImageDiffMode(value: unknown): value is ImageDiffMode {
  return typeof value === 'string' && (IMAGE_DIFF_MODES as readonly string[]).includes(value);
}

/** The Work page's sections a reader can fold away. */
export const WORK_SECTIONS = ['ask', 'work', 'candidates', 'done'] as const;
export type WorkSectionName = (typeof WORK_SECTIONS)[number];

/** The Work page's time filters, by key: last day, week, 2 weeks, month. */
export const WORK_WINDOWS = ['day', 'week', 'two-weeks', 'month'] as const;
export type WorkWindow = (typeof WORK_WINDOWS)[number];

export function isWorkWindow(value: unknown): value is WorkWindow {
  return typeof value === 'string' && (WORK_WINDOWS as readonly string[]).includes(value);
}

export interface Prefs {
  /** null = no explicit choice yet; derive from prefers-color-scheme. */
  theme: ThemeName | null;
  activeView: ViewName;
  recentRepos: string[];
  /**
   * Auto mode (read-only viewing): auto-select the newest-changed file
   * and auto-switch Changes/History on file-count transitions.
   */
  autoMode: boolean;
  /**
   * Diff syntax highlighting: when on, every diff surface tokenizes its
   * content lines (highlight.js) instead of rendering plain text. Global
   * — a single app-wide toggle in the header.
   */
  diffSyntax: boolean;
  /**
   * Diff layout: 'unified' (stacked) or 'split' (old | new, side by
   * side). Global — a single app-wide toggle in the header.
   */
  diffMode: DiffMode;
  /**
   * How an image diff compares its two sides: 'side-by-side' (the
   * default, and the only correct one when the sides differ in size),
   * 'swipe' (a clip-path wipe) or 'onion' (cross-fade). Global, like
   * diffMode — the choice belongs to the reader, not to a file.
   */
  imageDiffMode: ImageDiffMode;
  /**
   * Wrap long lines in diffs and the Explorer file viewer, instead of
   * horizontal scrolling. Global, off by default (matches the CLI's
   * wrapMode) — a small, low-key toggle in each pane's corner, not
   * grouped with the header's auto/syntax/split/follow toggles.
   */
  wrapEnabled: boolean;
  /**
   * Changes view files/diff split as a fraction of the container width
   * (landscape column layout); null = the view's default. Clamped to a
   * sane band on read.
   */
  changesSplit: number | null;
  /**
   * Portrait top-band heights, one per view, as a fraction of the
   * view's height; null = the view's default. Clamped on read.
   */
  changesTop: number | null;
  historyTop: number | null;
  compareTop: number | null;
  explorerTop: number | null;
  /**
   * The Compare view's include toggles: which uncommitted work the
   * compare folds in. Global, not per repo.
   */
  compareUncommitted: UncommittedParts;
  /**
   * The PR draft panel in Compare is shown. A reader preference, so it
   * lives here and not in the URL (docs/work-page.md §6).
   */
  prDraftOpen: boolean;
  /** The Work page groups rows under a heading per repo. */
  workByRepo: boolean;
  /** The Work page groups rows under last day / week / 2 weeks / month / older. */
  workByTime: boolean;
  /** The Work page sections the reader folded away. */
  workFolded: WorkSectionName[];
  /** The Work page's time filter; null = All. */
  workWithin: WorkWindow | null;
}

/** The prefs fields that store a split fraction (number | null). */
export type SplitPrefKey =
  'changesSplit' | 'changesTop' | 'historyTop' | 'compareTop' | 'explorerTop';

export const MAX_RECENT_REPOS = 8;

/** The band a stored changesSplit must fall in to be believed. */
export const CHANGES_SPLIT_MIN = 0.15;
export const CHANGES_SPLIT_MAX = 0.65;

/** The band a stored portrait top fraction must fall in to be believed. */
export const TOP_MIN = 0.1;
export const TOP_MAX = 0.6;

function defaults(): Prefs {
  return {
    theme: null,
    activeView: 'changes',
    recentRepos: [],
    autoMode: false,
    diffSyntax: false,
    diffMode: 'unified',
    imageDiffMode: 'side-by-side',
    wrapEnabled: false,
    changesSplit: null,
    changesTop: null,
    historyTop: null,
    compareTop: null,
    explorerTop: null,
    compareUncommitted: { ...NO_UNCOMMITTED },
    prDraftOpen: false,
    workByRepo: true,
    workByTime: false,
    workFolded: [],
    workWithin: null,
  };
}

/** A stored fraction is believed only when finite and inside its band. */
function readFraction(value: unknown, min: number, max: number): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return value >= min && value <= max ? value : null;
}

/**
 * Believed only when all three are booleans and unstaged comes with
 * staged: the daemon refuses unstaged alone.
 */
function readUncommitted(value: unknown): UncommittedParts {
  if (typeof value !== 'object' || value === null) return { ...NO_UNCOMMITTED };
  const { staged, unstaged, untracked } = value as Record<string, unknown>;
  if (
    typeof staged !== 'boolean' ||
    typeof unstaged !== 'boolean' ||
    typeof untracked !== 'boolean' ||
    (unstaged && !staged)
  ) {
    return { ...NO_UNCOMMITTED };
  }
  return { staged, unstaged, untracked };
}

const TOP_KEYS = ['changesTop', 'historyTop', 'compareTop', 'explorerTop'] as const;

function sanitize(raw: unknown): Prefs {
  const prefs = defaults();
  if (typeof raw !== 'object' || raw === null) return prefs;
  const record = raw as Record<string, unknown>;
  if (isThemeName(record.theme)) prefs.theme = record.theme;
  if (isViewName(record.activeView)) prefs.activeView = record.activeView;
  if (Array.isArray(record.recentRepos)) {
    prefs.recentRepos = record.recentRepos
      .filter((entry): entry is string => typeof entry === 'string')
      .slice(0, MAX_RECENT_REPOS);
  }
  if (typeof record.autoMode === 'boolean') prefs.autoMode = record.autoMode;
  if (typeof record.diffSyntax === 'boolean') prefs.diffSyntax = record.diffSyntax;
  if (isDiffMode(record.diffMode)) prefs.diffMode = record.diffMode;
  if (isImageDiffMode(record.imageDiffMode)) prefs.imageDiffMode = record.imageDiffMode;
  if (typeof record.wrapEnabled === 'boolean') prefs.wrapEnabled = record.wrapEnabled;
  prefs.changesSplit = readFraction(record.changesSplit, CHANGES_SPLIT_MIN, CHANGES_SPLIT_MAX);
  for (const key of TOP_KEYS) {
    prefs[key] = readFraction(record[key], TOP_MIN, TOP_MAX);
  }
  prefs.compareUncommitted = readUncommitted(record.compareUncommitted);
  if (typeof record.prDraftOpen === 'boolean') prefs.prDraftOpen = record.prDraftOpen;
  if (typeof record.workByRepo === 'boolean') prefs.workByRepo = record.workByRepo;
  if (typeof record.workByTime === 'boolean') prefs.workByTime = record.workByTime;
  const folded: unknown = record.workFolded;
  if (Array.isArray(folded)) {
    prefs.workFolded = WORK_SECTIONS.filter((name) => folded.includes(name));
  }
  if (isWorkWindow(record.workWithin)) prefs.workWithin = record.workWithin;
  return prefs;
}

export function loadPrefs(): Prefs {
  let text: string | null;
  try {
    text = localStorage.getItem(PREFS_KEY);
  } catch {
    return defaults();
  }
  if (text === null) return defaults();
  try {
    return sanitize(JSON.parse(text));
  } catch {
    return defaults();
  }
}

/** Merge a partial update into the stored prefs. Quota errors are swallowed. */
export function savePrefs(patch: Partial<Prefs>): void {
  const merged = { ...loadPrefs(), ...patch };
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(merged));
  } catch {
    // Storage unavailable (private mode, quota): prefs just don't persist.
  }
}
