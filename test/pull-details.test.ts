import { expect, it } from "vitest";
import { z } from "zod";
import { PULL_DETAILS_QUERY, pullDetailsSchema } from "../src/github/pull-details.js";

/** Each field the pull request of a query selects, as a dotted path; a fragment's fields count for the object it is on. */
function selected(query: string): string[] {
  const text = query.replace(/\([^()]*\)|@\w+/g, "").replace(/\.\.\. on \w+/g, "...");
  const paths = new Set<string>();
  const open: string[] = [];
  let next = "";
  for (const [token] of text.slice(text.indexOf("pullRequest") + "pullRequest".length).matchAll(/\.\.\.|\w+|[{}]/g)) {
    if (token === "...") next = open.at(-1) ?? "";
    else if (token === "{") open.push(next);
    else if (token === "}") {
      open.pop();
      if (open.length === 0) break;
    } else {
      paths.add(`${open.at(-1)}${token}`);
      next = `${open.at(-1)}${token}.`;
    }
  }
  return [...paths].sort();
}

/** Each key of a schema, nested ones included, as a dotted path. */
function keys(schema: z.core.JSONSchema.BaseSchema, at = ""): string[] {
  const nested = [schema.items, ...(schema.anyOf ?? []), ...(schema.oneOf ?? [])].flatMap((s) => (typeof s === "object" && !Array.isArray(s) ? keys(s, at) : []));
  const own = Object.entries(schema.properties ?? {}).flatMap(([key, value]) => [at + key, ...(typeof value === "object" ? keys(value, `${at}${key}.`) : [])]);
  return [...new Set([...own, ...nested])].sort();
}

it("reads every field the details query selects, so none is dropped for a Linear ticket", () => {
  const asked = selected(PULL_DETAILS_QUERY);
  expect(asked).toContain("commits.nodes.commit.checkSuites.nodes.checkRuns.nodes.conclusion");
  expect(keys(z.toJSONSchema(pullDetailsSchema))).toEqual(asked);
});
