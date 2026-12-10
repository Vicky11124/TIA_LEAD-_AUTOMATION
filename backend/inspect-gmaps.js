const { chromium } = require('playwright');

(async () => {
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
  const context = await browser.newContext({
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
    locale: 'en-US'
  });
  const page = await context.newPage();

  await page.goto('https://www.google.com/maps/search/Plumbers+Houston+Texas', { waitUntil: 'networkidle', timeout: 20000 });
  await page.waitForTimeout(3000);
  try {
    await page.goto('https://www.google.com/maps/search/Plumbers+Houston+Texas', { waitUntil: 'domcontentloaded', timeout: 15000 });
  } catch (e) {
    console.log('goto timed out, continuing...');
  }
  await page.waitForTimeout(4000);

  // Scroll feed
  const feed = page.locator('[role="feed"]');
  if (await feed.count() > 0) {
    for (let i = 0; i < 3; i++) {
  // Scroll feed a bit
  try {
    const feed = page.locator('[role="feed"]');
    if (await feed.count() > 0) {
      await feed.evaluate(el => { el.scrollTop += 2000; });
      await page.waitForTimeout(800);
      await page.waitForTimeout(1500);
    }
  }
  } catch {}

  // Inspect first 3 cards
  const cards = page.locator('[role="feed"] > div > div:has(a[href*="/maps/place/"])');
  const count = await cards.count();
  console.log(`Total cards: ${count}`);

  for (let i = 0; i < Math.min(3, count); i++) {
    const card = cards.nth(i);
    console.log(`\n--- Card ${i+1} ---`);
    
    // aria-label on card

    const cardLabel = await card.getAttribute('aria-label').catch(() => 'N/A');
    console.log('Card aria-label:', cardLabel);
    console.log('Card aria-label:', JSON.stringify(cardLabel));

    // aria-label on inner link
    const linkLabel = await card.locator('a[href*="/maps/place/"]').first().getAttribute('aria-label').catch(() => 'N/A');
    console.log('Link aria-label:', linkLabel);
    console.log('Link aria-label:', JSON.stringify(linkLabel));

    // Inner text of heading classes
    const headingText = await card.locator('.fontHeadlineSmall, .qBF1Pd, .Nv2pk h3, h3').first().innerText().catch(() => 'N/A');
    console.log('Heading text:', headingText);
    // Try common heading selectors
    for (const sel of ['.fontHeadlineSmall', '.qBF1Pd', 'h3', '.Nv2pk', 'span[jsan]']) {
      try {
        const el = card.locator(sel).first();
        if (await el.count() > 0) {
          const txt = await el.innerText();
          console.log(`  [${sel}]:`, JSON.stringify(txt.substring(0, 80)));
        }
      } catch {}
    }

    // All text content
    const fullText = await card.innerText().catch(() => 'N/A');
    console.log('First 200 chars of text:', fullText.substring(0, 200));
    const fullText = (await card.innerText().catch(() => '')).substring(0, 300);
    console.log('Card innerText (300 chars):', JSON.stringify(fullText));
  }

  await browser.close();
})();
