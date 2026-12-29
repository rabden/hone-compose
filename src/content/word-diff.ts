export interface DiffToken {
  type: "equal" | "add" | "remove";
  value: string;
}

/**
 * Tokenizes text into "word + its trailing whitespace" units.
 * By attaching trailing whitespace to each word, spaces always travel
 * with their preceding word, preventing them from being stranded between
 * different diff groups and merged away.
 */
function tokenize(text: string): string[] {
  const tokens: string[] = [];
  // Leading whitespace (if any) as its own token
  const leadingWs = text.match(/^\s+/);
  if (leadingWs) tokens.push(leadingWs[0]);
  // Each non-whitespace run + its trailing whitespace
  const wordRe = /\S+\s*/g;
  let m: RegExpExecArray | null;
  while ((m = wordRe.exec(text)) !== null) {
    tokens.push(m[0]);
  }
  return tokens;
}

const MAX_DIFF_TOKENS = 800;

function joinRange(tokens: string[], start: number, end: number): string {
  if (end <= start) return "";
  if (end - start === 1) return tokens[start];
  let out = "";
  for (let i = start; i < end; i++) out += tokens[i];
  return out;
}

function lcsRow(
  a: Int32Array,
  aStart: number,
  aLen: number,
  b: Int32Array,
  bStart: number,
  bLen: number,
  reverse: boolean,
  out: Uint16Array,
): void {
  out.fill(0, 0, bLen + 1);
  for (let i = 0; i < aLen; i++) {
    const av = reverse ? a[aStart + aLen - 1 - i] : a[aStart + i];
    let prevDiag = 0;
    for (let j = 1; j <= bLen; j++) {
      const cur = out[j];
      const bv = reverse ? b[bStart + bLen - j] : b[bStart + j - 1];
      if (av === bv) {
        out[j] = prevDiag + 1;
      } else {
        const left = out[j - 1];
        if (left > cur) out[j] = left;
      }
      prevDiag = cur;
    }
  }
}

/**
 * Computes word-level differences between oldText and newText using
 * prefix/suffix trimming and linear-space Hirschberg LCS over integer token IDs.
 * Groups tokens of the same type and collapses adjacent remove/add runs.
 */
export function wordDiff(oldText: string, newText: string): DiffToken[] {
  if (oldText === newText) {
    return [{ type: "equal", value: oldText }];
  }

  const oldTokens = tokenize(oldText);
  const newTokens = tokenize(newText);

  const m = oldTokens.length;
  const n = newTokens.length;
  const minLen = Math.min(m, n);

  let prefix = 0;
  while (prefix < minLen && oldTokens[prefix] === newTokens[prefix]) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    oldTokens[m - 1 - suffix] === newTokens[n - 1 - suffix]
  ) {
    suffix++;
  }

  const rm = m - prefix - suffix;
  const rn = n - prefix - suffix;

  const result: DiffToken[] = [];
  const pushMerged = (type: DiffToken["type"], value: string) => {
    if (!value) return;
    const last = result[result.length - 1];
    if (last && last.type === type) {
      last.value += value;
    } else {
      result.push({ type, value });
    }
  };

  if (prefix > 0) {
    pushMerged("equal", joinRange(oldTokens, 0, prefix));
  }

  if (rm === 0) {
    if (rn > 0) pushMerged("add", joinRange(newTokens, prefix, n - suffix));
  } else if (rn === 0) {
    pushMerged("remove", joinRange(oldTokens, prefix, m - suffix));
  } else if (rm > MAX_DIFF_TOKENS || rn > MAX_DIFF_TOKENS) {
    // Fallback for very large changed regions to keep CPU strictly bounded
    pushMerged("remove", joinRange(oldTokens, prefix, m - suffix));
    pushMerged("add", joinRange(newTokens, prefix, n - suffix));
  } else {
    const tokenIds = new Map<string, number>();
    let nextId = 0;
    const toId = (tok: string): number => {
      let id = tokenIds.get(tok);
      if (id === undefined) {
        id = nextId++;
        tokenIds.set(tok, id);
      }
      return id;
    };

    const aIds = new Int32Array(rm);
    for (let i = 0; i < rm; i++) aIds[i] = toId(oldTokens[prefix + i]);
    const bIds = new Int32Array(rn);
    for (let j = 0; j < rn; j++) bIds[j] = toId(newTokens[prefix + j]);

    // Reusable linear-space DP buffers (~3.2 KB total at the 800-token cap)
    const topRow = new Uint16Array(rn + 1);
    const botRow = new Uint16Array(rn + 1);

    const diffRange = (aStart: number, aLen: number, bStart: number, bLen: number): void => {
      if (aLen === 0) {
        if (bLen > 0) pushMerged("add", joinRange(newTokens, prefix + bStart, prefix + bStart + bLen));
        return;
      }
      if (bLen === 0) {
        pushMerged("remove", joinRange(oldTokens, prefix + aStart, prefix + aStart + aLen));
        return;
      }
      if (aLen === 1) {
        const av = aIds[aStart];
        let match = -1;
        for (let k = 0; k < bLen; k++) {
          if (bIds[bStart + k] === av) {
            match = k;
            break;
          }
        }
        if (match < 0) {
          pushMerged("remove", oldTokens[prefix + aStart]);
          pushMerged("add", joinRange(newTokens, prefix + bStart, prefix + bStart + bLen));
        } else {
          if (match > 0) pushMerged("add", joinRange(newTokens, prefix + bStart, prefix + bStart + match));
          pushMerged("equal", oldTokens[prefix + aStart]);
          if (match + 1 < bLen) {
            pushMerged("add", joinRange(newTokens, prefix + bStart + match + 1, prefix + bStart + bLen));
          }
        }
        return;
      }
      if (bLen === 1) {
        const bv = bIds[bStart];
        let match = -1;
        for (let k = 0; k < aLen; k++) {
          if (aIds[aStart + k] === bv) {
            match = k;
            break;
          }
        }
        if (match < 0) {
          pushMerged("remove", joinRange(oldTokens, prefix + aStart, prefix + aStart + aLen));
          pushMerged("add", newTokens[prefix + bStart]);
        } else {
          if (match > 0) pushMerged("remove", joinRange(oldTokens, prefix + aStart, prefix + aStart + match));
          pushMerged("equal", newTokens[prefix + bStart]);
          if (match + 1 < aLen) {
            pushMerged("remove", joinRange(oldTokens, prefix + aStart + match + 1, prefix + aStart + aLen));
          }
        }
        return;
      }

      const aMid = aLen >> 1;
      lcsRow(aIds, aStart, aMid, bIds, bStart, bLen, false, topRow);
      lcsRow(aIds, aStart + aMid, aLen - aMid, bIds, bStart, bLen, true, botRow);

      let bSplit = 0;
      let best = -1;
      for (let j = 0; j <= bLen; j++) {
        const score = topRow[j] + botRow[bLen - j];
        if (score > best) {
          best = score;
          bSplit = j;
        }
      }

      diffRange(aStart, aMid, bStart, bSplit);
      diffRange(aStart + aMid, aLen - aMid, bStart + bSplit, bLen - bSplit);
    };

    diffRange(0, rm, 0, rn);
  }

  if (suffix > 0) {
    pushMerged("equal", joinRange(oldTokens, m - suffix, m));
  }

  // Collapse alternating add/remove runs into a single replacement block.
  // This keeps adjacent word corrections readable, e.g. "i dont" -> "I don't",
  // instead of rendering as remove/add/remove/add fragments.
  const normalized: DiffToken[] = [];
  let idx = 0;
  while (idx < result.length) {
    const token = result[idx];
    if (token.type === "equal") {
      normalized.push(token);
      idx += 1;
      continue;
    }

    let removed = "";
    let added = "";
    while (idx < result.length && result[idx].type !== "equal") {
      if (result[idx].type === "remove") {
        removed += result[idx].value;
      } else if (result[idx].type === "add") {
        added += result[idx].value;
      }
      idx += 1;
    }

    if (removed) normalized.push({ type: "remove", value: removed });
    if (added) normalized.push({ type: "add", value: added });
  }

  return normalized;
}
