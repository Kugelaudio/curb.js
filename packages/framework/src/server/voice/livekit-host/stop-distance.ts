/** Character edit distance to a phrase containing at least one stop word and otherwise only
 * accepted surrounding words. The caller supplies normalized words, never a transcript to log. */
export function stopPhraseDistance(words: string[], stops: ReadonlySet<string>, around: ReadonlySet<string>): number | null {
  const input = Array.from(words.join(" "));
  // Trace is diagnostic; do not spend unbounded work on a long final.
  if (!input.length || input.length > 128) return null;
  type Node = { edges: Map<string, number>; stop: boolean; end: boolean };
  const nodes: Node[] = [{ edges: new Map(), stop: false, end: false }];
  for (const word of new Set([...stops, ...around])) {
    let at = 0;
    for (const char of word) {
      let next = nodes[at]!.edges.get(char);
      if (next === undefined) {
        next = nodes.length;
        nodes[at]!.edges.set(char, next);
        nodes.push({ edges: new Map(), stop: false, end: false });
      }
      at = next;
    }
    nodes[at]!.end = true;
    nodes[at]!.stop = stops.has(word);
  }
  // 0-1 BFS over input position and the phrase trie. A terminal can add a space
  // and start another accepted word; the flag records whether a stop was seen.
  const width = nodes.length * 2;
  const distances = new Int32Array((input.length + 1) * width).fill(0x7fffffff);
  const queue = new Map<number, number>();
  let head = 0, tail = 0;
  const push = (position: number, node: number, seen: boolean, cost: number, free: boolean) => {
    const state = position * width + node * 2 + Number(seen);
    if (cost >= distances[state]!) return;
    distances[state] = cost;
    if (free) queue.set(--head, state); else queue.set(tail++, state);
  };
  push(0, 0, false, 0, false);
  while (head < tail) {
    const state = queue.get(head)!;
    queue.delete(head++);
    const cost = distances[state]!;
    const position = Math.floor(state / width);
    const nodeIndex = Math.floor((state % width) / 2);
    const seen = (state & 1) === 1;
    const node = nodes[nodeIndex]!;
    if (position === input.length && node.end && (seen || node.stop)) return cost;
    if (position < input.length) push(position + 1, nodeIndex, seen, cost + 1, false);
    const edge = (char: string, next: number, nextSeen: boolean) => {
      push(position, next, nextSeen, cost + 1, false);
      if (position < input.length) {
        const equal = input[position] === char;
        push(position + 1, next, nextSeen, cost + Number(!equal), equal);
      }
    };
    for (const [char, next] of node.edges) edge(char, next, seen);
    if (node.end) edge(" ", 0, seen || node.stop);
  }
  return null;
}
