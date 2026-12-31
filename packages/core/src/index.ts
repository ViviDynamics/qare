export { VERSION } from './version.js'
export { exportOrganizationPolicy, repositoryIdentity, resolveOrganizationPolicy, resolveOrganizationSettings, SETTING_NAMES, settingInteger } from './organization.js'
export type { OrganizationInputs, OrganizationSettings, SettingName } from './organization.js'
export {
  PLAN_SCHEMA_VERSION,
  PlanValidationError,
  loadPlan,
  parsePlan,
  parseFlowActions,
  PLAN_PROFILE_SOURCES,
} from './plan.js'
export type {
  CheckKind,
  Plan,
  PlanCheck,
  PlanCriterion,
  PlannedCriterion,
  UnplannableCriterion,
  CommandCheck,
  PrTemplateCheck,
  FlowCheck,
  VisualCheck,
  HttpCheck,
  FlowActionStep,
  PlanProfileSource,
  PlanBatchTiming,
} from './plan.js'
export { HTTP_METHODS, MAX_HTTP_BODY_BYTES, MAX_HTTP_HEADERS, MAX_HTTP_TIMEOUT_MS } from './http-check.js'
export type { HttpCheckFields, HttpExpect, HttpHeaderAssertion, HttpJsonAssertion, HttpMethod } from './http-check.js'
export { fingerprintPlan, comparePlan, lockPlan } from './plan-lock.js'
export type { PlanComparison } from './plan-lock.js'
export { mintRunValues, substituteValues, validateValueReferences } from './values.js'
export type { RunValues } from './values.js'
export { mintCriterionId, normalizeWording, resolveCriterion } from './criterion-identity.js'
export type { CriterionRevision, CriterionResolution } from './criterion-identity.js'
export { shardCriteria, criterionOwnBoot } from './shards.js'
export type { LanePlan } from './shards.js'
export {
  RESULT_SCHEMA_VERSION,
  RUN_VERDICTS,
  BOOT_TAIL_LINES,
  ResultValidationError,
  loadResult,
  parseResult,
} from './result.js'
export { ProfileMissingError, ProfileValidationError, TargetSelectionError, selectTarget, isCommandBoot, loadProfile, loginSecrets, mailCatcherInStack, pathOnTarget, validateProfileConfig } from './profile.js'
export type { CompanionImage, CompanionRequest, ResolveCompanion } from './companions.js'
export type { CommandBoot, ComposeBoot, ProfileBoot } from './profile.js'
export {
  BUILTIN_REDACTION_RULES,
  REDACTED,
  RedactionError,
  mailEvidenceRules,
  redactEvidenceDir,
  redactResult,
  redactText,
  redactValue,
  redactionRules,
  valueRules,
  validateMaskSelectors,
} from './redact.js'
export type { EvidenceRedaction, ProfileRedaction, RedactionRule } from './redact.js'
export type {
  QaProfile,
  ProfileApp,
  ProfileCompanion,
  ProfileLogin,
  ProfileLoginAccount,
  TargetLogin,
  FixtureReference,
  ProfileTarget,
  ProfileTargets,
  TargetMarkerSource,
  ProfileStub,
  ProfileVisual,
  ProfileSuite,
  ProfileSuiteKind,
  ProfileCommand,
  ProfileMcpServer,
  ProfileExplore,
  ProfileMcpToolMap,
  McpStep,
} from './profile.js'
export { CLIENT_DRIVERS, MCP_DRIVER_INTENTS } from './profile.js'
export type { ClientDriver, ProfileClient } from './profile.js'
export {
  DEFAULT_PROFILE_NAME,
  discoverProfiles,
  pathUnderArea,
  profileCovers,
  selectProfiles,
  touchedPathsFromDiff,
} from './monorepo.js'
export type { NamedProfile } from './monorepo.js'
export type {
  CriterionOutcome,
  RunVerdict,
  ProvenCriterionResult,
  FailedCriterionResult,
  UnverifiedCriterionResult,
  CriterionResult,
  RunResult,
  RunTarget,
  RunBase,
  RunEgress,
  RunBootFailure,
  RunBootService,
  RunBaseImage,
  CriterionBase,
} from './result.js'
export {
  CONTEXT_WINDOW_ENV,
  DEFAULT_MAX_OUTPUT_TOKENS,
  FakeAgentRunner,
  FakeAgentRunnerError,
  failureClass,
  MAX_OUTPUT_TOKENS_ENV,
  MODEL_FAILURES,
  modelCallFailure,
  modelRetryLines,
  NARE_CONTRACT,
  NareAgentRunner,
  NareRunnerError,
  NotImplemented,
  outputBudget,
  stopDetail,
  stoppedRunFailure,
} from './runner.js'
export type {
  ModelFailure,
  ModelFailureClass,
  ModelRequestFailure,
  ModelRetry,
  AgentBudget,
  AgentRunRequest,
  AgentRunner,
  AgentRunResult,
  AgentRunStatus,
  AgentStopReason,
  AgentToolChannel,
  AgentMcpChannel,
  AgentMcpServer,
  AgentUsage,
  NareAgentRunnerOptions,
  ToolPolicy,
} from './runner.js'
export {
  EXPLORATION_TOOLS,
  callExplorationTool,
  requestExplorationTool,
  needsSandboxSplit,
  sandboxEnvironment,
  startExplorationServer,
  explorationPageOf,
  signedInExplorationPage,
  sweepStrings,
  untrustedToolResult,
  ExplorationError,
} from './explore.js'
export type { ExplorationPage, ExplorationSource, ExplorationTool } from './explore.js'
export { EXPLORATION_BRIDGE_ALIAS, EXPLORATION_BRIDGE_TOOLS, startExplorationBridge } from './explore-bridge.js'
export type { ExplorationBridge, ExploredPage } from './explore-bridge.js'
export {
  McpError,
  McpUnreachable,
  callChannelTool,
  channelToolName,
  nareNameProblem,
  nareToolName,
  connectMcpDriver,
  connectMcpServer,
  mcpDriverCapabilities,
  mcpDriverServer,
  mcpRecordsFile,
  splitMcpCommand,
  startMcpToolServer,
  startRegisteredMcpSources,
} from './mcp.js'
export type {
  McpCallRecord,
  McpDriverCall,
  McpDriverSession,
  McpRecorder,
  McpSource,
  McpTool,
  McpToolResult,
  McpToolServer,
  McpServedServer,
  ConnectOptions,
} from './mcp.js'
export { IssueCriteriaError, criteriaFromIssue, criteriaFromIssues, criteriaFromPullRequest, criterionIdFor } from './issue-criteria.js'
export type { IssueCriteriaProblem } from './issue-criteria.js'
export { linkedIssues } from './linked-issues.js'
export { jobFromPlan } from './job-from-plan.js'
export type { RunContext } from './job-from-plan.js'
export {
  DEFAULT_PLAN_BATCH_SIZE,
  DEFAULT_PLAN_CONCURRENCY,
  EXECUTE_PATH_TOOLS,
  NO_DIFF,
  PLAN_BATCH_SIZE_ENV,
  PLAN_CONCURRENCY_ENV,
  PLAN_OUTPUT_SCHEMA,
  PlanStepError,
  planBatchSize,
  planConcurrency,
  planFailureDetail,
  planFailureReason,
  planOutputSchema,
  planRun,
} from './plan-step.js'
export { EVERY_PAGE, qaMdPages } from './qa-md-pages.js'
export type { DeclaredRunInputs, PlanBatchReport, PlanCriterionInput, PlanInputs, PlanSuite, UnplannedCriterion } from './plan-step.js'
export { JobValidationError, loadJobFromFile, loadJobFromText, parseExpectedDataset, parsePairs, parseJob } from './job.js'
export { SUITE_FILTER_LIMIT, suiteFilterViolation } from './suite-filter.js'
export type { Job, JobProfileRef, JobCriterion, JobCommandCheck, JobFlowCheck, JobVisualCheck, JobA11yCheck, JobHttpCheck, JobCheck, JobPostTarget, JobProfileGroup, SingleProfileJob, SeveralProfilesJob } from './job.js'
export { catcherSource } from './sms-source.js'
export type { MessageSource, SmsRange, TextMessage } from './sms-source.js'
export type { SmsCheck } from './sms-check.js'
export { httpMailbox, mailEvidence, recipientsOf, runMailCheck, extractCode, DEFAULT_CODE_PATTERN } from './mailbox.js'
export { AUTH_MECHANISMS, assessDelivery, fromDomain, parseAuthenticationResults } from './mail-auth.js'
export type { AuthMechanism, AuthResult, AuthenticationResults, DeliveryOutcome, MailAuthenticationAssertion, MailAuthenticationEvidence, MailDeliveryEvidence, MailSourceTrust } from './mail-auth.js'
export type { MailMessage, MailEvidenceMessage, MailOutcome, MailProof, ReadMail } from './mailbox.js'
export { inboxSource, mailpitSource, mailReader, mailSourceOf, MAIL_SOURCE_KINDS } from './mail-source.js'
export type { MailSource, MailFilter, MailRef, DeclaredMailSource, MailSourceKind } from './mail-source.js'
export { Artefacts } from './artefacts.js'
export type { ArtefactField } from './artefacts.js'
export { bootApp, captureServiceLogs, composeErrorTail, subnetsOverlap, commandBootCompose, commandBootFile, readStackEgress, serviceFailed, stopApp } from './boot.js'
export type { BootOutcome, BootOpts, ServiceLog, StackEgress } from './boot.js'
export { isolatedHealthUrl, isolateRun, mintIsolation } from './isolation.js'
export type { RunIsolation } from './isolation.js'
export { reapProjects } from './reap.js'
export type { ReapOutcome, ReapOpts } from './reap.js'
export { SUITE_TAIL_BYTES, boundaryPolicyOfJob, installCancelCleanup, refuseWholeRun, runJob, stackImagesOf } from './run.js'
export { composeImages, dockerfileImages, ImageCollector, imageRef } from './vm-images.js'
export type { HandedInImage, ImageList, UnresolvedImage } from './vm-images.js'
export { prepareBaseCheckout } from './base-checkout.js'
export type { BaseCheckout, BaseCheckoutInput, BaseCheckoutOutcome } from './base-checkout.js'
export type { BaseSideRequest, FlowSessionFactory, MailSourceFactory, RunJobOpts, RunJobOutcome } from './run.js'
export {
  collectCriterionFiles,
  criterionCacheKey,
  FileCheckCache,
  planFingerprint,
  profileFingerprint,
  resolveRefSha,
  stableStringify,
} from './cache.js'
export type { CacheKeyParts, CachedCriterion, CachedFile, CheckCache } from './cache.js'
export {
  QUARANTINE_FILE,
  QUARANTINE_SCHEMA_VERSION,
  addQuarantineRecord,
  checkFingerprint,
  openQuarantine,
  quarantineCheckName,
  quarantinedRecord,
  readQuarantine,
  saveQuarantine,
} from './quarantine.js'
export type { QuarantineContext, QuarantineRecord } from './quarantine.js'
export { runVisualCheck, type VisualRevision, type VisualCheckOpts, type VisualScreenshot, type VisualDiff, type VisualCheckResult } from './visual.js'
export { decodePng, diffPngs, encodePng, PngError, type PngImage } from './png.js'
export { playwrightVisualSession, runVisualCheckJob, visualPageUrl, VISUAL_RECORD } from './visual-run.js'
export type { VisualCheckJobInput, VisualCheckJobOutcome, VisualComparison, VisualContext, VisualSessionFactory } from './visual-run.js'
export { A11Y_IMPACTS, A11Y_STANDARDS, DEFAULT_A11Y_FAIL, DEFAULT_A11Y_STANDARD, a11yConfigOf, asksForAccessibility, decideA11y, pageOf } from './a11y.js'
export type {
  A11yAccepted,
  A11yAuditNode,
  A11yAuditRequest,
  A11yAuditViolation,
  A11yBaseline,
  A11yConfig,
  A11yCounts,
  A11yDecision,
  A11yFinding,
  A11yFlowAudit,
  A11yFlowAudits,
  A11yImpact,
  A11yPageAudit,
  A11yStatus,
  ProfileA11y,
} from './a11y.js'
export { A11Y_RECORD, DEFAULT_A11Y_THEME, settleA11y } from './a11y-run.js'
export type { A11yContext, A11ySettleInput, A11ySettleOutcome } from './a11y-run.js'
// The advisory UX review (#150): findings a person reads, never a verdict.
export {
  ADVISORY_CATEGORIES,
  ADVISORY_SEVERITIES,
  UX_REVIEW_OUTPUT_SCHEMA,
  UX_REVIEW_TIMEOUT_MS,
  advisoryFindingId,
  advisoryScreens,
  consumeUxFindings,
  reviewJudged,
  runUxReview,
} from './advisory.js'
export type {
  AdvisoryCategory,
  AdvisoryFinding,
  AdvisoryScreen,
  AdvisorySeverity,
  DismissedFinding,
  ReviewJudgedOptions,
  RunAdvisory,
  UxReviewInputs,
} from './advisory.js'
export type { ProfileUx } from './profile.js'
export type { ProfileFindings } from './profile.js'
export { ADVISORY_DISMISS_COMMAND, ADVISORY_PROMOTE_COMMAND, renderAdvisorySection } from './advisory-comment.js'
export { FlowAssertUndecidedError, FlowTextAssertError, absenceMatches, atBaseLabels, describeAbsence, describeOrderAssertion, orderMismatch, runFlowCheck, runSuiteCheck } from './flow.js'
export type { AbsenceAssertion, FlowAction, OrderAssertion, OrderJudgement, FlowCaptureOpts, FlowElement, FlowPage, FlowTrace, FlowCheckOpts, FlowCheckResult, FlowTotpConfig, FlowDriverCapabilities, PasswordSignInOutcome } from './flow.js'
export { ApngError, assembleApng, splitApng, type ApngFrame } from './apng.js'
export {
  RECORDING_FRAME_TIMEOUT_MS,
  RECORDING_INTERVAL_MS,
  RECORDING_MAX_BYTES,
  RECORDING_MAX_FRAMES,
  RECORDING_STILL_MAX_MS,
  type FlowRecordingOpts,
} from './flow-recording.js'
export {
  EXCERPT_BEFORE_MS,
  EXCERPT_MAX_AFTER,
  EXCERPT_MAX_BEFORE,
  MAX_PLATFORM_LOG_LINES,
  MAX_PLATFORM_LOG_LINE_CHARACTERS,
  excerptAround,
  makePlatformLog,
  type PlatformLog,
  type PlatformLogEntry,
} from './platform-log.js'
export { SNAPSHOT_SCHEMA_VERSION, nameFindings, normaliseAriaSnapshot, trimToSubtree } from './snapshot.js'
export type { SnapshotNode } from './snapshot.js'
export {
  LANDMARK_ROLES,
  REPAIRS_SCHEMA_VERSION,
  decideRepair,
  findCandidates,
  identityOfNode,
  identityOfPath,
  identityText,
  isSnapshotPath,
  landmarkAncestry,
  sameIdentity,
} from './locator.js'
export type { ElementIdentity, FlowRepairRecord, RepairDecision } from './locator.js'
export { decodeBase32, totpCode, totpWindow, windowRemaining } from './totp.js'
export {
  makePlaywrightScreenshot,
  disposeBrowser,
  outboundOf,
  PlaywrightScreenshotBackendError,
} from './visual-playwright.js'
export { BROWSER_FLOW_DRIVER, makePlaywrightFlowSession, PlaywrightFlowSessionError } from './flow-playwright.js'
export { ELECTRON_FLOW_DRIVER, ElectronFlowSessionError, applicationPathProblem, electronDisplayProblem, makeElectronFlowSession } from './flow-electron.js'
export type { ElectronAppProcess, ElectronHost } from './flow-electron.js'
export { BROWSER_FLAVOURS, DEFAULT_FLAVOUR, browserlessFlavour, flowDriverFor } from './flow-driver.js'
export { plannerTargetLogin } from './target-login.js'
export { bootedAppOrigin, flowOpenUrl, httpCheckUrl, plannedAppAddress, plannerAddress } from './app-address.js'
export { runHttpCheckJob } from './http-run.js'
export type { HttpCheckJobInput, HttpCheckOutcome, HttpCredential } from './http-run.js'
export type { FlowAddressContext, PlannerAddress } from './app-address.js'
export { runCellCommand } from './cell-launch.js'
export { clientCellProblem, reapLiveCells, startClientCell, trackLiveCell } from './client-cell.js'
export type { CellDocker, CellRecord, ClientCell } from './client-cell.js'
export type { ReachedHost } from './cell-gate.js'
export { matchesStub, missingStubReason, summarizeEgress, mergeVerdicts } from './egress.js'
export { NO_EGRESS_IMAGE } from './stack-egress.js'
export type { EgressAttempt, EgressFinding, EgressStub } from './egress.js'
export { diffStubs, flagAddedStubs } from './stub-diff.js'
export type { StubDiff } from './stub-diff.js'
export {
  consumeVerifierFindings,
  detectRegressions,
  judgeRun,
  judgedResult,
  judgeExecuted,
  holdUnasked,
  holdUnaskedBase,
  refusedHostsOf,
  refusedTrafficOf,
  withholdRefusedTraffic,
  toBaseSideResults,
  evidenceOf,
  prepareVerifierInputs,
  DEFAULT_VERIFY_BATCH_SIZE,
  VERIFY_BATCH_SIZE_ENV,
  VERIFIER_IMAGE_INPUT_ENV,
  verifierImageInput,
  verifierEvidence,
  verifyBatchSize,
  runVerifier,
  toSideResults,
  verdictOf,
  VERIFIER_OUTPUT_SCHEMA,
} from './judge.js'
export type {
  CriterionVerdict,
  JudgeRunInput,
  JudgeRunResult,
  JudgeExecutedOptions,
  Regression,
  SideResult,
  VerifierClaim,
  VerifierFinding,
  VerifierInputs,
} from './judge.js'
export { replayRun } from './replay.js'
export type { ReplayDifference, ReplayReport, StoredVerdict } from './replay.js'
export {
  CHECK_RUN_SUMMARY_LIMIT,
  codeSpan,
  escapeWorkflowData,
  escapeWorkflowProperty,
  renderBlockedAnnotation,
  renderComment,
  renderCheckRun,
  renderCriterionTable,
  renderReport,
  type BlockedConclusion,
  type CheckRunOptions,
  type ReportOptions,
} from './evidence.js'
export type { CheckRunPayload, EvidenceLinks, EvidencePoster } from './evidence.js'
export { renderPlanSummary, renderRunSummary } from './job-summary.js'
export { classifyPipelineFailure, renderPipelineFailureCheckRun, renderPipelineFailureComment } from './pipeline-failure.js'
export type { PipelineFailure, PipelineFailureReport, PipelineJob, PipelineStep } from './pipeline-failure.js'
export {
  SetSeenShas,
  decideTrigger,
  handleTrigger,
  makeSeenShas,
  parseTrigger,
} from './triggers.js'
export type { SeenShas, TriggerDecision, TriggerEvent } from './triggers.js'
export { isFork, refuseFork, parseWaiver, recordWaiver } from './waiver.js'
export type { ForkContext, ForkRefusal, ParsedWaiver, WaiverRecord } from './waiver.js'
export {
  BranchLedgerStore,
  FileLedgerStore,
  LEDGER_FILE,
  LEDGER_SCHEMA_VERSION,
  LEDGER_STATUSES,
  appendChange,
  parseLedgerDocument,
  parseLedgerEntries,
  serializeLedger,
  serializeLedgerDocument,
} from './ledger.js'
export type {
  LedgerEntry,
  LedgerStatus,
  LedgerStore,
  LedgerResolution,
  LedgerChange,
  LedgerChangeKind,
  LedgerDocument,
  ResolutionClassification,
  GitRun,
  GitRunResult,
} from './ledger.js'
export {
  LEDGER_PROPOSAL_SCHEMA_VERSION,
  VerificationRecordValidationError,
  buildLedgerProposal,
  parseVerificationRecord,
} from './ledger-proposal.js'
export type {
  VerificationCriterion,
  VerificationOutcome,
  VerificationRecord,
  LedgerProposal,
  LedgerProposalChange,
} from './ledger-proposal.js'
export { applyLedgerProposal } from './ledger-apply.js'
export {
  renderCriteriaMarkdown,
  renderHistoryMarkdown,
  verificationBuckets,
} from './ledger-publish.js'
export type { VerificationBuckets } from './ledger-publish.js'
export { integrityOf } from './ledger.js'
export {
  CONTRADICTION_SCHEMA_VERSION,
  ContradictionClassifierError,
  detectContradictions,
  executedFromResult,
} from './ledger-contradict.js'
export type {
  Contradiction,
  ContradictionChange,
  ContradictionInput,
  ContradictionReport,
  ExecutedCriterion,
  IntroducedCriterion,
} from './ledger-contradict.js'
export {
  affectedBy,
  holdForQuestions,
  questionIdFor,
  questionMarker,
  QUESTION_MARKER_PREFIX,
  renderQuestion,
  resolveContradictions,
} from './ledger-resolve.js'
export type {
  ResolutionQuestion,
  ResolutionReport,
  ResolutionSource,
  SettledConflict,
} from './ledger-resolve.js'
export {
  hasIngestComment,
  ingestCommentMarker,
  ingestCriteria,
  renderUncheckableComment,
  WRITING_CRITERIA_GUIDE,
} from './ledger-ingest.js'
export type { IngestSource, IngestOutcome, IngestDuplicate, UncheckableCriterion } from './ledger-ingest.js'
export {
  checkTarget,
  selectCriteria,
  DEFAULT_SMOKE_SUITE,
  DEFAULT_SELECTION_BUDGET_MS,
} from './selection.js'
export type {
  CheckTarget,
  SelectedCriterion,
  UnselectedCriterion,
  SelectionReport,
  SelectionOptions,
  SelectedReason,
  UnselectedReason,
} from './selection.js'
export { resolveCriteriaSubset, criteriaSubsetPlan, ledgerActivePlan, CriteriaSubsetError } from './subset.js'
export {
  MAIN_PASSES_PATH,
  MAIN_PASSES_SCHEMA_VERSION,
  MainPassesError,
  mainPassEntryDigest,
  mainPassOf,
  mainPassesPath,
  mainPassesToRecord,
  parseMainPasses,
  recordMainPasses,
  serializeMainPasses,
  standingMainPasses,
} from './main-passes.js'
export type { MainPass, MainPasses } from './main-passes.js'
export type { ResolvedCriterion } from './subset.js'
export { readinessInventory, buildReadinessReport, normalizeOrigin, parseComposeServices, READINESS_MAX_FILES, INIT_PLACEHOLDER } from './readiness.js'
export type {
  ReadinessInventory,
  ReadinessComposeFile,
  ReadinessOriginHit,
  ReadinessProfileInfo,
  ReadinessScanStats,
  ReadinessStubGap,
  ReadinessComposeService,
} from './readiness.js'
export {
  missingStubs,
  missingStubsFromResult,
  stubIssueDraft,
  stubIssueMarker,
  parseStubIssueMarkers,
  refusedRegistryLine,
  parseRefusedRegistry,
  requeueTargets,
} from './stub-issues.js'
export { INIT_DEFAULT_MODEL, INIT_MODEL_SECRET, INIT_WORKFLOW_PATH, InitError, PIPELINE_WORKFLOW, callerWorkflow, planInit } from './init.js'
export type { InitFile, InitOptions, InitPlan } from './init.js'
export type { MissingStub, StubIssueDraft, StubIssueScan, StubIssueRefusedEntry, StubIssuePoster } from './stub-issues.js'
export { CheckInputError, checkCriteria, defaultCheckEvidenceDir, nareRunners } from './check.js'
export type { CheckOptions, CheckOutcome } from './check.js'
export { detectExecution, runEnvironment } from './environment.js'
export {
  BOUNDARY_KINDS,
  BOUNDARY_NETWORKS,
  BOUNDARY_MODES,
  CACHE_ROOT,
  CACHE_STREAM_BOUNDS,
  DEFAULT_STREAM_BOUNDS,
  EVIDENCE_ROOT,
  OUTPUT_HEADER_BYTES,
  RUNNER_OWNED,
  bufferSource,
  checkEvidenceStream,
  collectCacheStream,
  collectEvidence,
  extractEvidenceStream,
  fileSource,
  readOutputHeader,
} from './vm-boundary.js'
export type { BoundaryImage, BoundaryImages, ByteSource, CacheCollectOutcome, CollectOpts, CollectOutcome, OutputHeader, RunBoundary, StreamBounds, StreamCheck, StreamEntry } from './vm-boundary.js'
export type { ExecutionKind, RunEnvironment } from './environment.js'
export { attachedAndroidDevices, describeHost, describeRequirements, detectHost, placementProblem, rememberProbes, requirementsOf, unmetReason, unmetRequirements } from './placement.js'
export { inspectRunnerSafety, RUNNER_CHECKLIST_ITEMS } from './runner-safety.js'
export type { RunnerSafetyFinding, RunnerSafetyProbes, RunnerChecklistItem } from './runner-safety.js'
export type { AttachedDevices, HostKind, HostProbes, Requirements, RunnerKind } from './placement.js'
export { DEVICE_KINDS, HOST_OPERATING_SYSTEMS } from './profile.js'
export type { DeviceKind, HostOperatingSystem, ProfileOutbound, ProfileRequires } from './profile.js'
export { NARE_PYTHON_MINIMUM, runDoctor } from './doctor.js'
export type { DoctorFinding, DoctorProbes, DoctorReport } from './doctor.js'
export {
  SWEEP_STATUS_KEY,
  SWEEP_STATUS_MARKER,
  DEFAULT_STALE_AFTER,
  areasOf,
  classifySweep,
  findingDraft,
  loadSweepConfigText,
  parseSweepConfig,
  readSweepConfig,
  loadHeldResult,
  renderFindingMarkdown,
  renderStatusMarkdown,
  statusDraft,
  statusReportMarker,
  sweepConfigFor,
  sweepFindingMarker,
  sweepLedger,
} from './sweep.js'
export type { SweepAreaConfig, SweepBucket, SweepClassification, SweepConfig, SweepFinding, SweepPayload, SweepReport } from './sweep.js'
export { SweepConfigValidationError, SweepLedgerError } from './sweep.js'
export {
  DEFAULT_FLEET_BRANCH,
  DEFAULT_FLEET_LEDGER,
  DEFAULT_FLEET_RUNS,
  FLEET_LABEL,
  FLEET_SUMMARY_MARKER,
  FleetConfigError,
  coverageOf,
  fleetAttention,
  fleetAttentionKey,
  fleetAttentionKeyOf,
  fleetAttentionMarker,
  fleetLedger,
  fleetRateOf,
  fleetRunOf,
  latestRunPerPullRequest,
  ratePercent,
  fleetSummaryDraft,
  inFleetWindow,
  isUnread,
  parseFleetConfig,
  renderFleetReport,
} from './fleet.js'
export type { FleetAttention, FleetConfig, FleetIssue, FleetIssues, FleetLedger, FleetRate, FleetRepositoryConfig, FleetRepositoryState, FleetRun, FleetTarget, FleetWindow, Unread } from './fleet.js'
export {
  appendMetricsNote,
  appendRunMetrics,
  metricsSummaryLines,
  readMetricsStore,
  METRICS_SCHEMA_VERSION,
  NOTES_FILE,
  RATE_WINDOW_DAYS,
  RUNS_FILE,
  standingRateWindow,
  summarizeMetrics,
  VERSION_MIN_RUNS,
  sumUsage,
} from './metrics.js'
export type { MetricsNote, MetricsNoteKind, MetricsStore, MetricsSummary, ModelUsage, RunJobTiming, RunMetricsRecord, StandingRate, StandingRates } from './metrics.js'
export { OCCASIONAL_REASON_CLASSES, UNVERIFIED_REASON_CLASSES, unverifiedReasonClass } from './reason-class.js'
export { OUT_OF_REACH, REACH_CLASSES, REACH_CLASS_MEANING, REACH_CLASS_SUBJECT, UNPLANNABLE_CLASSES, isReachClass, isUnplannableClass, namesReachClass, outOfReachClassOf, outOfReachDetail, outOfReachReason } from './reach.js'
export type { ReachClass, UnplannableClass } from './reach.js'
export type { UnverifiedReasonClass } from './reason-class.js'
// Findings on main (#154): what a run on main amounts to, who it names, and what the issue says.
export * from './main-findings.js'
export * from './main-findings-blame.js'
export * from './main-findings-render.js'
export { CLIENT_ARTEFACT_KINDS, clientExecutableName } from './profile.js'
export type { ProfileArtefactSide, ProfileClientArtefact } from './profile.js'
export { DESKTOP_INSTALLERS, electronHealthCheck, provisionClient, runProvisionCommand } from './provision.js'
export type {
  ArtefactInstaller,
  ClientHealthCheck,
  ClientProvision,
  InstallInput,
  InstalledArtefact,
  ProvisionCommandResult,
  ProvisionCommandRunner,
  ProvisionOpts,
  ProvisionSide,
  ProvisionedArtefact,
} from './provision.js'
export { runSeed } from './seed.js'
export { NEVER_RANGES, boundaryPolicyOf, decideName, ipv4Number, isNeverAddress, parseBoundaryPolicy } from './vm-policy.js'
export type { BoundaryPolicy, NameDecision, PolicyAddress, PolicyHost, PolicyUnreachable } from './vm-policy.js'
export { BoundaryResolver, DEFAULT_MAX_LOOKUPS, startResolverServers } from './vm-resolver.js'
export type { ResolverDeps, ResolverLookup, ResolverRecord, ResolverServers, UpstreamAnswer } from './vm-resolver.js'
export { DEFAULT_PROXY_ENTRIES, NameProxy, PROXIED_PORTS, decideConnection, proxiedRefusal } from './vm-names.js'
export type { ConnectionDecision, NameProxyOptions, ProxiedConnection, ProxiedProtocol, ProxyRecord } from './vm-names.js'
export { BOUNDARY_REFUSAL, applyBoundaryOutcome, boundaryRecordOf, parseFirewallRecord } from './vm-record.js'
export type { BoundaryConnection, BoundaryNetworkRecord, FirewallEntry, FirewallRecord } from './vm-record.js'
