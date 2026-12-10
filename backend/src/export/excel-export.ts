import * as XLSX from 'xlsx';
import { Business } from '../types';
import * as fs from 'fs';
import * as path from 'path';

export function exportLeadsToExcel(businesses: Business[], filename: string = 'leads.xlsx'): string {
  // Prepare data for export
  const data = businesses.map(b => ({
    'Business Name': b.name,
    'Category': b.category || '',
    'Address': b.address || '',
    'City': b.city || '',
    'State': b.state || '',
    'ZIP': b.zip || '',
    'Phone': b.phone || '',
    'Email': b.email || '',
    'Website': b.website || '',
    'Rating': b.rating ? b.rating.toFixed(1) : '',
    'Reviews': b.review_count || '',
    'HTTPS': b.https_enabled ? 'Yes' : (b.https_enabled === false ? 'No' : ''),
    'Load Time (ms)': b.load_time_ms ? b.load_time_ms.toFixed(0) : '',
    'Mobile Friendly': b.mobile_friendly ? 'Yes' : (b.mobile_friendly === false ? 'No' : ''),
    'UI Score': b.ui_score || '',
    'Performance Score': b.performance_score || '',
    'SEO Score': b.seo_score || '',
    'Lead Score': b.lead_score || '',
    'Google Maps URL': b.google_maps_url || '',
    'Source': b.source || '',
    'Date Added': b.created_at || new Date().toISOString()
  }));

  // Create workbook
  const workbook = XLSX.utils.book_new();
  const worksheet = XLSX.utils.json_to_sheet(data);

  // Set column widths
  const colWidths = [
    { wch: 25 }, // Business Name
    { wch: 15 }, // Category
    { wch: 25 }, // Address
    { wch: 12 }, // City
    { wch: 8  }, // State
    { wch: 10 }, // ZIP
    { wch: 15 }, // Phone
    { wch: 25 }, // Email
    { wch: 25 }, // Website
    { wch: 8  }, // Rating
    { wch: 10 }, // Reviews
    { wch: 8  }, // HTTPS
    { wch: 12 }, // Load Time
    { wch: 12 }, // Mobile
    { wch: 10 }, // UI Score
    { wch: 15 }, // Performance
    { wch: 10 }, // SEO Score
    { wch: 10 }, // Lead Score
    { wch: 25 }, // Google Maps
    { wch: 12 }, // Source
    { wch: 15 }  // Date
  ];

  worksheet['!cols'] = colWidths;

  // Format header row
  const range = XLSX.utils.decode_range(worksheet['!ref'] || 'A1');
  for (let col = range.s.c; col <= range.e.c; col++) {
    const cellAddress = XLSX.utils.encode_cell({ r: 0, c: col });
    if (!worksheet[cellAddress]) continue;

    worksheet[cellAddress].fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { rgb: 'FF4472C4' }
    };
    worksheet[cellAddress].font = {
      bold: true,
      color: { rgb: 'FFFFFFFF' }
    };
    worksheet[cellAddress].alignment = {
      horizontal: 'center',
      vertical: 'center',
      wrapText: true
    };
  }

  // Freeze first row
  worksheet['!freeze'] = {
    xSplit: 0,
    ySplit: 1,
    topLeftCell: 'A2',
    activePane: 'bottomLeft'
  };

  // Add autofilter
  worksheet['!autofilter'] = { ref: XLSX.utils.encode_range(range) };

  // Format numeric columns
  for (let row = 1; row <= data.length; row++) {
    // Rating
    const ratingCell = XLSX.utils.encode_cell({ r: row, c: 9 });
    if (worksheet[ratingCell]) {
      worksheet[ratingCell].num_fmt = '0.0';
    }

    // Load Time
    const loadTimeCell = XLSX.utils.encode_cell({ r: row, c: 12 });
    if (worksheet[loadTimeCell]) {
      worksheet[loadTimeCell].num_fmt = '0';
    }

    // Scores
    const scoreColumns = [14, 15, 16, 17]; // UI, Performance, SEO, Lead
    for (const col of scoreColumns) {
      const cell = XLSX.utils.encode_cell({ r: row, c: col });
      if (worksheet[cell]) {
        worksheet[cell].num_fmt = '0';
        // Color code the lead score column
        if (col === 17 && worksheet[cell].v) {
          const score = parseInt(worksheet[cell].v);
          if (score >= 80) {
            worksheet[cell].fill = {
              type: 'pattern',
              pattern: 'solid',
              fgColor: { rgb: 'FFC6EFCE' }
            };
          } else if (score >= 60) {
            worksheet[cell].fill = {
              type: 'pattern',
              pattern: 'solid',
              fgColor: { rgb: 'FFFFEB9C' }
            };
          } else if (score >= 40) {
            worksheet[cell].fill = {
              type: 'pattern',
              pattern: 'solid',
              fgColor: { rgb: 'FFF8CBAD' }
            };
          }
        }
      }
    }
  }

  // Add worksheet to workbook
  XLSX.utils.book_append_sheet(workbook, worksheet, 'Leads');

  // Write file
  const filepath = path.join(process.cwd(), filename);
  XLSX.writeFile(workbook, filepath);

  return filepath;
}

export function getExcelFileBuffer(businesses: Business[]): Buffer {
  const data = businesses.map(b => ({
    'Business Name': b.name,
    'Category': b.category || '',
    'Address': b.address || '',
    'City': b.city || '',
    'State': b.state || '',
    'ZIP': b.zip || '',
    'Phone': b.phone || '',
    'Email': b.email || '',
    'Website': b.website || '',
    'Rating': b.rating ? b.rating.toFixed(1) : '',
    'Reviews': b.review_count || '',
    'HTTPS': b.https_enabled ? 'Yes' : (b.https_enabled === false ? 'No' : ''),
    'Load Time (ms)': b.load_time_ms ? b.load_time_ms.toFixed(0) : '',
    'Mobile Friendly': b.mobile_friendly ? 'Yes' : (b.mobile_friendly === false ? 'No' : ''),
    'UI Score': b.ui_score || '',
    'Performance Score': b.performance_score || '',
    'SEO Score': b.seo_score || '',
    'Lead Score': b.lead_score || '',
    'Source': b.source || ''
  }));

  const workbook = XLSX.utils.book_new();
  const worksheet = XLSX.utils.json_to_sheet(data);
  XLSX.utils.book_append_sheet(workbook, worksheet, 'Leads');

  return XLSX.write(workbook, { type: 'buffer' }) as Buffer;
}
