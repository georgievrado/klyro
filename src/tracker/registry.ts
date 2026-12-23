import type { Clock } from "../clock.js";
import { type GitHubClient, GitHubTracker, githubReadCache } from "../github/tracker.js";
import type { LinearSetup } from "../linear/config.js";
import { LinearTracker } from "../linear/tracker.js";
import type { TicketRef } from "../refs.js";
import type { ReadCache, Tracker } from "./tracker.js";

/** One tracker per provider id; every ref names the provider that holds it. */
export type Trackers = Readonly<{ github: Tracker; linear?: Tracker }>;

/** `linear` is read at the first Linear ticket. */
export function createTrackers(client: GitHubClient, linear?: LinearSetup): Trackers {
  const github = new GitHubTracker(client);
  if (linear === undefined) return { github };
  let made: Tracker | undefined;
  return {
    github,
    get linear() {
      return (made ??= new LinearTracker(linear.mapping(), linear.cacheDir, linear.key()));
    },
  };
}

/** The tracker that holds `ref`: the one way callers reach a tracker. */
export function trackerFor(trackers: Trackers, ref: TicketRef): Tracker {
  const tracker = trackers[ref.provider];
  if (!tracker) throw new Error("This part of Klyro was started for GitHub tickets only. That is a fault in Klyro, not in your settings");
  return tracker;
}

/** The cache of tracker reads in cacheDir. GitHub's is the only read cache until a second tracker (#161). */
export function createReadCache(cacheDir: string, clock: Clock): ReadCache {
  return githubReadCache(cacheDir, clock);
}
