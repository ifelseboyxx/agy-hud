export type AgentProgressActionKind = 'read' | 'search' | 'edit' | 'run' | 'tool' | 'think' | 'reply';

export type AgentProgressFinishedState = 'success' | 'failed' | 'timeout' | 'timeout_partial' | 'cancelled';

export type AgentProgressFileState = 'queued' | 'running' | AgentProgressFinishedState;

/** `interrupted` is never written to a file: the collector derives it once the dispatcher is gone. */
export type AgentProgressState = AgentProgressFileState | 'interrupted';

export interface AgentProgressAction {
  readonly kind: AgentProgressActionKind;
  readonly target: string;
}

export interface AgentProgressJob {
  readonly name: string;
  readonly title: string;
  readonly state: AgentProgressState;
  readonly startedAt: number;
  readonly lastAt: number;
  readonly endedAt: number | null;
  readonly action: AgentProgressAction | null;
  readonly steps: number;
  readonly reason: string;
}
