/**
 * Preserves @ai-sdk/anthropic's per-model output token ceilings for direct fetch()
 * calls in the service worker (without bundling the full AI SDK).
 */
export function getAnthropicMaxTokens(modelId: string): number {
  if (
    modelId.includes("claude-opus-4-8") ||
    modelId.includes("claude-opus-4-7") ||
    modelId.includes("claude-fable-5") ||
    modelId.includes("claude-sonnet-5") ||
    modelId.includes("claude-sonnet-4-6") ||
    modelId.includes("claude-opus-4-6")
  ) {
    return 128_000;
  }
  if (
    modelId.includes("claude-sonnet-4-5") ||
    modelId.includes("claude-opus-4-5") ||
    modelId.includes("claude-haiku-4-5") ||
    modelId.includes("claude-sonnet-4-")
  ) {
    return 64_000;
  }
  if (modelId.includes("claude-opus-4-1") || modelId.includes("claude-opus-4-")) {
    return 32_000;
  }
  if (modelId.includes("claude-3-haiku")) {
    return 4096;
  }
  if (/claude-(?:instant(?:-|$)|v?2(?=$|[-.:])|3(?=$|[-.]))/.test(modelId)) {
    return 4096;
  }
  if (modelId.includes("claude-")) {
    return 128_000;
  }
  return 4096;
}
