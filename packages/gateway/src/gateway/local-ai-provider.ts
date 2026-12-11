import { createOpenAICompatible, type OpenAICompatibleProvider } from "@ai-sdk/openai-compatible";
import { NoSuchModelError, type ProviderV4 } from "@ai-sdk/provider";

/** One routed local offer: the upstream id its engine knows and the endpoint serving it. */
export type LocalAiOfferRoute = {
  upstreamModelId: string;
  endpoint: string;
};

export type RadiumLocalAiProviderSettings = {
  /** Provider display name, forwarded to the OpenAI-compatible delegates. */
  name: string;
  apiKey: string;
  headers?: Record<string, string>;
  fetch?: typeof fetch;
  /** The offers this provider instance may serve, by upstream model id. */
  offers: readonly LocalAiOfferRoute[];
};

/**
 * The custom AI SDK provider behind the workspace's one Radium Local AI Gateway provider.
 * Every local engine endpoint speaks OpenAI-compatible HTTP on its own URL, so one Gateway
 * provider cannot point at a single base URL the way models.dev providers do; this provider
 * instead dispatches by upstream model id to the OpenAI-compatible delegate at the picked
 * offer's endpoint. Routing has already chosen the offer (and its endpoint) for the attempt,
 * so an id outside the routed offers is a programming error, surfaced as `NoSuchModelError`
 * rather than silently calling the wrong engine. Speech, transcription and reranking are not
 * offered: local registration is chat-only today, and the delegates' surfaces stay unexposed
 * until an offer advertises them.
 */
export function createRadiumLocalAiProvider(settings: RadiumLocalAiProviderSettings): ProviderV4 {
  const byModelId = new Map(settings.offers.map((offer) => [offer.upstreamModelId, offer]));
  const delegates = new Map<string, OpenAICompatibleProvider>();
  const delegateFor = (
    modelId: string,
    modelType: "languageModel" | "embeddingModel" | "imageModel",
  ) => {
    const offer = byModelId.get(modelId);
    if (!offer) {
      throw new NoSuchModelError({
        modelId,
        modelType,
        message: `Radium Local AI has no routed offer for model ${modelId}.`,
      });
    }
    let delegate = delegates.get(offer.endpoint);
    if (!delegate) {
      delegate = createOpenAICompatible({
        name: settings.name,
        apiKey: settings.apiKey,
        baseURL: offer.endpoint,
        headers: settings.headers,
        fetch: settings.fetch,
      });
      delegates.set(offer.endpoint, delegate);
    }
    return delegate;
  };

  return {
    specificationVersion: "v4",
    languageModel: (modelId) => delegateFor(modelId, "languageModel").languageModel(modelId),
    embeddingModel: (modelId) => delegateFor(modelId, "embeddingModel").embeddingModel(modelId),
    imageModel: (modelId) => delegateFor(modelId, "imageModel").imageModel(modelId),
  };
}
