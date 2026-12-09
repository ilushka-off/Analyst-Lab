"""Text completeness checks complement the required rendered-page review."""
import json
import sys
from pathlib import Path
from pypdf import PdfReader

pdf = Path(sys.argv[1])
output = Path(sys.argv[2])
reader = PdfReader(pdf)
texts = [page.extract_text() or '' for page in reader.pages]
headings = ['Requirements Lab', 'ER Lab', 'API Lab', 'Sequence Lab']
summary = {
    'pages': len(reader.pages),
    'pageTextCharacters': [len(text) for text in texts],
    'firstPageStarts': texts[0][:220],
    'stagePages': {heading: [index + 1 for index, text in enumerate(texts) if heading in text] for heading in headings},
    'titleOnFirstPage': 'AL-011 UI QA' in texts[0],
    'firstStageOnFirstPage': headings[0] in texts[0],
    'allStagesPresent': all(any(heading in text for text in texts) for heading in headings),
    'blankPages': [index + 1 for index, text in enumerate(texts) if not text.strip()],
    'orphanFooterPage': len(texts) > 2 and len(texts[-1]) < 200,
}
output.parent.mkdir(parents=True, exist_ok=True)
output.write_text(json.dumps(summary, ensure_ascii=False, indent=2))
print(json.dumps(summary, ensure_ascii=False, indent=2))
assert summary['titleOnFirstPage'] and summary['firstStageOnFirstPage']
assert summary['allStagesPresent'] and not summary['blankPages']
assert not summary['orphanFooterPage']
