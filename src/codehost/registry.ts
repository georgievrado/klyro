import type { GitHubClient } from "../github/codehost.js";
import { GitHubCodeHost } from "../github/codehost.js";
import type { ChangeRef, ProviderId, TicketRef } from "../refs.js";
import type { CodeHost } from "./codehost.js";

/** One code host per provider id. */
export type CodeHosts = Readonly<Record<ProviderId, CodeHost>>;

export function createCodeHosts(client: GitHubClient, configDir?: string): CodeHosts {
  return { github: new GitHubCodeHost(client, async ticket => {
    if (!configDir) throw new Error("Linear configuration required");
    const { linearKey, loadLinear } = await import("../linear/config.js");
    const mapping = loadLinear(configDir);
    const key = linearKey(configDir);
    if (!mapping || !key) throw new Error("Configure Linear and linear.key first");
    return (await import("../linear/attachments.js")).associatedPulls(ticket, mapping, key);
  }) };
}

/** The code host a ticket's or change's ref belongs to. */
export function codeHostFor(hosts: CodeHosts, ref: TicketRef | ChangeRef): CodeHost {
  return hosts[ref.provider === "linear" ? "github" : ref.provider];
}
