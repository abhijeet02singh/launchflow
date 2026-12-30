import { LaunchFlowError, type SetupState } from "@launchflow/core";

export interface StateTransitionRecord {
  readonly from: SetupState;
  readonly to: SetupState;
  readonly timestamp: number;
  readonly reason?: string | undefined;
}

export const VALID_SETUP_TRANSITIONS: Readonly<Record<SetupState, readonly SetupState[]>> = {
  DETECTED: ["RECOMMENDED", "FAILED_PRE_MUTATION"],
  RECOMMENDED: ["CONNECTED_READONLY", "DETECTED", "FAILED_PRE_MUTATION"],
  CONNECTED_READONLY: ["PLANNED", "RECOMMENDED", "FAILED_PRE_MUTATION"],
  PLANNED: ["PREVIEWED", "CONNECTED_READONLY", "FAILED_PRE_MUTATION"],
  PREVIEWED: ["AWAITING_APPROVAL", "PLANNED", "FAILED_PRE_MUTATION"],
  AWAITING_APPROVAL: ["APPROVED", "FAILED_PRE_MUTATION", "PREVIEWED"],
  APPROVED: ["APPLYING_LOCAL", "APPLYING_REMOTE", "APPLIED", "FAILED_PRE_MUTATION"],
  APPLYING_LOCAL: ["APPLYING_REMOTE", "APPLIED", "ROLLBACK_PENDING", "PARTIALLY_APPLIED"],
  APPLYING_REMOTE: ["APPLIED", "PARTIALLY_APPLIED", "UNCERTAIN_REMOTE_STATE", "ROLLBACK_PENDING"],
  UNCERTAIN_REMOTE_STATE: ["APPLIED", "PARTIALLY_APPLIED", "NEEDS_MANUAL_INTERVENTION"],
  APPLIED: ["VERIFYING", "ROLLBACK_PENDING"],
  VERIFYING: ["VERIFIED", "VERIFICATION_FAILED"],
  VERIFICATION_FAILED: ["NEEDS_MANUAL_INTERVENTION", "ROLLBACK_PENDING", "VERIFIED"],
  ROLLBACK_PENDING: ["ROLLED_BACK", "NEEDS_MANUAL_INTERVENTION"],
  PARTIALLY_APPLIED: ["ROLLBACK_PENDING", "NEEDS_MANUAL_INTERVENTION", "PLANNED"],
  ROLLED_BACK: ["DETECTED"],
  VERIFIED: [],
  FAILED_PRE_MUTATION: ["DETECTED"],
  NEEDS_MANUAL_INTERVENTION: []
};

export class SetupStateMachine {
  private _currentState: SetupState;
  private readonly _history: StateTransitionRecord[] = [];

  constructor(initialState: SetupState = "DETECTED") {
    this._currentState = initialState;
  }

  public get currentState(): SetupState {
    return this._currentState;
  }

  public get history(): readonly StateTransitionRecord[] {
    return this._history;
  }

  public canTransitionTo(nextState: SetupState): boolean {
    const allowed = VALID_SETUP_TRANSITIONS[this._currentState] ?? [];
    return allowed.includes(nextState);
  }

  public transitionTo(nextState: SetupState, reason?: string): void {
    if (this._currentState === nextState) {
      return;
    }

    if (!this.canTransitionTo(nextState)) {
      throw new LaunchFlowError(
        `Invalid setup state transition from "${this._currentState}" to "${nextState}".`,
        "INVALID_STATE_TRANSITION",
        `Allowed transitions from "${this._currentState}" are: ${(VALID_SETUP_TRANSITIONS[this._currentState] ?? []).join(", ") || "none (terminal state)"}.`
      );
    }

    const record: StateTransitionRecord = {
      from: this._currentState,
      to: nextState,
      timestamp: Date.now(),
      ...(reason ? { reason } : {})
    };

    this._history.push(record);
    this._currentState = nextState;
  }

  public isTerminal(): boolean {
    const allowed = VALID_SETUP_TRANSITIONS[this._currentState] ?? [];
    return allowed.length === 0;
  }

  public isFailedOrPartial(): boolean {
    return [
      "FAILED_PRE_MUTATION",
      "PARTIALLY_APPLIED",
      "UNCERTAIN_REMOTE_STATE",
      "VERIFICATION_FAILED",
      "NEEDS_MANUAL_INTERVENTION",
      "ROLLBACK_PENDING",
      "ROLLED_BACK"
    ].includes(this._currentState);
  }
}
