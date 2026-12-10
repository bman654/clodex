import { carriesClassifierPhrase, refusal } from '../claude-mod/hooks/tag.js';

/**
 * The refusal for a configured clodex route that cannot be served. `reason` is clodex's own text;
 * whoever interpolates an id into it quotes that id with `quote()`, so a classifier phrase in the id
 * costs only the id. A reason that still carries one is left out, keeping the route and the command.
 */
export function routeUnavailableMessage(modelId: string, reason?: string): string {
  const detail = reason && !carriesClassifierPhrase(reason) ? `: ${reason}` : '';
  return refusal(q => (
    `Clodex model route '${q(modelId)}' is unavailable${detail}. Run \`clodex models --list\` to inspect saved routes and aliases.`
  ));
}
