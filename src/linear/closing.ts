/**
 * The words that make Linear complete an issue when a pull request merges
 * (https://linear.app/docs/github). Linear's API does not say whether an
 * attachment is a closing link or only a mention, so Klyro reads the pull
 * request's own title and body. It reads only the documented form, a closing
 * word followed by an issue or a list of issues: a reference it does not
 * recognise closes nothing.
 */
import { visibleLines } from "../github/closing.js";
import type { TicketRef } from "../refs.js";
import { linearParts } from "./refs.js";

/** A closing word on its own. "part of", "ref" and "related to" are not among them. */
const KEYWORD = /(?<![\p{L}\p{N}_-])(?:close[sd]?|closing|fix(?:e[sd]|ing)?|resolv(?:e[sd]?|ing)|complet(?:e[sd]?|ing)|implement(?:s|ed|ing)?):?[ \t]+/giu;
/** One issue: its id or its linear.app link, bare or as a Markdown link. The whole number is read, so APP-42 is never APP-4. */
const ISSUE = /\[?(?:https:\/\/linear\.app\/([a-z0-9-]+)\/issue\/)?([A-Z][A-Z0-9]{0,19}-[1-9]\d{0,15})(?![\p{L}\p{N}_-])(?:\/[\w-]*)?(?:\]\([^\s()]*\))?/iuy;
/** What stands between two issues of one list. */
const SEPARATOR = /[ \t]*(?:,[ \t]*(?:and[ \t]+)?|[ \t]and[ \t]+)/iy;

/**
 * Each issue of the ticket's own team, as `APP-42`, that a closing word in
 * `text` names. Text Markdown does not show (comments, code) does not count,
 * and neither does another prefix: "fix UTF-8" names no issue.
 */
export function linearClosings(text: string, ticket: TicketRef): string[] {
  const { workspace, id } = linearParts(ticket.key);
  const team = id.slice(0, id.lastIndexOf("-") + 1);
  const found = new Set<string>();
  for (const shown of visibleLines(text)) {
    const line = shown.replace(/`[^`]*`/g, "`").replace(/<!--.*?(?:-->|$)/g, "\u0000");
    for (const keyword of line.matchAll(KEYWORD)) {
      let at = keyword.index + keyword[0].length;
      for (;;) {
        ISSUE.lastIndex = at;
        const issue = ISSUE.exec(line);
        if (issue === null) break;
        const named = (issue[2] ?? "").toUpperCase();
        if (named.startsWith(team) && (issue[1] === undefined || issue[1].toLowerCase() === workspace)) found.add(named);
        SEPARATOR.lastIndex = ISSUE.lastIndex;
        if (SEPARATOR.exec(line) === null) break;
        at = SEPARATOR.lastIndex;
      }
    }
  }
  return [...found];
}
