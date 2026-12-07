import { servedNumber } from "./i18n/format";

/** Maximum valid names printed inline before summarizing the rest. */
export const REFUSAL_LIST_CAP = 10;

/**
 * Formats a non-empty list of valid names for a tool refusal.
 * Short lists print every item; long lists print the count, the first names
 * and the read that lists the rest. `counted` says what the count is, so a
 * list read only in part never calls its count the total.
 */
export function formatRefusalList(
  items: readonly string[],
  readRest?: string,
  cap = REFUSAL_LIST_CAP,
  counted = "total",
): string {
  if (items.length <= cap) return items.join(", ");
  const shown = items.slice(0, cap).join(", ");
  const rest = servedNumber(items.length - cap);
  const total = servedNumber(items.length);
  return readRest
    ? // i18n-exempt: refusal text served to an agent, never shown to a person
      `${total} ${counted}, first ${servedNumber(cap)}: ${shown} (${rest} more; ${readRest})`
    : // i18n-exempt: refusal text served to an agent, never shown to a person
      `${total} ${counted}, first ${servedNumber(cap)}: ${shown} (${rest} more)`;
}

/** Refusal when `close` names an unknown card: lists only the caller's own open cards. */
export function unknownCloseCardRefusal(
  id: string,
  actor: { kind: "firstmate" } | { kind: "crewmate"; taskId: string },
  openCards: Iterable<{ id: string; taskId?: string | undefined }>,
  firstmatePrefix: string,
): string {
  const open: string[] = [];
  for (const entry of openCards) {
    if (
      actor.kind === "firstmate"
        ? entry.id.startsWith(firstmatePrefix)
        : entry.taskId === actor.taskId
    ) {
      open.push(`"${entry.id}"`);
    }
  }
  const readRest =
    actor.kind === "firstmate"
      ? // i18n-exempt: refusal text served to an agent, never shown to a person
        "read open cards with crew_status for the rest"
      : // i18n-exempt: refusal text served to an agent, never shown to a person
        "read your task with tasks for the rest";
  const available =
    open.length > 0
      ? // i18n-exempt: refusal text served to an agent, never shown to a person
        ` Your open cards are ${formatRefusalList(open, readRest)}.`
      : // i18n-exempt: refusal text served to an agent, never shown to a person
        " You have no open cards.";
  // i18n-exempt: refusal text served to an agent, never shown to a person
  return `Unknown card "${id}".${available}`;
}

/** Refusal when `replyToCard` names an unknown card: lists open cards. */
export function unknownOpenCardRefusal(id: string, openIds: readonly string[]): string {
  const available =
    openIds.length > 0
      ? // i18n-exempt: refusal text served to an agent or caller, never shown to a person
        ` Open cards: ${formatRefusalList(
          openIds.map((openId) => `"${openId}"`),
          "read the card stack for the rest",
        )}.`
      : // i18n-exempt: refusal text served to an agent or caller, never shown to a person
        " No cards are open.";
  // i18n-exempt: refusal text served to an agent or caller, never shown to a person
  return `Unknown card "${id}".${available}`;
}
