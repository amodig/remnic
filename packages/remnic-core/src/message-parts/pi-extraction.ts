import { z } from "zod";
import type { BufferTurn } from "../types.js";

const text = z.object({ type: z.literal("text"), text: z.string() });
const call = z.object({ type: z.literal("toolCall"), name: z.string().min(1), arguments: z.unknown() });
const blocks = z.array(z.discriminatedUnion("type", [text, call, z.object({ type: z.literal("thinking") })]));
const result = z.union([z.string(), z.array(text).transform(parts => parts.map(p => p.text).join("\n"))]);
const message = z.discriminatedUnion("role", [
  z.object({ role: z.literal("assistant"), content: blocks }),
  z.object({ role: z.enum(["toolResult", "tool_result"]), content: result }),
]);

// Pi may omit rawContent for large messages. Never substitute a sanitized or truncated part for prose.
function fromParts(parts: NonNullable<BufferTurn["parts"]>) {
  if (parts.length === 1 && parts[0].kind === "tool_result") {
    return { role: "toolResult", content: parts[0].payload.output };
  }
  const content = [];
  for (const { kind, payload } of parts) {
    if (kind === "text") content.push({ type: "text", text: payload.text });
    else if (["tool_call", "file_read", "file_write", "patch"].includes(kind) && "arguments" in payload) {
      content.push({ type: "toolCall", name: payload.name, arguments: payload.arguments });
    } else return undefined;
  }
  return { role: "assistant", content };
}

/** Undefined keeps the original; empty means the entire rendered turn was tool traffic. */
export function piExtractionProse(turn: BufferTurn): string | undefined {
  if (turn.role !== "assistant" || turn.sourceFormat !== "pi" || turn.replayCapture) return undefined;
  const parsed = message.safeParse(turn.rawContent ?? fromParts(turn.parts ?? []));
  if (!parsed.success) return undefined;
  const raw = parsed.data;
  if (raw.role !== "assistant") {
    if (turn.parts?.some(part => part.kind !== "tool_result")) return undefined;
    return raw.content.trim() === turn.content ? "" : undefined;
  }
  if (turn.parts?.some(part => part.kind === "tool_result")) return undefined;
  const rendered: string[] = [], prose: string[] = [];
  for (const block of raw.content) {
    if (block.type === "text") {
      prose.push(block.text);
      rendered.push(block.text);
    } else if (block.type === "toolCall") {
      // Match the Pi adapter's rendering exactly, never infer tools from a text prefix.
      try {
        rendered.push(`Tool ${block.name} called with ${JSON.stringify(block.arguments ?? {})}`);
      } catch {
        return undefined;
      }
    }
  }
  if (rendered.length === prose.length || rendered.join("\n").trim() !== turn.content) return undefined;
  return prose.join("\n").trim();
}
