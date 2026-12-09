import { InterviewClient, apiRequest } from './interview-client.js';

/** A submitted version never polls or mutates the current working document. */
export class SubmissionClient extends InterviewClient {
  constructor({ submissionId, read = apiRequest, ...options }) {
    super(options); this.submissionId = submissionId; this.read = read; this.snapshot = true; this.closed = true;
  }
  now() { return this.submittedAt ?? super.now(); }
  async refresh() {
    if (this.identityInvalidated) throw new Error('Доступ изменился. Откройте работу из учебного раздела.');
    let result;
    try { result = await this.read(`/api/learning/works/${encodeURIComponent(this.id)}/submissions/${encodeURIComponent(this.submissionId)}`); }
    catch (error) { if ([401, 403].includes(error.status)) this.invalidateIdentity(); throw error; }
    if (!result?.session || result.submission?.id !== this.submissionId || result.session.id !== this.id || result.session.readOnly !== true) throw new Error('Сервер вернул другую сданную версию. Обновите страницу.');
    if (this.identityInvalidated) throw new Error('Доступ изменился. Откройте работу из учебного раздела.');
    this.submittedAt = result.submission.submittedAt;
    this.submission = result.submission;
    return this.accept({ ...result.session, snapshot: true, snapshotSubmission: result.submission }, 'snapshot');
  }
  async load() { const room = await this.refresh(); this.onStatus?.('Сданная версия · только чтение', false); return room; }
  async poll() { return this.refresh(); }
  schedule() {}
  presence() {}
  async mutate() { throw new Error('Сданная версия доступна только для чтения.'); }
  async getHistory() { throw new Error('Откройте текущую работу, чтобы посмотреть историю редактирования.'); }
}
