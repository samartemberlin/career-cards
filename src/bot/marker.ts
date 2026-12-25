// The marker line is the bot's only memory: dedup, caps and pending confirmations are all read back from it.
// So it is read only from the bot's own comments, only from their last line, and anything malformed is ignored.
// Format: a Markdown link whose text is U+200C (zero-width non-joiner), invisible on Trello.
import { z } from 'zod';
import type { TComment } from '../trello/api.ts';

export type CapClass = 'static' | 'model' | 'research';
export type ReplyClass = CapClass | 'refusal';
export type Proposal = { action: { id: string; args: unknown }; expires: string };
export type ReplyMarker = { actionId: string; cls: ReplyClass; proposal?: Proposal; resolves?: string; refilter?: string };

/** Old text prefix — kept for backward-compat parsing of existing comments only. */
export const MARKER_PREFIX = 'career-cards-reply:';
/** Old continuation prefix — kept for backward-compat detection only. */
export const CONT_PREFIX = 'career-cards-reply-cont:';

const ZWNJ = '‌';
const MARKER_URL_BASE = 'https://career-cards.invalid';

/** Ends parts 2+ of a split reply, so the relay can drop them too; parseMarker ignores it. */
export const formatCont = (actionId: string): string => `[${ZWNJ}](${MARKER_URL_BASE}/c/${actionId})`;

const CLASSES: readonly ReplyClass[] = ['static', 'model', 'research', 'refusal'];
const ID = /^[0-9a-f]{24}$/;
// Old form for backward-compat parsing.
const OLD_LINE = /^career-cards-reply: ([0-9a-f]{24}) (static|model|research|refusal)(?: proposal=([A-Za-z0-9_-]+))?(?: resolves=([0-9a-f]{24}))?$/;
// New form: [<ZWNJ>](https://career-cards.invalid/r/<id>/<cls>[?proposal=<b64url>][&resolves=<hex24>][&refilter=<cursor>])
// Proposal, resolves and refilter are captured as separate groups (like OLD_LINE); no URLSearchParams.
// `refilter` marks a refilter reply: `<listId>.<cardId>` (where the next refilter resumes) or `done` (start fresh).
const REFILTER = /^(?:[0-9a-f]{24}\.[0-9a-f]{24}|done)$/;
const NEW_LINK = /^\[‌\]\(https:\/\/career-cards\.invalid\/r\/([0-9a-f]{24})\/(static|model|research|refusal)(?:\?proposal=([A-Za-z0-9_-]+))?(?:[?&]resolves=([0-9a-f]{24}))?(?:[?&]refilter=([0-9a-f]{24}\.[0-9a-f]{24}|done))?\)$/;

const ProposalSchema = z.object({
  action: z.object({ id: z.string().min(1), args: z.custom<unknown>((v) => v !== undefined) }).strict(),
  expires: z.string().datetime({ offset: true }),
}).strict();

export function formatMarker(m: ReplyMarker): string {
  if (!ID.test(m.actionId)) throw new Error('marker: actionId is not a Trello id');
  if (!CLASSES.includes(m.cls)) throw new Error('marker: unknown class');
  if (m.resolves !== undefined && !ID.test(m.resolves)) throw new Error('marker: resolves is not a Trello id');
  if (m.refilter !== undefined && !REFILTER.test(m.refilter)) throw new Error('marker: malformed refilter cursor');
  let url = `${MARKER_URL_BASE}/r/${m.actionId}/${m.cls}`;
  const params: string[] = [];
  if (m.proposal) {
    if (!ProposalSchema.safeParse(m.proposal).success) throw new Error('marker: malformed proposal');
    params.push(`proposal=${Buffer.from(JSON.stringify(m.proposal), 'utf8').toString('base64url')}`);
  }
  if (m.resolves) params.push(`resolves=${m.resolves}`);
  if (m.refilter) params.push(`refilter=${m.refilter}`);
  if (params.length) url += `?${params.join('&')}`;
  return `[${ZWNJ}](${url})`;
}

function decodeProposal(b64: string): Proposal | null {
  const bytes = Buffer.from(b64, 'base64url');
  // Node's decoder skips characters it can't read; only the canonical encoding counts.
  if (bytes.toString('base64url') !== b64) return null;
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return null;
  }
  const parsed = ProposalSchema.safeParse(json);
  return parsed.success ? (parsed.data as Proposal) : null;
}

export function parseMarker(text: string): ReplyMarker | null {
  const last = text.split('\n').map((l) => l.trim()).filter(Boolean).at(-1);
  if (last === undefined) return null;

  // New URL form — groups match OLD_LINE structure; no URLSearchParams (would percent-decode).
  const nm = NEW_LINK.exec(last);
  if (nm) {
    const marker: ReplyMarker = { actionId: nm[1]!, cls: nm[2] as ReplyClass };
    if (nm[3] !== undefined) {
      const proposal = decodeProposal(nm[3]);
      if (!proposal) return null;
      marker.proposal = proposal;
    }
    if (nm[4] !== undefined) marker.resolves = nm[4];
    if (nm[5] !== undefined) marker.refilter = nm[5];
    return marker;
  }

  // Old text form — backward compat for existing comments.
  const m = OLD_LINE.exec(last);
  if (!m) return null;
  const marker: ReplyMarker = { actionId: m[1]!, cls: m[2] as ReplyClass };
  if (m[3] !== undefined) {
    const proposal = decodeProposal(m[3]);
    if (!proposal) return null;
    marker.proposal = proposal;
  }
  if (m[4] !== undefined) marker.resolves = m[4];
  return marker;
}

export function botMarkers(comments: TComment[], botId: string): (ReplyMarker & { comment: TComment })[] {
  const out: (ReplyMarker & { comment: TComment })[] = [];
  if (!botId) return out;
  for (const comment of comments) {
    if (comment.idMemberCreator !== botId) continue;
    const marker = parseMarker(comment.text);
    if (marker) out.push({ ...marker, comment });
  }
  return out;
}
