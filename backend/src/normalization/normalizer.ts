export interface NormalizedNameResult {
  raw: string;
  normalized: string;
  legalSuffix?: string;
  tokens: string[];
}

export interface NormalizedWebsiteResult {
  raw: string;
  website?: string;
  domain?: string;
  isAggregatorDomain: boolean;
  valid: boolean;
  reason?: string;
}

export interface NormalizedEmailResult {
  raw: string;
  email?: string;
  domain?: string;
  isRoleBased: boolean;
  valid: boolean;
  reason?: string;
}

export interface NormalizedPhoneResult {
  raw: string;
  e164?: string;
  countryCode?: string;
  valid: boolean;
  reason?: string;
}

export interface NormalizedCountryResult {
  raw: string;
  countryCode?: string;
  countryName?: string;
  valid: boolean;
}

export interface CountryDialRule {
  iso2: string;
  name: string;
  callingCode: string; // digits only e.g. '44'
  minNsn: number;
  maxNsn: number;
  stripLeadingZero: boolean;
  aliases: string[];
}

export const COUNTRY_RULES: CountryDialRule[] = [
  { iso2: 'GB', name: 'United Kingdom', callingCode: '44', minNsn: 9, maxNsn: 10, stripLeadingZero: true, aliases: ['gb', 'gbr', 'uk', 'u.k.', 'united kingdom', 'great britain', 'england', 'scotland', 'wales', 'northern ireland'] },
  { iso2: 'US', name: 'United States', callingCode: '1', minNsn: 10, maxNsn: 10, stripLeadingZero: false, aliases: ['us', 'usa', 'u.s.', 'u.s.a.', 'united states', 'united states of america'] },
  { iso2: 'CA', name: 'Canada', callingCode: '1', minNsn: 10, maxNsn: 10, stripLeadingZero: false, aliases: ['ca', 'can', 'canada'] },
  { iso2: 'AE', name: 'United Arab Emirates', callingCode: '971', minNsn: 8, maxNsn: 9, stripLeadingZero: true, aliases: ['ae', 'are', 'uae', 'u.a.e.', 'united arab emirates', 'dubai', 'abu dhabi', 'sharjah'] },
  { iso2: 'PK', name: 'Pakistan', callingCode: '92', minNsn: 9, maxNsn: 10, stripLeadingZero: true, aliases: ['pk', 'pak', 'pakistan'] },
  { iso2: 'DE', name: 'Germany', callingCode: '49', minNsn: 6, maxNsn: 13, stripLeadingZero: true, aliases: ['de', 'deu', 'germany', 'deutschland'] },
  { iso2: 'FR', name: 'France', callingCode: '33', minNsn: 9, maxNsn: 9, stripLeadingZero: true, aliases: ['fr', 'fra', 'france'] },
  { iso2: 'NL', name: 'Netherlands', callingCode: '31', minNsn: 9, maxNsn: 9, stripLeadingZero: true, aliases: ['nl', 'nld', 'netherlands', 'the netherlands', 'holland'] },
  { iso2: 'IE', name: 'Ireland', callingCode: '353', minNsn: 7, maxNsn: 9, stripLeadingZero: true, aliases: ['ie', 'irl', 'ireland', 'republic of ireland'] },
  { iso2: 'ES', name: 'Spain', callingCode: '34', minNsn: 9, maxNsn: 9, stripLeadingZero: false, aliases: ['es', 'esp', 'spain', 'espana'] },
  { iso2: 'IT', name: 'Italy', callingCode: '39', minNsn: 8, maxNsn: 11, stripLeadingZero: false, aliases: ['it', 'ita', 'italy', 'italia'] },
  { iso2: 'CH', name: 'Switzerland', callingCode: '41', minNsn: 9, maxNsn: 9, stripLeadingZero: true, aliases: ['ch', 'che', 'switzerland'] },
  { iso2: 'SA', name: 'Saudi Arabia', callingCode: '966', minNsn: 8, maxNsn: 9, stripLeadingZero: true, aliases: ['sa', 'sau', 'saudi arabia', 'ksa'] },
  { iso2: 'QA', name: 'Qatar', callingCode: '974', minNsn: 8, maxNsn: 8, stripLeadingZero: false, aliases: ['qa', 'qat', 'qatar'] },
  { iso2: 'ZA', name: 'South Africa', callingCode: '27', minNsn: 9, maxNsn: 9, stripLeadingZero: true, aliases: ['za', 'zaf', 'south africa'] },
  { iso2: 'EG', name: 'Egypt', callingCode: '20', minNsn: 9, maxNsn: 10, stripLeadingZero: true, aliases: ['eg', 'egy', 'egypt'] },
  { iso2: 'NG', name: 'Nigeria', callingCode: '234', minNsn: 7, maxNsn: 10, stripLeadingZero: true, aliases: ['ng', 'nga', 'nigeria'] },
  { iso2: 'KE', name: 'Kenya', callingCode: '254', minNsn: 9, maxNsn: 9, stripLeadingZero: true, aliases: ['ke', 'ken', 'kenya'] },
  { iso2: 'TR', name: 'Turkey', callingCode: '90', minNsn: 10, maxNsn: 10, stripLeadingZero: true, aliases: ['tr', 'tur', 'turkey', 'turkiye'] },
  { iso2: 'PL', name: 'Poland', callingCode: '48', minNsn: 9, maxNsn: 9, stripLeadingZero: false, aliases: ['pl', 'pol', 'poland'] },
  { iso2: 'SE', name: 'Sweden', callingCode: '46', minNsn: 7, maxNsn: 10, stripLeadingZero: true, aliases: ['se', 'swe', 'sweden'] }
];

const LEGAL_SUFFIXES = new Set([
  'ltd', 'limited', 'llc', 'llp', 'lp', 'inc', 'incorporated', 'corp', 'corporation',
  'plc', 'co', 'company', 'gmbh', 'ag', 'sarl', 'sas', 'sa', 'bv', 'nv', 'pty',
  'pvt', 'fze', 'fzco', 'pjsc', 'pc', 'pa', 'srl', 'spa', 'oy', 'ab', 'as', 'aps', 'kft'
]);

const AGGREGATOR_DOMAINS = new Set([
  'facebook.com', 'fb.com', 'linkedin.com', 'instagram.com', 'twitter.com', 'x.com',
  'youtube.com', 'tiktok.com', 'pinterest.com', 'reddit.com',
  'yelp.com', 'yellowpages.com', 'yell.com', 'google.com', 'maps.google.com',
  'companieshouse.gov.uk', 'find-and-update.company-information.service.gov.uk',
  'company-information.service.gov.uk', 'gov.uk', 'sec.gov', 'openstreetmap.org',
  'wikipedia.org', 'linktr.ee', 'wixsite.com',
  'endole.co.uk', 'companieslist.co.uk', 'checkcompany.co.uk', 'companycheck.co.uk',
  'pomanda.com', 'bizdb.co.uk', 'globaldatabase.com', 'dnb.com', 'bloomberg.com',
  'crunchbase.com', 'zoominfo.com', 'apollo.io', 'rocketreach.co', 'opencorporates.com',
  'trustpilot.com', 'glassdoor.com', 'glassdoor.co.uk', 'indeed.com', 'indeed.co.uk',
  'tripadvisor.com', 'tripadvisor.co.uk', '192.com', 'thomsonlocal.com',
  'freeindex.co.uk', 'scoot.co.uk', 'cylex-uk.co.uk', 'hotfrog.co.uk', 'bizstats.co.uk'
]);

const ROLE_EMAIL_PREFIXES = new Set([
  'info', 'contact', 'hello', 'hi', 'sales', 'support', 'admin', 'office',
  'enquiries', 'enquiry', 'inquiry', 'accounts', 'billing', 'help', 'team',
  'general', 'mail', 'reception', 'press', 'media', 'careers', 'hr', 'legal'
]);

const EMAIL_FALSE_POSITIVE_SUBSTRINGS = [
  '.png', '.jpg', '.jpeg', '.svg', '.gif', '.webp', '.css', '.js', '.ico',
  'example.com', 'example.org', 'example.net', 'yourdomain.com', 'domain.com',
  'sentry.io', 'wixpress.com', 'email.com', 'test.com', 'localhost'
];

export function normalizeCompanyName(rawName: string): NormalizedNameResult {
  const raw = (rawName || '').trim();
  if (!raw) return { raw: '', normalized: '', tokens: [] };

  const cleaned = raw
    .normalize('NFKC')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/['’`]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const rawTokens = cleaned.split(' ').filter(Boolean);
  const tokens = [...rawTokens];
  let legalSuffix: string | undefined;

  while (tokens.length > 1 && LEGAL_SUFFIXES.has(tokens[tokens.length - 1])) {
    const popped = tokens.pop()!;
    legalSuffix = legalSuffix ? `${popped} ${legalSuffix}` : popped;
  }

  // Also drop leading "the"
  if (tokens.length > 1 && tokens[0] === 'the') {
    tokens.shift();
  }

  const normalized = (tokens.join(' ') || cleaned).trim();
  return {
    raw,
    normalized,
    legalSuffix,
    tokens: normalized ? normalized.split(' ').filter(Boolean) : []
  };
}

export function normalizeWebsiteAndDomain(rawUrl?: string | null): NormalizedWebsiteResult {
  const raw = (rawUrl || '').trim();
  if (!raw) {
    return { raw: '', valid: false, isAggregatorDomain: false, reason: 'Empty URL' };
  }

  const lower = raw.toLowerCase();
  if (lower.startsWith('mailto:') || lower.startsWith('tel:') || lower.startsWith('javascript:')) {
    return { raw, valid: false, isAggregatorDomain: false, reason: 'Unsupported URI scheme' };
  }

  const candidate = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  try {
    const parsed = new URL(candidate);
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      return { raw, valid: false, isAggregatorDomain: false, reason: 'Non-HTTP protocol' };
    }

    let hostname = parsed.hostname.toLowerCase().replace(/\.+$/, '');
    if (hostname.startsWith('www.')) {
      hostname = hostname.slice(4);
    }

    if (!hostname || !hostname.includes('.') || /\s/.test(hostname) || hostname.length < 4) {
      return { raw, valid: false, isAggregatorDomain: false, reason: 'Invalid hostname' };
    }

    // Strip common tracking params
    const trackingKeys = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'fbclid', 'gclid'];
    for (const k of trackingKeys) {
      parsed.searchParams.delete(k);
    }

    const normalizedPath = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '');
    const search = parsed.searchParams.toString();
    const website = `${parsed.protocol}//${hostname}${normalizedPath}${search ? `?${search}` : ''}`;
    const isAggregatorDomain =
      AGGREGATOR_DOMAINS.has(hostname) ||
      Array.from(AGGREGATOR_DOMAINS).some((d) => hostname.endsWith(`.${d}`));

    return {
      raw,
      website,
      domain: hostname,
      isAggregatorDomain,
      valid: true
    };
  } catch {
    return { raw, valid: false, isAggregatorDomain: false, reason: 'Malformed URL' };
  }
}

export function normalizeEmail(rawEmail?: string | null): NormalizedEmailResult {
  const raw = (rawEmail || '').trim();
  if (!raw) {
    return { raw: '', valid: false, isRoleBased: false, reason: 'Empty email' };
  }

  let cleaned = raw.replace(/^mailto:/i, '').split('?')[0].trim();
  const angleMatch = cleaned.match(/<([^>]+)>/);
  if (angleMatch) {
    cleaned = angleMatch[1].trim();
  }
  cleaned = cleaned.toLowerCase();

  if (cleaned.length < 5 || cleaned.length > 120) {
    return { raw, valid: false, isRoleBased: false, reason: 'Email length out of range' };
  }

  if (EMAIL_FALSE_POSITIVE_SUBSTRINGS.some((fp) => cleaned.includes(fp))) {
    return { raw, valid: false, isRoleBased: false, reason: 'Excluded false-positive or placeholder email' };
  }

  const emailRegex = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/;
  if (!emailRegex.test(cleaned)) {
    return { raw, valid: false, isRoleBased: false, reason: 'Invalid email syntax' };
  }

  const [localPart, domain] = cleaned.split('@');
  const tld = domain.split('.').pop() || '';
  if (tld.length < 2 || /^\d+$/.test(tld)) {
    return { raw, valid: false, isRoleBased: false, reason: 'Invalid email TLD' };
  }

  const baseLocal = localPart.split('+')[0];
  const isRoleBased = ROLE_EMAIL_PREFIXES.has(baseLocal);

  return {
    raw,
    email: cleaned,
    domain,
    isRoleBased,
    valid: true
  };
}

export function normalizeCountry(rawCountry?: string | null): NormalizedCountryResult {
  const raw = (rawCountry || '').trim();
  if (!raw) return { raw: '', valid: false };

  const key = raw.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
  for (const rule of COUNTRY_RULES) {
    if (rule.iso2.toLowerCase() === key || rule.aliases.includes(key)) {
      return {
        raw,
        countryCode: rule.iso2,
        countryName: rule.name,
        valid: true
      };
    }
  }

  // Fallback for common "City, Country" strings (check last comma segment)
  if (key.includes(',')) {
    const lastSeg = key.split(',').pop()!.trim();
    for (const rule of COUNTRY_RULES) {
      if (rule.iso2.toLowerCase() === lastSeg || rule.aliases.includes(lastSeg)) {
        return {
          raw,
          countryCode: rule.iso2,
          countryName: rule.name,
          valid: true
        };
      }
    }
  }

  return { raw, valid: false };
}

export function normalizePhone(rawPhone?: string | null, defaultCountryCode?: string): NormalizedPhoneResult {
  const raw = (rawPhone || '').trim();
  if (!raw) {
    return { raw: '', valid: false, reason: 'Empty phone' };
  }

  // Strip extension suffixes like "ext 123", "x123", "#123"
  let stripped = raw.replace(/(?:\s*(?:ext\.?|extension|x|#)\s*\d+)$/i, '').trim();
  if (!stripped) {
    return { raw, valid: false, reason: 'Only extension present' };
  }

  // Handle "+44 (0) 20..." -> strip "(0)" after country code
  stripped = stripped.replace(/^\+(\d{1,3})[\s\-]*\(0\)/, '+$1');

  // Convert IDD "00" prefix to "+"
  if (stripped.startsWith('00') && !stripped.startsWith('000')) {
    stripped = `+${stripped.slice(2)}`;
  }

  const hasPlus = stripped.startsWith('+');
  const digits = stripped.replace(/\D/g, '');

  if (digits.length < 7 || digits.length > 15) {
    return { raw, valid: false, reason: `Digit length ${digits.length} out of E.164 bounds` };
  }

  // Reject repeated single digit like 0000000000
  if (/^(\d)\1{6,}$/.test(digits)) {
    return { raw, valid: false, reason: 'Repeated placeholder digits' };
  }

  if (hasPlus) {
    // Match longest calling code rule
    const sortedRules = [...COUNTRY_RULES].sort((a, b) => b.callingCode.length - a.callingCode.length);
    for (const rule of sortedRules) {
      if (digits.startsWith(rule.callingCode)) {
        let nsn = digits.slice(rule.callingCode.length);
        if (rule.stripLeadingZero && nsn.startsWith('0') && nsn.length > rule.minNsn) {
          nsn = nsn.slice(1);
        }
        if (nsn.length < rule.minNsn || nsn.length > rule.maxNsn) {
          return {
            raw,
            countryCode: rule.iso2,
            valid: false,
            reason: `NSN length ${nsn.length} invalid for ${rule.iso2} (${rule.minNsn}-${rule.maxNsn})`
          };
        }
        return {
          raw,
          e164: `+${rule.callingCode}${nsn}`,
          countryCode: rule.iso2,
          valid: true
        };
      }
    }

    // Generic E.164 international number outside primary rule table
    if (digits.length >= 8 && digits.length <= 15 && !digits.startsWith('0')) {
      return { raw, e164: `+${digits}`, valid: true };
    }
    return { raw, valid: false, reason: 'Unrecognized international phone format' };
  }

  // National format (no "+")
  const normCountry: NormalizedCountryResult | null = defaultCountryCode ? normalizeCountry(defaultCountryCode) : null;
  const rule = normCountry?.countryCode
    ? COUNTRY_RULES.find((r) => r.iso2 === normCountry.countryCode)
    : undefined;

  if (rule) {
    // Check if national string accidentally included calling code without "+" (e.g., "442079460958" or "17135550199")
    if (digits.startsWith(rule.callingCode)) {
      const possibleNsn = digits.slice(rule.callingCode.length);
      if (possibleNsn.length >= rule.minNsn && possibleNsn.length <= rule.maxNsn) {
        return {
          raw,
          e164: `+${rule.callingCode}${possibleNsn}`,
          countryCode: rule.iso2,
          valid: true
        };
      }
    }

    let nsn = digits;
    if (rule.stripLeadingZero && nsn.startsWith('0')) {
      nsn = nsn.slice(1);
    }
    if (nsn.length >= rule.minNsn && nsn.length <= rule.maxNsn) {
      return {
        raw,
        e164: `+${rule.callingCode}${nsn}`,
        countryCode: rule.iso2,
        valid: true
      };
    }

    return {
      raw,
      countryCode: rule.iso2,
      valid: false,
      reason: `National phone length ${nsn.length} invalid for ${rule.iso2}`
    };
  }

  // No country context: if 10 digits US-style or valid length without +, cannot safely infer country code -> mark invalid for E.164
  return { raw, valid: false, reason: 'Missing country context for national phone number' };
}

export function normalizeAddress(input: {
  address?: string | null;
  city?: string | null;
  state?: string | null;
  zip?: string | null;
  country?: string | null;
}): string {
  const parts = [input.address, input.city, input.state, input.zip, input.country]
    .map((p) => (p || '').trim())
    .filter(Boolean);
  if (parts.length === 0) return '';

  return parts
    .join(', ')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^a-z0-9,\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\s*,\s*/g, ', ')
    .trim();
}

export function tokenJaccardSimilarity(aTokens: string[], bTokens: string[]): number {
  if (aTokens.length === 0 || bTokens.length === 0) return 0;
  const setA = new Set(aTokens);
  const setB = new Set(bTokens);
  let intersection = 0;
  for (const t of setA) {
    if (setB.has(t)) intersection++;
  }
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}
