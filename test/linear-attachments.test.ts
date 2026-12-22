import { chmod, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tempDir } from "./helpers.js";
import { linearKey, loadLinear } from "../src/linear/config.js";
import { expect, it } from "vitest";
import { associatedPulls } from "../src/linear/attachments.js";
import { linearRef } from "../src/linear/refs.js";
import { GitHubCodeHost, type GitHubClient } from "../src/github/codehost.js";

const mapping = { workspace: "example", prefix: "APP", team: "11111111-1111-4111-8111-111111111111", repo: "owner/app" };
const ticket = linearRef(mapping, "APP-42");
const identity = { identifier: "APP-42", team: { id: mapping.team } };
const url = "https://github.com/owner/app/pull/81";
const pageInfo = { hasNextPage: false, endCursor: null };
const link = { url, sourceType: "github" };
function mock(links = [identity], workspace = mapping.workspace) {
  return (async (_url, init) => {
    const { query, variables } = JSON.parse(String(init?.body));
    if (query.includes("attachmentsForURL")) {
      expect(variables.url).toBe(url);
      return Response.json({ data: { attachmentsForURL: { nodes: links.map(issue => ({ issue })), pageInfo } } });
    }
    expect(variables.id).toBe(identity.identifier);
    const attachments = variables.after === "next"
      ? { nodes: [link, link], pageInfo }
      : { nodes: [{ ...link, url: url.replace("owner", "other") }, { ...link, sourceType: "custom" },
          { ...link, url: url + "/files" }], pageInfo: { hasNextPage: true, endCursor: "next" } };
    return Response.json({ data: { viewer: { organization: { urlKey: workspace } }, issue: { ...identity, attachments } } });
  }) as typeof fetch;
}
function host(overrides = {}) {
  const graphql = async (query: string, variables: Record<string, unknown>) => {
    expect(query).toContain("pullRequest(number:");
    expect(variables).toMatchObject({ number: 81, owner: "owner", repo: "app", withChecks: true, checksApp: 7 });
    return { repository: { pullRequest: {
      number: 81, url, isDraft: false, mergedAt: null, baseRefName: "main", reviewDecision: null,
      reviewThreads: { pageInfo, nodes: [] }, latestOpinionatedReviews: { pageInfo, nodes: [] }, state: "OPEN", mergeStateStatus: "CLEAN", mergeable: "MERGEABLE", headRefName: "custom/feature", headRefOid: "abc", author: { login: "owner" },
      repository: { nameWithOwner: "owner/app", defaultBranchRef: { name: "main" } },
      commits: { nodes: [] }, isCrossRepository: false, closingIssuesReferences: { totalCount: 0 }, ...overrides,
    } } };
  };
  return new GitHubCodeHost({ graphql } as unknown as GitHubClient, ref => associatedPulls(ref, mapping, "fixture", mock()));
}
it("matches native GitHub attachments across pages regardless of branch and reads checks from GitHub", async () => {
  expect(await host().changesClosing(ticket, { checksApp: 7 })).toMatchObject([{ url, state: "open", closesCount: 1 }]);
});
it("refuses ambiguous, missing or mismatched reverse links, wrong workspaces and partial responses", async () => {
  for (const request of [mock([]), mock([identity, identity]), mock([{ ...identity, identifier: "APP-43" }]),
    mock([identity], "another"), (async () => Response.json({ errors: [{}], data: {} })) as typeof fetch])
    await expect(associatedPulls(ticket, mapping, "fixture", request)).rejects.toThrow();
});
it("rejects foreign repositories, forks, different numbers and mixed GitHub closures", async () => {
  for (const overrides of [
    { reviewThreads: { nodes: [], pageInfo: { hasNextPage: true } } }, { latestOpinionatedReviews: { nodes: [], pageInfo: { hasNextPage: true } } },
    { repository: { nameWithOwner: "owner/other" } }, { number: 42 }, { isCrossRepository: true },
    { latestOpinionatedReviews: { nodes: [{ state: "APPROVED" }] } }, { reviewThreads: { nodes: [{ isResolved: true }] } },
    { commits: { nodes: [{ commit: { oid: "abc", checkSuites: {} } }] } }, { closingIssuesReferences: { totalCount: 1 } }])
    await expect(host(overrides).changesClosing(ticket, { checksApp: 7 })).rejects.toThrow("exclusive");
});

it("reads provider settings and refuses shared or symlinked API keys", async () => {
  const dir = await tempDir();
  await writeFile(join(dir, "config.json"), JSON.stringify({ providers: { tracker: "linear", linear: mapping } }));
  expect(loadLinear(dir)).toEqual(mapping);
  await writeFile(join(dir, "config.json"), JSON.stringify({ providers: { tracker: "linear", linear: { ...mapping, repo: "../other" } } }));
  expect(() => loadLinear(dir)).toThrow("providers.linear");
  const key = join(dir, "linear.key");
  expect(linearKey(dir)).toBeUndefined();
  await writeFile(key, "fixture", { mode: 0o600 });
  expect(linearKey(dir)).toBe("fixture");
  await chmod(key, 0o640);
  expect(() => linearKey(dir)).toThrow("owner-only");
  await chmod(key, 0o600);
  const other = await tempDir();
  await symlink(key, join(other, "linear.key"));
  expect(() => linearKey(other)).toThrow();
});
