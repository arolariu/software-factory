import {
  MCP_LISTING_REASON_MESSAGES,
  MCP_PLACE_FIELD_MESSAGES,
  MCP_STATIC_FIELD_MESSAGES,
  MCP_TEXT_INVALID_SUFFIX,
} from './constants.js';

/** Formats an MCP server validation field problem into an actionable sentence naming its server and field. */
export function fieldMessage(problem: { field: string; code: string }): string {
  const place = problem.field.replace(/^(servers\.[^.]+)\./, '$1 · ');
  if (problem.code === 'TEXT_INVALID') {
    return `${place} ${MCP_TEXT_INVALID_SUFFIX}`;
  }
  const placeMessage = MCP_PLACE_FIELD_MESSAGES[problem.code];
  if (placeMessage !== undefined) {
    return `${place}: ${placeMessage}`;
  }
  const message = MCP_STATIC_FIELD_MESSAGES[problem.code] ?? problem.code;
  return /^servers\./.test(problem.field) && !message.startsWith(place) ? `${place}: ${message}` : message;
}

/** Translates a failed remote MCP tool-listing reason code into an actionable owner message. */
export function listingMessage(reason: string): string {
  return MCP_LISTING_REASON_MESSAGES[reason] ?? `The server's tools couldn't be listed (${reason}).`;
}
