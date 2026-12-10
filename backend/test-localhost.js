const { chromium } = require('playwright');

(async () => {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();

  const consoleErrors = [];
  page.on('console', msg => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });

  page.on('pageerror', err => {
    consoleErrors.push(err.message);
  });

  console.log('Navigating to http://localhost:3000 ...');
  await page.goto('http://localhost:3000', { waitUntil: 'domcontentloaded', timeout: 15000 });
  await page.waitForTimeout(3000);

  const title = await page.title();
  const headerText = await page.locator('header').innerText().catch(() => 'No header');
  const h2Texts = await page.locator('h2').allInnerTexts().catch(() => []);
  const formVisible = await page.locator('form').isVisible().catch(() => false);
  const tableVisible = await page.locator('table').isVisible().catch(() => false);

  console.log('Page Title:', title);
  console.log('Header Text:', headerText.replace(/\n/g, ' '));
  console.log('H2 Headings:', h2Texts);
  console.log('Search Form Visible:', formVisible);
  console.log('Results Table Visible:', tableVisible);
  console.log('Console Errors:', consoleErrors);

  await page.screenshot({ path: 'C:/Users/lenovo/.gemini/antigravity/brain/7c6e97ea-030d-4976-b0c9-0b022792d515/localhost_screenshot.png' });
  console.log('Screenshot saved to localhost_screenshot.png');

  await browser.close();
})();

