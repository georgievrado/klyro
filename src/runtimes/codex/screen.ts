import { plainScreen, printable, screenRows } from "../../sessions/screen-redact.js";
import type { ScreenReader, TrustProblem } from "../types.js";

const prompt = /^\s*›(?:\s|$)/;
const trust = /^\s*(?:do you trust|trust (?:the files|this folder)|would you like to trust|1\. yes, trust this folder)/i;
const permission = /^\s*(?:would you like to (?:run|make|allow)|approve (?:this|command)|allow (?:once|this))/i;

function rows(screen: string) {
  return screenRows(plainScreen(screen)).map(printable);
}

// A completed answer can contain a previous dialog, including numbered options.
// An active composer below it supersedes it. A selected option also uses ›.
function dialog(screen: string) {
  const tail = rows(screen).slice(-20);
  const composer = tail.findLastIndex(row => prompt.test(row) && !/^\s*›\s+\d+\.\s/.test(row));
  return tail.slice(composer + 1).map(row => row.replace(/^\s*›\s+/, ""));
}

function slashMenu(screen: string) {
  return rows(screen).slice(-12).some(row => /^\s*›\s+\//.test(row));
}

// Codex 0.177.4 draws its empty placeholder dim, followed by a blank row,
// model and shortcuts. Plain captures and unfamiliar layouts must hold back.
function emptyComposer(screen: string) {
  const styled = screenRows(screen);
  const i = styled.length - 4;
  return i >= 0 && styled[i] === "\x1b[1m›\x1b[0m \x1b[2mAsk Codex to do anything" &&
    plainScreen(styled[i+1]!).trim() === "" && plainScreen(styled[i+2]!).includes(" · ") &&
    plainScreen(styled[i+3]!).trimStart().startsWith("← for agents · ? for shortcuts");
}

/** Check (d) is the one that reads the prompt itself. It always fails, so Klyro never answers Codex's trust prompt. */
const TRUST_IS_THE_OWNERS: TrustProblem = { check: "d", text: "(d) Codex's folder-trust prompt is the owner's to answer" };

export const codexScreen: ScreenReader = {
  state(screen) {
    const bottom = dialog(screen);
    if (bottom.some(row => trust.test(row))) return "needs-trust";
    return bottom.some(row => permission.test(row)) || slashMenu(screen) ? "menu" : "running";
  },
  // Codex prompts require manual confirmation. A numbered line is never
  // enough evidence that a keystroke will select the intended action.
  menuOptions: () => [],
  typedText: screen => emptyComposer(screen) ? undefined : "unknown",
  boxShowsMenu: screen => codexScreen.state(screen) !== "running",
  peek(screen) {
    const lines = rows(screen);
    const start = lines.findIndex(row => prompt.test(row));
    // A clipped capture can start in a multiline draft.
    return start < 0 ? "" : lines.slice(0, start).join("\n").trimEnd();
  },
  permissionPrompt: screen => dialog(screen).some(row => permission.test(row)),
  usageLimit: s => /usage limit|rate limit reached/i.test(s),
  compactAsk: s => /compact (this )?conversation/i.test(s),
  statusLine: s => /esc to interrupt/i.test(s),
  trust: {
    read: () => [TRUST_IS_THE_OWNERS],
    option: "Trust", noOption: "Exit", keys: { toTrust: "Down", confirm: "Enter" },
  },
};
