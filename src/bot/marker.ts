// The marker line is the bot's only memory: dedup, caps and pending confirmations are all read back from it.
// So it is read only from the bot's own comments, only from their last line, and anything malformed is ignored.
// Format: a Markdown link whose text is U+200C (zero-width non-joiner), invisible on Trello.
import { z } from 'zod';
import type { TComment } from '../trello/api.ts';

export type CapClass = 'static' | 'model' | 'research';
export type ReplyClass = CapClass | 'refusal';
export type Proposal = { action: { id: string; args: unknown }; expires: string };
export type ReplyMarker = { actionId: string; cls: ReplyClass; proposal?: Proposal; resolves?: string };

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
// New form: [<ZWNJ>](https://career-cards.invalid/r/<id>/<cls>[?<params>])
const NEW_LINK = /^\[‌\]\(https:\/\/career-cards\.invalid\/r\/([0-9a-f]{24})\/(static|model|research|refusal)(?:\?([^)]*))?\)$/;

const ProposalSchema = z.object({
  action: z.object({ id: z.string().min(1), args: z.custom<unknown>((v) => v !== undefined) }).strict(),
  expires: z.string().datetime({ offset: true }),
}).strict();

export function formatMarker(m: ReplyMarker): string {
  if (!ID.test(m.actionId)) throw new Error('marker: actionId is not a Trello id');
  if (!CLASSES.includes(m.cls)) throw new Error('marker: unknown class');
  if (m.resolves !== undefined && !ID.test(m.resolves)) throw new Error('marker: resolves is not a Trello id');
  let url = `${MARKER_URL_BASE}/r/${m.actionId}/${m.cls}`;
  const params: string[] = [];
  if (m.proposal) {
    if (!ProposalSchema.safeParse(m.proposal).success) throw new Error('marker: malformed proposal');
    params.push(`proposal=${Buffer.from(JSON.stringify(m.proposal), 'utf8').toString('base64url')}`);
  }
  if (m.resolves) params.push(`resolves=${m.resolves}`);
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

  // New URL form.
  const nm = NEW_LINK.exec(last);
  if (nm) {
    const marker: ReplyMarker = { actionId: nm[1]!, cls: nm[2] as ReplyClass };
    if (nm[3] !== undefined) {
      const params = new URLSearchParams(nm[3]);
      // Reject unknown params to keep the encoding canonical.
      for (const key of params.keys()) {
        if (key !== 'proposal' && key !== 'resolves') return null;
      }
      const propStr = params.get('proposal');
      const resolves = params.get('resolves');
      if (propStr !== null) {
        const proposal = decodeProposal(propStr);
        if (!proposal) return null;
        marker.proposal = proposal;
      }
      if (resolves !== null) {
        if (!ID.test(resolves)) return null;
        marker.resolves = resolves;
      }
    }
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
