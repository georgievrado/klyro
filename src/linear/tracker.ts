import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { ensurePrivateDir, isNotFound, writeFileAtomic } from "../fsutil.js";
import { type TicketRef, ticketShortId, ticketUrl } from "../refs.js";
import { RESULT_MARKER } from "../tickets/brief.js";
import type { Ticket, Track } from "../tickets/model.js";
import { STATUSES, type TicketStatus } from "../tickets/status.js";
import { marksFor } from "../tracker/marks.js";
import { type SetStatusOptions, StatusConflictError, TicketNotFoundError, type Tracker } from "../tracker/tracker.js";
import { type LinearOperation, linearQuery, pageOf, readPages } from "./client.js";
import type { LinearSetup, Mapping } from "./config.js";
import { linearRef } from "./refs.js";

const marks = marksFor("linear");
/** The status each workflow state means. Klyro writes the ones src/tracker/marks.ts names; held is a label there, and Linear can also end an issue as Canceled or Duplicate. */
const states: Record<string, TicketStatus> = {
  ...Object.fromEntries(STATUSES.filter((status) => status !== "held").map((status) => [marks.status(status), status])),
  Canceled: "done", Duplicate: "done",
};

const id = z.string().min(1);
const user = z.object({ id });
const named = user.extend({ name: id });
const node = user.extend({
  identifier: id, title: z.string(), state: z.object({ name: id }), team: user,
  parent: z.object({ identifier: id }).nullable(), updatedAt: z.iso.datetime(),
});
const child = node.extend({
  labels: pageOf(named),
  inverseRelations: pageOf(z.object({ type: id, issue: z.object({ identifier: id, state: z.object({ type: id }) }) })),
});
const detail = child.extend({
  description: z.string().nullable(), creator: user.nullable(),
  documentContent: user.extend({ updatedAt: z.iso.datetime() }).nullable(),
  history: pageOf(z.object({ descriptionUpdatedBy: z.array(user).nullable() })),
});
const comment = user.extend({ url: z.url(), body: z.string(), createdAt: z.iso.datetime(), editedAt: z.iso.datetime().nullable(), user: user.nullable() });
type Detail = z.infer<typeof detail>;
const fields = "id identifier title updatedAt state { name } parent { identifier } team { id }";
const page = "pageInfo { hasNextPage endCursor }";
const details = `${fields} labels(first: 50) { nodes { id name } ${page} } inverseRelations(first: 25) { nodes { type issue { identifier state { type } } } ${page} }`;
const full = `${details} description creator { id } documentContent { id updatedAt } history(first: 50) { nodes { descriptionUpdatedBy { id } } ${page} }`;
export const queries = {
  viewer: {
    query: "query Owner { viewer { id } }",
    schema: z.object({ viewer: user }),
  },
  children: {
    query: `query Children($id: String!, $after: String) { issue(id: $id) { children(first: 25, after: $after) { nodes { ${details} subIssueSortOrder } ${page} } } }`,
    schema: z.object({ issue: z.object({ children: pageOf(child.extend({ subIssueSortOrder: z.number() })) }) }),
  },
  labels: {
    query: `query Labels($id: String!) { team(id: $id) { labels(first: 250) { nodes { id name } ${page} } } }`,
    schema: z.object({ team: z.object({ labels: pageOf(named) }) }),
  },
  label: {
    query: "mutation Label($input: IssueLabelCreateInput!) { issueLabelCreate(input: $input) { success issueLabel { id } } }",
    schema: z.object({ issueLabelCreate: z.object({ success: z.literal(true), issueLabel: user }) }),
  },
  create: {
    query: `mutation Create($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { ${fields} } } }`,
    schema: z.object({ issueCreate: z.object({ success: z.literal(true), issue: node }) }),
  },
  comment: {
    query: "mutation Comment($input: CommentCreateInput!) { commentCreate(input: $input) { success comment { id url } } }",
    schema: z.object({ commentCreate: z.object({ success: z.literal(true), comment: user.extend({ url: z.url() }) }) }),
  },
  comments: {
    query: `query Results($id: String!, $after: String) { issue(id: $id) { comments(first: 50, after: $after) { nodes { id url body createdAt editedAt user { id } } ${page} } } }`,
    schema: z.object({ issue: z.object({ comments: pageOf(comment) }) }),
  },
  open: {
    query: `query Open($filter: IssueFilter!, $after: String) { issues(first: 100, filter: $filter, after: $after) { nodes { ${fields} createdAt description } ${page} } }`,
    schema: z.object({ issues: pageOf(node.extend({ createdAt: z.iso.datetime(), description: z.string().nullable() })) }),
  },
  detail: {
    query: `query Detail($id: String!) { issue(id: $id) { ${full} } }`,
    schema: z.object({ issue: detail.nullable() }),
  },
  states: {
    query: "query States($id: String!) { team(id: $id) { states(first: 50) { nodes { id name } } } }",
    schema: z.object({ team: z.object({ states: z.object({ nodes: z.array(named) }) }) }),
  },
  update: {
    query: `mutation Update($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success issue { ${full} } } }`,
    schema: z.object({ issueUpdate: z.object({ success: z.literal(true), issue: detail }) }),
  },
};

// ResultComment uses a numeric id. Keep the original UUID in the canonical URL.
export function commentId(uuid: string) {
  return Number.parseInt(createHash("sha256").update(uuid).digest("hex").slice(0, 13), 16);
}

export class LinearTracker implements Tracker {
  readonly provider = "linear";
  constructor(private readonly setup: LinearSetup, private readonly request = fetch) {}

  private settings: { mapping: Mapping; key: string } | undefined;

  /** The mapping and the key, read together at the first use. A failure is not kept, so the next use reads them again. */
  private read() {
    return (this.settings ??= { mapping: this.setup.mapping(), key: this.setup.key() });
  }

  private get mapping() {
    return this.read().mapping;
  }

  /** The ref of an issue of the mapped team; throws for one of another team. */
  private ref(issue: z.infer<typeof node>) {
    if (issue.team.id !== this.mapping.team) throw new Error(`${issue.identifier} is not in the team of providers.linear`);
    return linearRef(this.mapping, issue.identifier);
  }

  /** The ticket an issue stands for: its status from the workflow state and the held label, and what blocks it. */
  private ticket(detail: z.infer<typeof child>): Ticket {
    const ref = this.ref(detail);
    const state = detail.state.name;
    const known = Object.hasOwn(states, state);
    let status = known ? states[state]! : "held";
    const labels = detail.labels.nodes.map((label) => label.name);
    if (labels.includes(marks.status("held")) && status !== "done") status = "held";
    const other = labels.find((label) => label !== marks.status("held") && label !== state && Object.hasOwn(states, label));
    const statusProblem = !known ? `Klyro does not use the Linear state "${state}"; move the issue to one of ${Object.keys(states).join(", ")}`
      : other !== undefined ? `the label "${other}" names another state than "${state}"; remove it`
      : detail.labels.pageInfo.hasNextPage ? "the issue has more than 50 labels, too many to read its status; remove some" : undefined;
    const blockedBy = [];
    let blockersUnread = detail.inverseRelations.pageInfo.hasNextPage ? 1 : 0;
    for (const relation of detail.inverseRelations.nodes) {
      if (relation.type !== "blocks") continue;
      const { identifier, state: { type } } = relation.issue;
      if (!identifier.startsWith(`${this.mapping.prefix}-`)) {
        blockersUnread++;
        continue;
      }
      blockedBy.push({ ref: linearRef(this.mapping, identifier), closed: ["completed", "canceled", "duplicate"].includes(type) });
    }
    return { ref, url: ticketUrl(ref), title: detail.title, labels, blockedBy, blockersUnread,
      status, closed: status === "done", askBeforeMerge: labels.includes(marks.askBeforeMerge),
      ...(statusProblem === undefined ? {} : { statusProblem }),
    };
  }

  private async api<T>(operation: LinearOperation<T>, variables: Record<string, unknown>): Promise<T> {
    return linearQuery(this.read().key, operation, variables, this.request);
  }

  /** The whole issue behind `ref`; TicketNotFoundError when it is missing, moved to another team or not in the mapped repository. */
  private async detail(ref: TicketRef) {
    if (ref.provider !== "linear" || linearRef(this.mapping, ticketShortId(ref)).key !== ref.key) throw new TicketNotFoundError(ref);
    const { issue } = await this.api(queries.detail, { id: ticketShortId(ref) });
    if (!issue || this.ref(issue).key !== ref.key) throw new TicketNotFoundError(ref);
    return issue;
  }

  async readTicket(ref: TicketRef) {
    const issue = await this.detail(ref);
    return { ticket: this.ticket(issue), blockersAvailable: true,
      ...(issue.parent ? { parent: linearRef(this.mapping, issue.parent.identifier) } : {}) };
  }

  async readTrack(ref: TicketRef, now: () => number): Promise<Track> {
    const parent = await this.detail(ref);
    const children = await readPages(async (after) => (await this.api(queries.children, { id: parent.id, after })).issue.children);
    const tickets = children.sort((a, b) => a.subIssueSortOrder - b.subIssueSortOrder).map((child) => {
      if (child.parent?.identifier !== ticketShortId(ref)) throw new Error(`${child.identifier} moved to another parent while the track was read; read it again`);
      return this.ticket(child);
    });
    return { ref, url: ticketUrl(ref), title: parent.title, closed: this.ticket(parent).closed,
      labelled: parent.labels.nodes.some((label) => label.name === marks.track), tickets, ticketsTruncated: false, fetchedAt: new Date(now()).toISOString() };
  }

  async readText(ref: TicketRef) {
    const issue = await this.detail(ref);
    const { title, closed, status, statusProblem } = this.ticket(issue);
    return { title, closed, body: issue.description ?? "", status: { status, ...(statusProblem ? { problem: statusProblem } : {}) } };
  }

  private viewer: Promise<string> | undefined;

  /** The id of the key's user, asked for once. A failure is not kept, so the next use asks again. */
  owner(): Promise<string> {
    return (this.viewer ??= this.api(queries.viewer, {}).then(
      ({ viewer }) => viewer.id,
      (error: unknown) => {
        this.viewer = undefined;
        throw error;
      },
    ));
  }

  /** Changes the issue and returns it as Linear then has it; throws unless Linear confirms it changed that issue. */
  private async update(issue: Detail, input: Record<string, unknown>) {
    const { issueUpdate } = await this.api(queries.update, { id: issue.id, input });
    if (issueUpdate.issue.id !== issue.id || ticketShortId(this.ref(issueUpdate.issue)) !== issue.identifier)
      throw new Error("Linear update unconfirmed. Check Linear before retrying");
    return issueUpdate.issue;
  }

  /** The id of the team label `name`, created when the team has none. */
  private async label(name: string) {
    const teamId = this.mapping.team;
    const { team } = await this.api(queries.labels, { id: teamId });
    const found = team.labels.nodes.find((label) => label.name === name);
    if (found) return found.id;
    if (team.labels.pageInfo.hasNextPage) throw new Error(`The Linear team has more than 250 labels and ${name} is not among those read; add it to the issue in Linear`);
    const { issueLabelCreate: result } = await this.api(queries.label, { input: { teamId, name, color: "#5865F2" } });
    return result.issueLabel.id;
  }

  async markTrack(ref: TicketRef) {
    const issue = await this.detail(ref);
    await this.update(issue, { addedLabelIds: [await this.label(marks.track)] });
  }

  async unmarkTrack(ref: TicketRef) {
    const issue = await this.detail(ref);
    const label = issue.labels.nodes.find((label) => label.name === marks.track);
    if (label) await this.update(issue, { removedLabelIds: [label.id] });
  }

  async setStatus(ref: TicketRef, status: TicketStatus, options: SetStatusOptions = {}) {
    const input: Record<string, unknown> = {};
    if (status === "held") input.addedLabelIds = [await this.label(marks.status("held"))];
    else input.stateId = await this.stateId(marks.status(status));
    const issue = await this.detail(ref);
    const current = this.ticket(issue);
    if (current.statusProblem || (options.from && !options.from.includes(current.status))) throw new StatusConflictError(current.statusProblem ?? `Linear issue is ${current.status}, not ${options.from?.join(", ")}`);
    if (current.status === status) return;
    if (current.closed || (options.from && status === "working" && current.status === "ready" &&
        (current.blockersUnread || current.blockedBy.some((b) => !b.closed)))) throw new StatusConflictError("Linear issue is closed or blocked");
    const held = issue.labels.nodes.find((label) => label.name === marks.status("held"));
    if (held) input.removedLabelIds = [held.id];
    const updated = await this.update(issue, input);
    if (this.ticket(updated).status !== status) throw new Error(`Linear did not move ${updated.identifier} to ${marks.status(status)}; check its state there and try again`);
  }

  /** The id of the one workflow state with that name in the team. */
  private async stateId(name: string) {
    const data = await this.api(queries.states, { id: this.mapping.team });
    const matches = data.team.states.nodes.filter((s) => s.name === name);
    if (matches.length !== 1) throw new Error(`The Linear team needs exactly one workflow state named "${name}"; it has ${matches.length}`);
    return matches[0]!.id;
  }

  closeTicket(ref: TicketRef) {
    return this.setStatus(ref, "done");
  }

  /**
   * The file that records a brief the owner reviewed here. Its name holds the
   * mapping, the owner and the issue's own id, so it counts for nothing else.
   */
  private receipt(issue: Detail, viewer: string) {
    const hash = createHash("sha256").update(JSON.stringify([this.mapping, viewer, issue.id])).digest("hex");
    return join(this.setup.cacheDir, "linear-reviews", hash);
  }

  async writeBody(ref: TicketRef, body: string) {
    const viewer = await this.owner();
    const issue = await this.detail(ref);
    const updated = await this.update(issue, { description: body });
    if (updated.description !== body) throw new Error("Linear changed the brief formatting. Review it again");
    await ensurePrivateDir(join(this.setup.cacheDir, "linear-reviews"));
    await writeFileAtomic(this.receipt(updated, viewer), this.revision(updated));
  }

  /** A digest of the brief and its document revision, so any later edit gives another one. */
  private revision(issue: Detail) {
    return createHash("sha256").update(JSON.stringify([issue.description, issue.documentContent ?? issue.updatedAt])).digest("hex");
  }

  async readBrief(ref: TicketRef) {
    const viewer = await this.owner();
    const issue = await this.detail(ref);
    const known = await readFile(this.receipt(issue, viewer), "utf8").then(
      (digest) => {
        if (!z.string().regex(/^[a-f0-9]{64}$/).safeParse(digest).success) throw new Error("Invalid Linear review receipt. Review and save the brief again.");
        return digest;
      },
      (error: unknown) => {
        if (!isNotFound(error)) throw error;
        return undefined;
      },
    );
    const { closed, status } = this.ticket(issue);
    const edit = issue.history.nodes.find((entry) => entry.descriptionUpdatedBy?.length)?.descriptionUpdatedBy;
    const last = edit ? (edit.length === 1 ? edit[0]?.id : undefined) : issue.history.pageInfo.hasNextPage ? undefined : issue.creator?.id;
    // Linear has no reliable last editor, and this answer decides whether a
    // brief counts as the owner's. So the owner is named only when the receipt
    // matches this exact revision. Otherwise `last` is the one person the history
    // shows, or the creator of a brief never edited; when that is the owner, or
    // the history does not settle it, the editor stays unknown.
    const editor = known === this.revision(issue) ? viewer : last === viewer ? undefined : last;
    return { body: issue.description ?? "", closed, status: { status }, viewer, ...(editor ? { editor } : {}), ...(issue.creator ? { author: issue.creator.id } : {}) };
  }

  /** One request per ticket: an install has one Linear team, and its board is small. */
  readBriefs(refs: readonly TicketRef[]) {
    return Promise.allSettled(refs.map((ref) => this.readBrief(ref)));
  }

  async comment(ref: TicketRef, body: string) {
    const issueId = (await this.detail(ref)).id;
    const { commentCreate } = await this.api(queries.comment, { input: { issueId, body } });
    return { id: commentId(commentCreate.comment.id), url: commentCreate.comment.url };
  }

  async readResult(ref: TicketRef) {
    const viewer = await this.owner();
    const id = (await this.detail(ref)).id;
    const comments = await readPages(async (after) =>
      (await this.api(queries.comments, { id, after })).issue.comments);
    const latest = comments.filter((comment) => comment.user?.id === viewer && comment.body.split("\n")[0] === RESULT_MARKER)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    if (!latest || latest.editedAt) return undefined;
    return { id: commentId(latest.id), url: latest.url, body: latest.body };
  }

  /** Refuses a repository other than the one the team is mapped to. */
  private checkRepo(repo: { owner: string; repo: string }) {
    if ((repo.owner + "/" + repo.repo).toLowerCase() !== this.mapping.repo) throw new Error(`Linear tickets here belong to ${this.mapping.repo} (providers.linear.repo), not ${repo.owner}/${repo.repo}`);
  }

  private async create(repo: { owner: string; repo: string }, title: string, description: string, parentId?: string) {
    this.checkRepo(repo);
    const input = { teamId: this.mapping.team, stateId: await this.stateId(marks.status("new")), title, description, parentId };
    const { issueCreate } = await this.api(queries.create, { input });
    return this.ref(issueCreate.issue);
  }

  async createTicket(track: TicketRef, repo: { owner: string; repo: string }, title: string, body: string) {
    return this.create(repo, title, body, (await this.detail(track)).id);
  }

  async createUnlinked(repo: { owner: string; repo: string }, title: string, body: string) {
    const ref = await this.create(repo, title, body);
    return { ref, url: ticketUrl(ref) };
  }

  async linkTicket(track: TicketRef, ticket: TicketRef) {
    const parentId = (await this.detail(track)).id;
    const child = await this.detail(ticket);
    if (child.parent && child.parent.identifier !== ticketShortId(track)) throw new Error(`${child.identifier} already has the parent ${child.parent.identifier}; remove it in Linear first`);
    if (!child.parent) await this.update(child, { parentId });
  }

  async listOpenBy(repo: { owner: string; repo: string }, creator: string, since: string) {
    this.checkRepo(repo);
    const filter = { team: { id: { eq: this.mapping.team } }, creator: { id: { eq: creator } }, createdAt: { gte: since } };
    const issues = await readPages(async (after) =>
      (await this.api(queries.open, { filter, after })).issues);
    return issues.filter((issue) => states[issue.state.name] !== "done").map((issue) => {
      const ref = this.ref(issue);
      return { ref, url: ticketUrl(ref), body: issue.description ?? "", createdAt: issue.createdAt };
    });
  }
}
