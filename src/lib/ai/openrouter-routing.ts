/**
 * OpenRouter routing preference shared by every caller (Next.js providers,
 * voice relay, whiteboard vision).
 *
 * 4-bit deployments of the same model (fp4 / nvfp4) degrade
 * instruction-following: observed control-token leakage and mixed-language
 * output on MiniMax M3.1 Flash, including from first-party endpoints. Route
 * only to 8-bit-or-better endpoints; if a model has none, fail loudly instead
 * of silently serving a degraded answer.
 */
export const OPENROUTER_PROVIDER_PREF = {
  quantizations: ["fp8", "fp16", "bf16"],
} as const;

/**
 * Models with a single upstream endpoint have nothing to route between, and the
 * quantization filter would exclude that endpoint outright (Muse Spark 1.3
 * Contributor is Meta-only with unlisted quantization). They keep their only
 * provider instead of failing the request.
 */
const SINGLE_PROVIDER_MODELS = new Set(["meta/muse-spark-1.3-contributor"]);

export function openRouterProviderPref(model: string) {
  return SINGLE_PROVIDER_MODELS.has(model) ? {} : OPENROUTER_PROVIDER_PREF;
}
