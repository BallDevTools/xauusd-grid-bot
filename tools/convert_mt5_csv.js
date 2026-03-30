/**
 * convert_mt5_csv.js
 * แปลง MT5 export (tab-separated, M1) → XAUUSD_M15.csv ที่ BacktestEngine ใช้
 *
 * รัน: node tools/convert_mt5_csv.js [input_file] [output_file] [timeframe_minutes]
 * ตัวอย่าง: node tools/convert_mt5_csv.js data/historical/XAUUSD_M15.csv data/historical/XAUUSD_M15_converted.csv 15
 */

const fs   = require('fs');
const path = require('path');

const inputFile  = process.argv[2] || 'data/historical/XAUUSD_M15.csv';
const outputFile = process.argv[3] || 'data/historical/XAUUSD_M15_converted.csv';
const tfMinutes  = parseInt(process.argv[4] || '15', 10);

const raw = fs.readFileSync(inputFile, 'utf8');
const lines = raw.trim().split('\n');

// ── ตรวจ delimiter ──────────────────────────────────────────────────────────
const firstLine = lines[0];
const isTab = firstLine.includes('\t');
const sep   = isTab ? '\t' : ',';

// ── Skip header ─────────────────────────────────────────────────────────────
const dataLines = lines.slice(1).filter(l => l.trim());

const candles = dataLines.map(line => {
  const cols = line.split(sep).map(s => s.trim().replace(/[<>]/g, ''));
  // MT5 format: DATE TIME OPEN HIGH LOW CLOSE TICKVOL [VOL SPREAD]
  const [date, time, open, high, low, close, vol] = cols;

  // แปลง 2026.03.26 + 00:01:00 → Date object (treat as UTC)
  const [y, m, d]    = date.split('.');
  const [hh, mm, ss] = time.split(':');
  const ts = Date.UTC(+y, +m - 1, +d, +hh, +mm, +(ss || 0));

  return { ts, open: +open, high: +high, low: +low, close: +close, volume: +(vol || 0) };
}).filter(c => !isNaN(c.ts) && !isNaN(c.open));

console.log(`Loaded ${candles.length} raw candles (${tfMinutes === 1 ? 'M1' : 'raw'} detected)`);

// ── Aggregate to target timeframe ───────────────────────────────────────────
const tfMs = tfMinutes * 60 * 1000;

const buckets = new Map();
for (const c of candles) {
  const bucketTs = Math.floor(c.ts / tfMs) * tfMs;
  if (!buckets.has(bucketTs)) {
    buckets.set(bucketTs, { ts: bucketTs, open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume });
  } else {
    const b = buckets.get(bucketTs);
    b.high   = Math.max(b.high, c.high);
    b.low    = Math.min(b.low, c.low);
    b.close  = c.close;
    b.volume += c.volume;
  }
}

const aggregated = [...buckets.values()].sort((a, b) => a.ts - b.ts);
console.log(`Aggregated to ${aggregated.length} M${tfMinutes} candles`);
if (aggregated.length > 0) {
  const first = new Date(aggregated[0].ts).toISOString();
  const last  = new Date(aggregated[aggregated.length - 1].ts).toISOString();
  console.log(`Range: ${first} → ${last}`);
}

// ── Write output ─────────────────────────────────────────────────────────────
const header = 'time,open,high,low,close,volume\n';
const rows   = aggregated.map(c =>
  `${new Date(c.ts).toISOString()},${c.open},${c.high},${c.low},${c.close},${c.volume}`
).join('\n');

fs.mkdirSync(path.dirname(outputFile), { recursive: true });
fs.writeFileSync(outputFile, header + rows + '\n');
console.log(`✓ Saved: ${outputFile}`);

// ── บอกว่าต้องทำอะไรต่อ ───────────────────────────────────────────────────
if (outputFile !== inputFile) {
  console.log(`\nถ้าพอใจกับผล ให้รัน:`);
  console.log(`  cp ${outputFile} ${inputFile}`);
  console.log(`หรือแก้ config ให้ชี้ไปที่ไฟล์ใหม่`);
}
