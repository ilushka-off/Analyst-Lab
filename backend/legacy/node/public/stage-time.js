/** The same deadline rules are used by the server and the candidate workspace. */
export function stageDeadline(stage, state) {
  if (stage?.untimed === true) return null;
  if (state?.startedAt == null) return null;
  if (Number.isFinite(state.deadlineAt)) return state.deadlineAt;
  return Number.isFinite(stage?.minutes) ? state.startedAt + stage.minutes * 60000 : null;
}
export function stageTimeExpired(stage, state, now) {
  const deadline = stageDeadline(stage, state);
  return deadline != null && state.finishedAt == null && now >= deadline;
}
