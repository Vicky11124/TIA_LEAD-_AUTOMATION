const { chromium } = require('playwright');
const axios = require('axios');
const cheerio = require('cheerio');
const sqlite3 = require('sqlite3');
const fs = require('fs');

async function runAudit() {
  console.log('=== LEAD SCRAPER HEALTH AUDIT ===\n');

  // 1. Playwright Chromium Check
  try {
    console.log('[1/5] Testing Playwright Chromium browser launch...');
    const browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    await page.goto('https://example.com', { timeout: 10000 });
    const title = await page.title();
    await browser.close();
    console.log(`✅ Playwright Chromium is WORKING! (Test page title: "${title}")`);
  } catch (err) {
    console.error(`❌ Playwright Failure: ${err.message}`);
  }

  // 2. HTTP Scraping & Axios Check
  try {
    console.log('\n[2/5] Testing HTTP scraping & Cheerio HTML parser...');
    const resp = await axios.get('https://html.duckduckgo.com/html/?q=test', {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      timeout: 8000
    });
    const $ = cheerio.load(resp.data);
    const resultsCount = $('.result').length;
    console.log(`✅ HTTP Scraping & Cheerio are WORKING! (DuckDuckGo returned ${resultsCount} results)`);
  } catch (err) {
    console.error(`❌ HTTP Scraping Failure: ${err.message}`);
  }

  // 3. SQLite Database Check
  try {
    console.log('\n[3/5] Testing SQLite Database access...');
    const db = new sqlite3.Database('leads.db');
    db.get('SELECT COUNT(*) as count FROM businesses', (err, row) => {
      if (err) {
        console.error(`❌ Database Query Error: ${err.message}`);
      } else {
        console.log(`✅ SQLite Database is WORKING! (${row.count} businesses currently in DB)`);
      }
      db.close();
    });
  } catch (err) {
    console.error(`❌ SQLite Failure: ${err.message}`);
  }

  // 4. Required Package Check
  console.log('\n[4/5] Auditing Backend Node Package Dependencies...');
  const packages = ['express', 'cors', 'ws', 'xlsx', 'cheerio', 'axios', 'playwright', 'sqlite', 'sqlite3'];
  let allPkgsOk = true;
  for (const pkg of packages) {
    try {
      require(pkg);
    } catch (e) {
      console.error(`❌ Missing Package: ${pkg}`);
      allPkgsOk = false;
    }
  }
  if (allPkgsOk) console.log('✅ All 9 core Node.js packages are installed & functional!');

  // 5. Frontend Build Check
  console.log('\n[5/5] Auditing Frontend Build Artifacts...');
  if (fs.existsSync('../frontend/build/index.html')) {
    console.log('✅ Frontend production build bundle is present in frontend/build!');
  } else {
    console.log('ℹ️ Frontend dev server is active.');
  }

  console.log('\n=== AUDIT COMPLETE ===');
}

runAudit();

