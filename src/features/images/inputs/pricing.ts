/** Synchronous request-image token pricing for DSH's token meter. */

import { requestImageDimensions } from '@deepseek-ai/dsh-attachment'
import { offloadedImageText, requestImageHandleText, textOnlyImageText } from '@deepseek-ai/dsh-llm'
import type { ImageBlock, LlmImageRequestPrice, LlmImageRequestPricing } from '@deepseek-ai/dsh-llm'

const TILE_BASE_TOKENS = 85
const TILE_TOKENS = 170
const TILE_SIZE = 512
const MAX_HIGH_DETAIL_SHORT_SIDE = 768
const MAX_HIGH_DETAIL_LONG_SIDE = 2048

/** Estimate OpenAI tile-based visual tokens for one request-sized image. */
export function estimateCodexImageVisualTokens(width: number, height: number): number {
  let w = Math.max(1, Math.round(width))
  let h = Math.max(1, Math.round(height))
  const longest = Math.max(w, h)
  if (longest > MAX_HIGH_DETAIL_LONG_SIDE) {
    const scale = MAX_HIGH_DETAIL_LONG_SIDE / longest
    w = Math.max(1, Math.round(w * scale))
    h = Math.max(1, Math.round(h * scale))
  }
  const shortest = Math.min(w, h)
  if (shortest > MAX_HIGH_DETAIL_SHORT_SIDE) {
    const scale = MAX_HIGH_DETAIL_SHORT_SIDE / shortest
    w = Math.max(1, Math.round(w * scale))
    h = Math.max(1, Math.round(h * scale))
  }
  const tiles = Math.ceil(w / TILE_SIZE) * Math.ceil(h / TILE_SIZE)
  return TILE_BASE_TOKENS + TILE_TOKENS * tiles
}

/** Build a synchronous DSH `LlmImageRequestPricing` estimator for one Codex model route. */
export function createOpenAICodexImageRequestPricing(
  supportsImage: boolean,
  maxPixels: number,
): LlmImageRequestPricing {
  if (!supportsImage) {
    return {
      priceImages: (images: readonly ImageBlock[]): readonly LlmImageRequestPrice[] => images.map(({ attachment }) => ({
        visualTokens: 0,
        text: textOnlyImageText(attachment),
      })),
    }
  }
  return {
    priceImages: (images: readonly ImageBlock[]): readonly LlmImageRequestPrice[] => images.map(({ attachment, offloaded }) => {
      if (offloaded) {
        return {
          visualTokens: 0,
          text: offloadedImageText(attachment, undefined),
        }
      }
      const target = requestImageDimensions(attachment.width, attachment.height, maxPixels)
      return {
        visualTokens: estimateCodexImageVisualTokens(target.width, target.height),
        text: requestImageHandleText(attachment, target, undefined),
      }
    }),
  }
}
