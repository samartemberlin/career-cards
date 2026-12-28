// User config read from Trello: the System board's Settings and Sources cards, and the free-text Profiles board.
import { z } from 'zod';
import { load } from 'js-yaml';
import type { ProfilesBoard } from '../trello/profiles-board.ts';

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

const TIMEZONES = new Set(Intl.supportedValuesOf('timeZone'));

const BOT_KEYWORD = '/bot';
export const isBotKeyword = (s: string): boolean => s.length >= 2 && s.length <= 20 && /^\/[A-Za-z][\w-]*$/.test(s);

export const SettingsSchema = z.object({
  timezone: z.string().default('Europe/Berlin')
    // Intl's list leaves out names its own formatter accepts, such as UTC.
    .refine((tz) => TIMEZONES.has(tz) || isFormatterZone(tz), (tz) => ({ message: `unknown timezone ${JSON.stringify(tz)}` })),
  providers: z.array(z.string().min(1)).min(1),
  models: z.record(z.string(), z.string()).optional(),
  scoring_cap: z.number().int().positive().default(150),
  min_score: z.number().int().min(0).max(10).default(4),
  // timeout-minutes: 90 in the reusable run workflow; ≥5 min margin required
  run_minutes: z.number().int().min(10).max(85).default(55),
  linkedin_descriptions: z.number().int().min(0).max(500).default(40),
  labels: z.array(z.object({ name: z.string().min(1), color: z.string().min(1) }).strict()).optional(),
  linkedin: z.boolean().default(false),
  allowed_members: z.array(z.string().min(1)).default([]),
  // Falls back instead of failing: one bad word here would otherwise stop the bot from answering at all.
  bot_keyword: z.string().refine(isBotKeyword).catch(BOT_KEYWORD),
  caps: z.object({
    model_per_day: z.number().int().nonnegative().default(30),
    model_per_card_per_day: z.number().int().nonnegative().default(8),
    research_per_day: z.number().int().nonnegative().default(10),
    static_per_day: z.number().int().nonnegative().default(100),
  }).strict().default({}),
}).strict();
export type Settings = z.infer<typeof SettingsSchema>;

/** Top-level key names of the settings schema. Used by the no-fence line fallback. */
const TOP_LEVEL_SETTINGS_KEYS = Object.keys(SettingsSchema.shape);

/** All known key names (top-level + caps sub-object). Used for "did you mean" hints. */
export const SETTINGS_KEYS: readonly string[] = [
  ...TOP_LEVEL_SETTINGS_KEYS,
  'model_per_day', 'model_per_card_per_day', 'research_per_day', 'static_per_day',
];

function isFormatterZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const NOTE_SEPARATOR = ' — ';

function splitNote(item: string): [string, string] {
  const at = item.indexOf(NOTE_SEPARATOR);
  return at < 0 ? [item.trim(), ''] : [item.slice(0, at).trim(), item.slice(at + NOTE_SEPARATOR.length).trim()];
}

/** `Name — careers_url`, the shape career-ops' tracked_companies takes. */
export const CompanySourceSchema = z.string().transform((item, ctx) => {
  const [name, url] = splitNote(item);
  if (!name || !/^https?:\/\/\S+$/.test(url)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: `expected "Name — careers_url" with an http(s) careers_url, got ${JSON.stringify(item)}` });
    return z.NEVER;
  }
  return { name, careers_url: url };
});

export const SourcesSchema = z.object({ add: z.array(CompanySourceSchema), drop: z.array(z.string().min(1)) });
export type Sources = z.infer<typeof SourcesSchema>;

/** Non-fatal config notices (e.g. ignored list looks like a profile). Threaded to the run's warnings. */
export type UserConfig = {
  settings: Settings;
  sources: Sources;
  board: ProfilesBoard;
  sharedCv: string;
  personalDetails: string[];
  notices: string[];
};

// Accept ```yaml, ```yml, ``` (no tag), any case, optional trailing whitespace.
const FENCE_OPEN = /^[ \t]*```[ \t]*(ya?ml)?[ \t]*$/im;
const FENCE_CLOSE = /^[ \t]*```[ \t]*$/m;

// Keys that look like YAML top-level settings lines for the no-fence fallback (top-level only).
const KNOWN_KEY_RE = new RegExp(
  `^(${TOP_LEVEL_SETTINGS_KEYS.map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})[ \\t]*:`,
);

/** Levenshtein edit distance (bounded for performance). Returns `Infinity` if `> maxDist`. */
function editDistance(a: string, b: string, maxDist = 4): number {
  if (Math.abs(a.length - b.length) > maxDist) return Infinity;
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  const curr = new Array<number>(b.length + 1);
  for (let i = 1; i <= a.length; i++) {
    curr[0] = i;
    for (let j = 1; j <= b.length; j++) {
      curr[j] = a[i - 1] === b[j - 1]
        ? prev[j - 1]!
        : 1 + Math.min(prev[j]!, curr[j - 1]!, prev[j - 1]!);
    }
    for (let j = 0; j <= b.length; j++) prev[j] = curr[j]!;
  }
  const d = prev[b.length]!;
  return d > maxDist ? Infinity : d;
}

/** Returns the closest known settings key within edit distance 2 (or ⌊len/5⌋ for longer keys). */
function closestKey(key: string): string | null {
  const threshold = Math.max(2, Math.floor(key.length / 5));
  let best: string | null = null;
  let bestDist = Infinity;
  for (const k of SETTINGS_KEYS) {
    const d = editDistance(key, k, threshold);
    if (d < bestDist) { bestDist = d; best = k; }
  }
  return bestDist <= threshold ? best : null;
}

/** Builds a user-readable "did you mean X?" hint for unrecognized Zod key issues. */
export function unknownKeyHint(issue: z.ZodIssue): string {
  if (issue.code !== z.ZodIssueCode.unrecognized_keys) return issue.message;
  const keys: string[] = (issue as z.ZodIssue & { keys: string[] }).keys ?? [];
  const parts = keys.map((k) => {
    const s = closestKey(k);
    return s ? `'${k}' (did you mean '${s}'?)` : `'${k}'`;
  });
  return `Unrecognized key(s): ${parts.join(', ')}`;
}

/** Finds the first code fence (yaml / yml / no-tag) and returns its body, or null if none found. */
function extractFenceBody(desc: string): string | null {
  const lines = desc.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (!FENCE_OPEN.test(lines[i]!)) continue;
    // Find matching close fence
    for (let j = i + 1; j < lines.length; j++) {
      if (FENCE_CLOSE.test(lines[j]!)) {
        return lines.slice(i + 1, j).join('\n');
      }
    }
  }
  return null;
}

/** Extracts YAML-like lines from a description when no code fence is present.
 *  Keeps: top-level `known-key: ...` lines, their indented continuations, `- item` list lines, `# comments`.
 *  A list/indented line after a blank line is kept only when the last key had no inline value
 *  (e.g. `allowed_members:` with the list on the next line(s)), so prose bullets after a blank do not leak in.
 *  Skips prose lines. Returns null when nothing usable is found. */
function extractLineFallback(desc: string): string | null {
  const lines = desc.split(/\r?\n/);
  const kept: string[] = [];
  let inKnownBlock = false;
  let keyHasInlineValue = false;
  let afterBlank = false;

  for (const line of lines) {
    if (/^[ \t]*#/.test(line)) {
      kept.push(line);
      continue;
    }
    // Indented or list continuation
    if (/^[ \t]/.test(line) || /^-[ \t]/.test(line)) {
      if (inKnownBlock && (!afterBlank || !keyHasInlineValue)) {
        kept.push(line);
        afterBlank = false;
      } else {
        // Continuation after blank on an inline-value key → end block, drop line
        inKnownBlock = false;
      }
      continue;
    }
    // Blank line: keep (valid YAML structure), do not reset continuation
    if (line.trim() === '') { kept.push(line); afterBlank = true; continue; }
    // Top-level key: value line
    if (KNOWN_KEY_RE.test(line)) {
      const m = KNOWN_KEY_RE.exec(line)!;
      keyHasInlineValue = line.slice(m[0].length).trim().length > 0;
      kept.push(line);
      inKnownBlock = true;
      afterBlank = false;
    } else {
      inKnownBlock = false;
      afterBlank = false;
    }
  }

  return kept.length ? kept.join('\n') : null;
}

export function parseYamlBlock(desc: string): unknown {
  const body = extractFenceBody(desc);
  if (body !== null) {
    try {
      return load(body);
    } catch (e) {
      throw new ConfigError(`invalid YAML in the card description: ${String(e)}`);
    }
  }

  // No fence: try line-by-line extraction of known keys
  const fallback = extractLineFallback(desc);
  if (fallback !== null) {
    try {
      return load(fallback);
    } catch (e) {
      throw new ConfigError(`invalid YAML in the card description: ${String(e)}`);
    }
  }

  throw new ConfigError('no YAML block in the card description');
}
