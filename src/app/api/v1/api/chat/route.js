import { handleChat } from "@/sse/handlers/chat.js";
import { transformToOllama } from "open-sse/utils/ollamaTransform.js";

export async function OPTIONS() {
  return new Response(null, {
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "*"
    }
  });
}

export async function handleOllamaChat(request, chatHandler = handleChat) {
  let body;
  let parseError = null;
  try {
    body = await request.json();
  } catch (error) {
    parseError = error;
  }
  const modelName = body?.model || "llama3.2";

  const chatRequest = {
    url: request.url,
    method: request.method,
    headers: request.headers,
    signal: request.signal,
    json: async () => {
      if (parseError) throw parseError;
      return body;
    }
  };

  const response = await chatHandler(chatRequest);
  if (!response.ok) return response;
  return transformToOllama(response, modelName);
}

export async function POST(request) {
  return handleOllamaChat(request);
}

