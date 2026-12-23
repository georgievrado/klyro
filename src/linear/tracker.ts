import { linearQuery } from "./attachments.js";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { ensurePrivateDir, isNotFound, writeFileAtomic } from "../fsutil.js";
import { join } from "node:path";
import { ticketShortId, ticketUrl, type TicketRef } from "../refs.js";
import type { Ticket, Track } from "../tickets/model.js";
import { STATUSES, type TicketStatus } from "../tickets/status.js";
import { marksFor } from "../tracker/marks.js";
import { StatusConflictError, TicketNotFoundError, type Tracker, type SetStatusOptions } from "../tracker/tracker.js";
import { createHash } from "node:crypto";
import { RESULT_MARKER } from "../tickets/brief.js";
import { type Mapping, linearRef } from "./refs.js";

const marks = marksFor("linear");
/** The status each workflow state means. Klyro writes the ones src/tracker/marks.ts names; held is a label there, and Linear can also end an issue as Canceled or Duplicate. */
const states: Record<string, TicketStatus> = {
  ...Object.fromEntries(STATUSES.filter(status => status !== "held").map(status => [marks.status(status), status])),
  Canceled: "done", Duplicate: "done",
};

const id = z.string().min(1);
const user = z.object({ id });
const named = user.extend({ name: id });
const pageOf = <T extends z.ZodType>(type: T) => z.object({
  nodes: z.array(type), pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
});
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
type Page<T> = { nodes: T[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } };
const fields = "id identifier title updatedAt state { name } parent { identifier } team { id }";
const page = "pageInfo { hasNextPage endCursor }";
const details = fields + ' labels(first: 50) { nodes { id name } ' + page + ' } inverseRelations(first: 25) { nodes { type issue { identifier state { type } } } ' + page + ' }';
const full = details + " description creator { id } documentContent { id updatedAt } history(first:50) { nodes { descriptionUpdatedBy { id } } " + page + " }";
export const queries = {
  viewer: 'query Owner { viewer { id } }',
  children: 'query Children($id:String!, $after:String) { issue(id:$id) { children(first:25, after:$after) { nodes { ' + details + ' subIssueSortOrder } ' + page + ' } } }',
  labels: 'query Labels($id:String!) { team(id:$id) { labels(first:250) { nodes { id name } ' + page + ' } } }',
  label: 'mutation Label($input:IssueLabelCreateInput!) { issueLabelCreate(input:$input) { success issueLabel { id } } }',
  create: 'mutation Create($input:IssueCreateInput!) { issueCreate(input:$input) { success issue { ' + fields + ' } } }',
  comment: 'mutation Comment($input:CommentCreateInput!) { commentCreate(input:$input) { success comment { id url } } }',
  comments: 'query Results($id:String!, $after:String) { issue(id:$id) { comments(first:50, after:$after) { nodes { id url body createdAt editedAt user { id } } ' + page + ' } } }',
  open: 'query Open($filter:IssueFilter!, $after:String) { issues(first:100, filter:$filter, after:$after) { nodes { ' + fields + ' createdAt description } ' + page + ' } }',
  detail: 'query Detail($id:String!) { issue(id:$id) { ' + full + ' } }',
  states: 'query States($id: String!) { team(id: $id) { states(first: 50) { nodes { id name } } } }',
  update: 'mutation Update($id:String!, $input:IssueUpdateInput!) { issueUpdate(id:$id, input:$input) { success issue { ' + full + ' } } }',
};

const responses = new Map<string, z.ZodType>([
  [queries.viewer, z.object({ viewer: user })],
  [queries.detail, z.object({ issue: detail.nullable() })],
  [queries.children, z.object({ issue: z.object({ children: pageOf(child.extend({ subIssueSortOrder: z.number() })) }) })],
  [queries.labels, z.object({ team: z.object({ labels: pageOf(named) }) })],
  [queries.states, z.object({ team: z.object({ states: z.object({ nodes: z.array(named) }) }) })],
  [queries.label, z.object({ issueLabelCreate: z.object({ success: z.literal(true), issueLabel: user }) })],
  [queries.create, z.object({ issueCreate: z.object({ success: z.literal(true), issue: node }) })],
  [queries.update, z.object({ issueUpdate: z.object({ success: z.literal(true), issue: detail }) })],
  [queries.comment, z.object({ commentCreate: z.object({ success: z.literal(true), comment: user.extend({ url: z.url() }) }) })],
  [queries.comments, z.object({ issue: z.object({ comments: pageOf(comment) }) })],
  [queries.open, z.object({ issues: pageOf(node.extend({ createdAt: z.iso.datetime(), description: z.string().nullable() })) })],
]);

// ResultComment uses a numeric id. Keep the original UUID in the canonical URL.
export function commentId(uuid: string) {
  return Number.parseInt(createHash("sha256").update(uuid).digest("hex").slice(0, 13), 16);
}

export class LinearTracker implements Tracker {
  readonly provider = "linear";
  constructor(private readonly mapping: Mapping, private readonly cache: string, private readonly key?: string, private readonly request = fetch) {}

  private ref(n: z.infer<typeof node>) {
    if (n.team.id !== this.mapping.team) throw new Error("Issue outside the configured team");
    return linearRef(this.mapping, n.identifier);
  }

  private ticket(detail: z.infer<typeof child>): Ticket {
    const ref = this.ref(detail);
    const r = { status: detail.state.name, title: detail.title };
    let status = Object.hasOwn(states, r.status) ? states[r.status]! : "held";
    const labels = detail.labels.nodes.map(l => l.name);
    if (labels.includes(marks.status("held")) && status !== "done") status = "held";
    const blockedBy = [];
    let blockersUnread = detail.inverseRelations.pageInfo.hasNextPage ? 1 : 0;
    for (const relation of detail.inverseRelations.nodes) {
      if (relation.type !== "blocks") continue;
      const { identifier, state } = relation.issue;
      if (!identifier.startsWith(this.mapping.prefix + "-")) { blockersUnread++; continue; }
      blockedBy.push({ ref: linearRef(this.mapping, identifier), closed: ["completed", "canceled", "duplicate"].includes(state.type) });
    }
    return { ref, url: ticketUrl(ref), title: r.title, labels, blockedBy, blockersUnread,
      status, closed: status === "done", askBeforeMerge: labels.includes(marks.askBeforeMerge),
      ...(labels.some(l => l !== marks.status("held") && Object.hasOwn(states, l) && l !== r.status) || !Object.hasOwn(states, r.status) || detail.labels.pageInfo.hasNextPage === true ? { statusProblem: "Incomplete or unknown Linear status" } : {}),
    };
  }

  private async api<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    if (!this.key) throw new Error("Configure linear.key for Linear");
    const schema = responses.get(query);
    if (!schema) throw new Error("Missing Linear response schema");
    return await linearQuery(this.key, query, variables, schema, this.request) as T;
  }

  private async detail(ref: TicketRef) {
    if (ref.provider !== "linear" || linearRef(this.mapping, ticketShortId(ref)).key !== ref.key) throw new TicketNotFoundError(ref);
    const { issue } = await this.api<{ issue: Detail | null }>(queries.detail, { id: ticketShortId(ref) });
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
    const children = await this.pages<z.infer<typeof child> & { subIssueSortOrder: number }>(async after => {
      const data = await this.api<{ issue: { children: Page<z.infer<typeof child> & { subIssueSortOrder: number }> } }>(queries.children, { id: parent.id, after });
      return data.issue.children;
    });
    const tickets = children.sort((a,b) => a.subIssueSortOrder - b.subIssueSortOrder).map(child => {
      if (child.parent?.identifier !== ticketShortId(ref)) throw new Error("Linear parent changed during read");
      return this.ticket(child);
    });
    return { ref, url: ticketUrl(ref), title: parent.title, closed: this.ticket(parent).closed,
      labelled: parent.labels.nodes.some(l => l.name === marks.track), tickets, ticketsTruncated: false, fetchedAt: new Date(now()).toISOString() };
  }

  async readText(ref: TicketRef) {
    const d = await this.detail(ref);
    const { title, closed, status, statusProblem } = this.ticket(d);
    return { title, closed, body: d.description ?? "", status: { status, ...(statusProblem ? { problem: statusProblem } : {}) } };
  }

  private async pages<T>(read: (after: string | null) => Promise<Page<T>>) {
    const results: T[] = [];
    const visited = new Set<string>();
    let cursor: string | null = null;
    for (;;) {
      const p: Page<T> = await read(cursor);
      results.push(...p.nodes);
      if (!p.pageInfo.hasNextPage) return results;
      cursor = p.pageInfo.endCursor;
      if (!cursor || visited.has(cursor)) throw new Error("Invalid Linear page cursor");
      visited.add(cursor);
    }
  }

  async owner() {
    return (await this.api<{ viewer: { id: string } }>(queries.viewer, {})).viewer.id;
  }

  private async update(d: Detail, input: Record<string, unknown>) {
    const { issueUpdate } = await this.api<{ issueUpdate: { success: boolean; issue: Detail } }>(queries.update, { id: d.id, input });
    if (!issueUpdate.success || issueUpdate.issue?.id !== d.id || ticketShortId(this.ref(issueUpdate.issue)) !== d.identifier)
      throw new Error("Linear update unconfirmed. Check Linear before retrying");
    return issueUpdate.issue;
  }

  private async label(name: string) {
    const teamId = this.mapping.team;
    const { team } = await this.api<{ team: { labels: Detail["labels"] } }>(queries.labels, { id: teamId });
    const found = team.labels.nodes.find(l => l.name === name);
    if (found) return found.id;
    if (team.labels.pageInfo.hasNextPage) throw new Error("Incomplete Linear label list");
    const { issueLabelCreate: result } = await this.api<{ issueLabelCreate: { success: boolean; issueLabel: { id: string } } }>(
      queries.label, { input: { teamId, name, color: "#5865F2" } });
    if (!result.success) throw new Error("Could not create " + name);
    return result.issueLabel.id;
  }

  async markTrack(ref: TicketRef) {
    const d = await this.detail(ref);
    await this.update(d, { addedLabelIds: [await this.label(marks.track)] });
  }

  async unmarkTrack(ref: TicketRef) {
    const d = await this.detail(ref);
    const label = d.labels.nodes.find(l => l.name === marks.track);
    if (label) await this.update(d, { removedLabelIds: [label.id] });
  }

  async setStatus(ref: TicketRef, status: TicketStatus, options: SetStatusOptions = {}) {
    const input: Record<string, unknown> = {};
    if (status === "held") input.addedLabelIds = [await this.label(marks.status("held"))];
    else input.stateId = await this.stateId(marks.status(status));
    const d = await this.detail(ref);
    const current = this.ticket(d);
    if (current.statusProblem || (options.from && !options.from.includes(current.status))) throw new StatusConflictError(current.statusProblem ?? `Linear issue is ${current.status}, not ${options.from?.join(", ")}`);
    if (current.status === status) return;
    if (current.closed || (options.from && status === "working" && current.status === "ready" &&
        (current.blockersUnread || current.blockedBy.some(b => !b.closed)))) throw new StatusConflictError("Linear issue is closed or blocked");
    const held = d.labels.nodes.find(l => l.name === marks.status("held"));
    if (held) input.removedLabelIds = [held.id];
    const updated = await this.update(d, input);
    if (this.ticket(updated).status !== status) throw new Error("Linear status did not persist");
  }

  private async stateId(name: string) {
    const data = await this.api<{ team: { states: { nodes: { id: string; name: string }[] } } }>(queries.states, { id: this.mapping.team });
    const matches = data.team.states.nodes.filter(s => s.name === name);
    if (matches.length !== 1) throw new Error("Missing or ambiguous Linear workflow state " + name);
    return matches[0]!.id;
  }

  closeTicket(ref: TicketRef) { return this.setStatus(ref, "done"); }

  // Linear does not expose a single reliable last editor. Trust only an exact
  // body acknowledged by the API for this local owner and immutable issue ID.
  private receipt(d: Detail, viewer: string) {
    const hash = createHash("sha256").update(JSON.stringify([this.mapping, viewer, d.id])).digest("hex");
    return join(this.cache, "linear-reviews", hash);
  }

  async writeBody(ref: TicketRef, body: string) {
    const viewer = await this.owner();
    const d = await this.detail(ref);
    const updated = await this.update(d, { description: body });
    if (updated.description !== body) throw new Error("Linear changed the brief formatting. Review it again");
    await ensurePrivateDir(join(this.cache, "linear-reviews"));
    await writeFileAtomic(this.receipt(updated, viewer), this.revision(updated));
  }

  private revision(d: Detail) {
    return createHash("sha256").update(JSON.stringify([d.description, d.documentContent ?? d.updatedAt])).digest("hex");
  }

  async readBrief(ref: TicketRef) {
    const viewer = await this.owner();
    const d = await this.detail(ref);
    const known = await readFile(this.receipt(d, viewer), "utf8").then(
      digest => {
        if (!z.string().regex(/^[a-f0-9]{64}$/).safeParse(digest).success) throw new Error("Invalid Linear review receipt. Review and save the brief again.");
        return digest;
      },
      (error: unknown) => { if (!isNotFound(error)) throw error; return undefined; },
    );
    const { closed, status } = this.ticket(d);
    const edit = d.history.nodes.find(h => h.descriptionUpdatedBy?.length)?.descriptionUpdatedBy;
    const last = edit ? (edit.length === 1 ? edit[0]?.id : undefined) : d.history.pageInfo.hasNextPage ? undefined : d.creator?.id;
    const editor = known === this.revision(d) ? viewer : last === viewer ? undefined : last;
    return { body: d.description ?? "", closed, status: { status }, viewer, ...(editor ? { editor } : {}) };
  }

  /** One request per ticket: an install has one Linear team, and its board is small. */
  readBriefs(refs: readonly TicketRef[]) {
    return Promise.allSettled(refs.map((ref) => this.readBrief(ref)));
  }

  async comment(ref: TicketRef, body: string) {
    const issueId = (await this.detail(ref)).id;
    const { commentCreate } = await this.api<{ commentCreate: { success: boolean; comment: { id: string; url: string } } }>(
      queries.comment, { input: { issueId, body } });
    if (!commentCreate.success) throw new Error("Linear comment failed");
    return { id: commentId(commentCreate.comment.id), url: commentCreate.comment.url };
  }

  async readResult(ref: TicketRef) {
    type Comment = z.infer<typeof comment>;
    const viewer = await this.owner();
    const id = (await this.detail(ref)).id;
    const comments = await this.pages<Comment>(async after =>
      (await this.api<{ issue: { comments: Page<Comment> } }>(queries.comments, { id, after })).issue.comments);
    const latest = comments.filter(c => c.user?.id === viewer && c.body.split("\n")[0] === RESULT_MARKER)
      .sort((a,b) => b.createdAt.localeCompare(a.createdAt))[0];
    if (!latest || latest.editedAt) return undefined;
    return { id: commentId(latest.id), url: latest.url, body: latest.body };
  }

  private checkRepo(repo: { owner: string; repo: string }) {
    if ((repo.owner + "/" + repo.repo).toLowerCase() !== this.mapping.repo) throw new Error("Repository outside Linear mapping");
  }

  private async create(repo: { owner: string; repo: string }, title: string, description: string, parentId?: string) {
    this.checkRepo(repo);
    const input = { teamId: this.mapping.team, stateId: await this.stateId(marks.status("new")), title, description, parentId };
    const { issueCreate } = await this.api<{ issueCreate: { success: boolean; issue: z.infer<typeof node> } }>(queries.create, { input });
    if (!issueCreate.success) throw new Error("Linear creation failed");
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
    if (child.parent && child.parent.identifier !== ticketShortId(track)) throw new Error("Already linked to another parent");
    if (!child.parent) await this.update(child, { parentId });
  }

  async listOpenBy(repo: { owner: string; repo: string }, creator: string, since: string) {
    this.checkRepo(repo);
    type Item = z.infer<typeof node> & { createdAt: string; description: string | null };
    const filter = { team: { id: { eq: this.mapping.team } }, creator: { id: { eq: creator } }, createdAt: { gte: since } };
    const issues = await this.pages<Item>(async after =>
      (await this.api<{ issues: Page<Item> }>(queries.open, { filter, after })).issues);
    return issues.filter(n => states[n.state.name] !== "done").map(n => {
      const ref = this.ref(n);
      return { ref, url: ticketUrl(ref), body: n.description ?? "", createdAt: n.createdAt };
    });
  }
}
