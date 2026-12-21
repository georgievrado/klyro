export type EditScope = { targets: readonly string[]; sources: ReadonlyMap<string, string>; inspect: boolean };

// Count exact periodic output across arbitrary chunk boundaries. Check every
// 1024 characters, retaining only the current window in memory, never on disk.
export function repetitionGuard() {
  let tail = "";
  let kind = "";
  return (channel: string, delta: string) => {
    if (channel !== kind) { tail = ""; kind = channel; }
    for (let i = 0; i < delta.length;) {
      const n = Math.min(8192 - tail.length, delta.length - i);
      tail += delta.slice(i, i + n);
      i += n;
      if (tail.length < 8192) break;
      // A periodic window need not end on a whole copy of the pattern.
      const period = tail.indexOf(tail.slice(0, 7168), 1);
      if (period > 0) return true;
      tail = tail.slice(1024);
    }
    return false;
  };
}

// Reject impossible edits while Pi is still streaming. The complete response
// also passes the normal atomic validator, including exact source matching.
export function editStream(scope: EditScope) {
  const headers = new Set(scope.targets.map(path => "<<<<<<< SEARCH " + path));
  let state: "header" | "before" | "after" | "inspection" = "header";
  let pending = "";
  let count = 0;
  let source = "";
  let before = "";
  function line(text: string) {
    if (state === "header") {
      if (!text.trim()) return true;
      if (!count && scope.inspect && /^(?:READ \S+ [1-9]\d{0,8}|SEARCH .{2,})$/.test(text)) {
        state = "inspection";
        return true;
      }
      if (!headers.has(text) || ++count > 32) return false;
      source = scope.sources.get(text.slice("<<<<<<< SEARCH ".length)) ?? "";
      before = "";
      state = "before";
    } else if (state === "inspection") {
      return !text.trim();
    } else if (state === "before" && text === "=======") {
      const anchor = before.slice(0,-1);
      const start = source.indexOf(anchor);
      if (!anchor.trim() || start < 0 || source.indexOf(anchor, start + 1) !== -1) return false;
      state = "after";
    } else if (state === "after" && text === ">>>>>>> REPLACE") {
      state = "header";
    } else if (/^(?:<<<<<<<|=======|>>>>>>>)/.test(text)) {
      return false;
    } else if (state === "before") {
      before += text + "\n";
      if (before.length > source.length + 1) return false;
    }
    return true;
  }
  return (delta: string) => {
    const lines = (pending + delta).split("\n");
    pending = lines.pop()!;
    for (const full of lines) if (!line(full.replace(/\r$/, ""))) return false;
    if (pending.length > 200000) return false;
    if (state === "inspection") return !pending.trim();
    if (state !== "header" || !pending.trim()) return true;
    const prefix = pending.replace(/\r$/, "");
    if (scope.inspect && !count && ["READ ", "SEARCH "].some(p => p.startsWith(prefix) || prefix.startsWith(p))) return true;
    return Array.from(headers).some(header => header.startsWith(prefix));
  };
}
