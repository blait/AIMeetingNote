/**
 * Renders the Markdown component to static HTML and checks the structures the
 * app actually produces: note headings, the action-item table, lists, and the
 * transcript's bold speaker labels.
 *
 * Run: npx tsx web/test/markdown.manual.tsx
 */
import { renderToStaticMarkup } from 'react-dom/server';
import { Markdown } from '../src/components/Markdown';

let failed = 0;
const check = (name: string, ok: boolean, detail?: string) => {
  console.log(ok ? `PASS  ${name}` : `FAIL  ${name}`, ok ? '' : detail ?? '');
  if (!ok) failed++;
};
const html = (src: string) => renderToStaticMarkup(<Markdown source={src} />);

// A note, in the shape the prompt asks for.
const note = `## 요약
회의 요약 문장입니다. **중요** 부분이 있습니다.

## 액션아이템
| 담당 | 내용 | 기한 |
|---|---|---|
| 박현섭 | 아키텍처 리뷰 | 10/8 |
| 미정 | 후속 확인 | 미정 |

## 논의사항
- 첫 번째 항목
- 두 번째 항목
  - 중첩 항목
`;
const noteHtml = html(note);
check('heading becomes a real heading', noteHtml.includes('<h3>요약</h3>'), noteHtml.slice(0, 120));
check('bold renders', noteHtml.includes('<strong>중요</strong>'));
check('table renders', noteHtml.includes('<table>') && noteHtml.includes('<th>담당</th>'));
check('table separator row is not a cell', !noteHtml.includes('<td>---</td>'));
check('table body has both rows', (noteHtml.match(/<tr>/g) ?? []).length === 3, noteHtml);
check('list renders', noteHtml.includes('<ul>') && noteHtml.includes('<li>첫 번째 항목</li>'));
check('nested item is indented', noteHtml.includes('margin-left'));

// The transcript, as the diarizer now emits it.
const transcript = `# 카카오게임즈 CDP 킥오프

*2026년 9월 4일 14:02 · 약 59분 · 화자 4명*

---

**spk\\_0** \`0:00:01\`

안녕하세요, 오늘 IEM 관련해서 말씀드리겠습니다.

**박현섭** \`0:02:50\`

네, 확인했습니다.
`;
const tHtml = html(transcript);
check('document title renders', tHtml.includes('<h2>카카오게임즈 CDP 킥오프</h2>'), tHtml.slice(0, 150));
check('metadata italicises', tHtml.includes('<em>') && tHtml.includes('화자 4명'));
check('horizontal rule renders', tHtml.includes('<hr/>') || tHtml.includes('<hr>'));
check('speaker label is bold', tHtml.includes('<strong>spk_0</strong>'), tHtml);
check('escaped underscore is unescaped for display', !tHtml.includes('spk\\_0'));
check('timestamp is inline code', tHtml.includes('<code>0:00:01</code>'));
check('renamed speaker renders', tHtml.includes('<strong>박현섭</strong>'));
check('turn text becomes a paragraph', tHtml.includes('<p>안녕하세요, 오늘 IEM 관련해서 말씀드리겠습니다.</p>'));

// Safety: transcript text is user-influenced, so markup must not execute.
const hostile = html('일반 텍스트 <script>alert(1)</script> 와 <img src=x onerror=y>');
check('HTML is escaped, not injected', !hostile.includes('<script>') && hostile.includes('&lt;script&gt;'), hostile);

// Robustness against odd input.
check('empty input is safe', html('') === '<div class="md"></div>', html(''));
check('a lone table header does not crash', html('| a | b |').includes('<p>'));
check('unterminated bold is left as text', html('**oops').includes('**oops'));

console.log(failed === 0 ? '\nAll markdown checks passed.' : `\n${failed} check(s) failed.`);
process.exit(failed === 0 ? 0 : 1);
