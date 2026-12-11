import * as cheerio from 'cheerio';
import { Database } from '../db';
import { normalizeEmail, normalizePhone } from '../normalization/normalizer';

export type EmailClass = 'general_business' | 'department' | 'personal_looking' | 'unclassified';

export interface ExtractedContactCandidate {
  pointType: 'general_email' | 'main_phone';
  rawValue: string;
  normalizedValue: string;
  sourceUrl: string;
  extractionMethod: 'mailto_link' | 'tel_link' | 'structured_metadata' | 'contact_section_text' | 'visible_text';
  confidence: number;
  emailClass?: EmailClass;
  domainConsistent?: boolean;
  reviewStatus: 'accepted' | 'needs_review';
  validationStatus: 'valid_syntax' | 'valid_format' | 'country_code_confirmed';
  evidenceSnippet?: string;
}

const GENERAL_BUSINESS_LOCALS = new Set([
  'info', 'contact', 'hello', 'hi', 'enquiries', 'enquiry', 'inquiry',
  'inquiries', 'office', 'mail', 'reception', 'general', 'team', 'connect',
  'desk', 'company', 'hq', 'adminoffice'
]);

const DEPARTMENT_LOCALS = new Set([
  'sales', 'support', 'help', 'helpdesk', 'accounts', 'accounting', 'billing',
  'admin', 'press', 'media', 'legal', 'orders', 'bookings', 'booking',
  'reservations', 'hr', 'careers', 'jobs', 'marketing', 'service',
  'customerservice', 'customer.service', 'compliance', 'finance', 'partners',
  'newbusiness', 'business', 'commercial', 'operations', 'ops', 'feedback',
  'london', 'dubai', 'uk', 'us', 'uae'
]);

const EXCLUDED_AUTOMATED_LOCALS = new Set([
  'noreply', 'no-reply', 'no_reply', 'donotreply', 'do-not-reply',
  'mailer-daemon', 'bounce', 'bounces', 'notifications', 'notification'
]);

const FREEMAIL_DOMAINS = new Set([
  'gmail.com', 'googlemail.com', 'yahoo.com', 'yahoo.co.uk', 'hotmail.com',
  'hotmail.co.uk', 'outlook.com', 'live.com', 'msn.com', 'icloud.com', 'aol.com',
  'proton.me', 'protonmail.com'
]);

const COMMON_PERSONAL_FIRST_NAMES = new Set([
  'john', 'james', 'robert', 'michael', 'william', 'david', 'richard', 'thomas',
  'charles', 'daniel', 'matthew', 'mark', 'paul', 'andrew', 'joshua', 'kevin',
  'brian', 'george', 'edward', 'peter', 'stephen', 'adam', 'alex', 'ben',
  'mary', 'patricia', 'jennifer', 'linda', 'elizabeth', 'barbara', 'susan',
  'jessica', 'sarah', 'karen', 'lisa', 'nancy', 'margaret', 'sandra', 'ashley',
  'emily', 'emma', 'olivia', 'sophia', 'claire', 'hannah', 'rachel', 'laura',
  'ali', 'ahmed', 'muhammad', 'mohammed', 'omar', 'usman', 'bilal', 'fatima',
  'ayesha', 'zainab', 'hassan', 'tariq', 'imran', 'faisal', 'khalid', 'salman'
]);

const EMAIL_REGEX = /[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}/g;
const PHONE_CANDIDATE_REGEX = /(?:(?:\+|00)\d{1,3}[\s.\-]?)?(?:\(0\)|\(\d{2,5}\)|\d{2,5})[\s.\-]?\d{2,5}[\s.\-]?\d{2,5}(?:[\s.\-]?\d{1,5})?/g;

export function classifyEmail(email: string): { emailClass: EmailClass; excludedAutomated: boolean } {
  const parts = email.toLowerCase().split('@');
  if (parts.length !== 2) return { emailClass: 'unclassified', excludedAutomated: false };

  const localBase = parts[0].split('+')[0];
  const domain = parts[1];

  if (EXCLUDED_AUTOMATED_LOCALS.has(localBase)) {
    return { emailClass: 'unclassified', excludedAutomated: true };
  }

  if (GENERAL_BUSINESS_LOCALS.has(localBase)) {
    return { emailClass: 'general_business', excludedAutomated: false };
  }

  if (DEPARTMENT_LOCALS.has(localBase)) {
    return { emailClass: 'department', excludedAutomated: false };
  }

  // Personal-looking patterns: first.last, first_last, f.last, or single known first name
  if (
    /^[a-z]{2,20}[._][a-z]{2,20}$/.test(localBase) ||
    /^[a-z][._-][a-z]{2,20}$/.test(localBase) ||
    COMMON_PERSONAL_FIRST_NAMES.has(localBase)
  ) {
    return { emailClass: 'personal_looking', excludedAutomated: false };
  }

  if (FREEMAIL_DOMAINS.has(domain) && /^[a-z]+[0-9]{1,4}$/.test(localBase)) {
    return { emailClass: 'personal_looking', excludedAutomated: false };
  }

  return { emailClass: 'unclassified', excludedAutomated: false };
}

export function isEmailDomainConsistent(emailDomain: string, companyDomain?: string | null): boolean {
  if (!companyDomain) return false;
  const ed = emailDomain.toLowerCase().replace(/^www\./, '');
  const cd = companyDomain.toLowerCase().replace(/^www\./, '');
  if (!ed || !cd) return false;
  return ed === cd || ed.endsWith(`.${cd}`) || cd.endsWith(`.${ed}`);
}

function collectJsonLdContacts($: cheerio.CheerioAPI): { emails: string[]; phones: string[] } {
  const emails: string[] = [];
  const phones: string[] = [];

  const visit = (node: any) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    if (typeof node.email === 'string') emails.push(node.email);
    if (typeof node.telephone === 'string') phones.push(node.telephone);
    if (node.contactPoint) visit(node.contactPoint);
    if (node['@graph']) visit(node['@graph']);
  };

  $('script[type="application/ld+json"]').each((_i, el) => {
    try {
      const parsed = JSON.parse($(el).html() || '{}');
      visit(parsed);
    } catch { /* skip invalid json-ld */ }
  });

  return { emails, phones };
}

function isLikelyFaxContext(fullText: string, matchIndex: number): boolean {
  const start = Math.max(0, matchIndex - 20);
  const prefix = fullText.slice(start, matchIndex).toLowerCase();
  return /\bfax\b|\bfacsimile\b/.test(prefix);
}

export function extractContactsFromHtml(params: {
  html: string;
  pageUrl: string;
  companyDomain?: string | null;
  countryCode?: string | null;
}): ExtractedContactCandidate[] {
  const { html, pageUrl, companyDomain, countryCode } = params;
  if (!html || typeof html !== 'string') return [];

  const $ = cheerio.load(html);
  // Strip script/style/noscript from visible text evaluation after JSON-LD reading
  const jsonLd = collectJsonLdContacts($);
  $('script, style, noscript, svg').remove();

  const candidates = new Map<string, ExtractedContactCandidate>();

  const addEmail = (
    rawEmail: string,
    method: ExtractedContactCandidate['extractionMethod'],
    confidence: number,
    snippet?: string
  ) => {
    const norm = normalizeEmail(rawEmail);
    if (!norm.valid || !norm.email || !norm.domain) return;

    const { emailClass, excludedAutomated } = classifyEmail(norm.email);
    if (excludedAutomated) return;

    const domainConsistent = isEmailDomainConsistent(norm.domain, companyDomain);
    const eligibleClass = emailClass === 'general_business' || emailClass === 'department';
    const reviewStatus: 'accepted' | 'needs_review' =
      eligibleClass && domainConsistent ? 'accepted' : 'needs_review';

    const key = `email:${norm.email}`;
    const existing = candidates.get(key);
    if (!existing || confidence > existing.confidence) {
      candidates.set(key, {
        pointType: 'general_email',
        rawValue: rawEmail.trim(),
        normalizedValue: norm.email,
        sourceUrl: pageUrl,
        extractionMethod: method,
        confidence,
        emailClass,
        domainConsistent,
        reviewStatus,
        validationStatus: 'valid_syntax',
        evidenceSnippet: snippet?.slice(0, 160)
      });
    }
  };

  const addPhone = (
    rawPhone: string,
    method: ExtractedContactCandidate['extractionMethod'],
    confidence: number,
    snippet?: string
  ) => {
    const cleaned = rawPhone.replace(/^tel:/i, '').split('?')[0].trim();
    if (!cleaned || cleaned.length < 7) return;
    const norm = normalizePhone(cleaned, countryCode || undefined);
    if (!norm.valid || !norm.e164) return;

    const confirmedCountry = Boolean(
      norm.countryCode && countryCode && norm.countryCode.toUpperCase() === countryCode.toUpperCase()
    );
    const validationStatus: ExtractedContactCandidate['validationStatus'] = confirmedCountry
      ? 'country_code_confirmed'
      : 'valid_format';

    const key = `phone:${norm.e164}`;
    const existing = candidates.get(key);
    if (!existing || confidence > existing.confidence) {
      candidates.set(key, {
        pointType: 'main_phone',
        rawValue: cleaned,
        normalizedValue: norm.e164,
        sourceUrl: pageUrl,
        extractionMethod: method,
        confidence,
        reviewStatus: 'accepted',
        validationStatus,
        evidenceSnippet: snippet?.slice(0, 160)
      });
    }
  };

  // 1. mailto: and tel: links
  $('a[href^="mailto:"], a[href^="MAILTO:"]').each((_i, el) => {
    const href = $(el).attr('href') || '';
    addEmail(href, 'mailto_link', 0.95, $(el).text().trim());
  });
  $('a[href^="tel:"], a[href^="TEL:"]').each((_i, el) => {
    const href = $(el).attr('href') || '';
    addPhone(href, 'tel_link', 0.95, $(el).text().trim());
  });

  // 2. Structured JSON-LD metadata
  for (const em of jsonLd.emails) {
    addEmail(em, 'structured_metadata', 0.92, 'application/ld+json');
  }
  for (const ph of jsonLd.phones) {
    addPhone(ph, 'structured_metadata', 0.92, 'application/ld+json');
  }

  // 3. Priority contact & footer sections
  const sectionText = $('footer, [class*="contact"], [id*="contact"], address, header')
    .map((_i, el) => $(el).text())
    .get()
    .join(' \n ');

  for (const m of sectionText.matchAll(EMAIL_REGEX)) {
    addEmail(m[0], 'contact_section_text', 0.85, sectionText.slice(Math.max(0, (m.index || 0) - 30), (m.index || 0) + 60));
  }
  for (const m of sectionText.matchAll(PHONE_CANDIDATE_REGEX)) {
    if (!isLikelyFaxContext(sectionText, m.index || 0)) {
      addPhone(m[0], 'contact_section_text', 0.85, sectionText.slice(Math.max(0, (m.index || 0) - 30), (m.index || 0) + 40));
    }
  }

  // 4. General visible body text
  const bodyText = $('body').text().replace(/\s+/g, ' ');
  for (const m of bodyText.matchAll(EMAIL_REGEX)) {
    addEmail(m[0], 'visible_text', 0.75, bodyText.slice(Math.max(0, (m.index || 0) - 30), (m.index || 0) + 60));
  }
  for (const m of bodyText.matchAll(PHONE_CANDIDATE_REGEX)) {
    if (!isLikelyFaxContext(bodyText, m.index || 0)) {
      addPhone(m[0], 'visible_text', 0.75, bodyText.slice(Math.max(0, (m.index || 0) - 30), (m.index || 0) + 40));
    }
  }

  return Array.from(candidates.values());
}

/**
 * Persist extracted contact candidates without overwriting existing stronger candidates.
 */
export async function saveExtractedContacts(
  db: Database,
  companyId: number,
  extracted: ExtractedContactCandidate[]
): Promise<{ emailsSaved: number; phonesSaved: number }> {
  let emailsSaved = 0;
  let phonesSaved = 0;
  const now = new Date().toISOString();

  for (const c of extracted) {
    const res = await db.run(
      `INSERT INTO contact_points (
        company_id, point_type, value, normalized_value, source_url, extraction_method,
        validation_status, confidence, email_class, domain_consistent, review_status,
        evidence_snippet, extracted_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(company_id, point_type, LOWER(value)) DO UPDATE SET
        confidence = CASE WHEN excluded.confidence > contact_points.confidence THEN excluded.confidence ELSE contact_points.confidence END,
        source_url = COALESCE(contact_points.source_url, excluded.source_url),
        email_class = COALESCE(contact_points.email_class, excluded.email_class),
        domain_consistent = COALESCE(contact_points.domain_consistent, excluded.domain_consistent)`,
      [
        companyId,
        c.pointType,
        c.normalizedValue,
        c.normalizedValue,
        c.sourceUrl,
        c.extractionMethod,
        c.validationStatus,
        c.confidence,
        c.emailClass || null,
        c.domainConsistent === undefined ? null : (c.domainConsistent ? 1 : 0),
        c.reviewStatus,
        c.evidenceSnippet || null,
        now
      ]
    );
    if ((res.changes || 0) > 0) {
      if (c.pointType === 'general_email') emailsSaved++;
      else phonesSaved++;
    }
  }

  // Fill primary company email/phone ONLY if not already populated and candidate is accepted
  const acceptedEmails = extracted
    .filter((e) => e.pointType === 'general_email' && e.reviewStatus === 'accepted')
    .sort((a, b) => b.confidence - a.confidence);
  const acceptedPhones = extracted
    .filter((p) => p.pointType === 'main_phone' && p.reviewStatus === 'accepted')
    .sort((a, b) => b.confidence - a.confidence);

  if (acceptedEmails.length > 0) {
    const bestEmail = acceptedEmails[0];
    await db.run(
      `UPDATE businesses SET
        general_email = COALESCE(NULLIF(general_email, ''), ?),
        email = COALESCE(NULLIF(email, ''), ?),
        contact_source_url = COALESCE(NULLIF(contact_source_url, ''), ?),
        email_verification_status = CASE
          WHEN email_verification_status IN ('domain_mx_present', 'externally_verified') THEN email_verification_status
          ELSE ?
        END,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = ?`,
      [bestEmail.normalizedValue, bestEmail.normalizedValue, bestEmail.sourceUrl, bestEmail.validationStatus, companyId]
    );
  }

  if (acceptedPhones.length > 0) {
    const bestPhone = acceptedPhones[0];
    await db.run(
      `UPDATE businesses SET
        main_phone = COALESCE(NULLIF(main_phone, ''), ?),
        phone = COALESCE(NULLIF(phone, ''), ?),
        contact_source_url = COALESCE(NULLIF(contact_source_url, ''), ?),
        phone_validation_status = CASE
          WHEN phone_validation_status = 'externally_verified' THEN phone_validation_status
          ELSE ?
        END,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = ?`,
      [bestPhone.normalizedValue, bestPhone.normalizedValue, bestPhone.sourceUrl, bestPhone.validationStatus, companyId]
    );
  }

  return { emailsSaved, phonesSaved };
}

