import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

process.env.SKIP_AUTO_START = 'true';

import { initializeDb, closeDb } from '../db';
import { app } from '../server';
import { HttpFetcher } from '../crawler/controlled-crawler';
import {
  bulkApproveVerifiedCandidates,
  getAutoVerifySetting,
  getVerificationSummary,
  setAutoVerifySetting,
  verifyWebsiteCandidates
} from '../discovery/candidate-verifier';
import { resolveWebsiteCandidate } from '../discovery/website-discovery';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('Verifier.1: Recommendation-only verification scores CH matches, trading names, directories, contradictions, and missing fields accurately', async () => {
  const tmpDir = makeTempDir('tia-verify-1-');
  const dbPath = path.join(tmpDir, 'verify1.db');

  try {
    const db = await initializeDb(dbPath);
    assert.equal(await getAutoVerifySetting(db), false);

    // 1. Exact legal name + reg # + postcode match -> 85-100 auto_approve_recommended (not auto-applied by default!)
    const c1 = await db.insertReturningId(
      `INSERT INTO businesses (name, registration_number, address, city, zip, country_code, sic_codes, source)
       VALUES ('Crown Overseas Services Limited', 'NI019095', 'Unit 12, Graham Industrial Park', 'Belfast', 'BT3 9JP', 'GB', '27900', 'companies_house')`
    );
    const wc1 = await db.insertReturningId(
      `INSERT INTO website_candidates (company_id, website_url, normalized_domain, discovery_source, discovery_confidence, verification_status, source_result_url)
       VALUES (?, 'https://crownoverseas.co.uk', 'crownoverseas.co.uk', 'tavily', 0.72, 'needs_review', 'https://crownoverseas.co.uk')`,
      [c1]
    );

    // 2. Trading name / subsidiary relationship with UK address -> valid match >= 85
    const c2 = await db.insertReturningId(
      `INSERT INTO businesses (name, registration_number, address, city, zip, country_code, source)
       VALUES ('Northshore Precision Group Limited', '09123456', '10 Dock Road', 'Lisburn', 'BT27 4SP', 'GB', 'companies_house')`
    );
    const wc2 = await db.insertReturningId(
      `INSERT INTO website_candidates (company_id, website_url, normalized_domain, discovery_source, discovery_confidence, verification_status, source_result_url)
       VALUES (?, 'https://northshoreengineering.co.uk', 'northshoreengineering.co.uk', 'tavily', 0.65, 'needs_review', 'https://northshoreengineering.co.uk')`,
      [c2]
    );

    // 3. Missing reg # & missing postcode -> neutral (unknown, NOT mismatch) + manual review (60-84) when brand/city align
    const c3 = await db.insertReturningId(
      `INSERT INTO businesses (name, registration_number, address, city, zip, country_code, source)
       VALUES ('Alder Management LP', 'NL000527', 'Suite 7155 6 St Colmans Park', 'Newry', 'BT34 2BX', 'GB', 'companies_house')`
    );
    const wc3 = await db.insertReturningId(
      `INSERT INTO website_candidates (company_id, website_url, normalized_domain, discovery_source, discovery_confidence, verification_status, source_result_url)
       VALUES (?, 'https://alder-investment.co.uk', 'alder-investment.co.uk', 'tavily', 0.80, 'needs_review', 'https://alder-investment.co.uk/terms')`,
      [c3]
    );

    // 4. High Tavily score (0.95) alone with ONLY acronym collision & foreign address -> NEVER auto-approved (rejected < 60)
    const c4 = await db.insertReturningId(
      `INSERT INTO businesses (name, registration_number, address, city, zip, country_code, source)
       VALUES ('ABT LP', 'NL000050', '10 Callender St', 'Belfast', 'BT1 5BN', 'GB', 'companies_house')`
    );
    const wc4 = await db.insertReturningId(
      `INSERT INTO website_candidates (company_id, website_url, normalized_domain, discovery_source, discovery_confidence, verification_status, source_result_url)
       VALUES (?, 'https://abtproducts.com', 'abtproducts.com', 'tavily', 0.95, 'needs_review', 'https://abtproducts.com')`,
      [c4]
    );

    // 5. Third-party registry/directory domain (formationdata.co.uk) -> rejected immediately
    const wc5 = await db.insertReturningId(
      `INSERT INTO website_candidates (company_id, website_url, normalized_domain, discovery_source, discovery_confidence, verification_status, source_result_url)
       VALUES (?, 'https://formationdata.co.uk/company/alder-02123798', 'formationdata.co.uk', 'tavily', 0.65, 'needs_review', 'https://formationdata.co.uk/company/alder-02123798')`,
      [c3]
    );

    // 6. Contradictory registration number on site -> rejected & contradiction recorded
    const c6 = await db.insertReturningId(
      `INSERT INTO businesses (name, registration_number, city, zip, country_code, source)
       VALUES ('Apex Advisory Services Ltd', 'NI654321', 'Belfast', 'BT1 1AA', 'GB', 'companies_house')`
    );
    const wc6 = await db.insertReturningId(
      `INSERT INTO website_candidates (company_id, website_url, normalized_domain, discovery_source, discovery_confidence, verification_status, source_result_url)
       VALUES (?, 'https://apexadvisory.co.uk', 'apexadvisory.co.uk', 'tavily', 0.88, 'needs_review', 'https://apexadvisory.co.uk')`,
      [c6]
    );

    // 7. Parked domain + 8. HTTP failure / robots disallow
    const c7 = await db.insertReturningId(
      `INSERT INTO businesses (name, registration_number, country_code, source)
       VALUES ('Parked Ventures Ltd', 'NI777777', 'GB', 'companies_house')`
    );
    const wc7 = await db.insertReturningId(
      `INSERT INTO website_candidates (company_id, website_url, normalized_domain, discovery_source, discovery_confidence, verification_status)
       VALUES (?, 'https://parkedventures.co.uk', 'parkedventures.co.uk', 'tavily', 0.70, 'needs_review')`,
      [c7]
    );
    const wc8 = await db.insertReturningId(
      `INSERT INTO website_candidates (company_id, website_url, normalized_domain, discovery_source, discovery_confidence, verification_status)
       VALUES (?, 'https://blockedsite.co.uk', 'blockedsite.co.uk', 'tavily', 0.60, 'needs_review')`,
      [c7]
    );

    const mockFetcher: HttpFetcher = async (url) => {
      if (url.endsWith('/robots.txt')) {
        if (url.includes('blockedsite.co.uk')) {
          return { status: 200, headers: {}, body: 'User-agent: *\nDisallow: /' };
        }
        return { status: 404, headers: {}, body: '' };
      }
      if (url.includes('crownoverseas.co.uk')) {
        return {
          status: 200,
          headers: {},
          body: `<html><head><title>Crown Overseas Services Limited - Industrial Electrical Manufacturing</title></head>
                 <body><h1>Crown Overseas Services Limited</h1>
                 <p>Industrial equipment and electrical manufacturing components in Belfast.</p>
                 <p>Email: <a href="mailto:info@crownoverseas.co.uk">info@crownoverseas.co.uk</a> Tel: <a href="tel:+442890123456">028 9012 3456</a></p>
                 <footer>Crown Overseas Services Limited. Company Registration No: NI019095. Unit 12 Graham Industrial Park, Belfast BT3 9JP.</footer></body></html>`
        };
      }
      if (url.includes('northshoreengineering.co.uk')) {
        return {
          status: 200,
          headers: {},
          body: `<html><head><title>Northshore Engineering UK</title></head>
                 <body><p>Northshore Engineering is trading as Northshore Precision Group Limited.</p>
                 <p>Registered in Northern Ireland. Company Number: 09123456. 10 Dock Road, Lisburn, BT27 4SP.</p>
                 <a href="mailto:hello@northshoreengineering.co.uk">hello@northshoreengineering.co.uk</a>
                 <a href="tel:+442892601111">028 9260 1111</a></body></html>`
        };
      }
      if (url.includes('alder-investment.co.uk')) {
        return {
          status: 200,
          headers: {},
          body: `<html><head><title>Alder Management Investment Services UK</title><meta name="description" content="UK capital and asset management advisory"></head>
                 <body><h1>Alder Management</h1><p>Operating in Newry, Northern Ireland, United Kingdom.</p>
                 <a href="mailto:enquiries@alder-investment.co.uk">enquiries@alder-investment.co.uk</a>
                 <a href="tel:+442830123456">028 3012 3456</a></body></html>`
        };
      }
      if (url.includes('abtproducts.com')) {
        return {
          status: 200,
          headers: {},
          body: `<html><head><title>ABT Products Co., Ltd - California &amp; Kunshan China</title></head>
                 <body><p>ABT Products manufacturing in California, USA and Kunshan, China.</p></body></html>`
        };
      }
      if (url.includes('apexadvisory.co.uk')) {
        return {
          status: 200,
          headers: {},
          body: `<html><head><title>Apex Advisory Services Ltd</title></head>
                 <body><p>Company Registration Number: 09998888. Registered in England and Wales.</p></body></html>`
        };
      }
      if (url.includes('parkedventures.co.uk')) {
        return {
          status: 200,
          headers: {},
          body: `<html><head><title>parkedventures.co.uk</title></head><body><p>This domain is for sale on Sedo domain parking.</p></body></html>`
        };
      }
      return { status: 404, headers: {}, body: '' };
    };

    const result = await verifyWebsiteCandidates(db, {
      limit: 20,
      applyAutoDecisions: true, // Must still NOT apply because auto_verify_candidates = 0!
      httpFetcher: mockFetcher,
      delayMsPerDomain: 0
    });

    assert.equal(result.processed, 8);
    assert.equal(result.autoApprovedApplied, 0);
    assert.equal(result.rejectApplied, 0);

    const byId = new Map(result.items.map((i) => [i.candidateId, i]));

    // 1. Exact legal + reg + postcode -> 100 & auto_approve_recommended (kept needs_review in DB)
    const r1 = byId.get(wc1)!;
    assert.ok((r1.score ?? 0) >= 85 && (r1.score ?? 0) <= 100);
    assert.equal(r1.recommendedDecision, 'auto_approve_recommended');
    assert.equal(r1.hasStrongIdentityEvidence, true);
    const dbC1 = await db.get<any>(`SELECT website FROM businesses WHERE id = ?`, [c1]);
    assert.equal(dbC1.website, null); // Not overwritten because autoVerifyEnabled is false

    // 2. Trading/subsidiary evidence -> auto_approve_recommended
    const r2 = byId.get(wc2)!;
    assert.ok((r2.score ?? 0) >= 85);
    assert.equal(r2.recommendedDecision, 'auto_approve_recommended');

    // 3. Missing reg/postcode treated as neutral -> manual_review (60-84) or < 85 (never auto-approved)
    const r3 = byId.get(wc3)!;
    assert.equal(r3.recommendedDecision, 'manual_review');
    assert.ok((r3.score ?? 0) >= 60 && (r3.score ?? 0) < 85);
    assert.ok(r3.missingNeutral.includes('registration_number_not_displayed_on_website'));

    // 4. High Tavily score + foreign acronym collision -> reject_recommended
    const r4 = byId.get(wc4)!;
    assert.equal(r4.recommendedDecision, 'reject_recommended');
    assert.ok((r4.score ?? 0) < 60);

    // 5. Third-party registry -> reject_recommended
    const r5 = byId.get(wc5)!;
    assert.equal(r5.recommendedDecision, 'reject_recommended');
    assert.equal(r5.isThirdPartyOrParked, true);

    // 6. Contradictory registration number -> reject_recommended
    const r6 = byId.get(wc6)!;
    assert.equal(r6.recommendedDecision, 'reject_recommended');
    assert.ok(r6.contradictions.some((c) => c.includes('09998888')));

    // 7. Parked domain -> reject_recommended
    const r7 = byId.get(wc7)!;
    assert.equal(r7.recommendedDecision, 'reject_recommended');
    assert.equal(r7.isThirdPartyOrParked, true);

    // 8. Robots disallow -> verification_failed
    const r8 = byId.get(wc8)!;
    assert.equal(r8.recommendedDecision, 'verification_failed');
    assert.match(r8.errorMessage || '', /robots\.txt/i);

    // Bulk approve approves ONLY wc1 and wc2 (passes all auto_approve_recommended rules), never wc3/wc4/wc5/wc6/wc7/wc8
    const bulk = await bulkApproveVerifiedCandidates(db);
    assert.equal(bulk.approved, 2);
    assert.deepEqual(bulk.approvedCandidateIds.sort((a, b) => a - b), [wc1, wc2].sort((a, b) => a - b));

    // Existing confirmed website protection prevents overwrite without explicit authorizeOverwrite
    const duplicateExtraCand = await db.insertReturningId(
      `INSERT INTO website_candidates (company_id, website_url, normalized_domain, discovery_source, discovery_confidence, verification_status, verification_score, recommended_decision, verification_explanation_json)
       VALUES (?, 'https://crown-other.co.uk', 'crown-other.co.uk', 'tavily', 0.90, 'needs_review', 92, 'auto_approve_recommended', '{"hasStrongIdentityEvidence":true,"independentDomainOwnership":true,"domainClassification":"official_website","isThirdPartyOrParked":false,"contradictions":[]}')`,
      [c1]
    );
    await assert.rejects(
      () => resolveWebsiteCandidate(db, duplicateExtraCand, 'approve', 'operator', false),
      /already has a confirmed website/i
    );
    const bulkSkip = await bulkApproveVerifiedCandidates(db, { candidateIds: [duplicateExtraCand] });
    assert.equal(bulkSkip.approved, 0);
    assert.equal(bulkSkip.skippedExistingWebsite, 1);

    const summary = await getVerificationSummary(db);
    assert.equal(summary.confirmedTotal, 2);
    assert.equal(summary.recommendedRejectionsCount, 4);
    assert.equal(summary.manualReviewCount, 1);
    assert.equal(summary.verificationFailedCount, 1);
  } finally {
    await closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Verifier.2: Auto-Verify API toggle defaults disabled and enables automatic approval only when explicitly switched on', async () => {
  const tmpDir = makeTempDir('tia-verify-2-');
  const dbPath = path.join(tmpDir, 'verify2.db');
  let srv: http.Server | null = null;

  try {
    const db = await initializeDb(dbPath);
    srv = app.listen(0);
    const port = (srv.address() as any).port;
    const base = `http://127.0.0.1:${port}`;

    const summaryRes = await fetch(`${base}/api/discovery/candidates/verification-summary`);
    assert.equal(summaryRes.status, 200);
    const sumJson: any = await summaryRes.json();
    assert.equal(sumJson.autoVerifyEnabled, false);

    // Toggle Automatic Verification ON
    const patchRes = await fetch(`${base}/api/discovery/verification/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ autoVerifyEnabled: true })
    });
    assert.equal(patchRes.status, 200);
    const patchJson: any = await patchRes.json();
    assert.equal(patchJson.autoVerifyEnabled, true);

    const compId = await db.insertReturningId(
      `INSERT INTO businesses (name, registration_number, zip, city, country_code, source)
       VALUES ('Harbour Marine Services Ltd', 'NI112233', 'BT1 1XY', 'Belfast', 'GB', 'companies_house')`
    );
    await db.insertReturningId(
      `INSERT INTO website_candidates (company_id, website_url, normalized_domain, discovery_source, discovery_confidence, verification_status)
       VALUES (?, 'https://harbourmarine.co.uk', 'harbourmarine.co.uk', 'tavily', 0.85, 'needs_review')`,
      [compId]
    );

    const mockFetcher: HttpFetcher = async (url) => {
      if (url.endsWith('/robots.txt')) return { status: 404, headers: {}, body: '' };
      return {
        status: 200,
        headers: {},
        body: `<html><head><title>Harbour Marine Services Ltd</title></head>
               <body><footer>Harbour Marine Services Ltd | Reg No: NI112233 | Belfast BT1 1XY</footer>
               <a href="mailto:info@harbourmarine.co.uk">info@harbourmarine.co.uk</a>
               <a href="tel:+442890999888">028 9099 9888</a></body></html>`
      };
    };

    const runAuto = await verifyWebsiteCandidates(db, {
      applyAutoDecisions: true,
      httpFetcher: mockFetcher,
      delayMsPerDomain: 0
    });
    assert.equal(runAuto.autoApprovedApplied, 1);

    const updatedBiz = await db.get<any>(`SELECT website, website_discovery_status FROM businesses WHERE id = ?`, [compId]);
    assert.equal(updatedBiz.website, 'https://harbourmarine.co.uk');
    assert.equal(updatedBiz.website_discovery_status, 'confirmed');

    // Verify unverified filter & cache-control no-store on SPA root
    const extraComp = await db.insertReturningId(
      `INSERT INTO businesses (name, registration_number, country_code, source)
       VALUES ('Unverified Fresh Ltd', 'NI445566', 'GB', 'companies_house')`
    );
    await db.insertReturningId(
      `INSERT INTO website_candidates (company_id, website_url, normalized_domain, discovery_source, discovery_confidence, verification_status)
       VALUES (?, 'https://unverifiedfresh.co.uk', 'unverifiedfresh.co.uk', 'tavily', 0.77, 'needs_review')`,
      [extraComp]
    );
    const unvRes = await fetch(`${base}/api/discovery/candidates?status=needs_review&recommendedDecision=unverified&page=1&pageSize=10`);
    assert.equal(unvRes.status, 200);
    const unvJson: any = await unvRes.json();
    assert.equal(unvJson.total, 1);
    assert.equal(unvJson.items[0].normalized_domain, 'unverifiedfresh.co.uk');

    const rootRes = await fetch(`${base}/`);
    assert.ok((rootRes.headers.get('cache-control') || '').includes('no-store'));

    // Toggle back OFF cleanly
    await setAutoVerifySetting(db, false);
    assert.equal(await getAutoVerifySetting(db), false);
  } finally {
    if (srv) await new Promise<void>((r) => srv!.close(() => r()));
    await closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Verifier.3: Directory/registry false-positive safeguards, no-reg qualification, similar names, and CAPTCHA handling', async () => {
  const tmpDir = makeTempDir('tia-verify-3-');
  const dbPath = path.join(tmpDir, 'verify3.db');

  try {
    const db = await initializeDb(dbPath);

    // Case A: Exact reg # + legal name + postcode on jars.lt and businessnetwork.co.uk -> MUST reject_recommended
    const tinonino = await db.insertReturningId(
      `INSERT INTO businesses (name, registration_number, address, city, zip, country_code, source)
       VALUES ('TINONINO LTD.', '10718325', '45 Stockbreach Road', 'London', 'AL10 0BB', 'GB', 'companies_house')`
    );
    const jarsCand = await db.insertReturningId(
      `INSERT INTO website_candidates (company_id, website_url, normalized_domain, discovery_source, discovery_confidence, verification_status)
       VALUES (?, 'https://jars.lt/ru/company/uk/10718325-tinonino-ltd', 'jars.lt', 'tavily', 0.85, 'needs_review')`,
      [tinonino]
    );

    const allRound = await db.insertReturningId(
      `INSERT INTO businesses (name, registration_number, address, city, zip, country_code, sic_codes, source)
       VALUES ('ALL ROUND BUILDING LIMITED', '10358975', 'Sidcup', 'London', 'DA15 8DJ', 'GB', '41202', 'companies_house')`
    );
    const bnCand = await db.insertReturningId(
      `INSERT INTO website_candidates (company_id, website_url, normalized_domain, discovery_source, discovery_confidence, verification_status)
       VALUES (?, 'https://businessnetwork.co.uk/company/10358975', 'businessnetwork.co.uk', 'tavily', 0.85, 'needs_review')`,
      [allRound]
    );

    // Case B: Unseen/arbitrary third-party registry mirror with exact reg # + postcode + legal name -> MUST reject_recommended
    const unseenCand = await db.insertReturningId(
      `INSERT INTO website_candidates (company_id, website_url, normalized_domain, discovery_source, discovery_confidence, verification_status)
       VALUES (?, 'https://unseen-uk-mirror.example/company/10358975', 'unseen-uk-mirror.example', 'tavily', 0.90, 'needs_review')`,
      [allRound]
    );

    // Case C: Genuine company website WITHOUT published registration number -> MUST still qualify (>= 85 auto_approve_recommended)
    const oakwood = await db.insertReturningId(
      `INSERT INTO businesses (name, registration_number, address, city, zip, country_code, sic_codes, source)
       VALUES ('OAKWOOD BAKERY LIMITED', '12345678', '14 High Street', 'Bristol', 'BS1 2AA', 'GB', '56101', 'companies_house')`
    );
    const oakwoodCand = await db.insertReturningId(
      `INSERT INTO website_candidates (company_id, website_url, normalized_domain, discovery_source, discovery_confidence, verification_status)
       VALUES (?, 'https://oakwoodbakery.co.uk', 'oakwoodbakery.co.uk', 'tavily', 0.70, 'needs_review')`,
      [oakwood]
    );

    // Case D: Similar company name without identity evidence -> CANNOT auto-approve
    const brightPath = await db.insertReturningId(
      `INSERT INTO businesses (name, registration_number, city, zip, country_code, source)
       VALUES ('BRIGHTPATH ADVISORY LIMITED', '11998877', 'Leeds', 'LS1 4DY', 'GB', 'companies_house')`
    );
    const similarCand = await db.insertReturningId(
      `INSERT INTO website_candidates (company_id, website_url, normalized_domain, discovery_source, discovery_confidence, verification_status)
       VALUES (?, 'https://brightpathsolutions.co.uk', 'brightpathsolutions.co.uk', 'tavily', 0.88, 'needs_review')`,
      [brightPath]
    );

    // Case E: CAPTCHA gate -> verification_failed
    const captchaCand = await db.insertReturningId(
      `INSERT INTO website_candidates (company_id, website_url, normalized_domain, discovery_source, discovery_confidence, verification_status)
       VALUES (?, 'https://captchagated.co.uk', 'captchagated.co.uk', 'tavily', 0.75, 'needs_review')`,
      [brightPath]
    );

    const mockFetcher: HttpFetcher = async (url) => {
      if (url.endsWith('/robots.txt')) return { status: 404, headers: {}, body: '' };
      if (url.includes('unseen-uk-mirror.example')) {
        return {
          status: 200,
          headers: {},
          body: `<html><head><title>ALL ROUND BUILDING LIMITED | Company Profile | Unseen Mirror</title></head>
                 <body><h1>ALL ROUND BUILDING LIMITED (10358975)</h1>
                 <p>Incorporation Date: 2016. Active Private Limited Company. Filing history &amp; confirmation statement.</p>
                 <p>Registered at DA15 8DJ. Contact: support@unseen-uk-mirror.example Tel: +442071112222</p></body></html>`
        };
      }
      if (url.includes('oakwoodbakery.co.uk')) {
        return {
          status: 200,
          headers: {},
          body: `<html><head><title>Oakwood Bakery Limited — Artisan Bakery &amp; Cafe</title>
                 <meta name="description" content="Fresh bakery and restaurant in Bristol UK."></head>
                 <body><h1>Oakwood Bakery Limited</h1>
                 <p>Visit us at 14 High Street, Bristol BS1 2AA.</p>
                 <a href="mailto:hello@oakwoodbakery.co.uk">hello@oakwoodbakery.co.uk</a>
                 <a href="tel:+441174960123">0117 496 0123</a></body></html>`
        };
      }
      if (url.includes('brightpathsolutions.co.uk')) {
        return {
          status: 200,
          headers: {},
          body: `<html><head><title>Brightpath Software Solutions</title></head>
                 <body><h1>Brightpath Digital Tools</h1><p>Cloud software platform in Manchester.</p></body></html>`
        };
      }
      if (url.includes('captchagated.co.uk')) {
        return {
          status: 200,
          headers: {},
          body: `<html><body><div class="cf-turnstile">Verify you are human</div></body></html>`
        };
      }
      return { status: 404, headers: {}, body: '' };
    };

    const res = await verifyWebsiteCandidates(db, {
      limit: 10,
      applyAutoDecisions: false,
      httpFetcher: mockFetcher,
      delayMsPerDomain: 0
    });
    const byId = new Map(res.items.map((i) => [i.candidateId, i]));

    // A: Known directories rejected
    const rJars = byId.get(jarsCand)!;
    assert.equal(rJars.recommendedDecision, 'reject_recommended');
    assert.equal(rJars.domainClassification, 'directory_or_registry');
    assert.ok((rJars.score ?? 100) < 60);

    const rBn = byId.get(bnCand)!;
    assert.equal(rBn.recommendedDecision, 'reject_recommended');
    assert.equal(rBn.domainClassification, 'directory_or_registry');
    assert.ok((rBn.score ?? 100) < 60);

    // B: Unseen registry mirror rejected
    const rUnseen = byId.get(unseenCand)!;
    assert.equal(rUnseen.recommendedDecision, 'reject_recommended');
    assert.equal(rUnseen.domainClassification, 'directory_or_registry');
    assert.equal(rUnseen.independentDomainOwnership, false);

    // C: Genuine company site WITHOUT reg # still qualifies >= 85
    const rOak = byId.get(oakwoodCand)!;
    assert.equal(rOak.recommendedDecision, 'auto_approve_recommended');
    assert.equal(rOak.domainClassification, 'official_website');
    assert.equal(rOak.independentDomainOwnership, true);
    assert.ok((rOak.score ?? 0) >= 85);

    // D: Similar name without identity/ownership cannot auto-approve
    const rSim = byId.get(similarCand)!;
    assert.notEqual(rSim.recommendedDecision, 'auto_approve_recommended');
    assert.ok((rSim.score ?? 100) < 85);

    // E: CAPTCHA gate flagged verification_failed
    const rCap = byId.get(captchaCand)!;
    assert.equal(rCap.recommendedDecision, 'verification_failed');
    assert.match(rCap.errorMessage || '', /CAPTCHA/i);
  } finally {
    await closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

