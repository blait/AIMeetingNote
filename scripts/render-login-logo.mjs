/**
 * Draws the logo shown above the Cognito sign-in form: the app icon and the
 * MONOLITH wordmark, in the app's own font, as transparent PNGs (one for a dark
 * page, one for a light one). Cognito takes image files, not text and fonts, so the
 * wordmark is rendered here rather than left to whatever font the page would use.
 *
 *   node scripts/render-login-logo.mjs   # writes infra/assets/login/form-logo-{dark,light}.png
 */
import { chromium } from 'playwright';
import { readFileSync } from 'node:fs';

const root = new URL('..', import.meta.url).pathname;
const icon = readFileSync(`${root}web/public/monolith.svg`, 'utf8');
// The installed Chrome; Playwright's own browser download is not needed.
const browser = await chromium.launch({ channel: 'chrome' });
const page = await browser.newPage({ viewport: { width: 400, height: 120 }, deviceScaleFactor: 3 });
for (const [mode, ink] of [['dark', '#e8eaee'], ['light', '#0d0f13']]) {
  await page.setContent(`<!doctype html><html><body style="margin:0;background:transparent">
    <div id="logo" style="display:inline-flex;flex-direction:column;align-items:center;gap:10px;padding:4px 6px;
      font:700 24px -apple-system,BlinkMacSystemFont,'Apple SD Gothic Neo','Segoe UI','Noto Sans KR',sans-serif;
      letter-spacing:0.14em;color:${ink};-webkit-font-smoothing:antialiased">
      <span style="display:block;width:56px;height:56px">${icon.replace('<svg ', '<svg width="56" height="56" ')}</span>
      <span style="margin-right:-0.14em">MONOLITH</span>
    </div></body></html>`);
  const logo = page.locator('#logo');
  const box = await logo.boundingBox();
  // Cognito refuses a logo outside 1:1 to 4:1, width to height.
  if (box.width / box.height > 4 || box.width < box.height) throw new Error(`logo ratio ${box.width}:${box.height}`);
  await logo.screenshot({ path: `${root}infra/assets/login/form-logo-${mode}.png`, omitBackground: true });
}
await browser.close();
