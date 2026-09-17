/**
 * Screenshots the app's screens so they can be reviewed by eye.
 *
 * Exists because the UI was built without ever being looked at, which produced a
 * layout that type-checked and tested green while being unusable.
 *
 * Usage:
 *   node scripts/shoot.mjs                 # against the deployed site
 *   BASE=http://localhost:5173 node scripts/shoot.mjs
 *
 * Needs a Cognito ID token in /tmp/idtok (see scripts/get-token.py).
 */
import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';

/** Read from the stack so no environment-specific URL is committed. */
function siteUrlFromStack() {
  return execFileSync(
    'aws',
    [
      'cloudformation', 'describe-stacks',
      '--stack-name', process.env.STACK ?? 'MeetingSttStack',
      '--region', process.env.AWS_REGION ?? 'us-east-1',
      '--query', "Stacks[0].Outputs[?OutputKey=='SiteUrl'].OutputValue",
      '--output', 'text',
    ],
    { encoding: 'utf8' },
  ).trim();
}

const BASE = process.env.BASE ?? siteUrlFromStack();
const OUT = process.env.OUT ?? '/tmp/shots';
const TOKEN_FILE = process.env.TOKEN_FILE ?? '/tmp/idtok';

mkdirSync(OUT, { recursive: true });
const token = readFileSync(TOKEN_FILE, 'utf8').trim();

const browser = await chromium.launch();
const ctx = await browser.newContext({
  viewport: { width: 1600, height: 1000 },
  // The recorder asks for a microphone; granting it keeps prompts out of shots.
  permissions: ['microphone'],
});
const page = await ctx.newPage();

const errors = [];
page.on('console', (m) => {
  if (m.type() === 'error') errors.push(m.text().slice(0, 200));
});
page.on('pageerror', (e) => errors.push(`PAGEERROR: ${e.message.slice(0, 200)}`));

/** Injects an OIDC session so the app renders as a signed-in user. */
async function signIn() {
  await page.goto(BASE);
  const cfg = await page.evaluate(() => fetch('/config.json').then((r) => r.json()));
  await page.evaluate(
    ({ cfg, token }) => {
      const key = `oidc.user:${cfg.cognitoAuthority}:${cfg.clientId}`;
      localStorage.setItem(
        key,
        JSON.stringify({
          id_token: token,
          access_token: token,
          token_type: 'Bearer',
          // Only used to render the header; the API authorises on the token itself.
          // Set SHOOT_EMAIL to match a real account when a screenshot needs to show
          // owner-specific controls.
          profile: { sub: 'local', email: process.env.SHOOT_EMAIL ?? 'you@example.com' },
          expires_at: Math.floor(Date.now() / 1000) + 7200,
        }),
      );
    },
    { cfg, token },
  );
}

async function shot(name, { wait = 2500, full = true } = {}) {
  await page.waitForTimeout(wait);
  await page.screenshot({ path: `${OUT}/${name}.png`, fullPage: full });
  console.log(`  wrote ${name}.png`);
}

await signIn();
await page.goto(BASE, { waitUntil: 'networkidle' });

console.log('Capturing screens…');
await shot('01-first-load', { wait: 3500 });

// Open the first meeting in the list, whatever the default view is.
const firstMeeting = page.locator('.mlist-item, .chip, .tg-block').first();
if (await firstMeeting.count()) {
  await firstMeeting.click();
  await shot('02-note-open', { wait: 3000 });

  const transcriptTab = page.getByRole('button', { name: '전사문' });
  if (await transcriptTab.count()) {
    await transcriptTab.first().click();
    await shot('03-transcript', { wait: 2500 });
  }
}

// The calendar, if it is behind a toggle.
const calendarToggle = page.getByRole('button', { name: /캘린더/ });
if (await calendarToggle.count()) {
  await calendarToggle.first().click();
  await shot('04-calendar', { wait: 2500 });
}

// Narrow width, since a side-by-side layout usually breaks here first.
await page.setViewportSize({ width: 700, height: 1000 });
await shot('05-narrow', { wait: 2000 });
await page.setViewportSize({ width: 1600, height: 1000 });

// Admin panel.
const adminButton = page.getByRole('button', { name: '사용자 관리' });
if (await adminButton.count()) {
  await adminButton.first().click();
  await shot('06-admin', { wait: 2500 });
}

console.log(errors.length ? `\nConsole errors:\n  ${errors.join('\n  ')}` : '\nNo console errors.');
await browser.close();
