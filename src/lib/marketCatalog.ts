export type MarketGroup = 'Indices' | 'Commodities' | 'Crypto';

export interface MarketSpec {
  id: string;
  label: string;
  group: MarketGroup;
  cboePrimary: string;
  cboeIndex?: string;
  hlCoin: string | null;
  yahooFallbackSymbol: string;
  googleQuote?: string;
  futureLabel: string;
  spotLabel: string;
  etfLabel: string;
  divYield: number;
  scaleMode?: 'ratio' | 'basis';
}

export const MARKET_CATALOG: MarketSpec[] = [
  // Indices
  {
    id: 'NQ',
    label: 'NQ — Nasdaq-100 (QQQ / NDX)',
    group: 'Indices',
    cboePrimary: 'QQQ',
    cboeIndex: '_NDX',
    hlCoin: 'xyz:XYZ100',
    yahooFallbackSymbol: 'NQ=F',
    googleQuote: 'NDX:INDEXNASDAQ',
    futureLabel: 'NQ1! (CME Globex)',
    spotLabel: 'NDX Spot',
    etfLabel: 'QQQ Spot',
    divYield: 0.0055,
  },
  {
    id: 'ES',
    label: 'ES — S&P 500 (SPY / SPX)',
    group: 'Indices',
    cboePrimary: 'SPY',
    cboeIndex: '_SPX',
    hlCoin: 'xyz:SP500',
    yahooFallbackSymbol: 'ES=F',
    googleQuote: '.INX:INDEXSP',
    futureLabel: 'ES1! (CME Globex)',
    spotLabel: 'SPX Spot',
    etfLabel: 'SPY Spot',
    divYield: 0.0125,
  },

  // Commodities
  {
    id: 'GC',
    label: 'GC — Gold (GLD → XAU)',
    group: 'Commodities',
    cboePrimary: 'GLD',
    hlCoin: 'xyz:GOLD',
    yahooFallbackSymbol: 'GC=F',
    googleQuote: 'GLD:NYSEARCA',
    futureLabel: 'GC1! (CME Globex)',
    spotLabel: 'Gold Spot',
    etfLabel: 'GLD Spot',
    divYield: 0,
    scaleMode: 'ratio',
  },

  // Crypto
  {
    id: 'BTC',
    label: 'BTC — Bitcoin (IBIT + Deribit)',
    group: 'Crypto',
    cboePrimary: 'IBIT',
    hlCoin: 'BTC',
    yahooFallbackSymbol: 'BTC-USD',
    googleQuote: 'BTC-USD',
    futureLabel: 'BTCUSDT (Binance)',
    spotLabel: 'BTC Spot',
    etfLabel: 'IBIT Spot',
    divYield: 0,
    scaleMode: 'ratio',
  },
];

export const MARKET_MAP = new Map<string, MarketSpec>(MARKET_CATALOG.map((m) => [m.id, m]));

export function resolveMarketSpec(symbol?: string): MarketSpec {
  const key = String(symbol || 'NQ').toUpperCase().trim();
  return MARKET_MAP.get(key) || MARKET_CATALOG[0];
}
