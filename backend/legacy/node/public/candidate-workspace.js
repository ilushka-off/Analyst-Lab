import { stageDeadline, stageTimeExpired } from './stage-time.js';
/** Shared presentation rules; no server clock or role decisions are invented here. */
export function candidateSaveState({ online = true, conflict = false, pending = 0, saving = false, error = false } = {}) {
  if (conflict) return { state: 'conflict', label: 'Черновик требует проверки' };
  if (!online) return { state: 'offline', label: 'Нет соединения' };
  if (error) return { state: 'error', label: 'Не удалось сохранить' };
  if (pending || saving) return { state: 'saving', label: 'Сохраняется…' };
  return { state: 'saved', label: 'Сохранено' };
}
export function stageTiming(stage, state, now) {
  const elapsed = state.startedAt == null ? 0 : Math.max(0, ((state.finishedAt ?? now) - state.startedAt) / 1000);
  const deadlineAt = stageDeadline(stage, state);
  const remaining = stage.untimed ? Infinity : deadlineAt == null ? stage.minutes * 60 : (deadlineAt - (state.finishedAt ?? now)) / 1000;
  return { elapsed, remaining, deadlineAt, expired: stageTimeExpired(stage, state, now), warning: state.startedAt != null && state.finishedAt == null && remaining > 0 && remaining <= 120 };
}
/** Only a version of the same assignment may replace the active document. */
export function restorableArtifact(history, room, stageId, now = Date.now()) {
  const definition = room?.config?.stages.find(stage => stage.id === stageId);
  const snapshot = history?.snapshot;
  if (room?.role !== 'candidate' || room.readOnly || !definition || history?.stageId !== stageId
    || snapshot?.domainId !== room.config.domainId || snapshot.task?.id !== stageId
    || snapshot.task?.lab !== definition.lab || snapshot.task?.exerciseId !== definition.exerciseId
    || snapshot.task?.description !== definition.description
    || !snapshot.stage?.artifact || typeof snapshot.stage.artifact !== 'object' || Array.isArray(snapshot.stage.artifact)) return null;
  const state = room.state?.stages[stageId];
  if (state?.startedAt == null || state.finishedAt != null || stageTimeExpired(definition, state, now)) return null;
  const artifact = JSON.parse(JSON.stringify(snapshot.stage.artifact));
  // Editor snapshots may contain their own clocks. Keep the current server attempt.
  for (const target of [artifact, artifact.snapshot?.answer]) if (target) {
    if ('startedAt' in target) target.startedAt = state.startedAt;
    if ('finishedAt' in target) target.finishedAt = state.finishedAt;
  }
  return artifact;
}

/** An acknowledgement may advance the baseline without replacing unsent iframe input. */
export class CandidateFrameState {
  configured(payload, version) { this.payload = payload; this.version = version; }
  clear() { this.payload = null; this.version = undefined; }
  preserves(payload) {
    const previous = this.payload;
    return previous?.role === 'candidate' && payload?.role === 'candidate' && payload.startedAt != null && payload.finishedAt == null
      && ['stageId', 'taskId', 'domainId', 'lab', 'exerciseId', 'attempt', 'startedAt', 'finishedAt'].every(key => previous[key] === payload[key]);
  }
  baseline(stageId, attempt, fallback) {
    return this.payload?.stageId === stageId && this.payload?.attempt === attempt && Number.isSafeInteger(this.version) ? this.version : fallback;
  }
  acknowledged(stageId, attempt, version) {
    if (this.payload?.stageId === stageId && this.payload?.attempt === attempt) this.version = version;
  }
}
