// The only things the bot can do. The router model may return nothing but a catalogued id with args from its schema,
// so RouterOutputSchema is a security boundary: keep every args schema strict and its values closed or format-checked.
import { z } from 'zod';
import { afterTrigger } from './command.ts';
import type { Trigger } from './command.ts';

export type Stage = 'code' | 'reader' | 'advisor';

export type ActionSpec = {
  id: string;
  /** The English verb first, then aliases. Matched case-insensitively. */
  verbs: string[];
  stage: Stage;
  router: 'auto';
  args: z.ZodType;
  /** Turns the text after a static verb into the input for `args`. */
  textArgs: (rest: string) => unknown;
  /** Shown when a static command's arguments don't parse. */
  usage: string;
  /** The help line: what the action tells the user. */
  about: string;
  /** When set, the router may only pick this action when the user's request matches this regexp.
   *  Planted job text that talks the gullible model into picking the action is refused. */
  covers?: RegExp;
};

export const REPLY_MAX = 4000;

const NoArgs = z.object({}).strict();

const simple = (id: string, verbs: string[], stage: Stage, about: string): ActionSpec =>
  ({ id, verbs, stage, router: 'auto', args: NoArgs, textArgs: () => ({}), usage: verbs[0]!, about });

export const CATALOGUE: ActionSpec[] = [
  simple('check_posting', ['check'], 'code', 'checks whether the posting is still open; moves it to Closed if not.'),
  {
    id: 'explain_filter', verbs: ['why'], stage: 'reader', router: 'auto',
    args: z.object({
      // The link ends up in a reply comment, so only web links are allowed (no javascript:, data:, file:).
      link: z.string().url().refine((u) => /^https?:\/\//i.test(u), { message: 'only http(s) links' }),
    }).strict(),
    textArgs: (rest) => ({ link: rest }),
    usage: 'why <link>',
    about: 'why a job you found elsewhere has no card. Or just ask "why didn\'t I get this?" on a card.',
  },
  { ...simple('refresh_board', ['refresh'], 'code', 'moves cards whose posting closed to Closed.'),
    covers: /\brefresh\b|\btidy (up )?the board\b|\bclean up the board\b|\bmove closed (cards|jobs|postings)\b/i },
  simple('show_last_run', ['last'], 'code', 'a summary of the latest run, with a link.'),
  { ...simple('start_run', ['run'], 'code', 'starts a manual run.'),
    covers: /\b(start|kick off|do|launch)\s+(a\s+)?(new\s+)?(run|search|scan)\b|\bsearch again\b|\brun (a )?search\b|\bfind (me )?new jobs\b/i },
  {
    id: 'refilter_column', verbs: ['refilter'], stage: 'reader', router: 'auto',
    args: NoArgs, textArgs: () => ({}), usage: 'refilter',
    about: "moves cards that no longer pass your Config to Irrelevant, and back when they pass again.",
    covers: /\brefilter\b|\bfilter (the board |my jobs )?again\b|\bre-?apply (my )?(profile|config|filters)\b|\b(i )?changed my (profile|config)\b/i,
  },
  simple('why_here', ['why-here'], 'reader', 'explains why this job card is on your board: profile, search, filters, score, and what to change.'),
  {
    id: 'would_pass', verbs: ['would-pass'], stage: 'reader', router: 'auto',
    args: z.object({
      link: z.string().url().refine((u) => /^https?:\/\//i.test(u), { message: 'only http(s) links' }).optional(),
    }).strict(),
    textArgs: (rest) => rest ? { link: rest } : {},
    usage: 'would-pass [<link>]',
    about: "checks if this job card (or a job at <link>) would pass your current filters and score; changes nothing.",
  },
  {
    id: 'not_for_me', verbs: ['not-for-me'], stage: 'reader', router: 'auto',
    args: z.object({ reason: z.string().min(1).max(500) }).strict(),
    textArgs: (rest) => ({ reason: rest }),
    usage: 'not-for-me <reason>',
    about: "tells you which Config card to change and what to write; changes nothing.",
  },
  simple('similar_titles', ['similar-titles'], 'reader', 'suggests job titles close to yours to add to Role names I\'d take.'),
];

const BUILTINS = new Map<string, 'help'>([['help', 'help']]);

/** Every word that can follow the trigger as a command; relay/src/gate.ts keeps a copy for run names. */
export const STATIC_VERBS: string[] = [...BUILTINS.keys(), ...CATALOGUE.flatMap((s) => s.verbs)];

const actionOption = (s: ActionSpec) => z.object({ id: z.literal(s.id), args: s.args }).strict();
type ActionOption = ReturnType<typeof actionOption>;

export const RouterOutputSchema = z.object({
  reply: z.string().max(REPLY_MAX),
  action: z.discriminatedUnion('id', CATALOGUE.map(actionOption) as [ActionOption, ActionOption, ...ActionOption[]]).nullable(),
}).strict();
export type RouterOutput = z.infer<typeof RouterOutputSchema>;

export type StaticMatch =
  | { kind: 'builtin'; name: 'help' }
  | { kind: 'action'; spec: ActionSpec; args: unknown }
  | { kind: 'none' };

/** A comment that starts with the keyword or `@<botUsername>`, then a verb. Anything that isn't a full static command is `none` and goes to the router. */
export function matchStatic(comment: string, t: Trigger): StaticMatch {
  const after = afterTrigger(comment, t);
  const m = after === null ? null : /^\s*(\S*)([\s\S]*)$/.exec(after);
  if (!m) return { kind: 'none' };
  const word = m[1]!.toLowerCase();
  const rest = m[2]!.trim();

  // A builtin only counts on its own: "help me with this" is a question for the router, not the help command.
  const builtin = BUILTINS.get(word);
  if (builtin) return rest ? { kind: 'none' } : { kind: 'builtin', name: builtin };

  const spec = CATALOGUE.find((s) => s.verbs.includes(word));
  if (!spec) return { kind: 'none' };
  // "@bot why so low?" is a question, not a command with bad arguments: free text is the router's job.
  if (rest && spec.args === NoArgs) return { kind: 'none' };
  const parsed = spec.args.safeParse(spec.textArgs(rest));
  if (parsed.success) return { kind: 'action', spec, args: parsed.data };
  return { kind: 'none' };
}
