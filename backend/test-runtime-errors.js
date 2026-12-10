const { chromium } = require('playwright');

(async () => {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();

  const errors = [];
  page.on('console', msg => {
    if (msg.type() === 'error') errors.push(`[Console Error] ${msg.text()}`);
  });

  page.on('pageerror', err => {
    errors.push(`[Page Crash Error] ${err.message}\nStack: ${err.stack}`);
  });

  console.log('Navigating to http://localhost:3000 ...');
  await page.goto('http://localhost:3000', { waitUntil: 'domcontentloaded', timeout: 15000 });

  console.log('Waiting 8 seconds for async WebSocket / API requests...');
  await page.waitForTimeout(8000);

  const bodyHtml = await page.innerHTML('body');
  const hasErrorOverlay = bodyHtml.includes('react-error-overlay') || bodyHtml.includes('Runtime Error') || bodyHtml.includes('Uncaught');

  console.log('--- RUNTIME HEALTH REPORT ---');
  console.log('Has Error Overlay:', hasErrorOverlay);
  console.log('Errors caught:', errors);

  await page.screenshot({ path: 'runtime_error_screenshot.png' });
  await browser.close();
})();

