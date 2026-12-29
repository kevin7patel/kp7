// Resolves a local Chromium/Chrome executable across macOS, Linux, and CI containers.
// Honors CHROMIUM_PATH if set; otherwise checks common browser locations.
import { existsSync } from 'node:fs';
import { chromium } from 'playwright-core';

const CANDIDATES = [
  process.env.CHROMIUM_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/opt/pw-browsers/chromium-1194/chrome-linux/chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
].filter(Boolean);

export function findChromium() {
  for (const candidate of CANDIDATES) {
    if (existsSync(candidate)) return candidate;
  }
  try {
    const pw = chromium.executablePath();
    if (pw && existsSync(pw)) return pw;
  } catch {
    // playwright-core may not have a bundled browser installed
  }
  throw new Error(
    'No Chrome/Chromium executable found. Install Google Chrome or set CHROMIUM_PATH=/path/to/chrome.',
  );
}
