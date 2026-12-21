import { z } from "zod";

const text = z.string().regex(/^[^\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069\ud800-\udfff]*$/u);
const edit = z.strictObject({ file: text.min(1), before: text.min(1), after: text });
const proposal = z.strictObject({ edits: z.array(edit).min(1).max(32) });

export function validatedEdits(files: ReadonlyMap<string, string>, reply: string): z.infer<typeof edit>[] {
  const invalid = new Error("Invalid edit proposal.");
  let value: unknown;
  try {
    value = JSON.parse(reply);
  } catch {
    throw invalid;
  }
  const parsed = proposal.safeParse(value);
  if (!parsed.success) throw invalid;

  const ranges = new Map<string, { start: number; end: number }[]>();
  for (const { file, before, after } of parsed.data.edits) {
    const source = files.get(file);
    if (source === undefined || before === after) throw invalid;
    const start = source.indexOf(before);
    if (start < 0 || source.indexOf(before, start + 1) !== -1) throw invalid;

    const end = start + before.length;
    const used = ranges.get(file) ?? [];
    if (used.some(range => start < range.end && range.start < end)) throw invalid;
    used.push({ start, end });
    ranges.set(file, used);
  }
  return parsed.data.edits;
}
