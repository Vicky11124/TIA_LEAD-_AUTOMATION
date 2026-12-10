import { Business } from '../types';

export function calculateLeadScore(business: Business): number {
  // No website = MAJOR opportunity (highest priority)
  if (!business.website) {
    return 95;
  }

  let score = 50; // Base score for businesses with websites

  // Business quality factors (add to score)
  if (business.rating && business.rating >= 4.5) {
    score += 5; // High-rated business = more trustworthy prospect
  } else if (business.rating && business.rating >= 4.0) {
    score += 3;
  }

  if (business.review_count && business.review_count >= 100) {
    score += 8; // Established business with good reputation
  } else if (business.review_count && business.review_count >= 20) {
    score += 4;
  }

  // Website quality factors (INVERTED - poor website = higher score)
  // The worse the website, the higher the opportunity
  
  if (business.ui_score !== undefined) {
    // Poor UI = higher opportunity
    const uiOpportunity = 100 - business.ui_score;
    score += (uiOpportunity * 0.15); // 15% weight
  }

  if (business.performance_score !== undefined) {
    // Poor performance = higher opportunity
    const perfOpportunity = 100 - business.performance_score;
    score += (perfOpportunity * 0.12); // 12% weight
  }

  if (business.seo_score !== undefined) {
    // Poor SEO = higher opportunity
    const seoOpportunity = 100 - business.seo_score;
    score += (seoOpportunity * 0.15); // 15% weight
  }

  if (business.mobile_friendly === false) {
    score += 15; // Not mobile-friendly = major opportunity
  }

  if (business.https_enabled === false) {
    score += 8; // No HTTPS = concern + opportunity
  }

  if (business.load_time_ms && business.load_time_ms > 3000) {
    score += 10; // Slow website = clear need for optimization
  } else if (business.load_time_ms && business.load_time_ms > 1500) {
    score += 5;
  }

  // Missing email (means harder to reach, but still prospect)
  if (!business.email) {
    score += 3;
  }

  // Missing phone (smaller operation potentially)
  if (!business.phone) {
    score += 2;
  }

  // Normalize to 0-100
  score = Math.min(100, Math.max(0, score));

  return Math.round(score);
}

export function scoreBusinesses(businesses: Business[]): Business[] {
  return businesses.map(business => ({
    ...business,
    lead_score: calculateLeadScore(business)
  }));
}

export function sortByLeadScore(businesses: Business[]): Business[] {
  return businesses.sort((a, b) => (b.lead_score || 0) - (a.lead_score || 0));
}

// Example scoring breakdown for documentation
export function explainScore(business: Business): string {
  const lines: string[] = [];
  
  lines.push(`Lead Score Breakdown for ${business.name}:`);
  lines.push('');

  const score = calculateLeadScore(business);
  
  if (!business.website) {
    lines.push('✓ No website: Major opportunity (+95)');
  } else {
    lines.push('Base score: 50 (has website)');
    
    if (business.rating && business.rating >= 4.5) {
      lines.push(`✓ High rating (${business.rating}): +5`);
    }
    
    if (business.review_count && business.review_count >= 100) {
      lines.push(`✓ Established (${business.review_count} reviews): +8`);
    }
    
    if (business.ui_score !== undefined) {
      const opportunity = 100 - business.ui_score;
      lines.push(`• Poor UI score (${business.ui_score}): +${(opportunity * 0.15).toFixed(0)}`);
    }
    
    if (business.performance_score !== undefined) {
      const opportunity = 100 - business.performance_score;
      lines.push(`• Poor performance (${business.performance_score}): +${(opportunity * 0.12).toFixed(0)}`);
    }
    
    if (business.seo_score !== undefined) {
      const opportunity = 100 - business.seo_score;
      lines.push(`• Poor SEO (${business.seo_score}): +${(opportunity * 0.15).toFixed(0)}`);
    }
    
    if (business.mobile_friendly === false) {
      lines.push('✗ Not mobile-friendly: +15');
    }
    
    if (business.load_time_ms && business.load_time_ms > 3000) {
      lines.push(`⏱ Slow load time (${business.load_time_ms}ms): +10`);
    }
  }
  
  lines.push('');
  lines.push(`Final Lead Score: ${score}`);
  
  return lines.join('\n');
}
