import axios from 'axios';
import * as cheerio from 'cheerio';
import { Database, withDbTransaction } from '../db';
import {
  DEFAULT_CRAWLER_CONFIG,
  detectCaptchaOrLoginGate,
  DomainRateGate,
  fetchWithRetry,
  hasRestrictedExtension,
  HttpFetcher,
  isAllowedByRobots,
  isPermittedDomain,
  isRestrictedPath,
  normalizeCrawlUrl,
  ParsedRobots,
  parseRobotsTxt
} from '../crawler/controlled-crawler';
import { extractContactsFromHtml } from '../extraction/contact-extractor';
import {
  normalizeCompanyName,
  normalizeWebsiteAndDomain
} from '../normalization/normalizer';

export type VerificationDecision =
  | 'auto_approve_recommended'
  | 'manual_review'
  | 'reject_recommended'
  | 'verification_failed';

export interface VerificationScoreFactor {
  criterion: string;
  points: number;
  maxPoints: number;
  status: 'matched' | 'neutral_missing' | 'contradiction' | 'rejected_rule';
  detail: string;
}

export interface ExtractedSiteIdentity {
  pagesFetched: Array<{ url: string; status: number; title?: string }>;
  titles: string[];
  metaDescriptions: string[];
  legalNames: string[];
  tradingNameClaims: string[];
  registrationNumbers: string[];
  postcodes: string[];
  addresses: string[];
  emails: string[];
  phones: string[];
  countrySignals: string[];
  businessDescriptions: string[];
}

export interface CandidateVerificationOutcome {
  candidateId: number;
  companyId: number;
  companyName: string;
  websiteUrl: string;
  normalizedDomain: string;
  score: number | null;
  recommendedDecision: VerificationDecision;
  autoAppliedAction: 'none' | 'approved' | 'rejected' | 'skipped_existing_website';
  hasStrongIdentityEvidence: boolean;
  isThirdPartyOrParked: boolean;
  contradictions: string[];
  missingNeutral: string[];
  reasons: string[];
  breakdown: VerificationScoreFactor[];
  extractedIdentity: ExtractedSiteIdentity;
  errorMessage?: string;
  verifiedAt: string;
}

const DISALLOWED_VERIFICATION_DOMAINS = new Set([
  'formationdata.co.uk',
  'lpbacked.com',
  'gbrbusiness.com',
  'salezshark.com',
  'tendata.com',
  'propertypal.com',
  'lpgproperty.com',
  'discogs.com',
  'juno.co.uk',
  'companiesintheuk.co.uk',
  'companyinformation.uk',
  'ukcompanies.co.uk',
  'creditsafe.com',
  'duedil.com',
  'northdata.com',
  'kompass.com',
  'owler.com',
  'cbinsights.com',
  'pitchbook.com',
  'signalhire.com',
  'lusha.com',
  'companieshouse.gov.uk',
  'beta.companieshouse.gov.uk',
  'find-and-update.company-information.service.gov.uk',
  'newrychamber.com',
  'chambers.com',
  'ebay.co.uk',
  'ebay.com',
  'amazon.co.uk',
  'amazon.com'
]);

const GENERIC_COMPANY_TOKENS = new Set([
  'ltd', 'limited', 'llp', 'lp', 'plc', 'inc', 'corp', 'co', 'company',
  'group', 'holdings', 'holding', 'management', 'trade', 'trading',
  'commerce', 'commercial', 'services', 'service', 'solutions', 'solution',
  'properties', 'property', 'partnership', 'partners', 'capital', 'investment',
  'investments', 'developments', 'development', 'enterprises', 'enterprise',
  'uk', 'ni', 'gb', 'northern', 'ireland', 'road', 'street', 'park',
  'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'
]);

const SIC_KEYWORD_HINTS: Array<{ prefix: string; keywords: string[] }> = [
  { prefix: '27', keywords: ['electrical', 'manufacturing', 'equipment', 'industrial', 'components'] },
  { prefix: '41', keywords: ['construction', 'building', 'development', 'contractor'] },
  { prefix: '47', keywords: ['retail', 'shop', 'store', 'ecommerce'] },
  { prefix: '55', keywords: ['hotel', 'hospitality', 'accommodation'] },
  { prefix: '56', keywords: ['restaurant', 'cafe', 'catering', 'food'] },
  { prefix: '59', keywords: ['radio', 'broadcast', 'media', 'film', 'production', 'music'] },
  { prefix: '62', keywords: ['software', 'technology', 'it', 'digital', 'consulting'] },
  { prefix: '64', keywords: ['financial', 'finance', 'fund', 'investment', 'capital', 'lending'] },
  { prefix: '68', keywords: ['property', 'real estate', 'letting', 'estate', 'developments'] },
  { prefix: '69', keywords: ['legal', 'law', 'solicitor', 'accounting', 'accountant', 'tax', 'audit'] },
  { prefix: '70', keywords: ['management', 'consultancy', 'advisory', 'consulting'] }
];

// Active verification stop controller (single operator safety stop control)
let verificationRunActive = false;
let verificationStopRequested = false;

export function getVerificationRunState() {
  return {
    running: verificationRunActive,
    stopRequested: verificationStopRequested
  };
}

export function requestVerificationStop(): { running: boolean; stopRequested: boolean } {
  if (verificationRunActive) {
    verificationStopRequested = true;
  }
  return getVerificationRunState();
}

export async function getAutoVerifySetting(db: Database): Promise<boolean> {
  try {
    const row = await db.get<{ auto_verify_candidates?: number }>(
      `SELECT auto_verify_candidates FROM automation_settings WHERE id = 1`
    );
    return Number(row?.auto_verify_candidates || 0) === 1;
  } catch {
    return false;
  }
}

export async function setAutoVerifySetting(db: Database, enabled: boolean): Promise<{ autoVerifyEnabled: boolean }> {
  await db.run(
    `UPDATE automation_settings SET auto_verify_candidates = ?, updated_at = CURRENT_TIMESTAMP WHERE id = 1`,
    [enabled ? 1 : 0]
  );
  return { autoVerifyEnabled: enabled };
}

function normalizeRegNumber(raw?: string | null): string {
  return String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function normalizePostcode(raw?: string | null): string {
  return String(raw || '').toUpperCase().replace(/\s+/g, '');
}

function isDisallowedDomain(rawUrl: string): { disallowed: boolean; domain?: string; reason?: string } {
  const norm = normalizeWebsiteAndDomain(rawUrl);
  if (!norm.valid || !norm.domain) {
    return { disallowed: true, reason: norm.reason || 'Invalid URL/domain' };
  }
  if (norm.isAggregatorDomain) {
    return { disallowed: true, domain: norm.domain, reason: `Directory/social/registry domain excluded (${norm.domain})` };
  }
  const d = norm.domain.toLowerCase();
  if (
    DISALLOWED_VERIFICATION_DOMAINS.has(d) ||
    Array.from(DISALLOWED_VERIFICATION_DOMAINS).some((bad) => d.endsWith(`.${bad}`))
  ) {
    return { disallowed: true, domain: d, reason: `Known registry/directory/marketplace domain (${d})` };
  }
  return { disallowed: false, domain: d };
}

function extractCandidateSubpages(baseUrl: string, htmlList: Array<{ url: string; html: string }>): string[] {
  const urls: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string) => {
    const norm = normalizeCrawlUrl(raw);
    if (!norm || seen.has(norm)) return;
    if (hasRestrictedExtension(norm) || isRestrictedPath(norm)) return;
    seen.add(norm);
    urls.push(norm);
  };

  add(baseUrl);
  try {
    const parsed = new URL(baseUrl);
    const origin = `${parsed.protocol}//${parsed.host}`;
    add(`${origin}/`);
    for (const p of ['/contact', '/contact-us', '/about', '/about-us', '/terms', '/terms-of-business', '/legal', '/privacy']) {
      add(`${origin}${p}`);
    }

    // Check links found on initial fetched page(s)
    const originHost = parsed.hostname;
    for (const page of htmlList) {
      const $ = cheerio.load(page.html);
      $('a[href]').each((_i, el) => {
        const href = ($(el).attr('href') || '').trim();
        const text = ($(el).text() || '').trim().toLowerCase();
        if (!href || href.startsWith('mailto:') || href.startsWith('tel:') || href.startsWith('javascript:')) return;
        try {
          const abs = new URL(href, page.url).toString();
          const u = new URL(abs);
          if (!isPermittedDomain(u.hostname, originHost)) return;
          if (/contact|about|legal|terms|privacy|imprint|company|who-we-are/.test(`${u.pathname} ${text}`.toLowerCase())) {
            add(abs);
          }
        } catch { /* ignore invalid URL */ }
      });
    }
  } catch { /* ignore */ }

  return urls;
}

const defaultHttpVerifier: HttpFetcher = async (url, options) => {
  const response = await axios.get(url, {
    headers: {
      'User-Agent': options.userAgent,
      'Accept': 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5'
    },
    timeout: options.timeoutMs,
    maxContentLength: options.maxBytes,
    maxBodyLength: options.maxBytes,
    maxRedirects: 4,
    responseType: 'text',
    validateStatus: () => true
  });

  const body = typeof response.data === 'string' ? response.data : '';
  const contentBytes = Buffer.byteLength(body, 'utf8');
  if (contentBytes > options.maxBytes) {
    throw new Error(`Response exceeded maxBytesPerPage (${options.maxBytes})`);
  }
  const headers: Record<string, string | string[] | undefined> = {};
  for (const [k, v] of Object.entries(response.headers || {})) {
    headers[k.toLowerCase()] = v as any;
  }
  return { status: response.status, headers, body, contentBytes };
};

export function extractPublicCompanyIdentityFromPages(
  pages: Array<{ url: string; status: number; html: string }>,
  companyDomain: string,
  expectedCountryCode?: string | null
): ExtractedSiteIdentity {
  const titles = new Set<string>();
  const metaDescriptions = new Set<string>();
  const legalNames = new Set<string>();
  const tradingNameClaims = new Set<string>();
  const regNumbers = new Set<string>();
  const postcodes = new Set<string>();
  const addresses = new Set<string>();
  const emails = new Set<string>();
  const phones = new Set<string>();
  const countrySignals = new Set<string>();
  const businessDescriptions = new Set<string>();

  for (const page of pages) {
    if (!page.html) continue;
    const $ = cheerio.load(page.html);

    const title = $('title').first().text().replace(/\s+/g, ' ').trim();
    if (title) titles.add(title.slice(0, 180));

    const ogSite = ($('meta[property="og:site_name"]').attr('content') || '').trim();
    if (ogSite) titles.add(ogSite.slice(0, 140));

    const metaDesc = ($('meta[name="description"]').attr('content') || $('meta[property="og:description"]').attr('content') || '').replace(/\s+/g, ' ').trim();
    if (metaDesc) {
      metaDescriptions.add(metaDesc.slice(0, 300));
      businessDescriptions.add(metaDesc.slice(0, 300));
    }

    // JSON-LD organization extraction
    $('script[type="application/ld+json"]').each((_i, el) => {
      try {
        const parsed = JSON.parse($(el).html() || '{}');
        const nodes = Array.isArray(parsed) ? parsed : [parsed, ...(Array.isArray(parsed?.['@graph']) ? parsed['@graph'] : [])];
        for (const node of nodes) {
          if (!node || typeof node !== 'object') continue;
          if (typeof node.legalName === 'string' && node.legalName.trim()) legalNames.add(node.legalName.trim());
          if (typeof node.name === 'string' && node.name.trim()) legalNames.add(node.name.trim());
          if (typeof node.description === 'string' && node.description.trim()) businessDescriptions.add(node.description.trim().slice(0, 300));
          const addr = node.address;
          if (addr && typeof addr === 'object') {
            const formatted = [addr.streetAddress, addr.addressLocality, addr.addressRegion, addr.postalCode, addr.addressCountry]
              .filter(Boolean)
              .join(', ')
              .trim();
            if (formatted) addresses.add(formatted);
            if (typeof addr.postalCode === 'string' && addr.postalCode.trim()) postcodes.add(normalizePostcode(addr.postalCode));
          }
        }
      } catch { /* ignore malformed JSON-LD */ }
    });

    // Extract contacts using existing Stage 3 extractor
    const contacts = extractContactsFromHtml({
      html: page.html,
      pageUrl: page.url,
      companyDomain,
      countryCode: expectedCountryCode || 'GB'
    });
    for (const c of contacts) {
      if (c.pointType === 'general_email') emails.add(c.normalizedValue);
      if (c.pointType === 'main_phone') phones.add(c.normalizedValue);
    }

    // Strip scripts/styles for visible text analysis
    $('script, style, noscript, svg').remove();
    const visibleText = $('body').text().replace(/\s+/g, ' ').trim();
    const footerText = $('footer').text().replace(/\s+/g, ' ').trim();

    if (businessDescriptions.size === 0 && visibleText.length > 40) {
      businessDescriptions.add(visibleText.slice(0, 300));
    }

    const searchCorpus = `${title} | ${metaDesc} | ${footerText} | ${visibleText}`;

    // Legal entity mentions (e.g. "Acme Holdings Limited", "Alder Management LP")
    const legalRx = /\b([A-Z0-9][A-Za-z0-9&'.,\- ]{1,65}?\s(?:LIMITED|LTD\.?|LLP|L\.L\.P\.|LP|L\.P\.|PLC|INC\.?|CORP\.?|GMBH))\b/gi;
    let m: RegExpExecArray | null;
    while ((m = legalRx.exec(searchCorpus)) !== null) {
      const cleaned = m[1].replace(/\s+/g, ' ').trim();
      if (cleaned.length >= 5 && cleaned.length <= 80 && cleaned.split(' ').length <= 9) {
        legalNames.add(cleaned);
      }
    }

    // Trading name / subsidiary relationship statements
    const tradingRx = /(?:trading as|t\/a|a trading name of|is a brand of|a division of|subsidiary of|part of|operated by|managed by)\s+([A-Z0-9][A-Za-z0-9&'.,\- ]{2,70}?)(?:[.,;|()]|\s+(?:registered|company|reg|vat|authorised))/gi;
    while ((m = tradingRx.exec(searchCorpus)) !== null) {
      const claim = m[1].replace(/\s+/g, ' ').trim();
      if (claim.length >= 3) tradingNameClaims.add(claim);
    }

    // Explicit company registration numbers
    const regLabelRx = /(?:company\s*(?:reg(?:istration)?|no\.?|number)|reg(?:istration)?\s*(?:no\.?|number)|registered\s*(?:in\s*(?:england(?:\s+and\s+wales)?|scotland|northern\s+ireland|the\s+uk))?\s*(?:with\s*)?(?:no\.?|number)?|crn|company\s+id)[:\s#\-]*((?:[A-Z]{2}\d{6})|(?:\d{7,8}))\b/gi;
    while ((m = regLabelRx.exec(searchCorpus)) !== null) {
      regNumbers.add(normalizeRegNumber(m[1]));
    }

    // UK postcodes
    const ukPcRx = /\b([A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2})\b/gi;
    while ((m = ukPcRx.exec(searchCorpus)) !== null) {
      postcodes.add(normalizePostcode(m[1]));
    }

    if (footerText) {
      addresses.add(footerText.slice(0, 220));
    }

    // Jurisdiction signals
    const lowerCorpus = searchCorpus.toLowerCase();
    if (
      companyDomain.endsWith('.uk') ||
      /\b(united kingdom|england and wales|northern ireland|scotland|london|belfast|manchester|birmingham|glasgow|edinburgh|cardiff|companies house|fca|ico)\b/i.test(lowerCorpus) ||
      Array.from(phones).some((p) => p.startsWith('+44')) ||
      postcodes.size > 0
    ) {
      countrySignals.add('GB');
    }
    if (/\b(kunshan|shenzhen|guangzhou|shanghai|alibaba|made-in-china)\b/i.test(lowerCorpus)) {
      countrySignals.add('CN');
    }
    if (/\b(siret|siren|rcs\s+[a-z]+|tva intracommunautaire)\b/i.test(lowerCorpus) || /\+33\d{7,}/.test(visibleText)) {
      countrySignals.add('FR');
    }
    if (/\b(united states|usa|delaware|california|texas|new york,\s*ny|illinois|florida)\b/i.test(lowerCorpus) && !countrySignals.has('GB')) {
      countrySignals.add('US');
    }
  }

  return {
    pagesFetched: pages.map((p) => ({
      url: p.url,
      status: p.status,
      title: (() => {
        const m = p.html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
        return m ? m[1].replace(/\s+/g, ' ').trim().slice(0, 120) : undefined;
      })()
    })),
    titles: Array.from(titles).slice(0, 10),
    metaDescriptions: Array.from(metaDescriptions).slice(0, 5),
    legalNames: Array.from(legalNames).slice(0, 15),
    tradingNameClaims: Array.from(tradingNameClaims).slice(0, 10),
    registrationNumbers: Array.from(regNumbers).slice(0, 10),
    postcodes: Array.from(postcodes).slice(0, 10),
    addresses: Array.from(addresses).slice(0, 8),
    emails: Array.from(emails).slice(0, 10),
    phones: Array.from(phones).slice(0, 10),
    countrySignals: Array.from(countrySignals),
    businessDescriptions: Array.from(businessDescriptions).slice(0, 5)
  };
}

function detectContentDisallowedSite(
  candidateUrl: string,
  domain: string,
  pages: Array<{ url: string; status: number; html: string }>,
  identity: ExtractedSiteIdentity
): { flagged: boolean; reason?: string } {
  const combinedHtml = pages.map((p) => p.html).join('\n');
  const $ = cheerio.load(combinedHtml);
  $('script, style, noscript, svg').remove();
  const visible = $('body').text().replace(/\s+/g, ' ').trim();
  const lower = visible.toLowerCase();

  // Parked / for-sale domains
  if (
    /domain is for sale|buy this domain|this domain name is available|sedo domain parking|domain parked|afternic|dan\.com|hugedomains/i.test(lower) ||
    (visible.length < 180 && /coming soon|under construction|parked|website coming soon/i.test(lower))
  ) {
    return { flagged: true, reason: `Parked or placeholder domain (${domain})` };
  }

  // Third-party registry/directory/member-listing URL & content pattern
  const urlLower = candidateUrl.toLowerCase();
  const isMemberOrListingUrl =
    /\/members?\b|\/our-network-and-services\/member\/|\/limited-partners\/firm\/|\/supplier\/|\/company\/[a-z0-9-]+-\d{6,}/i.test(urlLower) ||
    (/[?&](q|search)=/i.test(urlLower) && /\/search/i.test(urlLower));

  if (isMemberOrListingUrl) {
    return { flagged: true, reason: `Third-party directory, member listing, or search URL (${candidateUrl})` };
  }

  const registrySignals = [
    'incorporation date',
    'company overview',
    'filing history',
    'accounts overdue',
    'confirmation statement',
    'claim this business',
    'buy credit report',
    'directors list',
    'nature of business (sic)'
  ].filter((phrase) => lower.includes(phrase)).length;

  if (registrySignals >= 2 && !identity.emails.some((e) => e.endsWith(`@${domain}`))) {
    return { flagged: true, reason: `Third-party company registry/aggregator profile detected (${domain})` };
  }

  return { flagged: false };
}

export function evaluateWebsiteCandidateAgainstCompany(params: {
  company: {
    id: number;
    name: string;
    registration_number?: string | null;
    address?: string | null;
    city?: string | null;
    zip?: string | null;
    country_code?: string | null;
    sic_codes?: string | null;
    industry_normalized?: string | null;
  };
  candidate: {
    id: number;
    website_url: string;
    normalized_domain: string;
  };
  pages: Array<{ url: string; status: number; html: string }>;
}): CandidateVerificationOutcome {
  const now = new Date().toISOString();
  const { company, candidate, pages } = params;
  const domain = (candidate.normalized_domain || normalizeWebsiteAndDomain(candidate.website_url).domain || '').toLowerCase();

  // Check disallowed URL / domain upfront
  const domainCheck = isDisallowedDomain(candidate.website_url);
  if (domainCheck.disallowed) {
    const identity = extractPublicCompanyIdentityFromPages(pages, domain, company.country_code);
    return {
      candidateId: candidate.id,
      companyId: company.id,
      companyName: company.name,
      websiteUrl: candidate.website_url,
      normalizedDomain: domain,
      score: 10,
      recommendedDecision: 'reject_recommended',
      autoAppliedAction: 'none',
      hasStrongIdentityEvidence: false,
      isThirdPartyOrParked: true,
      contradictions: [domainCheck.reason || 'Disallowed directory/registry domain'],
      missingNeutral: [],
      reasons: [domainCheck.reason || 'Disallowed directory/registry domain'],
      breakdown: [
        {
          criterion: 'official_domain_policy',
          points: 10,
          maxPoints: 100,
          status: 'rejected_rule',
          detail: domainCheck.reason || 'Excluded third-party domain'
        }
      ],
      extractedIdentity: identity,
      verifiedAt: now
    };
  }

  const identity = extractPublicCompanyIdentityFromPages(pages, domain, company.country_code);
  const contentSiteCheck = detectContentDisallowedSite(candidate.website_url, domain, pages, identity);
  if (contentSiteCheck.flagged) {
    return {
      candidateId: candidate.id,
      companyId: company.id,
      companyName: company.name,
      websiteUrl: candidate.website_url,
      normalizedDomain: domain,
      score: 20,
      recommendedDecision: 'reject_recommended',
      autoAppliedAction: 'none',
      hasStrongIdentityEvidence: false,
      isThirdPartyOrParked: true,
      contradictions: [contentSiteCheck.reason!],
      missingNeutral: [],
      reasons: [contentSiteCheck.reason!],
      breakdown: [
        {
          criterion: 'third_party_or_parked_detection',
          points: 20,
          maxPoints: 100,
          status: 'rejected_rule',
          detail: contentSiteCheck.reason!
        }
      ],
      extractedIdentity: identity,
      verifiedAt: now
    };
  }

  const breakdown: VerificationScoreFactor[] = [];
  const contradictions: string[] = [];
  const missingNeutral: string[] = [];
  const reasons: string[] = [];

  const fullCorpus = [
    ...identity.titles,
    ...identity.metaDescriptions,
    ...identity.legalNames,
    ...identity.tradingNameClaims,
    ...identity.addresses,
    ...identity.businessDescriptions
  ]
    .join(' ')
    .toLowerCase();
  const domainLabel = domain.split('.')[0].replace(/[^a-z0-9]/g, '');

  let rawScore = 0;
  let strongRegMatch = false;
  let strongNameMatch = false;
  let strongLocationMatch = false;
  let tradingOrSubsidiaryEvidence = false;

  // 1. Registration Number Matching (0-30 pts; different reg # is a contradiction)
  const expectedReg = normalizeRegNumber(company.registration_number);
  const foundRegNormalized = identity.registrationNumbers.map(normalizeRegNumber).filter(Boolean);
  const regAppearsVerbatim = Boolean(expectedReg && fullCorpus.replace(/[^a-z0-9]/gi, '').toUpperCase().includes(expectedReg));

  if (expectedReg && (foundRegNormalized.includes(expectedReg) || regAppearsVerbatim)) {
    rawScore += 30;
    strongRegMatch = true;
    reasons.push(`registration_number_verified:${expectedReg}`);
    breakdown.push({
      criterion: 'registration_number',
      points: 30,
      maxPoints: 30,
      status: 'matched',
      detail: `Companies House registration number ${expectedReg} found on website`
    });
  } else if (expectedReg && foundRegNormalized.length > 0) {
    rawScore -= 35;
    const foundList = foundRegNormalized.join(', ');
    contradictions.push(`Website displays different company registration number (${foundList}) instead of ${expectedReg}`);
    reasons.push(`contradictory_registration_number:${foundList}`);
    breakdown.push({
      criterion: 'registration_number',
      points: -35,
      maxPoints: 30,
      status: 'contradiction',
      detail: `Extracted registration number(s) [${foundList}] differ from Companies House number ${expectedReg}`
    });
  } else {
    missingNeutral.push('registration_number_not_displayed_on_website');
    breakdown.push({
      criterion: 'registration_number',
      points: 0,
      maxPoints: 30,
      status: 'neutral_missing',
      detail: 'Registration number not displayed on fetched pages (treated as unknown, not mismatch)'
    });
  }

  // 2. Legal & Trading Name Alignment (0-40 pts)
  const normCompName = normalizeCompanyName(company.name);
  const meaningfulTokens = normCompName.tokens.filter(
    (t) => t.length >= 2 && !GENERIC_COMPANY_TOKENS.has(t) && t !== expectedReg.toLowerCase()
  );
  const allTokens = normCompName.tokens.filter((t) => t.length >= 2 && t !== expectedReg.toLowerCase());

  const exactLegalOnPage = identity.legalNames.some((ln) => {
    const n = normalizeCompanyName(ln).normalized;
    return n && normCompName.normalized && n === normCompName.normalized;
  }) || (normCompName.normalized.length >= 5 && fullCorpus.includes(normCompName.normalized));

  const tradingMatchesCompany = identity.tradingNameClaims.some((claim) => {
    const nClaim = normalizeCompanyName(claim).normalized;
    return (
      meaningfulTokens.length > 0 &&
      meaningfulTokens.every((t) => nClaim.includes(t))
    );
  });

  const meaningfulMatchedInCorpus = meaningfulTokens.filter((t) => fullCorpus.includes(t));
  const meaningfulMatchedInDomain = meaningfulTokens.filter((t) => domainLabel.includes(t));

  if (exactLegalOnPage && normCompName.normalized.length >= 4 && meaningfulTokens.length > 0) {
    const pts = meaningfulMatchedInDomain.length > 0 ? 40 : 36;
    rawScore += pts;
    strongNameMatch = true;
    reasons.push('exact_legal_name_on_site');
    breakdown.push({
      criterion: 'legal_and_trading_name',
      points: pts,
      maxPoints: 40,
      status: 'matched',
      detail: `Exact company name "${normCompName.normalized}" verified in page legal/content text`
    });
  } else if (tradingMatchesCompany && (meaningfulMatchedInDomain.length > 0 || strongRegMatch)) {
    rawScore += 34;
    tradingOrSubsidiaryEvidence = true;
    reasons.push('trading_name_or_subsidiary_link_verified');
    breakdown.push({
      criterion: 'legal_and_trading_name',
      points: 34,
      maxPoints: 40,
      status: 'matched',
      detail: 'Website documents trading-name or subsidiary relationship matching company name'
    });
  } else if (
    meaningfulTokens.length >= 1 &&
    meaningfulMatchedInCorpus.length === meaningfulTokens.length &&
    meaningfulMatchedInDomain.length >= Math.min(2, meaningfulTokens.length) &&
    meaningfulTokens.some((t) => t.length >= 4)
  ) {
    rawScore += 35;
    strongNameMatch = meaningfulTokens.length >= 2 || meaningfulTokens[0].length >= 6;
    reasons.push('distinguishing_brand_tokens_matched_domain_and_site');
    breakdown.push({
      criterion: 'legal_and_trading_name',
      points: 35,
      maxPoints: 40,
      status: 'matched',
      detail: `Brand tokens [${meaningfulTokens.join(', ')}] matched across both domain and website content`
    });
  } else if (
    allTokens.length > 0 &&
    (meaningfulMatchedInCorpus.length > 0 || meaningfulMatchedInDomain.length > 0)
  ) {
    // Acronym-only or partial overlap (e.g. "ABT" matching abtproducts.com) gets small score only
    const isShortAcronymOnly = meaningfulTokens.length === 1 && meaningfulTokens[0].length <= 3;
    const pts = isShortAcronymOnly ? 8 : 18;
    rawScore += pts;
    reasons.push(isShortAcronymOnly ? 'short_acronym_partial_overlap_only' : 'partial_name_token_overlap');
    breakdown.push({
      criterion: 'legal_and_trading_name',
      points: pts,
      maxPoints: 40,
      status: 'matched',
      detail: isShortAcronymOnly
        ? `Short acronym match only (${meaningfulTokens[0]}); insufficient alone for official identity`
        : `Partial name overlap on domain/content ([${meaningfulMatchedInCorpus.join(', ')}])`
    });
  } else {
    missingNeutral.push('company_name_not_matched_on_site');
    breakdown.push({
      criterion: 'legal_and_trading_name',
      points: 0,
      maxPoints: 40,
      status: 'neutral_missing',
      detail: 'No distinct legal/trading name match found on fetched pages'
    });
  }

  // 3. Location / Postcode / Jurisdiction Consistency (0-15 pts)
  const expectedZip = normalizePostcode(company.zip);
  const expectedCity = (company.city || '').trim().toLowerCase().replace(/[^a-z\s]/g, '').trim();
  const postcodeMatched = Boolean(expectedZip && identity.postcodes.includes(expectedZip));
  const cityMatched = Boolean(expectedCity && expectedCity.length >= 3 && fullCorpus.includes(expectedCity));

  const expectedCountry = (company.country_code || 'GB').toUpperCase();
  const hasForeignCountryOnly =
    expectedCountry === 'GB' &&
    !identity.countrySignals.includes('GB') &&
    identity.countrySignals.some((c) => ['US', 'CN', 'FR'].includes(c));

  let locPoints = 0;
  if (postcodeMatched) {
    locPoints = 15;
    strongLocationMatch = true;
    reasons.push(`postcode_matched:${expectedZip}`);
  } else if (cityMatched) {
    locPoints = 10;
    reasons.push(`city_matched:${expectedCity}`);
  } else if (expectedCountry === 'GB' && identity.countrySignals.includes('GB')) {
    locPoints = 6;
    reasons.push('uk_jurisdiction_consistent');
  }

  if (hasForeignCountryOnly) {
    locPoints = -30;
    contradictions.push(`Website operates in foreign jurisdiction (${identity.countrySignals.join(', ')}) with no UK evidence`);
    reasons.push(`foreign_jurisdiction_contradiction:${identity.countrySignals.join(',')}`);
    breakdown.push({
      criterion: 'address_and_jurisdiction',
      points: locPoints,
      maxPoints: 15,
      status: 'contradiction',
      detail: `Expected UK entity, but website shows foreign jurisdiction [${identity.countrySignals.join(', ')}] without UK indicators`
    });
  } else if (locPoints > 0) {
    breakdown.push({
      criterion: 'address_and_jurisdiction',
      points: locPoints,
      maxPoints: 15,
      status: 'matched',
      detail: [postcodeMatched ? `Postcode ${expectedZip}` : null, cityMatched ? `City ${expectedCity}` : null, locPoints === 6 ? 'UK jurisdiction' : null]
        .filter(Boolean)
        .join(' & ') + ' matched on website'
    });
  } else {
    missingNeutral.push('registered_office_address_or_postcode_not_confirmed_on_site');
    breakdown.push({
      criterion: 'address_and_jurisdiction',
      points: 0,
      maxPoints: 15,
      status: 'neutral_missing',
      detail: 'Registered office address/postcode not confirmed on site (common for agent-registered UK entities; treated as neutral)'
    });
  }
  rawScore += locPoints;

  // 4. Contact & Domain Quality + Business Activity Consistency (0-15 pts)
  let contactPts = 0;
  const onDomainEmail = identity.emails.find((e) => e.endsWith(`@${domain}`) || e.endsWith(`.${domain}`));
  if (onDomainEmail) {
    contactPts += 7;
    reasons.push(`on_domain_email:${onDomainEmail}`);
  }
  const hasUkPhone = expectedCountry === 'GB'
    ? identity.phones.some((p) => p.startsWith('+44'))
    : identity.phones.length > 0;
  if (hasUkPhone) {
    contactPts += 4;
    reasons.push('country_consistent_phone_present');
  }

  // SIC / sector check when SIC codes exist
  const sicCodes = (company.sic_codes || '').split(',').map((s) => s.trim()).filter(Boolean);
  let sectorPts = 0;
  if (sicCodes.length > 0) {
    const hints = SIC_KEYWORD_HINTS.filter((h) => sicCodes.some((sc) => sc.startsWith(h.prefix))).flatMap((h) => h.keywords);
    if (hints.length > 0 && hints.some((kw) => fullCorpus.includes(kw))) {
      sectorPts = 4;
      reasons.push('sic_activity_keywords_matched');
    }
  } else if (identity.businessDescriptions.length > 0 && identity.countrySignals.includes('GB')) {
    sectorPts = 4;
    reasons.push('uk_business_description_present');
  }

  rawScore += contactPts + sectorPts;
  if (contactPts + sectorPts > 0) {
    breakdown.push({
      criterion: 'contact_and_activity_signals',
      points: contactPts + sectorPts,
      maxPoints: 15,
      status: 'matched',
      detail: `Extracted ${identity.emails.length} email(s), ${identity.phones.length} phone(s), UK/activity score +${contactPts + sectorPts}`
    });
  } else {
    missingNeutral.push('no_matching_country_contacts_extracted');
    breakdown.push({
      criterion: 'contact_and_activity_signals',
      points: 0,
      maxPoints: 15,
      status: 'neutral_missing',
      detail: 'No country-consistent contact details or SIC keywords found (neutral)'
    });
  }

  // Clamp base score to 0..100
  let finalScore = Math.max(0, Math.min(100, Math.round(rawScore)));

  // Strong identity evidence gate (Tavily confidence alone can NEVER auto-approve)
  const hasStrongIdentityEvidence = Boolean(
    strongRegMatch ||
    ((strongNameMatch || tradingOrSubsidiaryEvidence) && (strongLocationMatch || (Boolean(onDomainEmail) && hasUkPhone)))
  );

  // Enforce guardrails on contradictions and missing strong evidence
  if (contradictions.length > 0) {
    finalScore = Math.min(finalScore, 55);
  } else if (finalScore >= 85 && !hasStrongIdentityEvidence) {
    finalScore = 82;
    reasons.push('capped_below_auto_approve_due_to_insufficient_strong_identity_evidence');
  }

  let recommendedDecision: VerificationDecision;
  if (contradictions.length > 0 || finalScore < 60) {
    recommendedDecision = 'reject_recommended';
  } else if (finalScore >= 85 && hasStrongIdentityEvidence) {
    recommendedDecision = 'auto_approve_recommended';
  } else {
    recommendedDecision = 'manual_review';
  }

  return {
    candidateId: candidate.id,
    companyId: company.id,
    companyName: company.name,
    websiteUrl: candidate.website_url,
    normalizedDomain: domain,
    score: finalScore,
    recommendedDecision,
    autoAppliedAction: 'none',
    hasStrongIdentityEvidence,
    isThirdPartyOrParked: false,
    contradictions,
    missingNeutral,
    reasons,
    breakdown,
    extractedIdentity: identity,
    verifiedAt: now
  };
}

async function fetchCandidatePagesControlled(
  candidateUrl: string,
  domain: string,
  options: {
    httpFetcher: HttpFetcher;
    gate: DomainRateGate;
    robotsCache: Map<string, ParsedRobots>;
    delayMsPerDomain: number;
    maxPagesPerCandidate: number;
  }
): Promise<{
  pages: Array<{ url: string; status: number; html: string }>;
  error?: string;
}> {
  const cfg = {
    ...DEFAULT_CRAWLER_CONFIG,
    minDelayMsPerDomain: options.delayMsPerDomain
  };

  let origin: string;
  try {
    const parsed = new URL(candidateUrl);
    origin = `${parsed.protocol}//${parsed.host}`;
  } catch {
    return { pages: [], error: 'Invalid candidate URL' };
  }

  // Respect robots.txt per origin
  let robots = options.robotsCache.get(origin);
  if (!robots) {
    try {
      const robotsResp = await fetchWithRetry(
        options.httpFetcher,
        `${origin}/robots.txt`,
        domain,
        cfg,
        options.gate,
        options.delayMsPerDomain
      );
      robots = robotsResp.status >= 200 && robotsResp.status < 300 && robotsResp.body
        ? parseRobotsTxt(robotsResp.body, cfg.userAgent)
        : { rules: [] };
    } catch {
      robots = { rules: [] };
    }
    options.robotsCache.set(origin, robots);
  }

  const effectiveDelay = Math.max(options.delayMsPerDomain, robots.crawlDelayMs || 0);
  const fetchedPages: Array<{ url: string; status: number; html: string }> = [];
  const visited = new Set<string>();
  const errors: string[] = [];

  const fetchOne = async (targetUrl: string): Promise<{ url: string; status: number; html: string } | null> => {
    const norm = normalizeCrawlUrl(targetUrl);
    if (!norm || visited.has(norm)) return null;
    visited.add(norm);

    if (hasRestrictedExtension(norm) || isRestrictedPath(norm)) return null;
    if (!isAllowedByRobots(robots, norm)) {
      errors.push(`Blocked by robots.txt (${norm})`);
      return null;
    }

    try {
      const resp = await fetchWithRetry(options.httpFetcher, norm, domain, cfg, options.gate, effectiveDelay);
      if (resp.status >= 400 || !resp.body) {
        errors.push(`HTTP ${resp.status} for ${norm}`);
        return null;
      }
      if (detectCaptchaOrLoginGate(resp.body)) {
        errors.push(`CAPTCHA or login gate detected at ${norm}`);
        return null;
      }
      return { url: norm, status: resp.status, html: resp.body };
    } catch (err: any) {
      errors.push(err?.message || `Fetch error for ${norm}`);
      return null;
    }
  };

  // First fetch the candidate URL itself (and homepage if different)
  const initialUrls = [candidateUrl, `${origin}/`];
  for (const u of initialUrls) {
    if (fetchedPages.length >= options.maxPagesPerCandidate) break;
    const p = await fetchOne(u);
    if (p) fetchedPages.push(p);
  }

  // Follow high-signal identity subpages (contact, about, terms, legal) up to maxPagesPerCandidate
  if (fetchedPages.length > 0 && fetchedPages.length < options.maxPagesPerCandidate) {
    const subpages = extractCandidateSubpages(candidateUrl, fetchedPages);
    for (const sub of subpages) {
      if (fetchedPages.length >= options.maxPagesPerCandidate) break;
      const p = await fetchOne(sub);
      if (p) fetchedPages.push(p);
    }
  }

  if (fetchedPages.length === 0) {
    return {
      pages: [],
      error: errors[0] || 'Unable to fetch candidate pages cleanly'
    };
  }
  return { pages: fetchedPages };
}

async function applyCandidateApprovalIfAuthorized(
  db: Database,
  candidateId: number,
  authorizeOverwrite: boolean,
  reviewedBy: string
): Promise<'approved' | 'skipped_existing_website'> {
  const cand = await db.get<any>(`SELECT * FROM website_candidates WHERE id = ?`, [candidateId]);
  if (!cand) throw new Error(`Website candidate ${candidateId} not found`);

  const company = await db.get<any>(`SELECT id, website, website_discovery_status FROM businesses WHERE id = ?`, [cand.company_id]);
  const hasConfirmed =
    company &&
    company.website_discovery_status === 'confirmed' &&
    Boolean(company.website && String(company.website).trim());

  if (hasConfirmed && !authorizeOverwrite) {
    return 'skipped_existing_website';
  }

  await withDbTransaction(db, async (tx) => {
    await tx.run(
      `UPDATE website_candidates
       SET verification_status = 'confirmed',
           auto_approved = ?,
           reviewed_by = ?,
           reviewed_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [reviewedBy === 'auto_verifier' ? 1 : 0, reviewedBy, candidateId]
    );
    await tx.run(
      `UPDATE website_candidates
       SET verification_status = 'rejected',
           reviewed_by = ?,
           reviewed_at = CURRENT_TIMESTAMP
       WHERE company_id = ? AND id != ? AND verification_status IN ('needs_review', 'pending')`,
      [reviewedBy, cand.company_id, candidateId]
    );
    await tx.run(
      `UPDATE businesses SET
        website = ?,
        domain = ?,
        website_discovery_status = 'confirmed',
        website_discovery_source = ?,
        website_discovery_confidence = ?,
        website_discovery_source_url = ?,
        website_discovery_error = NULL,
        website_discovered_at = CURRENT_TIMESTAMP,
        qualification_status = CASE
          WHEN qualification_status IN ('discovered', 'needs_manual_review') THEN 'website_found'
          ELSE qualification_status
        END,
        updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [
        cand.website_url,
        cand.normalized_domain,
        cand.discovery_source,
        cand.discovery_confidence,
        cand.source_result_url || cand.website_url,
        cand.company_id
      ]
    );
  });

  return 'approved';
}

export async function verifyWebsiteCandidates(
  db: Database,
  options: {
    candidateIds?: number[];
    companyIds?: number[];
    limit?: number;
    applyAutoDecisions?: boolean;
    authorizeOverwrite?: boolean;
    reverifyAlreadyVerified?: boolean;
    httpFetcher?: HttpFetcher;
    delayMsPerDomain?: number;
    maxPagesPerCandidate?: number;
  } = {}
): Promise<{
  processed: number;
  autoApproveRecommended: number;
  autoApprovedApplied: number;
  manualReview: number;
  rejectRecommended: number;
  rejectApplied: number;
  verificationFailed: number;
  skippedExistingWebsite: number;
  stoppedEarly: boolean;
  items: CandidateVerificationOutcome[];
}> {
  if (verificationRunActive) {
    throw new Error('A website candidate verification run is already in progress');
  }

  verificationRunActive = true;
  verificationStopRequested = false;

  try {
    const limit = Math.min(50, Math.max(1, options.limit || 25));
    const autoVerifyEnabled = await getAutoVerifySetting(db);
    // Automatic application ONLY happens when BOTH caller explicitly asks AND persisted setting is enabled
    const shouldAutoApply = Boolean(options.applyAutoDecisions && autoVerifyEnabled);
    const authorizeOverwrite = Boolean(options.authorizeOverwrite);
    const httpFetcher = options.httpFetcher || defaultHttpVerifier;
    const delayMsPerDomain = options.delayMsPerDomain ?? DEFAULT_CRAWLER_CONFIG.minDelayMsPerDomain;
    const maxPagesPerCandidate = Math.min(6, Math.max(1, options.maxPagesPerCandidate ?? 4));

    const conds: string[] = [];
    const params: any[] = [];

    if (options.candidateIds && options.candidateIds.length > 0) {
      conds.push(`wc.id IN (${options.candidateIds.map(() => '?').join(',')})`);
      params.push(...options.candidateIds);
    } else if (options.companyIds && options.companyIds.length > 0) {
      conds.push(`wc.company_id IN (${options.companyIds.map(() => '?').join(',')})`);
      params.push(...options.companyIds);
      conds.push(`wc.verification_status IN ('needs_review', 'pending')`);
    } else {
      conds.push(`wc.verification_status IN ('needs_review', 'pending')`);
      if (!options.reverifyAlreadyVerified) {
        conds.push(`wc.verified_at IS NULL`);
      }
    }

    const where = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
    const rows = await db.all<any[]>(
      `SELECT wc.*, b.id as biz_id, b.name as biz_name, b.registration_number, b.address, b.city, b.zip,
              b.country_code, b.sic_codes, b.industry_normalized, b.website as confirmed_website,
              b.website_discovery_status
       FROM website_candidates wc
       JOIN businesses b ON b.id = wc.company_id
       ${where}
       ORDER BY wc.company_id DESC, wc.discovery_confidence DESC, wc.id ASC
       LIMIT ?`,
      [...params, limit]
    );

    const gate = new DomainRateGate();
    const robotsCache = new Map<string, ParsedRobots>();

    let autoApproveRecommended = 0;
    let autoApprovedApplied = 0;
    let manualReview = 0;
    let rejectRecommended = 0;
    let rejectApplied = 0;
    let verificationFailed = 0;
    let skippedExistingWebsite = 0;
    let stoppedEarly = false;
    const items: CandidateVerificationOutcome[] = [];

    for (const row of rows) {
      if (verificationStopRequested) {
        stoppedEarly = true;
        break;
      }

      const company = {
        id: row.biz_id,
        name: row.biz_name,
        registration_number: row.registration_number,
        address: row.address,
        city: row.city,
        zip: row.zip,
        country_code: row.country_code,
        sic_codes: row.sic_codes,
        industry_normalized: row.industry_normalized
      };
      const candidate = {
        id: row.id,
        website_url: row.website_url,
        normalized_domain: row.normalized_domain
      };

      let outcome: CandidateVerificationOutcome;
      const domainPrecheck = isDisallowedDomain(row.website_url);

      if (domainPrecheck.disallowed) {
        outcome = evaluateWebsiteCandidateAgainstCompany({
          company,
          candidate,
          pages: []
        });
      } else {
        const domain = domainPrecheck.domain || String(row.normalized_domain || '').toLowerCase();
        const fetched = await fetchCandidatePagesControlled(row.website_url, domain, {
          httpFetcher,
          gate,
          robotsCache,
          delayMsPerDomain,
          maxPagesPerCandidate
        });

        if (fetched.pages.length === 0) {
          outcome = {
            candidateId: row.id,
            companyId: row.biz_id,
            companyName: row.biz_name,
            websiteUrl: row.website_url,
            normalizedDomain: domain,
            score: null,
            recommendedDecision: 'verification_failed',
            autoAppliedAction: 'none',
            hasStrongIdentityEvidence: false,
            isThirdPartyOrParked: false,
            contradictions: [],
            missingNeutral: [],
            reasons: [fetched.error || 'Failed to fetch candidate website'],
            breakdown: [],
            extractedIdentity: extractPublicCompanyIdentityFromPages([], domain, company.country_code),
            errorMessage: fetched.error || 'Failed to fetch candidate website',
            verifiedAt: new Date().toISOString()
          };
        } else {
          outcome = evaluateWebsiteCandidateAgainstCompany({
            company,
            candidate,
            pages: fetched.pages
          });
        }
      }

      // Persist score, recommended decision, extracted identity, and explanation without auto-approving unless authorized
      await db.run(
        `UPDATE website_candidates SET
          verification_score = ?,
          recommended_decision = ?,
          verification_explanation_json = ?,
          extracted_identity_json = ?,
          verified_at = ?,
          verification_error = ?
         WHERE id = ?`,
        [
          outcome.score,
          outcome.recommendedDecision,
          JSON.stringify({
            score: outcome.score,
            recommendedDecision: outcome.recommendedDecision,
            hasStrongIdentityEvidence: outcome.hasStrongIdentityEvidence,
            isThirdPartyOrParked: outcome.isThirdPartyOrParked,
            contradictions: outcome.contradictions,
            missingNeutral: outcome.missingNeutral,
            reasons: outcome.reasons,
            breakdown: outcome.breakdown
          }),
          JSON.stringify(outcome.extractedIdentity),
          outcome.verifiedAt,
          outcome.errorMessage || null,
          row.id
        ]
      );

      // Apply automatic decisions ONLY when explicitly enabled and eligible
      if (shouldAutoApply && outcome.recommendedDecision === 'auto_approve_recommended') {
        const res = await applyCandidateApprovalIfAuthorized(db, row.id, authorizeOverwrite, 'auto_verifier');
        outcome.autoAppliedAction = res;
        if (res === 'approved') autoApprovedApplied++;
        else skippedExistingWebsite++;
      } else if (shouldAutoApply && outcome.recommendedDecision === 'reject_recommended') {
        await db.run(
          `UPDATE website_candidates
           SET verification_status = 'rejected',
               reviewed_by = 'auto_verifier',
               reviewed_at = CURRENT_TIMESTAMP
           WHERE id = ? AND verification_status IN ('needs_review', 'pending')`,
          [row.id]
        );
        outcome.autoAppliedAction = 'rejected';
        rejectApplied++;
      }

      if (outcome.recommendedDecision === 'auto_approve_recommended') autoApproveRecommended++;
      else if (outcome.recommendedDecision === 'manual_review') manualReview++;
      else if (outcome.recommendedDecision === 'reject_recommended') rejectRecommended++;
      else verificationFailed++;

      items.push(outcome);
    }

    return {
      processed: items.length,
      autoApproveRecommended,
      autoApprovedApplied,
      manualReview,
      rejectRecommended,
      rejectApplied,
      verificationFailed,
      skippedExistingWebsite,
      stoppedEarly,
      items
    };
  } finally {
    verificationRunActive = false;
    verificationStopRequested = false;
  }
}

export async function bulkApproveVerifiedCandidates(
  db: Database,
  options: {
    candidateIds?: number[];
    reviewedBy?: string;
    authorizeOverwrite?: boolean;
  } = {}
): Promise<{
  approved: number;
  skippedNotQualified: number;
  skippedExistingWebsite: number;
  approvedCandidateIds: number[];
}> {
  const reviewedBy = options.reviewedBy || 'operator_bulk';
  const authorizeOverwrite = Boolean(options.authorizeOverwrite);

  const conds = [
    `verification_status IN ('needs_review', 'pending')`,
    `recommended_decision = 'auto_approve_recommended'`,
    `verification_score >= 85`
  ];
  const params: any[] = [];
  if (options.candidateIds && options.candidateIds.length > 0) {
    conds.push(`id IN (${options.candidateIds.map(() => '?').join(',')})`);
    params.push(...options.candidateIds);
  }

  const eligible = await db.all<any[]>(
    `SELECT * FROM website_candidates
     WHERE ${conds.join(' AND ')}
     ORDER BY verification_score DESC, id ASC`,
    params
  );

  // Double-check every candidate's explanation confirms hasStrongIdentityEvidence and zero contradictions
  let approved = 0;
  let skippedNotQualified = options.candidateIds
    ? Math.max(0, options.candidateIds.length - eligible.length)
    : 0;
  let skippedExistingWebsite = 0;
  const approvedCandidateIds: number[] = [];
  const approvedCompaniesThisCall = new Set<number>();

  for (const cand of eligible) {
    if (approvedCompaniesThisCall.has(cand.company_id)) {
      skippedNotQualified++;
      continue;
    }

    let validExplanation = false;
    try {
      const exp = JSON.parse(cand.verification_explanation_json || '{}');
      validExplanation =
        Boolean(exp.hasStrongIdentityEvidence) &&
        !exp.isThirdPartyOrParked &&
        (!Array.isArray(exp.contradictions) || exp.contradictions.length === 0);
    } catch {
      validExplanation = false;
    }

    if (!validExplanation) {
      skippedNotQualified++;
      continue;
    }

    const res = await applyCandidateApprovalIfAuthorized(db, cand.id, authorizeOverwrite, reviewedBy);
    if (res === 'approved') {
      approved++;
      approvedCandidateIds.push(cand.id);
      approvedCompaniesThisCall.add(cand.company_id);
    } else {
      skippedExistingWebsite++;
    }
  }

  return {
    approved,
    skippedNotQualified,
    skippedExistingWebsite,
    approvedCandidateIds
  };
}

export async function getVerificationSummary(db: Database) {
  const row = await db.get<any>(`
    SELECT
      COUNT(*) as total_candidates,
      SUM(CASE WHEN verification_status IN ('needs_review', 'pending') AND verified_at IS NULL THEN 1 ELSE 0 END) as unverified_pending,
      SUM(CASE WHEN auto_approved = 1 AND verification_status = 'confirmed' THEN 1 ELSE 0 END) as auto_approved_count,
      SUM(CASE WHEN verification_status = 'confirmed' THEN 1 ELSE 0 END) as confirmed_total,
      SUM(CASE WHEN recommended_decision = 'auto_approve_recommended' AND verification_status IN ('needs_review', 'pending') THEN 1 ELSE 0 END) as auto_approve_recommended_count,
      SUM(CASE WHEN recommended_decision = 'manual_review' AND verification_status IN ('needs_review', 'pending') THEN 1 ELSE 0 END) as manual_review_count,
      SUM(CASE WHEN recommended_decision = 'reject_recommended' THEN 1 ELSE 0 END) as recommended_rejections_count,
      SUM(CASE WHEN recommended_decision = 'verification_failed' THEN 1 ELSE 0 END) as verification_failed_count
    FROM website_candidates
  `);

  const autoVerifyEnabled = await getAutoVerifySetting(db);
  return {
    autoVerifyEnabled,
    runState: getVerificationRunState(),
    totalCandidates: Number(row?.total_candidates || 0),
    unverifiedPending: Number(row?.unverified_pending || 0),
    autoApprovedCount: Number(row?.auto_approved_count || 0),
    confirmedTotal: Number(row?.confirmed_total || 0),
    autoApproveRecommendedCount: Number(row?.auto_approve_recommended_count || 0),
    manualReviewCount: Number(row?.manual_review_count || 0),
    recommendedRejectionsCount: Number(row?.recommended_rejections_count || 0),
    verificationFailedCount: Number(row?.verification_failed_count || 0)
  };
}
