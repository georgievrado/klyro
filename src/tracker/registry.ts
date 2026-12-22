import type { Clock } from "../clock.js";
import { type GitHubClient, GitHubTracker, githubReadCache } from "../github/tracker.js";
import { loadLinear, linearKey } from "../linear/config.js";
import { LinearTracker } from "../linear/tracker.js";
import type { TicketRef } from "../refs.js";
import type { ReadCache, Tracker } from "./tracker.js";

/** One tracker per provider id; every ref names the provider that holds it. */
export type Trackers = Readonly<{ github: Tracker; linear?: Tracker }>;

export function createTrackers(client: GitHubClient, paths?: { configDir: string; cacheDir: string }): Trackers {
  const mapping = paths && loadLinear(paths.configDir);
  if (paths && mapping) return { github: new GitHubTracker(client), linear: new LinearTracker(mapping, paths.cacheDir, linearKey(paths.configDir)) };
  return { github: new GitHubTracker(client) };
}

/** The tracker that holds `ref`: the one way callers reach a tracker. */
export function trackerFor(trackers: Trackers, ref: TicketRef): Tracker {
  const tracker = trackers[ref.provider];
  if (!tracker) throw new Error("Linear tracker unavailable. Check providers.tracker, providers.linear and the config directory supplied to createTrackers.");
  return tracker;
}

/** The cache of tracker reads in cacheDir. GitHub's is the only read cache until a second tracker (#161). */
export function createReadCache(cacheDir: string, clock: Clock): ReadCache {
  return githubReadCache(cacheDir, clock);
}
