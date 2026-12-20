import type { ConfigProblem } from '../trello/config.ts';

const FIX_HEADER = 'These cards need a fix before a run can start:';

/** The config problems as a reply: card and list names only, links dropped. */
export function configFixText(problems: ConfigProblem[]): string {
  const clean = (s: string) => s.replace(/https?:\/\/\S+/g, '').replace(/[\s,:]+$/, '');
  return `${FIX_HEADER}\n${problems.map((p) => `- ${p.where}: ${clean(p.message)}`).join('\n')}`;
}
