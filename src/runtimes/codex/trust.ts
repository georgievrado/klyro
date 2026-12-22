import { hookCommands } from "./cli.js";

interface Hook {
  command?: string;
  source: string;
  eventName: string;
  enabled: boolean;
  trustStatus: string;
  matcher: string | null;
}

export function pendingHooks(hooks: Hook[], node: string, bin: string): string[] {
  return hookCommands(node, bin).filter(({ event, command, matcher }) => !hooks.some(h =>
    h.source === "sessionFlags" && h.command === command && h.eventName === event[0]!.toLowerCase() + event.slice(1)
    && h.matcher === (matcher ?? null) && h.enabled === true && ["trusted", "managed"].includes(h.trustStatus)
  )).map(h => h.event);
}
