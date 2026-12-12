/**
 * Standalone local-AI engine management: detection, model lifecycle, reference resolution,
 * preflight, store roots, digest-indexed local import, and residency reconciliation behind one
 * harmonized adapter interface. Imports no server, platform, contracts, or gateway code, so it
 * runs and tests without a Radium server; the Worker integration layer owns the signed command
 * channel and translates these shapes onto the wire contracts.
 */
export {
  boundedErrorDetail,
  errorDetailFromText,
  LocalAiError,
  localAiErrorCode,
  LOCAL_AI_ERROR_DETAIL_MAX_LINES,
  LOCAL_AI_ERROR_DETAIL_MAX_LINE_CHARS,
  type LocalAiErrorCode,
} from "./errors.js";
export {
  LocalAiManager,
  type LocalAiOperationKind,
  type LocalAiSnapshot,
  type LocalImportResult,
  type ManagerDeps,
  type ManagerPreflightInput,
  type OperationReport,
  type ResidencyActionRecord,
} from "./manager.js";
export {
  computePreflight,
  contextRefusal,
  kvBytesPerToken,
  kvCacheBytes,
  estimateFootprint,
  fittingHipfireContext,
  type FootprintEstimate,
  type FootprintInput,
  PREFLIGHT_FIXED_OVERHEAD_BYTES,
  PREFLIGHT_OVERHEAD_MULTIPLIER,
  type PreflightImportHint,
  type PreflightInput,
  type PreflightVerdict,
} from "./preflight.js";
export { createEngineAdapters } from "./registry.js";
export { renderCustomArgv } from "./engines/custom.js";
export { parseServingRequestGauges, type ServingRequestGauges } from "./engines/docker.js";
export { defaultProcessRunner } from "./defaults.js";
export {
  LOCAL_AI_PRESETS,
  presetById,
  presetDeclarations,
  UNLIMITED_OCR_PRESET,
  type ModelPreset,
} from "./presets.js";
export {
  fetchBaseModelEvidence,
  parseReference,
  resolveReference,
  selectVariant,
  type BaseModelEvidence,
  type ParsedReference,
} from "./reference/resolve.js";
export {
  applyResidency,
  planResidency,
  type ResidencyAction,
  type ResidencyApplyResult,
  type ResidencyDesired,
  type ResidencyInput,
} from "./residency.js";
export {
  detectStoreRoots,
  directoryBytes,
  ensureStagedDir,
  promoteStaged,
  relocateStore,
  relocateWithAdapter,
  sameFilesystem,
  type RelocateWithAdapterOptions,
} from "./store/roots.js";
export {
  dropReference,
  FILESET_EXTENSIONS,
  filesetDigestForFiles,
  hashFile,
  indexEngineStores,
  planImport,
  type DigestEntry,
  type DigestIndex,
  type ImportPlan,
} from "./store/digest.js";
export type {
  CapabilityKind,
  CatalogueEntry,
  CustomImageDeclaration,
  EngineAdapter,
  EngineDetection,
  EngineEndpoint,
  EngineId,
  EngineProfile,
  HardwareDevice,
  HardwareSnapshot,
  HipfireFit,
  InstallRequest,
  InstallResult,
  UninstallRequest,
  UninstallResult,
  KvEvidence,
  LocalAiDeps,
  LocalImportRequest,
  ModelFacts,
  ModelInfo,
  ModelState,
  OperationOptions,
  OperationProgress,
  OwnedChild,
  PrivilegedRunner,
  ProcessRunResult,
  ProcessRunner,
  PullRequest,
  RelocateRequest,
  ResolvedReference,
  ResolvedVariant,
  ResidencyPolicy,
  ResidentBudget,
  StoreRootInfo,
  UnavailableReason,
  UnloadSupport,
} from "./types.js";
