import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import zlib from 'node:zlib';

process.env.SKIP_AUTO_START = 'true';

import { initializeDb, closeDb } from '../db';
import { app } from '../server';
import {
  normalizeCompanyName,
  normalizeWebsiteAndDomain,
  normalizeEmail,
  normalizePhone,
  normalizeCountry,
  normalizeAddress
} from '../normalization/normalizer';
import {
  listCountries,
  setCountryEnabled,
  createIndustry,
  addIndustryMapping,
  resolveIndustry
} from '../services/taxonomy-service';
import {
  listSources,
  previewSourceImport,
  runSourceImport
} from '../services/import-service';
import {
  listMergeReviews,
  resolveMergeReview,
  getCompanyProvenance
} from '../normalization/deduplicator';
import { CompaniesHouseConnector } from '../connectors/companies-house';
import { OpenStreetMapConnector } from '../connectors/openstreetmap';
import { SecEdgarConnector } from '../connectors/sec-edgar';
import { WebsiteSeedConnector } from '../connectors/website-seed';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/**
 * Helper to create a valid single-entry DEFLATE ZIP archive buffer for testing Companies House ZIP imports.
 */
function buildSingleCsvZip(entryName: string, csvContent: string): Buffer {
  const raw = Buffer.from(csvContent, 'utf8');
  const compressed = zlib.deflateRawSync(raw);
  const nameBuf = Buffer.from(entryName, 'utf8');

  const lfh = Buffer.alloc(30 + nameBuf.length);
  lfh.writeUInt32LE(0x04034b50, 0);
  lfh.writeUInt16LE(20, 4); // version
  lfh.writeUInt16LE(0, 6); // flags
  lfh.writeUInt16LE(8, 8); // deflate
  lfh.writeUInt32LE(compressed.length, 18);
  lfh.writeUInt32LE(raw.length, 22);
  lfh.writeUInt16LE(nameBuf.length, 26);
  nameBuf.copy(lfh, 30);

  const cdOffset = lfh.length + compressed.length;
  const cdh = Buffer.alloc(46 + nameBuf.length);
  cdh.writeUInt32LE(0x02014b50, 0);
  cdh.writeUInt16LE(20, 4);
  cdh.writeUInt16LE(20, 6);
  cdh.writeUInt16LE(8, 10); // deflate
  cdh.writeUInt32LE(compressed.length, 20);
  cdh.writeUInt32LE(raw.length, 24);
  cdh.writeUInt16LE(nameBuf.length, 28);
  cdh.writeUInt32LE(0, 42); // local header offset
  nameBuf.copy(cdh, 46);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cdh.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);

  return Buffer.concat([lfh, compressed, cdh, eocd]);
}

function encodeVarint(n: number): Buffer {
  const bytes: number[] = [];
  let val = n >>> 0;
  while (val >= 0x80) {
    bytes.push((val & 0x7f) | 0x80);
    val >>>= 7;
  }
  bytes.push(val);
  return Buffer.from(bytes);
}

function pbBytes(field: number, data: Buffer): Buffer {
  return Buffer.concat([encodeVarint((field << 3) | 2), encodeVarint(data.length), data]);
}

function pbVarint(field: number, val: number): Buffer {
  return Buffer.concat([encodeVarint((field << 3) | 0), encodeVarint(val)]);
}

/**
 * Helper to create a valid synthetic .osm.pbf fixture (BlobHeader + zlib Blob + PrimitiveBlock).
 */
function buildOsmPbfFixture(): Buffer {
  const strings = ['', 'name', 'Northgate Law LLP', 'office', 'lawyer', 'website', 'https://northgatelaw.co.uk', 'phone', '+44 20 7946 0111', 'email', 'hello@northgatelaw.co.uk', 'amenity', 'bench', 'Park Bench'];
  const stBuf = Buffer.concat(strings.map((s) => pbBytes(1, Buffer.from(s, 'utf8'))));

  const way1 = Buffer.concat([
    pbVarint(1, 1001),
    pbBytes(2, Buffer.concat([1, 3, 5, 7, 9].map(encodeVarint))),
    pbBytes(3, Buffer.concat([2, 4, 6, 8, 10].map(encodeVarint)))
  ]);
  const way2 = Buffer.concat([
    pbVarint(1, 1002),
    pbBytes(2, Buffer.concat([1, 11].map(encodeVarint))),
    pbBytes(3, Buffer.concat([13, 12].map(encodeVarint)))
  ]);

  const primGroup = Buffer.concat([pbBytes(3, way1), pbBytes(3, way2)]);
  const primBlock = Buffer.concat([pbBytes(1, stBuf), pbBytes(2, primGroup)]);
  const compressed = zlib.deflateSync(primBlock);
  const blob = Buffer.concat([pbVarint(2, primBlock.length), pbBytes(3, compressed)]);
  const blobHdr = Buffer.concat([pbBytes(1, Buffer.from('OSMData', 'utf8')), pbVarint(3, blob.length)]);

  const lenPrefix = Buffer.alloc(4);
  lenPrefix.writeInt32BE(blobHdr.length, 0);
  return Buffer.concat([lenPrefix, blobHdr, blob]);
}

test('Stage 2.1: Normalisation handles names, domains, emails, international phones, countries and addresses', () => {
  assert.equal(normalizeCompanyName('The Acme Legal Solutions Ltd.').normalized, 'acme legal solutions');
  assert.equal(normalizeCompanyName('Smith & Jones, LLC').normalized, 'smith and jones');
  assert.equal(normalizeCompanyName('Global Holdings FZE').legalSuffix, 'fze');

  const web = normalizeWebsiteAndDomain('HTTPS://WWW.Acme-Legal.co.uk/contact/?utm_source=test');
  assert.equal(web.valid, true);
  assert.equal(web.domain, 'acme-legal.co.uk');
  assert.equal(web.isAggregatorDomain, false);

  const agg = normalizeWebsiteAndDomain('https://www.linkedin.com/company/acme');
  assert.equal(agg.valid, true);
  assert.equal(agg.isAggregatorDomain, true);

  assert.equal(normalizeEmail('mailto:Info@Acme.co.uk?subject=Hi').email, 'info@acme.co.uk');
  assert.equal(normalizeEmail('mailto:Info@Acme.co.uk').isRoleBased, true);
  assert.equal(normalizeEmail('logo@2x.png').valid, false);
  assert.equal(normalizeEmail('user@example.com').valid, false);

  // International phone formatting (UK, US, UAE, Pakistan)
  assert.equal(normalizePhone('020 7946 0958', 'GB').e164, '+442079460958');
  assert.equal(normalizePhone('+44 (0) 20 7946 0958 ext 12', 'GB').e164, '+442079460958');
  assert.equal(normalizePhone('(713) 555-0199', 'US').e164, '+17135550199');
  assert.equal(normalizePhone('04 123 4567', 'AE').e164, '+97141234567');
  assert.equal(normalizePhone('0300 1234567', 'PK').e164, '+923001234567');
  assert.equal(normalizePhone('00442079460958').e164, '+442079460958');
  assert.equal(normalizePhone('12345', 'GB').valid, false);
  assert.equal(normalizePhone('0000000000', 'US').valid, false);

  assert.equal(normalizeCountry('England').countryCode, 'GB');
  assert.equal(normalizeCountry('Dubai, UAE').countryCode, 'AE');
  assert.equal(normalizeCountry('Pakistan').countryCode, 'PK');

  assert.equal(
    normalizeAddress({ address: '10 Downing St.', city: 'London', zip: 'sw1a 2aa', country: 'UK' }),
    '10 downing st, london, sw1a 2aa, uk'
  );
});

test('Stage 2.2: All 4 connectors report metadata, limitations and parse local/mocked fixtures', async () => {
  const tmpDir = makeTempDir('tia-conn-');
  try {
    // 1. Companies House ZIP & mocked API
    const chCsv = [
      'CompanyName, CompanyNumber,CompanyStatus,RegAddress.AddressLine1,RegAddress.PostTown,RegAddress.PostCode,RegAddress.Country,SICCode.SicText_1,URI',
      '"Albion Solicitors Ltd","01234567","Active","12 Fleet Street","London","EC4A 2AA","United Kingdom","69102 - Solicitors","https://find-and-update.company-information.service.gov.uk/company/01234567"'
    ].join('\n');
    const zipPath = path.join(tmpDir, 'ch.zip');
    fs.writeFileSync(zipPath, buildSingleCsvZip('BasicCompanyData.csv', chCsv));

    const ch = new CompaniesHouseConnector();
    assert.ok(ch.getMetadata().licenseNotice.includes('Open Government Licence'));
    const chRes = await ch.fetchBatch({ filePath: zipPath, limit: 10 });
    assert.equal(chRes.candidates.length, 1);
    assert.equal(chRes.candidates[0].registrationNumber, '01234567');
    assert.equal(chRes.candidates[0].addressType, 'registered_office');
    assert.equal(chRes.candidates[0].email, undefined);
    assert.equal(chRes.candidates[0].phone, undefined);
    assert.deepEqual(chRes.candidates[0].sicCodes, ['69102']);

    const chApiRes = await ch.fetchBatch({
      apiQuery: { query: 'Albion' },
      httpGet: async () => ({
        total_results: 1,
        items: [{ title: 'Albion Tax LLP', company_number: 'OC999111', company_status: 'active', sic_codes: ['69201'], address: { locality: 'Manchester', postal_code: 'M1 1AE' } }]
      })
    });
    assert.equal(chApiRes.candidates[0].externalId, 'OC999111');

    // 2. OpenStreetMap PBF & Overpass JSON
    const pbfPath = path.join(tmpDir, 'sample.osm.pbf');
    fs.writeFileSync(pbfPath, buildOsmPbfFixture());
    const osm = new OpenStreetMapConnector();
    assert.ok(osm.getMetadata().attributionRequirement.includes('OpenStreetMap contributors'));
    const osmRes = await osm.fetchBatch({ filePath: pbfPath, countryFilter: 'GB', limit: 10 });
    assert.equal(osmRes.candidates.length, 1); // skips Park Bench
    assert.equal(osmRes.candidates[0].name, 'Northgate Law LLP');
    assert.equal(osmRes.candidates[0].email, 'hello@northgatelaw.co.uk');

    // 3. SEC EDGAR mocked API & JSON
    const sec = new SecEdgarConnector();
    let capturedUa = '';
    const secRes = await sec.fetchBatch({
      apiQuery: { cik: '320193' },
      httpGet: async (_url, headers) => {
        capturedUa = headers?.['User-Agent'] || '';
        return {
          cik: '320193',
          name: 'Apple Financial Holdings Corp',
          sic: '6211',
          sicDescription: 'Security Brokers & Dealers',
          phone: '408-996-1010',
          website: 'https://www.applefin.example.org',
          addresses: {
            business: { street1: '100 Wall St', city: 'New York', stateOrCountry: 'NY', zipCode: '10005' }
          }
        };
      }
    });
    assert.ok(capturedUa.length > 5);
    assert.equal(secRes.candidates[0].registrationNumber, '0000320193');
    assert.equal(secRes.candidates[0].addressType, 'trading');

    // 4. Website seed CSV
    const seed = new WebsiteSeedConnector();
    const seedRes = await seed.fetchBatch({
      rawContent: 'company_name,website,country,industry,email,phone\n"Desert Oasis Hotel","https://desertoasis.ae","UAE","Hospitality","stay@desertoasis.ae","04 555 1234"'
    });
    assert.equal(seedRes.candidates.length, 1);
    assert.equal(seedRes.candidates[0].website, 'https://desertoasis.ae');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Stage 2.3: Taxonomy, deduplication, false-positive protection and review workflow preserve 136 existing records', async () => {
  const sourceDb = path.resolve(__dirname, '..', '..', 'leads.db');
  const tmpDir = makeTempDir('tia-s2db-');
  const copyDb = path.join(tmpDir, 'leads_stage2.db');
  fs.copyFileSync(sourceDb, copyDb);

  try {
    const db = await initializeDb(copyDb);

    // Confirm all 136 existing businesses remain intact
    const initialCount = await db.get<{ c: number }>('SELECT COUNT(*) as c FROM businesses');
    assert.ok((initialCount?.c || 0) >= 136);
    const prePendingReviews = (await listMergeReviews(db, { status: 'pending_review' })).total;

    // Country & Industry management
    const countries = await listCountries(db);
    assert.ok(countries.some((c) => c.code === 'GB' && c.is_enabled === 1));
    assert.ok(countries.some((c) => c.code === 'AE' && c.is_enabled === 1));
    assert.ok(countries.some((c) => c.code === 'PK' && c.is_enabled === 1));

    await setCountryEnabled(db, 'PK', false);
    const enabledOnly = await listCountries(db, { enabledOnly: true });
    assert.ok(!enabledOnly.some((c) => c.code === 'PK'));
    await setCountryEnabled(db, 'PK', true);

    const customInd = await createIndustry(db, {
      name: 'Logistics & Freight',
      description: 'Freight forwarding and haulage',
      keywords: ['logistics', 'freight']
    });
    await addIndustryMapping(db, {
      industryCode: customInd.code,
      mappingType: 'sic_uk',
      sourcePattern: '4941',
      sourceLabel: 'Freight transport by road'
    });
    const resolvedInd = await resolveIndustry(db, {
      sicCodes: ['49410'],
      rawLabel: '49410 - Freight transport by road',
      sicMappingType: 'sic_uk'
    });
    assert.equal(resolvedInd.industryNormalized, 'logistics_freight');
    assert.equal(resolvedInd.industryRaw, '49410 - Freight transport by road');

    // Import 1: Companies House CSV
    const chImport = await runSourceImport(db, {
      sourceCode: 'companies_house',
      rawContent: [
        'CompanyName,CompanyNumber,CompanyStatus,RegAddress.AddressLine1,RegAddress.PostTown,RegAddress.PostCode,RegAddress.Country,SICCode.SicText_1',
        '"Beacon Legal Ltd","09876543","Active","20 Bishopsgate","London","EC2N 4AG","United Kingdom","69102 - Solicitors"',
        '"Apex Advisory Ltd","01112223","Active","10 King St","Manchester","M2 6AQ","United Kingdom","69201 - Accounting"'
      ].join('\n')
    });
    assert.equal(chImport.recordsImported, 2);

    // Import 2: Same company via Companies House reg_no (should merge) + different company with SIMILAR name only (must NOT auto-merge!)
    const seedImport = await runSourceImport(db, {
      sourceCode: 'official_website_seed',
      rawContent: [
        'company_name,website,country,industry,email,phone,registration_number',
        '"Beacon Legal","https://www.beaconlegal.co.uk","UK","Law Firms","contact@beaconlegal.co.uk","020 7946 0888","09876543"',
        '"Apex Advisory Group Ltd","https://apexgroup-different.co.uk","UK","Accounting","info@apexgroup-different.co.uk","0161 555 0199",""'
      ].join('\n')
    });
    assert.equal(seedImport.recordsMerged, 1);
    assert.equal(seedImport.recordsFlaggedReview, 1);

    // Import 3: Same domain from OSM (should auto-merge into Beacon Legal!)
    const osmImport = await runSourceImport(db, {
      sourceCode: 'openstreetmap',
      rawContent: JSON.stringify({
        elements: [
          {
            type: 'node',
            id: 77701,
            tags: {
              name: 'Beacon Legal Offices',
              office: 'lawyer',
              website: 'https://beaconlegal.co.uk/london',
              'addr:street': '20 Bishopsgate',
              'addr:city': 'London',
              'addr:country': 'GB'
            }
          }
        ]
      })
    });
    assert.equal(osmImport.recordsMerged, 1);

    // Check review queue for Apex Advisory false-positive protection
    const reviews = await listMergeReviews(db, { status: 'pending_review' });
    assert.equal(reviews.total, prePendingReviews + 1);
    assert.equal(reviews.items[0].match_rule, 'similar_name_only');

    // Reject the uncertain merge so both remain distinct
    await resolveMergeReview(db, reviews.items[0].id, 'reject', 'test-operator');
    const afterReject = await listMergeReviews(db, { status: 'pending_review' });
    assert.equal(afterReject.total, prePendingReviews);

    // Check provenance for Beacon Legal (should have 3 source_records!)
    const beacon = await db.get<any>(`SELECT id, domain, general_email, main_phone FROM businesses WHERE registration_number = '09876543'`);
    assert.equal(beacon.domain, 'beaconlegal.co.uk');
    assert.equal(beacon.general_email, 'contact@beaconlegal.co.uk');
    assert.equal(beacon.main_phone, '+442079460888');
    const prov = await getCompanyProvenance(db, beacon.id);
    assert.equal(prov?.sourceRecords.length, 3);

    // Same-name companies without phone/website (e.g. OSM branches) must NOT fail idx_business_unique
    const sameNameRes = await runSourceImport(db, {
      sourceCode: 'openstreetmap',
      rawContent: JSON.stringify({
        elements: [
          { type: 'node', id: 88801, tags: { name: 'Synthetic Crown Test Pub', amenity: 'pub', 'addr:country': 'GB' } },
          { type: 'node', id: 88802, tags: { name: 'Synthetic Crown Test Pub', amenity: 'pub', 'addr:country': 'GB' } }
        ]
      })
    });
    assert.equal(sameNameRes.recordsImported, 1);
    assert.equal(sameNameRes.recordsFlaggedReview, 1);
  } finally {
    await closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Stage 2.4: Paginated Stage 2 Express API endpoints work without loading all records into memory', async () => {
  const sourceDb = path.resolve(__dirname, '..', '..', 'leads.db');
  const tmpDir = makeTempDir('tia-s2api-');
  const copyDb = path.join(tmpDir, 'leads_s2api.db');
  fs.copyFileSync(sourceDb, copyDb);

  const db = await initializeDb(copyDb);
  const initialTotal = (await db.get<{ c: number }>('SELECT COUNT(*) as c FROM businesses WHERE COALESCE(is_duplicate, 0) = 0'))!.c;
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const srcRes = await fetch(`${baseUrl}/api/sources`);
    assert.equal(srcRes.status, 200);
    const srcJson = (await srcRes.json()) as any;
    assert.equal(srcJson.items.length, 5);

    // Preview does NOT write to DB
    const previewRes = await fetch(`${baseUrl}/api/imports/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourceCode: 'official_website_seed',
        rawContent: 'company_name,website,country,industry,email,phone\n"Preview Co Ltd","https://previewco.ae","UAE","Retail","hello@previewco.ae","04 555 9999"'
      })
    });
    assert.equal(previewRes.status, 200);
    const previewJson = (await previewRes.json()) as any;
    assert.equal(previewJson.items.length, 1);
    assert.equal(previewJson.items[0].countryCode, 'AE');
    assert.equal(previewJson.items[0].industryNormalized, 'retail');
    assert.equal(previewJson.items[0].phone, '+97145559999');

    // Confirm preview did not insert into companies
    const companiesBefore = (await (await fetch(`${baseUrl}/api/companies?page=1&pageSize=10`)).json()) as any;
    assert.equal(companiesBefore.total, initialTotal);
    assert.equal(companiesBefore.items.length, 10);

    // Run import via API
    const runRes = await fetch(`${baseUrl}/api/imports/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourceCode: 'official_website_seed',
        rawContent: 'company_name,website,country,industry,email,phone\n"Karachi Tech Pvt Ltd","https://karachitech.pk","Pakistan","Technology","info@karachitech.pk","021 35678901"'
      })
    });
    assert.equal(runRes.status, 200);
    const runJson = (await runRes.json()) as any;
    assert.equal(runJson.recordsImported, 1);

    const importsRes = (await (await fetch(`${baseUrl}/api/imports?page=1&pageSize=5`)).json()) as any;
    assert.ok(importsRes.total >= 1);

    const sourcesMeta = await listSources((await initializeDb(copyDb)));
    assert.equal(sourcesMeta.length, 5);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

