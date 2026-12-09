/** Combine accepted local QA passes without counting repeated captures twice. */
import fs from 'node:fs/promises';
import path from 'node:path';

const directory = path.resolve(process.argv[2] || '.sites-runtime/ui-theme-qa/final');
const names = ['result-all.json', 'result-learning.json', 'result-remaining.json', 'result-closure.json', 'result-room.json'];
const runs = [];
for (const name of names) runs.push({ name, data: JSON.parse(await fs.readFile(path.join(directory, name), 'utf8')) });
const checks = new Map(), captures = new Map(), pendingFailures = new Map();
const errors = { pageErrors: [], consoleErrors: [], httpErrors: [] };
for (const run of runs) {
  for (const check of run.data.checks) { checks.set(check.name, { ...check, evidence: run.name }); pendingFailures.delete(check.name); }
  for (const failure of run.data.failures) pendingFailures.set(failure.name, { ...failure, evidence: run.name });
  for (const capture of run.data.captures) captures.set(capture.name, { ...capture, evidence: run.name, screenshot: capture.name + '.png' });
  for (const key of Object.keys(errors)) errors[key].push(...run.data[key]);
}
const latest = [...captures.values()];
const mediumLayouts = runs.find(run => run.name === 'result-remaining.json').data.mediumLayouts;
const pdf = JSON.parse(await fs.readFile(path.join(directory, 'pdf-inspection/text-check.json'), 'utf8'));
const standalonePDF = JSON.parse(await fs.readFile(path.join(directory, 'pdf-inspection/standalone-text-check.json'), 'utf8'));
const visual = JSON.parse(await fs.readFile(path.join(directory, 'pdf-inspection/visual-review.json'), 'utf8'));
for (const item of [pdf, standalonePDF]) if (!item.titleOnFirstPage || !item.firstStageOnFirstPage || !item.allStagesPresent || item.blankPages.length || item.orphanFooterPage || !visual.passed) throw new Error('Final PDF pagination or rendered-page review is incomplete');
checks.set('actual PDF pagination text completeness and rendered pages', { name: 'actual PDF pagination text completeness and rendered pages', evidence: 'pdf-inspection text checks and visual-review.json', detail: { modalPages: pdf.pages, standalonePages: standalonePDF.pages, firstStageOnFirstPage: true, allStagesPresent: true, allRenderedPagesReviewed: true } });
const manifest = JSON.parse(await fs.readFile(new URL('../frontend/dist/asset-manifest.json', import.meta.url), 'utf8'));
const summary = {
  date: new Date().toISOString(),
  finalBuildId: manifest.buildId,
  scope: 'Local preview; isolated headless Chrome contexts; light/dark at 1440 and 390 px, plus all 13 laboratory layouts at 1024 px',
  browser: runs[0].data.browser,
  sources: names,
  supersededAttempts: [
    'result-all.json contains the earlier autoformat fixture assertion and iframe Escape defect; later passes replace both phase failures.',
    'result-affordances.json records the expected temporary local QA login rate limit reached during iteration; it is superseded by result-remaining.json.',
    'Earlier print attempts found negative modal centering and orphan cover/footer pages; final result-room.json replaces them after the print-only corrections.',
    'Earlier palette candidates remain in per-run JSON; each capture name below uses its most recent verified result.'
  ],
  counts: { uniqueChecks: checks.size, uniqueScreenshots: captures.size, mediumLayouts: mediumLayouts.length, unresolvedFailures: pendingFailures.size, lowContrastCandidates: latest.reduce((n, c) => n + c.lowContrast.length, 0), missingLabels: latest.reduce((n, c) => n + c.missingLabels.length, 0), overflowingScreens: latest.filter(c => c.rootWidth > c.width + 1 || c.bodyWidth > c.width + 1).length, pageErrors: errors.pageErrors.length, consoleErrors: errors.consoleErrors.length, httpErrors: errors.httpErrors.length },
  failures: [...pendingFailures.values()], errors, checks: [...checks.values()], captures: latest, mediumLayouts, pdf: { ...pdf, standalone: standalonePDF, visualReview: visual },
  limitations: ['Sampled HTML contrast and visual review; not a formal WCAG conformance audit.', 'Headless Chrome and three viewport widths; not full mobile or cross-browser certification.', 'Print CSS and actual Chrome A4 PDF checked; physical printers and other browser print engines are outside scope.', 'Existing media presentation checked; no new uploads, cross-browser HLS, or lesson PDF content audit.']
};
await fs.writeFile(path.join(directory, 'summary.json'), JSON.stringify(summary, null, 2));
console.log(JSON.stringify(summary.counts, null, 2));
if (Object.values(summary.counts).slice(3).some(Boolean)) process.exitCode = 1;
