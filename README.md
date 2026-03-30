# XAUUSD Grid+EA Bot

ระบบ Grid Trading + Expert Advisor สำหรับ XAUUSD บน MT5 ด้วย Node.js

## Features
- **Grid Engine** — วาง limit orders ทั้ง buy/sell ตาม grid levels อัตโนมัติ
- **EA Engine** — Trend filter (EMA), Momentum (RSI), Dynamic spacing (ATR)
- **Risk Manager** — Max drawdown, daily loss limit, equity stop
- **Backtest Engine** — รัน backtest จาก CSV data พร้อม report ครบ
- **Web Dashboard** — ตั้งค่า + ดู stats + รัน backtest ผ่าน browser

## Quick Start

### 1. Install
```bash
npm install
```

### 2. Setup .env
```bash
cp .env.example .env
# แก้ไข META_API_TOKEN และ MT5_ACCOUNT_ID
```

### 3. Run Backtest (ไม่ต้องมี MT5 account)
```bash
npm run backtest
```
> ถ้าไม่มี CSV จะ generate sample data อัตโนมัติ

### 4. Dashboard
```bash
npm run dashboard
# เปิด http://localhost:3000
```

### 5. Live Trading
```bash
npm run live
```

## ตั้งค่า settings.json

| Section | Key | คำอธิบาย |
|---------|-----|---------|
| grid | gridLevels | จำนวน levels ทั้งหมด |
| grid | spacing | ระยะห่างระหว่าง level (points) |
| grid | lotSize | lot size ต่อ order |
| grid | takeProfit | TP เป็น points (0 = ไม่มี) |
| grid | direction | `both` / `long` / `short` |
| ea | trendFilter | เปิด/ปิด trend filter |
| ea | dynamicSpacing | ปรับ spacing ตาม ATR |
| risk | maxDrawdownPercent | หยุดเมื่อ drawdown เกิน % |
| risk | maxOpenPositions | จำนวน position สูงสุด |

## CSV Format (Historical Data)

```csv
time,open,high,low,close,volume
2024-01-01T00:00:00Z,2063.5,2064.2,2062.8,2063.9,350
```

## MetaAPI Setup
1. สมัคร https://app.metaapi.cloud (free tier มีให้)
2. เชื่อม MT5 account
3. copy Token และ Account ID ใส่ .env
