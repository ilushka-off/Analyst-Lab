/** Public coursework states, separate from stage completion and private assessment. */
export const REVIEW_STATES = [
  { id: 'draft', title: 'Черновик' },
  { id: 'submitted', title: 'На проверке' },
  { id: 'changes_requested', title: 'На доработке' },
  { id: 'accepted', title: 'Зачтено' },
];
export function reviewStatusTitle(review) { return REVIEW_STATES.find(item => item.id === review?.status)?.title || 'Черновик'; }
export function reviewIsLocked(review) { return ['submitted', 'accepted'].includes(review?.status); }
export function snapshotUrl(runId, submissionId) {
  const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
  if (!uuid.test(runId || '') || !uuid.test(submissionId || '')) throw new Error('Некорректный адрес сданной версии.');
  return '/interview?' + new URLSearchParams({ room: runId, account: '1', submission: submissionId });
}
/** A manual retry of an uncertain response keeps the exact same mutation key. */
export class ReviewMutation {
  constructor(read, uuid = () => crypto.randomUUID()) { this.read = read; this.uuid = uuid; this.intent = null; }
  reset() { this.intent = null; }
  async send(path, fields) {
    const signature = JSON.stringify([path, fields]);
    if (this.intent?.signature !== signature) this.intent = { signature, body: { ...JSON.parse(JSON.stringify(fields)), mutationId: this.uuid() } };
    const intent = this.intent;
    const result = await this.read(path, { method: 'POST', body: intent.body });
    if (this.intent === intent) this.intent = null;
    return result;
  }
}

/** Typed feedback stays bound to the evidence/version the author actually saw. */
export class ReviewDraftContext {
  constructor() { this.reset(); }
  reset() { this.base = null; this.latest = null; this.dirty = false; this.invalid = false; }
  versionOf(review) { return { submissionId: review?.latestSubmissionId ?? null, expectedVersion: review?.version ?? 0 }; }
  observe(review) {
    this.latest = this.versionOf(review);
    if (!this.base || (!this.dirty && this.base.submissionId === this.latest.submissionId)) this.base = { ...this.latest };
  }
  markDirty() { this.dirty = true; }
  invalidate() { this.invalid = true; }
  get stale() { return this.invalid || !!(this.base && this.latest && (this.base.submissionId !== this.latest.submissionId || this.base.expectedVersion !== this.latest.expectedVersion)); }
  confirm(review) { this.latest = this.versionOf(review); this.base = { ...this.latest }; this.invalid = false; }
  acknowledge(review) { this.dirty = false; this.confirm(review); }
  intent() { if (this.stale || !this.base) throw new Error('Состояние проверки изменилось. Откройте актуальную сданную версию и обновите проверку; ваш текст сохранён в форме.'); return { ...this.base }; }
}
