export function normalizeAggressiveBody(content: string): string {
  const text = content.normalize("NFKC");
  let body = "";
  let copied = 0;
  // All openers before the next ] share the same possible target. Never retry them individually.
  for (let open = text.indexOf("["); open !== -1;) {
    const close = text.indexOf("]", open + 1);
    if (close === -1) break;
    if (close === open + 1 || text[close + 1] !== "(" || text[close + 2] === ")") {
      open = text.indexOf("[", close + 1);
      continue;
    }
    const end = text.indexOf(")", close + 2);
    if (end === -1) break;
    body += text.slice(copied, open) + text.slice(open + 1, close);
    copied = end + 1;
    open = text.indexOf("[", copied);
  }
  return (body + text.slice(copied))
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}
