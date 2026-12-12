import {
  LOCAL_AI_COMMAND_KINDS,
  LOCAL_AI_ERROR_DETAIL_MAX_LINE_CHARS,
  LOCAL_AI_MAX_ACTIONS,
  LOCAL_AI_MAX_CATALOGUE,
  LOCAL_AI_MAX_ENGINES,
  LOCAL_AI_MAX_ERROR_DETAIL_LINES,
  LOCAL_AI_MAX_MODELS,
  LOCAL_AI_MAX_OPERATIONS,
  LOCAL_AI_MAX_PREFLIGHTS,
  LOCAL_AI_MAX_RESOLUTIONS,
  LOCAL_AI_MAX_VARIANTS,
  localAiCatalogueEntrySchema,
  localAiEngineReportSchema,
  localAiModelReportSchema,
  localAiOperationReportSchema,
  localAiPreflightSchema,
  localAiReportSchema,
  localAiResidencyActionSchema,
  localAiResolutionSchema,
  type LocalAiReport,
} from "contracts/local-ai/contract";
import type {
  CatalogueEntry,
  EngineDetection,
  EngineEndpoint,
  LocalAiSnapshot,
  ModelInfo,
  OperationReport,
  PreflightVerdict,
  ResidencyActionRecord,
  ResolvedReference,
} from "local-ai";
import type { ZodType } from "zod";

/** Snapshot operation kinds the wire report can name (a local import is not a command kind). */
const REPORTABLE_OPERATION_KINDS: ReadonlySet<string> = new Set(LOCAL_AI_COMMAND_KINDS);

/** An endpoint descriptor passes through as the host observes it (a loopback URL is host-local). */
function endpointReport(endpoint: EngineEndpoint) {
  return {
    url: endpoint.url,
    kind: endpoint.kind,
    ...(endpoint.upstreamModelId !== undefined
      ? { upstreamModelId: endpoint.upstreamModelId }
      : {}),
    ...(endpoint.contextLength !== undefined ? { contextLength: endpoint.contextLength } : {}),
  };
}

function engineReport(engine: EngineDetection) {
  return {
    engine: engine.engine,
    available: engine.available,
    ...(engine.version !== undefined ? { version: engine.version } : {}),
    ...(engine.reason !== undefined ? { reason: engine.reason } : {}),
    ...(engine.storeRoot !== undefined ? { storeRoot: engine.storeRoot } : {}),
    ...(engine.storeBytes !== undefined ? { storeBytes: engine.storeBytes } : {}),
    ...(engine.unloadSupport !== undefined ? { unloadSupport: engine.unloadSupport } : {}),
    ...(engine.endpoint !== undefined ? { endpoint: endpointReport(engine.endpoint) } : {}),
    ...(engine.residentCount !== undefined ? { residentCount: engine.residentCount } : {}),
    ...(engine.formats !== undefined && engine.formats.length > 0
      ? { formats: engine.formats.slice(0, 16) }
      : {}),
  };
}

function modelReport(model: ModelInfo) {
  return {
    engine: model.engine,
    modelId: model.modelId,
    ...(model.name !== undefined ? { name: model.name } : {}),
    ...(model.digest !== undefined ? { digest: model.digest } : {}),
    ...(model.sizeBytes !== undefined ? { sizeBytes: model.sizeBytes } : {}),
    ...(model.measuredFootprintBytes !== undefined
      ? { measuredFootprintBytes: model.measuredFootprintBytes }
      : {}),
    ...(model.format !== undefined ? { format: model.format } : {}),
    ...(model.architecture !== undefined ? { architecture: model.architecture } : {}),
    ...(model.quantVariant !== undefined ? { quantVariant: model.quantVariant } : {}),
    capabilities: model.capabilities.slice(0, 16),
    capabilitiesKnown: model.capabilitiesKnown,
    state: model.state,
    ...(model.contextLength !== undefined ? { contextLength: model.contextLength } : {}),
    ...(model.trainedMaxContext !== undefined
      ? { trainedMaxContext: model.trainedMaxContext }
      : {}),
    ...(model.kv !== undefined ? { kv: model.kv } : {}),
    ...(model.hipfireFit !== undefined ? { hipfireFit: model.hipfireFit } : {}),
    ...(model.kvCacheDtype !== undefined ? { kvCacheDtype: model.kvCacheDtype } : {}),
    ...(model.storeRoot !== undefined ? { storeRoot: model.storeRoot } : {}),
    ...(model.storePath !== undefined ? { storePath: model.storePath } : {}),
    ...(model.endpoint !== undefined ? { endpoint: endpointReport(model.endpoint) } : {}),
    ...(model.activeRequests !== undefined ? { activeRequests: model.activeRequests } : {}),
    ...(model.waitingRequests !== undefined ? { waitingRequests: model.waitingRequests } : {}),
    ...(model.maxConcurrent !== undefined ? { maxConcurrent: model.maxConcurrent } : {}),
    ...(model.declaration !== undefined
      ? {
          declaration: {
            id: model.declaration.id,
            ...(model.declaration.label !== undefined ? { label: model.declaration.label } : {}),
            image: model.declaration.image,
            argv: model.declaration.argv,
            port: model.declaration.port,
            ...(model.declaration.containerPort !== undefined
              ? { containerPort: model.declaration.containerPort }
              : {}),
            ...(model.declaration.gpuFlags !== undefined
              ? { gpuFlags: model.declaration.gpuFlags }
              : {}),
            ...(model.declaration.mounts !== undefined ? { mounts: model.declaration.mounts } : {}),
            healthPath: model.declaration.healthPath,
            capabilities: model.declaration.capabilities,
            envNames: model.declaration.envNames,
            endpointKind: model.declaration.endpointKind,
            ...(model.declaration.endpointPath !== undefined
              ? { endpointPath: model.declaration.endpointPath }
              : {}),
            ...(model.declaration.metricsPath !== undefined
              ? { metricsPath: model.declaration.metricsPath }
              : {}),
          },
        }
      : {}),
    ...(model.lastUsedAt !== undefined ? { lastUsedAt: model.lastUsedAt } : {}),
  };
}

function catalogueReport(entry: CatalogueEntry) {
  return {
    engine: entry.engine,
    tag: entry.tag.slice(0, 128),
    ...(entry.name !== undefined ? { name: entry.name.slice(0, 256) } : {}),
    ...(entry.sizeBytes !== undefined ? { sizeBytes: entry.sizeBytes } : {}),
    ...(entry.quantVariant !== undefined ? { quantVariant: entry.quantVariant.slice(0, 64) } : {}),
    ...(entry.description !== undefined ? { description: entry.description.slice(0, 512) } : {}),
    ...(entry.minVramBytes !== undefined ? { minVramBytes: entry.minVramBytes } : {}),
    ...(entry.downloaded !== undefined ? { downloaded: entry.downloaded } : {}),
  };
}

function operationReport(operation: OperationReport) {
  return {
    clientId: operation.clientId,
    kind: operation.kind,
    ...(operation.engine !== undefined ? { engine: operation.engine } : {}),
    ...(operation.modelId !== undefined ? { modelId: operation.modelId } : {}),
    state: operation.state,
    ...(operation.progressPercent !== undefined
      ? { progressPercent: operation.progressPercent }
      : {}),
    ...(operation.errorCode !== undefined ? { errorCode: operation.errorCode } : {}),
    // The engine's bounded excerpt, sliced again defensively (the schema caps it too).
    ...(operation.detail !== undefined && operation.detail.length > 0
      ? {
          detail: operation.detail
            .slice(-LOCAL_AI_MAX_ERROR_DETAIL_LINES)
            .map((line) => line.slice(0, LOCAL_AI_ERROR_DETAIL_MAX_LINE_CHARS)),
        }
      : {}),
  };
}

function actionReport(action: ResidencyActionRecord) {
  return {
    engine: action.engine,
    modelId: action.modelId,
    action: action.action,
    ...(action.reason !== undefined ? { reason: action.reason } : {}),
    at: action.at,
  };
}

function resolutionReport(resolution: ResolvedReference & { clientId?: string }) {
  return {
    ...(resolution.clientId !== undefined ? { clientId: resolution.clientId } : {}),
    reference: resolution.reference,
    source: resolution.source,
    ...(resolution.repo !== undefined ? { repo: resolution.repo } : {}),
    ...(resolution.revision !== undefined ? { revision: resolution.revision } : {}),
    ...(resolution.file !== undefined ? { file: resolution.file } : {}),
    ...(resolution.format !== undefined ? { format: resolution.format } : {}),
    ...(resolution.architecture !== undefined ? { architecture: resolution.architecture } : {}),
    gated: resolution.gated,
    ...(resolution.authRequired !== undefined ? { authRequired: resolution.authRequired } : {}),
    ...(resolution.trainedMaxContext !== undefined
      ? { trainedMaxContext: resolution.trainedMaxContext }
      : {}),
    ...(resolution.kv !== undefined ? { kv: resolution.kv } : {}),
    variants: resolution.variants.slice(0, LOCAL_AI_MAX_VARIANTS).map((variant) => ({
      id: variant.id,
      ...(variant.label !== undefined ? { label: variant.label } : {}),
      ...(variant.format !== undefined ? { format: variant.format } : {}),
      ...(variant.sizeBytes !== undefined ? { sizeBytes: variant.sizeBytes } : {}),
      ...(variant.digest !== undefined ? { digest: variant.digest } : {}),
    })),
  };
}

function preflightReport(preflight: PreflightVerdict & { clientId?: string }) {
  return {
    ...(preflight.clientId !== undefined ? { clientId: preflight.clientId } : {}),
    reference: preflight.reference,
    ...(preflight.variantId !== undefined ? { variantId: preflight.variantId } : {}),
    ...(preflight.contextLength !== undefined ? { contextLength: preflight.contextLength } : {}),
    ...(preflight.experimentalContext !== undefined
      ? { experimentalContext: preflight.experimentalContext }
      : {}),
    ...(preflight.storeRoot !== undefined ? { storeRoot: preflight.storeRoot } : {}),
    servingEngines: preflight.servingEngines.slice(0, LOCAL_AI_MAX_ENGINES).map((serving) => ({
      engine: serving.engine,
      available: serving.available,
      ...(serving.reason !== undefined ? { reason: serving.reason } : {}),
    })),
    ...(preflight.storageBytes !== undefined ? { storageBytes: preflight.storageBytes } : {}),
    ...(preflight.footprintMinBytes !== undefined
      ? { footprintMinBytes: preflight.footprintMinBytes }
      : {}),
    ...(preflight.footprintMaxBytes !== undefined
      ? { footprintMaxBytes: preflight.footprintMaxBytes }
      : {}),
    footprintKnown: preflight.footprintKnown,
    ...(preflight.vramBytes !== undefined ? { vramBytes: preflight.vramBytes } : {}),
    ...(preflight.freeRamBytes !== undefined ? { freeRamBytes: preflight.freeRamBytes } : {}),
    ...(preflight.spillBytes !== undefined ? { spillBytes: preflight.spillBytes } : {}),
    ...(preflight.diskFreeBytes !== undefined ? { diskFreeBytes: preflight.diskFreeBytes } : {}),
    sufficiency: preflight.sufficiency,
    hardwareKnown: preflight.hardwareKnown,
    ...(preflight.import !== undefined ? { import: preflight.import } : {}),
    evidence: preflight.evidence.slice(0, 16),
    ...(preflight.errorCode !== undefined ? { errorCode: preflight.errorCode } : {}),
  };
}

/**
 * Parse entries one by one, dropping any the contracts schema refuses (an oversized string, a bad
 * digest, a non-command operation kind), then cap each list at its wire bound, so an oversized
 * snapshot can never make the whole report unparseable.
 */
function boundedEntries<T>(values: readonly unknown[], schema: ZodType<T>, max: number): T[] {
  const entries: T[] = [];
  for (const value of values) {
    if (entries.length >= max) break;
    const parsed = schema.safeParse(value);
    if (parsed.success) entries.push(parsed.data);
  }
  return entries;
}

/**
 * Build the bounded wire report from a manager snapshot: fields map one-to-one (the `local-ai`
 * package deliberately mirrors these shapes), undefined fields drop, and every array is truncated
 * to its contracts cap before the whole report parses against `localAiReportSchema`. Returns
 * `null` when the result still does not parse (for example an invalid worker id): the host drops
 * it and reporting failure stays non-fatal. A snapshot carries no secrets or argv by design; a
 * failed operation's bounded, redacted engine-output excerpt is the one log text that travels,
 * already capped by the package that captured it and sliced again here.
 */
export function buildLocalAiReport(
  workerId: string,
  snapshot: LocalAiSnapshot,
  observedAt: number,
  sudoCredentialStored?: boolean,
): LocalAiReport | null {
  const hardware = snapshot.hardware;
  const report = {
    workerId,
    observedAt,
    ...(sudoCredentialStored !== undefined ? { sudoCredentialStored } : {}),
    ...(snapshot.presets !== undefined && snapshot.presets.length > 0
      ? {
          presets: snapshot.presets.slice(0, 16).map((preset) => ({
            id: preset.id,
            ...(preset.label !== undefined ? { label: preset.label } : {}),
            ...(preset.description !== undefined ? { description: preset.description } : {}),
            image: preset.image,
            capabilities: [...preset.capabilities],
          })),
        }
      : {}),
    ...(hardware !== undefined &&
    (hardware.vramBytes !== undefined ||
      hardware.freeRamBytes !== undefined ||
      hardware.totalRamBytes !== undefined ||
      hardware.diskFreeBytes !== undefined ||
      (hardware.devices !== undefined && hardware.devices.length > 0))
      ? {
          hardware: {
            ...(hardware.vramBytes !== undefined ? { vramBytes: hardware.vramBytes } : {}),
            ...(hardware.freeRamBytes !== undefined ? { freeRamBytes: hardware.freeRamBytes } : {}),
            ...(hardware.totalRamBytes !== undefined
              ? { totalRamBytes: hardware.totalRamBytes }
              : {}),
            ...(hardware.diskFreeBytes !== undefined
              ? { diskFreeBytes: hardware.diskFreeBytes }
              : {}),
            ...(hardware.devices !== undefined && hardware.devices.length > 0
              ? {
                  devices: hardware.devices.slice(0, 16).map((device) => ({
                    index: device.index,
                    ...(device.name !== undefined ? { name: device.name } : {}),
                    ...(device.vendor !== undefined ? { vendor: device.vendor } : {}),
                    ...(device.vramTotalBytes !== undefined
                      ? { vramTotalBytes: device.vramTotalBytes }
                      : {}),
                    ...(device.vramUsedBytes !== undefined
                      ? { vramUsedBytes: device.vramUsedBytes }
                      : {}),
                  })),
                }
              : {}),
          },
        }
      : {}),
    catalogue: boundedEntries(
      snapshot.catalogue.map(catalogueReport),
      localAiCatalogueEntrySchema,
      LOCAL_AI_MAX_CATALOGUE,
    ),
    engines: boundedEntries(
      snapshot.engines.map(engineReport),
      localAiEngineReportSchema,
      LOCAL_AI_MAX_ENGINES,
    ),
    models: boundedEntries(
      snapshot.models.map(modelReport),
      localAiModelReportSchema,
      LOCAL_AI_MAX_MODELS,
    ),
    operations: boundedEntries(
      snapshot.operations
        .filter((operation) => REPORTABLE_OPERATION_KINDS.has(operation.kind))
        .map(operationReport),
      localAiOperationReportSchema,
      LOCAL_AI_MAX_OPERATIONS,
    ),
    actions: boundedEntries(
      snapshot.actions.map(actionReport),
      localAiResidencyActionSchema,
      LOCAL_AI_MAX_ACTIONS,
    ),
    resolutions: boundedEntries(
      snapshot.resolutions.map(resolutionReport),
      localAiResolutionSchema,
      LOCAL_AI_MAX_RESOLUTIONS,
    ),
    preflights: boundedEntries(
      snapshot.preflights.map(preflightReport),
      localAiPreflightSchema,
      LOCAL_AI_MAX_PREFLIGHTS,
    ),
  };
  const parsed = localAiReportSchema.safeParse(report);
  return parsed.success ? parsed.data : null;
}
