const fs   = require('fs');
const path = require('path');
const { parse } = require('csv-parse/sync');
const logger = require('../utils/logger');

class DataLoader {
  constructor() {
    this.candles = [];
  }

  loadCSV(filePath) {
    const absPath = path.resolve(filePath);
    if (!fs.existsSync(absPath)) {
      throw new Error(`CSV file not found: ${absPath}`);
    }

    logger.info(`Loading historical data from: ${absPath}`);
    const content = fs.readFileSync(absPath, 'utf8');

    // Auto-detect delimiter (tab or comma)
    const delimiter = content.includes('\t') ? '\t' : ',';

    const records = parse(content, {
      columns: true,
      skip_empty_lines: true,
      trim: true,
      delimiter
    });

    this.candles = records.map(row => {
      // MT5 format: <DATE> + <TIME> separate columns, dots in date "2025.03.01"
      const dateStr = row['<DATE>'] || row.date || row.Date || row.time || row.Time || '';
      const timeStr = row['<TIME>'] || '';
      let timeVal;
      if (row['<DATE>']) {
        // Combine date + time, replace dots with dashes
        const combined = `${dateStr.replace(/\./g, '-')}T${timeStr || '00:00:00'}`;
        timeVal = new Date(combined);
      } else {
        timeVal = new Date(dateStr);
      }

      return {
        time:   timeVal,
        open:   parseFloat(row['<OPEN>']  || row.open  || row.Open),
        high:   parseFloat(row['<HIGH>']  || row.high  || row.High),
        low:    parseFloat(row['<LOW>']   || row.low   || row.Low),
        close:  parseFloat(row['<CLOSE>'] || row.close || row.Close),
        volume: parseFloat(row['<TICKVOL>'] || row['<VOL>'] || row.volume || row.Volume || 0)
      };
    }).filter(c => !isNaN(c.open) && !isNaN(c.close) && !isNaN(c.time.getTime()));

    logger.info(`Loaded ${this.candles.length} candles`);
    return this.candles;
  }

  filter(startDate, endDate) {
    const start = new Date(startDate);
    const end   = new Date(endDate);
    this.candles = this.candles.filter(c => c.time >= start && c.time <= end);
    logger.info(`Filtered to ${this.candles.length} candles (${startDate} ~ ${endDate})`);
    return this.candles;
  }

  getCandles() { return this.candles; }

  generateSampleCSV(outputPath, periods = 5000) {
    logger.info(`Generating sample XAUUSD M15 data (${periods} bars)...`);
    let price  = 2000.0;
    let time   = new Date('2024-01-01T00:00:00Z');
    const rows = ['time,open,high,low,close,volume'];

    for (let i = 0; i < periods; i++) {
      const open  = price;
      const move  = (Math.random() - 0.5) * 6;
      const close = parseFloat((open + move).toFixed(2));
      const high  = parseFloat((Math.max(open, close) + Math.random() * 3).toFixed(2));
      const low   = parseFloat((Math.min(open, close) - Math.random() * 3).toFixed(2));
      const vol   = Math.floor(Math.random() * 500 + 100);

      rows.push(`${time.toISOString()},${open},${high},${low},${close},${vol}`);
      price = close;
      time  = new Date(time.getTime() + 15 * 60 * 1000);
    }

    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    fs.writeFileSync(outputPath, rows.join('\n'));
    logger.info(`Sample data saved to: ${outputPath}`);
    return outputPath;
  }
}

module.exports = DataLoader;
