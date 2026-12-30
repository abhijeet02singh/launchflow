import crypto from "node:crypto";
import path from "node:path";
import { performance } from "node:perf_hooks";
import {
  LaunchFlowError,
  type AuthorizedMutationCapability,
  type AuthorizedUnlinkCapability,
  type AuthorizedVerificationCapability,
  type MutationExecutionResult,
  type PlanApprovalToken,
  type PlannedFileMutation,
  type PlannedRemoteMutation,
  type SetupContext,
  type SetupProviderAdapter,
  type EphemeralSecretClaim,
  type EphemeralSecretRegistrationInput
} from "@launchflow/core";
import { consumePlanApprovalToken, validatePlanApprovalToken } from "./approval-token.js";
import { SetupStateMachine } from "./state-machine.js";
import { EphemeralSecretBroker } from "./database-foundation.js";

export interface SessionPlan {
  readonly planHash: string;
  readonly canonicalProjectRoot: string;
  readonly targetEnvironment?: "preview" | "development" | "production" | undefined;
  readonly localFiles: readonly PlannedFileMutation[];
  readonly remoteMutations: readonly PlannedRemoteMutation[];
}

export interface JournalActionRecord {
  readonly actionId: string;
  readonly type: "local-file" | "remote-mutation";
  readonly status: "completed" | "failed" | "uncertain";
  readonly details?: string | undefined;
  readonly completedAt?: number | undefined;
  readonly completedMonotonicMs?: number | undefined;
  readonly targetResourceId?: string | undefined;
  readonly operationKind?: string | undefined;
}

export interface ExecutionSessionOptions {
  readonly epochClock?: (() => number) | undefined;
  readonly monotonicClock?: (() => number) | undefined;
}

interface RegisteredCapabilityRecord {
  readonly mutationId: string;
  readonly operationKind: string;
  readonly providerId: string;
  readonly targetResourceId: string;
  readonly canonicalProjectRoot: string;
  readonly targetEnvironment: "preview" | "development" | "production";
  inFlight: boolean;
  consumed: boolean;
}

interface RegisteredVerificationCapabilityRecord {
  readonly actionId: string;
  readonly sessionId: string;
  readonly sessionNonce: string;
  readonly mutationId: string;
  readonly operationKind: "resolve-database-connection-uri";
  readonly actionKind: "verify-database-connectivity";
  readonly providerId: string;
  readonly targetResourceId: string;
  readonly secretKey: "MONGODB_URI";
  readonly canonicalProjectRoot: string;
  readonly targetEnvironment: "preview" | "development" | "production";
  readonly issuedAt: number;
  readonly capabilitySignature: string;
  readonly issuedMonotonicMs: number;
  consumed: boolean;
}

export class ExecutionSession {
  private readonly _sessionId: string;
  private readonly _sessionNonce: string;
  private readonly _sessionHmacSecret: string;
  private readonly _stateMachine: SetupStateMachine;
  private readonly _plan: SessionPlan;
  private readonly _token: PlanApprovalToken;
  private readonly _journal: JournalActionRecord[] = [];

  // Single-use mutation execution registries
  private readonly _registeredCapabilities = new Map<string, RegisteredCapabilityRecord>();
  private readonly _verificationCapabilities = new Map<string, RegisteredVerificationCapabilityRecord>();
  private readonly _inFlightMutations = new Set<string>();
  private readonly _dispatchedMutations = new Set<string>();
  private readonly _secretBroker: EphemeralSecretBroker;

  private _epochClock: () => number = () => Date.now();
  private _monotonicClock: () => number = () => performance.now();

  private _active: boolean = false;

  private constructor(
    plan: SessionPlan,
    token: PlanApprovalToken,
    options?: ExecutionSessionOptions
  ) {
    this._sessionId = crypto.randomUUID();
    this._sessionNonce = crypto.randomBytes(16).toString("hex");
    this._sessionHmacSecret = crypto.randomBytes(32).toString("hex");
    this._plan = plan;
    this._token = token;
    this._stateMachine = new SetupStateMachine("APPROVED");
    if (options?.epochClock) {
      this._epochClock = options.epochClock;
    }
    if (options?.monotonicClock) {
      this._monotonicClock = options.monotonicClock;
    }
    const targetEnv = plan.targetEnvironment ?? token.targetEnvironment;
    this._secretBroker = new EphemeralSecretBroker(
      this._sessionId,
      this._sessionNonce,
      plan.canonicalProjectRoot,
      targetEnv
    );
  }

  public static initialize(
    plan: SessionPlan,
    token: PlanApprovalToken,
    stateDir?: string,
    keyDir?: string,
    options?: ExecutionSessionOptions
  ): ExecutionSession {
    // 1. Validate token against plan
    validatePlanApprovalToken(token, {
      expectedPlanHash: plan.planHash,
      expectedProjectRoot: plan.canonicalProjectRoot,
      expectedEnvironment: plan.targetEnvironment,
      keyDir
    });

    // 2. Consume token atomically (single-use consumption lock)
    consumePlanApprovalToken(token, stateDir);

    const session = new ExecutionSession(plan, token, options);
    session._active = true;
    return session;
  }

  /**
   * Testing seam: injects deterministic epoch and monotonic clock sources.
   */
  public setClocksForTesting(clocks: {
    epochClock?: (() => number) | undefined;
    monotonicClock?: (() => number) | undefined;
  }): void {
    if (clocks.epochClock) {
      this._epochClock = clocks.epochClock;
    }
    if (clocks.monotonicClock) {
      this._monotonicClock = clocks.monotonicClock;
    }
  }

  private _getEpochTime(): number {
    return this._epochClock();
  }

  private _getMonotonicTime(): number {
    return this._monotonicClock();
  }

  public get sessionId(): string {
    return this._sessionId;
  }

  public get sessionNonce(): string {
    return this._sessionNonce;
  }

  public get state(): SetupStateMachine {
    return this._stateMachine;
  }

  public get journal(): readonly JournalActionRecord[] {
    return this._journal;
  }

  public get isActive(): boolean {
    return this._active;
  }

  public get secretBroker(): EphemeralSecretBroker {
    return this._secretBroker;
  }

  /**
   * Registers a database or service output secret within the session's EphemeralSecretBroker.
   */
  public registerEphemeralSecret(
    input: Omit<EphemeralSecretRegistrationInput, "canonicalProjectRoot" | "targetEnvironment">
  ): EphemeralSecretClaim {
    if (!this._active) {
      throw new LaunchFlowError(
        "Cannot register secret claim: ExecutionSession is inactive.",
        "EXECUTION_SESSION_INACTIVE"
      );
    }
    const targetEnv = this._plan.targetEnvironment ?? this._token.targetEnvironment;
    return this._secretBroker.registerSecret({
      ...input,
      canonicalProjectRoot: this._plan.canonicalProjectRoot,
      targetEnvironment: targetEnv
    });
  }

  private computeCapabilitySignature(
    mutationId: string,
    operationKind: string,
    providerId: string,
    targetResourceId: string,
    canonicalProjectRoot: string,
    targetEnvironment: "preview" | "development" | "production"
  ): string {
    const canonical = JSON.stringify({
      schema: "launchflow-cap-v2",
      sessionId: this._sessionId,
      sessionNonce: this._sessionNonce,
      mutationId,
      operationKind,
      providerId,
      targetResourceId,
      canonicalProjectRoot,
      targetEnvironment
    });
    return crypto.createHmac("sha256", this._sessionHmacSecret).update(canonical).digest("hex");
  }

  /**
   * Issues an unforgeable, cryptographically signed mutation capability scoped to an exact action.
   */
  public issueMutationCapability(mutation: PlannedRemoteMutation): AuthorizedMutationCapability {
    if (!this._active) {
      throw new LaunchFlowError(
        "Cannot issue mutation capability: ExecutionSession is inactive or terminated.",
        "EXECUTION_SESSION_INACTIVE",
        "Start a new execution session with a valid approval token."
      );
    }

    const matched = this._plan.remoteMutations.find((m) => m.id === mutation.id);
    if (!matched) {
      throw new LaunchFlowError(
        `Mutation "${mutation.id}" is not part of the approved setup plan.`,
        "UNAPPROVED_MUTATION_REJECTED",
        "Only actions present in the approved SetupPlan can be authorized."
      );
    }

    if (this._dispatchedMutations.has(mutation.id)) {
      throw new LaunchFlowError(
        `Mutation "${mutation.id}" has already been dispatched. Reissuing capability is prohibited.`,
        "MUTATION_ALREADY_DISPATCHED",
        "Single-use mutations cannot be re-executed in the same session."
      );
    }

    const targetEnvironment = this._plan.targetEnvironment ?? this._token.targetEnvironment;

    const capabilitySignature = this.computeCapabilitySignature(
      matched.id,
      matched.operationKind,
      matched.providerId,
      matched.targetResourceId,
      this._plan.canonicalProjectRoot,
      targetEnvironment
    );

    const capability: AuthorizedMutationCapability = {
      mutationId: matched.id,
      operationKind: matched.operationKind,
      providerId: matched.providerId,
      targetResourceId: matched.targetResourceId,
      canonicalProjectRoot: this._plan.canonicalProjectRoot,
      targetEnvironment,
      sessionNonce: this._sessionNonce,
      capabilitySignature
    };

    this._registeredCapabilities.set(capabilitySignature, {
      mutationId: matched.id,
      operationKind: matched.operationKind,
      providerId: matched.providerId,
      targetResourceId: matched.targetResourceId,
      canonicalProjectRoot: this._plan.canonicalProjectRoot,
      targetEnvironment,
      inFlight: false,
      consumed: false
    });

    return capability;
  }

  /**
   * Validates a capability against this session's private registry and HMAC signature.
   */
  public validateMutationCapability(capability: AuthorizedMutationCapability): void {
    if (!this._active) {
      throw new LaunchFlowError(
        "Capability rejected: ExecutionSession is inactive or has terminated.",
        "EXECUTION_SESSION_INACTIVE"
      );
    }

    if (!capability || typeof capability !== "object" || !capability.capabilitySignature) {
      throw new LaunchFlowError(
        "Capability rejected: Object is missing required cryptographic signature.",
        "FORGED_CAPABILITY_REJECTED"
      );
    }

    if (capability.sessionNonce !== this._sessionNonce) {
      throw new LaunchFlowError(
        "Capability rejected: Capability session nonce does not match the active ExecutionSession.",
        "CROSS_SESSION_CAPABILITY_REJECTED"
      );
    }

    // Verify HMAC signature integrity (includes targetEnvironment)
    const expectedSig = this.computeCapabilitySignature(
      capability.mutationId,
      capability.operationKind,
      capability.providerId,
      capability.targetResourceId,
      capability.canonicalProjectRoot,
      capability.targetEnvironment
    );

    if (capability.capabilitySignature !== expectedSig) {
      throw new LaunchFlowError(
        "Capability rejected: Cryptographic signature is invalid or forged.",
        "FORGED_CAPABILITY_REJECTED"
      );
    }

    // Verify registry presence
    const record = this._registeredCapabilities.get(capability.capabilitySignature);
    if (!record) {
      throw new LaunchFlowError(
        "Capability rejected: Not registered in active ExecutionSession.",
        "UNREGISTERED_CAPABILITY_REJECTED"
      );
    }

    if (record.consumed) {
      throw new LaunchFlowError(
        `Capability for mutation "${capability.mutationId}" has already been consumed.`,
        "CAPABILITY_ALREADY_CONSUMED"
      );
    }

    if (record.inFlight) {
      throw new LaunchFlowError(
        `Capability for mutation "${capability.mutationId}" is currently in-flight.`,
        "MUTATION_ALREADY_IN_FLIGHT"
      );
    }

    // Verify environment matches session plan/token
    const sessionEnv = this._plan.targetEnvironment ?? this._token.targetEnvironment;
    if (capability.targetEnvironment !== sessionEnv) {
      throw new LaunchFlowError(
        `Capability environment "${capability.targetEnvironment}" does not match session environment "${sessionEnv}".`,
        "CAPABILITY_ENVIRONMENT_MISMATCH"
      );
    }

    // Verify fields match approved plan
    const matched = this._plan.remoteMutations.find((m) => m.id === capability.mutationId);
    if (!matched) {
      throw new LaunchFlowError(
        `Mutation "${capability.mutationId}" not found in approved plan.`,
        "UNAPPROVED_MUTATION_REJECTED"
      );
    }

    if (
      matched.providerId !== capability.providerId ||
      matched.operationKind !== capability.operationKind ||
      matched.targetResourceId !== capability.targetResourceId ||
      this._plan.canonicalProjectRoot !== capability.canonicalProjectRoot
    ) {
      throw new LaunchFlowError(
        "Capability claims do not match the approved plan manifest.",
        "CAPABILITY_CLAIMS_MISMATCH"
      );
    }
  }

  /**
   * Issues an unforgeable unlink capability scoped to an exact provider and target files.
   */
  public issueUnlinkCapability(
    providerId: string,
    targetLocalFiles: readonly string[]
  ): AuthorizedUnlinkCapability {
    if (!this._active) {
      throw new LaunchFlowError(
        "Cannot issue unlink capability: ExecutionSession is inactive.",
        "EXECUTION_SESSION_INACTIVE"
      );
    }

    const canonical = JSON.stringify({
      schema: "launchflow-unlink-v1",
      sessionId: this._sessionId,
      sessionNonce: this._sessionNonce,
      providerId,
      canonicalProjectRoot: this._plan.canonicalProjectRoot,
      targetLocalFiles: [...targetLocalFiles].sort()
    });
    const capabilitySignature = crypto.createHmac("sha256", this._sessionHmacSecret).update(canonical).digest("hex");

    return {
      providerId,
      canonicalProjectRoot: this._plan.canonicalProjectRoot,
      targetLocalFiles,
      sessionNonce: this._sessionNonce,
      capabilitySignature
    };
  }

  /**
   * Dispatches an approved remote mutation to a provider adapter with strict capability validation,
   * single-use tracking, in-flight guard, and failure state handling.
   */
  public async dispatchRemoteMutation(
    adapter: SetupProviderAdapter,
    mutation: PlannedRemoteMutation,
    ephemeralSecret: string | null,
    context: SetupContext
  ): Promise<MutationExecutionResult> {
    if (this._inFlightMutations.has(mutation.id)) {
      throw new LaunchFlowError(
        `Mutation "${mutation.id}" is already in-flight. Concurrent or duplicate execution is blocked.`,
        "MUTATION_ALREADY_IN_FLIGHT"
      );
    }

    if (this._dispatchedMutations.has(mutation.id)) {
      throw new LaunchFlowError(
        `Mutation "${mutation.id}" has already been dispatched. Single-use mutation cannot be executed twice.`,
        "MUTATION_ALREADY_DISPATCHED"
      );
    }

    const capability = this.issueMutationCapability(mutation);
    this.validateMutationCapability(capability);

    // Verify adapter corresponds to the mutation's provider
    if (adapter.id !== mutation.providerId) {
      throw new LaunchFlowError(
        `Adapter mismatch: expected provider "${mutation.providerId}", but adapter is "${adapter.id}".`,
        "ADAPTER_PROVIDER_MISMATCH"
      );
    }

    // Mark as in-flight before invoking external side-effects
    this._inFlightMutations.add(mutation.id);
    const regRecord = this._registeredCapabilities.get(capability.capabilitySignature!);
    if (regRecord) regRecord.inFlight = true;

    if (
      this._stateMachine.currentState === "APPROVED" ||
      this._stateMachine.currentState === "APPLYING_LOCAL"
    ) {
      this._stateMachine.transitionTo("APPLYING_REMOTE", `Applying remote mutation: ${mutation.id}`);
    }

    // Resolve secret from EphemeralSecretBroker if not explicitly provided
    let secretToDeliver = ephemeralSecret;
    if (secretToDeliver === null || secretToDeliver === undefined) {
      if (
        !(mutation.providerId === "mongodb-atlas" && mutation.operationKind === "resolve-database-connection-uri")
      ) {
        secretToDeliver = this._secretBroker.resolveSecretForMutation(mutation, capability);
      }
    }

    try {
      const result = await adapter.executeApprovedMutation(
        mutation,
        capability,
        secretToDeliver,
        context
      );

      // Remove from in-flight and record as dispatched
      this._inFlightMutations.delete(mutation.id);
      this._dispatchedMutations.add(mutation.id);
      if (regRecord) {
        regRecord.inFlight = false;
        regRecord.consumed = true;
      }

      if (result.success) {
        this._journal.push({
          actionId: mutation.id,
          type: "remote-mutation",
          status: "completed",
          details: `Created/updated resource: ${result.resourceId ?? mutation.targetResourceId}`,
          completedAt: this._getEpochTime(),
          completedMonotonicMs: this._getMonotonicTime(),
          targetResourceId: result.resourceId ?? mutation.targetResourceId,
          operationKind: mutation.operationKind
        });
        return result;
      }

      if (result.reconciliationNeeded) {
        this._stateMachine.transitionTo(
          "UNCERTAIN_REMOTE_STATE",
          `Mutation "${mutation.id}" timed out or left remote status uncertain.`
        );
        this._journal.push({
          actionId: mutation.id,
          type: "remote-mutation",
          status: "uncertain",
          details: result.error ?? "Operation timed out"
        });
        this._active = false;
        this._secretBroker.wipe();
        return result;
      }

      this._stateMachine.transitionTo(
        "PARTIALLY_APPLIED",
        `Remote mutation "${mutation.id}" failed: ${result.error ?? "Unknown error"}`
      );
      this._journal.push({
        actionId: mutation.id,
        type: "remote-mutation",
        status: "failed",
        details: result.error ?? "Failed"
      });
      this._active = false;
      this._secretBroker.wipe();
      return result;
    } catch (err: unknown) {
      this._inFlightMutations.delete(mutation.id);
      this._dispatchedMutations.add(mutation.id);
      if (regRecord) {
        regRecord.inFlight = false;
        regRecord.consumed = true;
      }

      const errMsg = err instanceof Error ? err.message : String(err);
      this._stateMachine.transitionTo(
        "PARTIALLY_APPLIED",
        `Remote mutation "${mutation.id}" threw an exception: ${errMsg}`
      );
      this._journal.push({
        actionId: mutation.id,
        type: "remote-mutation",
        status: "failed",
        details: errMsg
      });
      this._active = false;
      this._secretBroker.wipe();
      throw err;
    }
  }

  public completeSession(): void {
    if (this._active) {
      if (this._stateMachine.currentState !== "VERIFIED" && this._stateMachine.currentState !== "APPLIED") {
        if (this._stateMachine.canTransitionTo("APPLIED")) {
          this._stateMachine.transitionTo("APPLIED", "All local and remote operations completed.");
        }
      }
      this._active = false;
      this._secretBroker.wipe();
    }
  }

  public abortSession(reason: string): void {
    if (this._active) {
      const current = this._stateMachine.currentState;
      if (
        current !== "VERIFICATION_FAILED" &&
        current !== "UNCERTAIN_REMOTE_STATE" &&
        current !== "PARTIALLY_APPLIED" &&
        current !== "FAILED_PRE_MUTATION"
      ) {
        if (this._journal.some((j) => j.status === "completed")) {
          if (this._stateMachine.canTransitionTo("PARTIALLY_APPLIED")) {
            this._stateMachine.transitionTo("PARTIALLY_APPLIED", reason);
          }
        } else {
          if (this._stateMachine.canTransitionTo("FAILED_PRE_MUTATION")) {
            this._stateMachine.transitionTo("FAILED_PRE_MUTATION", reason);
          }
        }
      }
      this._active = false;
      this._secretBroker.wipe();
    }
  }

  /**
   * Checks whether evidence in the active session's journal proves that an exact database role
   * was successfully provisioned within the specified maximum age (default 10,000 ms).
   * Enforces exact match across session, project, environment, and target resource ID.
   */
  public hasRecentRoleProvisioningEvidence(expectedTargetResourceId: string, maxAgeMs: number = 10_000): boolean {
    if (!this._active) return false;
    const currentMonotonic = this._getMonotonicTime();
    return this._journal.some((entry) => {
      if (
        entry.type !== "remote-mutation" ||
        entry.status !== "completed" ||
        entry.operationKind !== "create-database-role" ||
        entry.targetResourceId !== expectedTargetResourceId
      ) {
        return false;
      }

      // 1. Evaluate using monotonic elapsed time when available
      if (typeof entry.completedMonotonicMs === "number") {
        const elapsedMonotonicMs = currentMonotonic - entry.completedMonotonicMs;
        return elapsedMonotonicMs >= 0 && elapsedMonotonicMs <= maxAgeMs;
      }

      // 2. Fallback to epoch timestamp with non-negative guard (clock rollback cannot authorize retry)
      if (typeof entry.completedAt === "number") {
        const currentEpoch = this._getEpochTime();
        const elapsedEpochMs = currentEpoch - entry.completedAt;
        return elapsedEpochMs >= 0 && elapsedEpochMs <= maxAgeMs;
      }

      return false;
    });
  }

  /**
   * Issues an unforgeable, cryptographically signed verification capability scoped to an exact
   * connection URI resolution mutation and target resource.
   */
  public issueVerificationCapability(input: {
    readonly actionId: string;
    readonly mutationId: string;
    readonly providerId: string;
    readonly targetResourceId: string;
  }): AuthorizedVerificationCapability {
    if (!this._active) {
      throw new LaunchFlowError(
        "Cannot issue verification capability: ExecutionSession is inactive.",
        "EXECUTION_SESSION_INACTIVE"
      );
    }

    const targetEnvironment = this._plan.targetEnvironment ?? this._token.targetEnvironment;
    const issuedAt = this._getEpochTime();
    const issuedMonotonicMs = this._getMonotonicTime();

    const canonicalPayload = JSON.stringify({
      schema: "launchflow-verify-cap-v1",
      actionId: input.actionId,
      sessionId: this._sessionId,
      sessionNonce: this._sessionNonce,
      mutationId: input.mutationId,
      operationKind: "resolve-database-connection-uri",
      actionKind: "verify-database-connectivity",
      providerId: input.providerId,
      targetResourceId: input.targetResourceId,
      secretKey: "MONGODB_URI",
      canonicalProjectRoot: this._plan.canonicalProjectRoot,
      targetEnvironment,
      issuedAt
    });

    const capabilitySignature = crypto
      .createHmac("sha256", this._sessionHmacSecret)
      .update(canonicalPayload)
      .digest("hex");

    const capability: AuthorizedVerificationCapability = {
      actionId: input.actionId,
      sessionId: this._sessionId,
      sessionNonce: this._sessionNonce,
      mutationId: input.mutationId,
      operationKind: "resolve-database-connection-uri",
      actionKind: "verify-database-connectivity",
      providerId: input.providerId,
      targetResourceId: input.targetResourceId,
      secretKey: "MONGODB_URI",
      canonicalProjectRoot: this._plan.canonicalProjectRoot,
      targetEnvironment,
      issuedAt,
      capabilitySignature
    };

    this._verificationCapabilities.set(capability.actionId, {
      ...capability,
      issuedMonotonicMs,
      consumed: false
    });

    return capability;
  }

  /**
   * Validates a verification capability through the strict 10-step sequence and atomically consumes it.
   * An invalid or forged capability throws before consumption, protecting registered capabilities.
   */
  public validateAndConsumeVerificationCapability(capability: AuthorizedVerificationCapability): void {
    // 1. Structural validation
    if (!capability || typeof capability !== "object") {
      throw new LaunchFlowError("[FORGED_CAPABILITY_REJECTED] Invalid verification capability structure.", "FORGED_CAPABILITY_REJECTED");
    }
    if (
      typeof capability.actionId !== "string" || !capability.actionId ||
      typeof capability.sessionId !== "string" || !capability.sessionId ||
      typeof capability.sessionNonce !== "string" || !capability.sessionNonce ||
      typeof capability.mutationId !== "string" || !capability.mutationId ||
      typeof capability.targetResourceId !== "string" || !capability.targetResourceId ||
      typeof capability.providerId !== "string" || !capability.providerId ||
      typeof capability.canonicalProjectRoot !== "string" || !capability.canonicalProjectRoot ||
      typeof capability.targetEnvironment !== "string" || !capability.targetEnvironment ||
      typeof capability.issuedAt !== "number"
    ) {
      throw new LaunchFlowError("[FORGED_CAPABILITY_REJECTED] Verification capability is missing required fields.", "FORGED_CAPABILITY_REJECTED");
    }
    if (capability.operationKind !== "resolve-database-connection-uri") {
      throw new LaunchFlowError(
        `[OPERATION_KIND_MISMATCH] Capability operationKind mismatch: expected "resolve-database-connection-uri", got "${capability.operationKind}".`,
        "OPERATION_KIND_MISMATCH"
      );
    }
    if (capability.actionKind !== "verify-database-connectivity") {
      throw new LaunchFlowError(
        `[ACTION_KIND_MISMATCH] Capability actionKind mismatch: expected "verify-database-connectivity", got "${capability.actionKind}".`,
        "ACTION_KIND_MISMATCH"
      );
    }
    if (capability.secretKey !== "MONGODB_URI") {
      throw new LaunchFlowError(
        `[SECRET_KEY_MISMATCH] Capability secretKey mismatch: expected "MONGODB_URI", got "${capability.secretKey}".`,
        "SECRET_KEY_MISMATCH"
      );
    }

    // 2. Signature encoding validation: exactly 64 hexadecimal characters
    if (
      typeof capability.capabilitySignature !== "string" ||
      !/^[0-9a-f]{64}$/i.test(capability.capabilitySignature)
    ) {
      throw new LaunchFlowError(
        "[FORGED_CAPABILITY_REJECTED] Invalid capability signature encoding: expected exactly 64 hexadecimal characters.",
        "FORGED_CAPABILITY_REJECTED"
      );
    }

    // 3. Timestamp and lifetime validation
    const registered = this._verificationCapabilities.get(capability.actionId);
    if (registered && registered.issuedAt === capability.issuedAt) {
      // For legitimate session-registered capabilities, evaluate lifetime using monotonic clock
      const elapsedMs = this._getMonotonicTime() - registered.issuedMonotonicMs;
      if (elapsedMs > 60_000) {
        throw new LaunchFlowError(
          `[CAPABILITY_EXPIRED] Verification capability expired (${Math.round(elapsedMs)}ms > 60000ms max lifetime).`,
          "CAPABILITY_EXPIRED"
        );
      }
    } else {
      // For capabilities where issuedAt does not match the session registration (or unregistered),
      // evaluate against wall-clock epoch timestamp
      const now = this._getEpochTime();
      if (capability.issuedAt > now + 5_000) {
        throw new LaunchFlowError(
          `[FORGED_CAPABILITY_REJECTED] Verification capability issued in the future (clock skew detected: ${capability.issuedAt} > ${now} + 5000).`,
          "FORGED_CAPABILITY_REJECTED"
        );
      }
      if (now - capability.issuedAt > 60_000) {
        throw new LaunchFlowError(
          `[CAPABILITY_EXPIRED] Verification capability expired (${now - capability.issuedAt}ms > 60000ms max lifetime).`,
          "CAPABILITY_EXPIRED"
        );
      }
    }

    // 4. HMAC-SHA256 verification
    const canonicalPayload = JSON.stringify({
      schema: "launchflow-verify-cap-v1",
      actionId: capability.actionId,
      sessionId: this._sessionId,
      sessionNonce: this._sessionNonce,
      mutationId: capability.mutationId,
      operationKind: capability.operationKind,
      actionKind: capability.actionKind,
      providerId: capability.providerId,
      targetResourceId: capability.targetResourceId,
      secretKey: capability.secretKey,
      canonicalProjectRoot: capability.canonicalProjectRoot,
      targetEnvironment: capability.targetEnvironment,
      issuedAt: capability.issuedAt
    });

    const expectedSig = crypto
      .createHmac("sha256", this._sessionHmacSecret)
      .update(canonicalPayload)
      .digest("hex");

    // 5. Constant-time comparison using crypto.timingSafeEqual()
    const receivedBuf = Buffer.from(capability.capabilitySignature, "hex");
    const expectedBuf = Buffer.from(expectedSig, "hex");
    if (receivedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(receivedBuf, expectedBuf)) {
      throw new LaunchFlowError(
        "[FORGED_CAPABILITY_REJECTED] Verification capability signature verification failed: forged or tampered signature.",
        "FORGED_CAPABILITY_REJECTED"
      );
    }

    // 6. Active session and sessionNonce validation
    if (!this._active) {
      throw new LaunchFlowError(
        "[EXECUTION_SESSION_INACTIVE] ExecutionSession is inactive or terminated.",
        "EXECUTION_SESSION_INACTIVE"
      );
    }
    if (capability.sessionId !== this._sessionId) {
      throw new LaunchFlowError(
        `[CROSS_SESSION_CAPABILITY_REJECTED] Capability sessionId does not match active session (${capability.sessionId} !== ${this._sessionId}).`,
        "CROSS_SESSION_CAPABILITY_REJECTED"
      );
    }
    if (capability.sessionNonce !== this._sessionNonce) {
      throw new LaunchFlowError(
        "[CROSS_SESSION_CAPABILITY_REJECTED] Capability sessionNonce does not match active session.",
        "CROSS_SESSION_CAPABILITY_REJECTED"
      );
    }
    if (path.resolve(capability.canonicalProjectRoot) !== this._plan.canonicalProjectRoot) {
      throw new LaunchFlowError(
        "[CROSS_PROJECT_SECRET_CLAIM_REJECTED] Capability project root does not match session plan.",
        "CROSS_PROJECT_SECRET_CLAIM_REJECTED"
      );
    }
    const sessionEnv = this._plan.targetEnvironment ?? this._token.targetEnvironment;
    if (capability.targetEnvironment !== sessionEnv) {
      throw new LaunchFlowError(
        `[CROSS_ENVIRONMENT_SECRET_CLAIM_REJECTED] Capability environment "${capability.targetEnvironment}" does not match session environment "${sessionEnv}".`,
        "CROSS_ENVIRONMENT_SECRET_CLAIM_REJECTED"
      );
    }

    // 7. Registry presence and exact dimension matching
    const record = this._verificationCapabilities.get(capability.actionId);
    if (!record) {
      throw new LaunchFlowError(
        `[UNREGISTERED_CAPABILITY_REJECTED] Verification capability "${capability.actionId}" is not registered in this ExecutionSession.`,
        "UNREGISTERED_CAPABILITY_REJECTED"
      );
    }
    if (
      record.sessionId !== capability.sessionId ||
      record.sessionNonce !== capability.sessionNonce ||
      record.mutationId !== capability.mutationId ||
      record.operationKind !== capability.operationKind ||
      record.actionKind !== capability.actionKind ||
      record.providerId !== capability.providerId ||
      record.targetResourceId !== capability.targetResourceId ||
      record.secretKey !== capability.secretKey ||
      record.canonicalProjectRoot !== capability.canonicalProjectRoot ||
      record.targetEnvironment !== capability.targetEnvironment ||
      record.issuedAt !== capability.issuedAt
    ) {
      throw new LaunchFlowError(
        "[CAPABILITY_CLAIMS_MISMATCH] Capability claims do not match registered session record.",
        "CAPABILITY_CLAIMS_MISMATCH"
      );
    }

    // 8. Single-use check
    if (record.consumed) {
      throw new LaunchFlowError(
        `[CAPABILITY_ALREADY_CONSUMED] Verification capability "${capability.actionId}" has already been consumed. Replay is blocked.`,
        "CAPABILITY_ALREADY_CONSUMED"
      );
    }

    // 9. Atomic synchronous consumption (NO await or async yield between 8 and 9)
    record.consumed = true;
  }

  /**
   * Resolves the secret value for verification by validating and consuming the capability,
   * then delegating directly to EphemeralSecretBroker.resolveSecretForVerification().
   */
  public resolveSecretForVerification(capability: AuthorizedVerificationCapability): string | null {
    // Steps 1 to 9
    this.validateAndConsumeVerificationCapability(capability);

    // Step 10: Broker handoff
    return this._secretBroker.resolveSecretForVerification(
      capability,
      capability.targetResourceId,
      capability.secretKey
    );
  }
}
