import type { BoardLayout, CardSpec, ListSpec } from '../sample/layout.ts';
import { sourcesCardDesc } from '../sample/layout.ts';
import { starterProfiles } from '../sample/profiles.ts';
import { JOB_LISTS } from '../../src/trello/cards.ts';
import { SYSTEM_LIST_SINGLE, RUNS_LIST_SINGLE, SHARED_LIST_NAMES } from '../../src/trello/list-roles.ts';

const yaml = (body: string, note: string): string => `${note}\n\n\`\`\`yaml\n${body}\`\`\``;

function settings(allowed: string[]): CardSpec {
  return {
    name: 'Settings',
    desc: yaml(
      `timezone: Europe/Berlin\nproviders: [gemini]\nlinkedin: false\nallowed_members: [${allowed.join(', ')}]\nbot_keyword: /bot\n`,
      'Settings for the run and the bot. Only the YAML block is read.',
    ),
  };
}

/** The two reserved system lists on the Settings board. */
function systemLists(allowed: string[]): ListSpec[] {
  return [
    {
      name: SYSTEM_LIST_SINGLE,
      cards: [
        settings(allowed),
        { name: 'Sources', desc: sourcesCardDesc(), checklists: [{ name: 'Add', items: [] }, { name: 'Drop', items: [] }] },
        { name: 'Schedule', desc: 'The nightly run is started by a Trello automation rule. Edit that rule to change the time.' },
      ],
    },
    { name: RUNS_LIST_SINGLE, cards: [] },
  ];
}

/** Adds emoji prefixes to all profile columns for the unified Settings board:
 *  shared lists (Deal-breakers, Nice to have, About me) get "👤 "; profile lists get "👤 Profile: ". */
function prefixProfileCols(layout: BoardLayout): BoardLayout {
  return {
    ...layout,
    lists: layout.lists.map((l) =>
      SHARED_LIST_NAMES.has(l.name.trim())
        ? { ...l, name: `\u{1F464} ${l.name}` }
        : { ...l, name: `\u{1F464} Profile: ${l.name}` },
    ),
  };
}

function layout(allowed: string[]): { jobs: BoardLayout; settings: BoardLayout } {
  const profiles = prefixProfileCols(starterProfiles());
  return {
    jobs: {
      labels: [],
      lists: JOB_LISTS.map((name) => ({ name, cards: [] })),
    },
    settings: {
      labels: [],
      lists: [...profiles.lists, ...systemLists(allowed)],
    },
  };
}

/** With nobody in allowed_members, nobody can command the bot until `starterLayout` names the owner. */
export const STARTER: { jobs: BoardLayout; settings: BoardLayout } = layout([]);

export function starterLayout(owner: string): { jobs: BoardLayout; settings: BoardLayout } {
  return layout([owner]);
}
