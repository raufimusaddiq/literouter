import { DefaultExecutor } from "./default.js";
import { HTTP_STATUS } from "../config/runtimeConfig.js";
import { storeClaudeThinking, rememberClaudeSignatures, buildThinkingRecoveryBody } from "../services/claudeThinkingStore.js";

const NATIVE_CLIENT_TOOL = "claude";
const MAX_CAPTURE_CHARS = 2 * 1024 * 1024;
const MAX_CAPTURE_BLOCKS = 512;
const MAX_CAPTURE_LINE = 1024 * 1024;

export class ClaudeExecutor extends DefaultExecutor {
  constructor() {
    super("claude");
  }

  async execute(args) {
    const binding = { provider: this.provider, model: args.body?.model || args.model, connectionId: args.credentials?.connectionId || args.credentials?.id || null };
    let result = await super.execute(args);
    const recoveryBody = result.response?.status === HTTP_STATUS.BAD_REQUEST
      ? await buildThinkingRecoveryBody(result.response, args.body, binding)
      : null;
    if (recoveryBody) {
      args.log?.warn?.("THINKING", `claude/${args.model} rejected restored thinking, resending without it`);
      result = await super.execute({ ...args, body: recoveryBody });
    }
    if (!result.response?.ok) return result;
    return { ...result, response: captureSignedThinking(result.response, binding, args.clientTool !== NATIVE_CLIENT_TOOL) };
  }
}

export function captureSignedThinking(response, binding, storeBlocks) {
  if (!response.body || !binding?.connectionId || !binding?.model) return response;
  const isStream = (response.headers.get("content-type") || "").includes("text/event-stream");
  const capture = new SignedThinkingCapture(isStream, (message) => {
    if (!message) return;
    const captured = { content: message.content, ...binding, model: message.model || binding.model };
    rememberClaudeSignatures(captured);
    if (storeBlocks) storeClaudeThinking(captured);
  });
  const body = response.body.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      capture.push(chunk);
      controller.enqueue(chunk);
    },
    flush() {
      capture.finish();
    },
    cancel() {
      capture.disable();
    },
  }));
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

class SignedThinkingCapture {
  constructor(isStream, emit) {
    this.isStream = isStream;
    this.emit = emit;
    this.decoder = new TextDecoder();
    this.pending = "";
    this.disabled = false;
    this.complete = false;
    this.chars = 0;
    this.model = null;
    this.blocks = [];
  }

  push(chunk) {
    if (this.disabled || !chunk) return;
    try {
      const text = this.decoder.decode(chunk, { stream: true });
      if (this.isStream) this.pushStreamText(text);
      else this.pushJsonText(text);
    } catch {
      this.disable();
    }
  }

  finish() {
    if (this.disabled) return;
    try {
      if (this.isStream) {
        this.pushStreamText(this.decoder.decode());
        if (this.pending) this.handleLine(this.pending);
        if (this.disabled) return;
        this.pending = "";
        if (!this.complete) {
          this.disable();
          return;
        }
        this.emit({ model: this.model, content: this.blocks.filter(Boolean) });
      } else {
        const text = this.pending + this.decoder.decode();
        this.pending = "";
        const message = JSON.parse(text);
        this.emit({ model: message?.model || null, content: Array.isArray(message?.content) ? message.content : [] });
      }
    } catch {
      this.disable();
    }
  }

  disable() {
    this.disabled = true;
    this.pending = "";
    this.blocks = [];
  }

  pushJsonText(text) {
    if (!text) return;
    this.pending += text;
    if (this.pending.length > MAX_CAPTURE_CHARS) this.disable();
  }

  pushStreamText(text) {
    if (!text) return;
    this.pending += text;
    for (;;) {
      const newline = this.pending.indexOf("\n");
      if (newline < 0) break;
      if (newline > MAX_CAPTURE_LINE) return this.disable();
      const line = this.pending.slice(0, newline);
      this.pending = this.pending.slice(newline + 1);
      this.handleLine(line);
      if (this.disabled) return;
    }
    if (this.pending.length > MAX_CAPTURE_LINE) this.disable();
  }

  handleLine(line) {
    if (!line.startsWith("data:")) return;
    let event;
    try {
      event = JSON.parse(line.slice(5));
    } catch {
      return;
    }
    this.handleEvent(event);
  }

  handleEvent(event) {
    if (event?.type === "error") {
      this.disable();
      return;
    }
    if (event?.type === "message_stop") {
      this.complete = true;
      return;
    }
    if (event?.type === "message_start") {
      this.model = event.message?.model || null;
      return;
    }
    const index = event?.index;
    if (!Number.isInteger(index) || index < 0 || index >= MAX_CAPTURE_BLOCKS) return;
    if (event.type === "content_block_start") {
      const start = event.content_block;
      if (start?.type === "thinking") {
        this.blocks[index] = { type: "thinking", thinking: text(start.thinking), signature: text(start.signature) };
        this.addChars(this.blocks[index].thinking.length + this.blocks[index].signature.length);
      } else if (start?.type === "redacted_thinking") {
        this.blocks[index] = { type: "redacted_thinking", data: text(start.data) };
        this.addChars(this.blocks[index].data.length);
      } else if (start?.type === "tool_use" && typeof start.id === "string") {
        this.blocks[index] = { type: "tool_use", id: start.id };
        this.addChars(start.id.length);
      } else {
        this.blocks[index] = { type: start?.type || "unknown" };
      }
      return;
    }
    if (event.type !== "content_block_delta") return;
    const block = this.blocks[index];
    if (!block) return;
    if (event.delta?.type === "thinking_delta" && block.type === "thinking") {
      const delta = text(event.delta.thinking);
      block.thinking += delta;
      this.addChars(delta.length);
    } else if (event.delta?.type === "signature_delta" && block.type === "thinking") {
      const delta = text(event.delta.signature);
      block.signature += delta;
      this.addChars(delta.length);
    }
  }

  addChars(added) {
    this.chars += added;
    if (this.chars > MAX_CAPTURE_CHARS) this.disable();
  }
}

function text(value) {
  return typeof value === "string" ? value : "";
}
