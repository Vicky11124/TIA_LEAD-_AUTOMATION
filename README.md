# 🚨 Business Lead Scraper

A powerful, open-source web application for scraping and analyzing business leads from public sources. Designed to identify potential customers for website development, SEO, and digital marketing services.

## Features

✨ **Web-Based Interface** - Access via browser at `http://localhost:3000`

🔍 **Multi-Source Scraping** - Collect from Google Maps and business directories

📊 **Automatic Analysis** - Analyze websites for UI/Performance/SEO quality

📧 **Email Extraction** - Extract publicly displayed business emails

🎯 **Smart Lead Scoring** - Higher scores for businesses with worse websites (best prospects)

💾 **Excel Export** - Download leads with all metrics

🚀 **Real-Time Progress** - Live updates during scraping

## Quick Start

### Prerequisites

- **Node.js** v16+ (https://nodejs.org/)
- **npm** v8+ (comes with Node.js)

### Windows Users

Simply double-click `run.bat` - it will handle all setup and start the application.

### Mac/Linux Users

```bash
# Install dependencies
npm install

# Install Playwright browsers
npm run install-browsers

# Start the application
npm run dev
```

The application will start on:
- Frontend: `http://localhost:3000`
- Backend: `http://localhost:3001`

The browser should open automatically. If not, navigate to `http://localhost:3000`.

## How It Works

### 1. Search
Enter a keyword and location (e.g., "Construction Companies" in "Houston, Texas")

### 2. Scrape
The app collects businesses from:
- **Google Maps** - Public business listings
- **Business Directories** - YellowPages, Yelp

### 3. Analyze
For each business with a website:
- Check HTTPS support
- Measure page load time
- Test mobile friendliness
- Calculate UI/Performance/SEO scores

### 4. Extract
Find publicly displayed business email addresses

### 5. Score
Calculate a lead score (0-100):
- **Businesses WITHOUT websites** get the highest scores (major opportunity)
- **Websites with poor UI/Performance/SEO** get higher scores
- **Established businesses with bad websites** are the best prospects
- **Already excellent websites** get lower scores

### 6. Export
Download results as Excel with professional formatting

## Lead Score Explained

The lead score identifies businesses most likely to need website/SEO services:

```
Score 80-100: 🔥 Excellent Prospect
- Established business (good ratings/reviews)
- Poor website quality (UI, Performance, SEO)
- High sales conversion potential

Score 60-79: ✨ Good Prospect
- Moderate website issues
- Established presence online

Score 40-59: ⭐ Fair Prospect
- Some website issues
- May have other priorities

Score 0-39: 💤 Low Prospect
- Excellent website already
- Limited service opportunity
```

## Project Structure

```
lead_scraper_web/
├── frontend/                 # React web interface
│   ├── src/
│   │   ├── components/      # React components
│   │   ├── App.tsx         # Main app
│   │   └── index.tsx       # Entry point
│   └── package.json
│
├── backend/                  # Node.js server
│   ├── src/
│   │   ├── collectors/      # Web scrapers
│   │   ├── analyzers/       # Website analyzers
│   │   ├── scoring/         # Lead scoring
│   │   ├── export/          # Excel export
│   │   ├── server.ts        # Express server
│   │   ├── db.ts            # SQLite database
│   │   └── types.ts         # TypeScript types
│   └── package.json
│
├── leads.db                  # Local SQLite database
├── package.json              # Root package.json
├── run.bat                   # Windows startup script
└── README.md                 # This file
```

## Configuration

### API Ports
- Backend: `3001` (configurable via `PORT` env variable)
- Frontend: `3000` (React default)

### Database
- Location: `./leads.db` (SQLite)
- Auto-created on first run
- Can be deleted to reset all data

## Data Fields

Each business record includes:

**Business Info**
- Name, Category, Description

**Location**
- Address, City, State, ZIP, Country

**Contact**
- Phone, Email, Website

**Ratings**
- Rating (1-5), Review Count

**Website Analysis**
- HTTPS (Yes/No)
- Load Time (ms)
- Mobile Friendly (Yes/No)

**Quality Scores (0-100)**
- UI Score
- Performance Score
- SEO Score

**Lead Score (0-100)**
- Opportunity ranking

## Advanced Usage

### Command-Line

```bash
# Development (with hot reload)
npm run dev

# Build for production
npm run build

# Run production build
npm start

# Install Playwright browsers
npm run install-browsers
```

### Environment Variables

Create a `.env` file in the backend directory:

```
PORT=3001
NODE_ENV=development
```

## Troubleshooting

### "Can't find module 'playwright'"
```bash
npm install
npm run install-browsers
```

### Port Already in Use
```bash
# Change port by setting environment variable
PORT=3002 npm run dev
```

### WebSocket Connection Failed
- Check that backend is running on port 3001
- Check browser console for errors
- Verify frontend is set to proxy to backend

### Database Locked
- Delete `leads.db` and restart
- Only one instance can access the database at a time

### Scraping Slow/Failing
- Check internet connection
- Some sources may block automated access temporarily
- Sources with errors will be skipped automatically

## Technology Stack

**Frontend**
- React 18
- TypeScript
- Axios (HTTP)
- CSS3

**Backend**
- Node.js
- Express
- TypeScript
- SQLite3
- Playwright (browser automation)
- Cheerio (HTML parsing)
- XLSX (Excel generation)

**Browser Automation**
- Playwright (Chromium)

## Privacy & Compliance

✅ Uses **only publicly accessible** information

✅ No account access or credential use

✅ No CAPTCHA bypass techniques

✅ Respects `robots.txt` and rate limits

✅ All processing is local (no cloud services)

✅ No API keys required

## Limitations

- Scraping speed depends on internet connection
- Some sites may block automated access (this is handled gracefully)
- Email extraction limited to publicly displayed emails
- Website analysis is heuristic-based, not official metrics

## Support

For issues or feature requests, check the following:

1. **Ensure Node.js is installed**: `node --version`
2. **Reinstall dependencies**: `rm -rf node_modules && npm install`
3. **Clear database**: Delete `leads.db` and restart
4. **Check logs**: Look at terminal output for detailed errors

## License

MIT License - Feel free to use and modify

## Disclaimer

This tool is for lead generation research purposes. Ensure compliance with:
- Website terms of service
- Local data protection laws
- Respectful scraping practices
- Rate limiting to avoid server overload

---

Built with ❤️ for small businesses and digital agencies
