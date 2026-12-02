//! Pure logic (no syscalls): Pyth price parsing, the settlement rule, market names and the record layout.
//! Everything here is unit-tested on the host with `cargo test`.

/// SOL/USD price exponent on Pyth (prices are integers times 10^-8).
pub const EXPO: i32 = -8;
/// Strikes must be whole cents: 0.01 USD = 10^6 price units.
pub const CENT: i64 = 1_000_000;
/// A price counts for settlement only if it was published within this many seconds after expiry.
/// The devnet push feed has a ~32 s heartbeat (measured 1 Dec 2026), so the window holds about two pushes: the
/// settler has almost no choice of price, and the keeper polls every 2 s to settle on the first one.
pub const WINDOW_SECS: i64 = 60;
/// Reject prices whose confidence interval is wider than 1% of the price (100 bps).
pub const MAX_CONF_BPS: u64 = 100;
/// If nobody settled from the oracle in the window, the creator may settle by hand from this long after expiry.
/// Once the 60 s window has passed the oracle path is closed for good, so waiting longer would protect nothing.
pub const FALLBACK_DELAY_SECS: i64 = 900;

pub const OUTCOME_NONE: u8 = 0;
pub const OUTCOME_YES: u8 = 1;
pub const OUTCOME_NO: u8 = 2;

pub const STATUS_OPEN: u8 = 0;
pub const STATUS_ORACLE: u8 = 1;
pub const STATUS_FALLBACK: u8 = 2;

#[derive(Debug, PartialEq, Eq)]
pub enum LogicError {
    BadPriceAccount,
    NotFullyVerified,
    WrongFeed,
    WrongExponent,
    OutsideWindow,
    ConfidenceTooWide,
    NonPositivePrice,
    TooEarly,
}

/// The fields of a Pyth `PriceUpdateV2` account that settlement needs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PythPrice {
    pub feed_id: [u8; 32],
    pub price: i64,
    pub conf: u64,
    pub expo: i32,
    pub publish_time: i64,
}

/// Anchor discriminator of `PriceUpdateV2` (sha256("account:PriceUpdateV2")[..8]).
pub const PRICE_UPDATE_V2_DISC: [u8; 8] = [34, 241, 35, 99, 157, 126, 244, 205];

/// Layout: disc(8) write_authority(32) verification_level(enum: Partial{u8}=0 -> 2 bytes, Full=1 -> 1 byte)
/// feed_id(32) price(i64) conf(u64) exponent(i32) publish_time(i64) prev_publish_time(i64) ema_price ema_conf posted_slot.
/// Returns the price only for the `Full` (all Wormhole guardians) verification level.
pub fn parse_price_update(data: &[u8]) -> Result<PythPrice, LogicError> {
    if data.len() < 8 + 32 + 1 || data[..8] != PRICE_UPDATE_V2_DISC {
        return Err(LogicError::BadPriceAccount);
    }
    let mut o = 8 + 32;
    match data[o] {
        1 => o += 1,
        0 => return Err(LogicError::NotFullyVerified),
        _ => return Err(LogicError::BadPriceAccount),
    }
    if data.len() < o + 32 + 8 + 8 + 4 + 8 {
        return Err(LogicError::BadPriceAccount);
    }
    let mut feed_id = [0u8; 32];
    feed_id.copy_from_slice(&data[o..o + 32]);
    o += 32;
    let price = i64::from_le_bytes(data[o..o + 8].try_into().unwrap());
    let conf = u64::from_le_bytes(data[o + 8..o + 16].try_into().unwrap());
    let expo = i32::from_le_bytes(data[o + 16..o + 20].try_into().unwrap());
    let publish_time = i64::from_le_bytes(data[o + 20..o + 28].try_into().unwrap());
    Ok(PythPrice { feed_id, price, conf, expo, publish_time })
}

/// The settlement rule. Returns OUTCOME_YES if the price is strictly above the strike, else OUTCOME_NO.
pub fn settle(p: &PythPrice, feed_id: &[u8; 32], strike: i64, end_ts: i64) -> Result<u8, LogicError> {
    if &p.feed_id != feed_id {
        return Err(LogicError::WrongFeed);
    }
    if p.expo != EXPO {
        return Err(LogicError::WrongExponent);
    }
    if p.publish_time < end_ts || p.publish_time > end_ts + WINDOW_SECS {
        return Err(LogicError::OutsideWindow);
    }
    if p.price <= 0 {
        return Err(LogicError::NonPositivePrice);
    }
    // conf / price <= MAX_CONF_BPS / 10_000, in u128 so it cannot overflow.
    if (p.conf as u128) * 10_000 > (p.price as u128) * (MAX_CONF_BPS as u128) {
        return Err(LogicError::ConfidenceTooWide);
    }
    Ok(if p.price > strike { OUTCOME_YES } else { OUTCOME_NO })
}

/// True while the oracle path can still settle this market: the push account holds a valid price inside the window.
/// Manual settlement is refused then, so the creator can never override a price anyone could bring.
pub fn oracle_open(push_account: &[u8], feed_id: &[u8; 32], strike: i64, end_ts: i64) -> bool {
    parse_price_update(push_account).and_then(|p| settle(&p, feed_id, strike, end_ts)).is_ok()
}

/// Manual settlement (creator only, from end_ts + 15 min). The program cannot check this price any more (the push
/// account has moved on), so the creator declares the Pyth update it used; the outcome follows from that price by
/// the same rule as the oracle path, and the record is flagged STATUS_FALLBACK ("manual").
pub fn settle_manual(price: i64, publish_time: i64, strike: i64, end_ts: i64, now: i64) -> Result<u8, LogicError> {
    if now < end_ts + FALLBACK_DELAY_SECS {
        return Err(LogicError::TooEarly);
    }
    // the first update after expiry comes within ~32 s; a later one would let the creator pick among many prices
    if publish_time < end_ts || publish_time > end_ts + FALLBACK_DELAY_SECS {
        return Err(LogicError::OutsideWindow);
    }
    if price <= 0 {
        return Err(LogicError::NonPositivePrice);
    }
    Ok(if price > strike { OUTCOME_YES } else { OUTCOME_NO })
}

/// Days since 1970-01-01 -> (year, month, day). Howard Hinnant's civil_from_days.
pub fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/// Market name, built on chain so it can never disagree with the stored strike and expiry.
/// Example: "SOL above $73.50 at 2026-12-01 14:00 UTC" (at most 64 bytes, the pm-AMM limit).
pub fn market_name(strike: i64, end_ts: i64) -> String {
    let cents = strike / CENT;
    let (y, m, d) = civil_from_days(end_ts.div_euclid(86_400));
    let secs = end_ts.rem_euclid(86_400);
    format!(
        "SOL above ${}.{:02} at {:04}-{:02}-{:02} {:02}:{:02} UTC",
        cents / 100,
        cents % 100,
        y,
        m,
        d,
        secs / 3600,
        (secs % 3600) / 60
    )
}

/// On-chain record of one Strike market, stored in the PDA ["strike", pm_market].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Record {
    pub bump: u8,
    pub status: u8,
    pub outcome: u8,
    pub seed_bps: u16,
    pub pm_market: [u8; 32],
    pub creator: [u8; 32],
    pub market_id: u64,
    pub strike: i64,
    pub end_ts: i64,
    pub created_ts: i64,
    pub settle_price: i64,
    pub settle_conf: u64,
    pub settle_publish_time: i64,
    pub settle_slot: u64,
    pub resolved_ts: i64,
    pub resolver: [u8; 32],
    /// Manual settlement only: signature of the Pyth push-oracle transaction the declared price came from.
    pub settle_sig: [u8; 64],
}

impl Default for Record {
    fn default() -> Self {
        Record {
            bump: 0,
            status: 0,
            outcome: 0,
            seed_bps: 0,
            pm_market: [0; 32],
            creator: [0; 32],
            market_id: 0,
            strike: 0,
            end_ts: 0,
            created_ts: 0,
            settle_price: 0,
            settle_conf: 0,
            settle_publish_time: 0,
            settle_slot: 0,
            resolved_ts: 0,
            resolver: [0; 32],
            settle_sig: [0; 64],
        }
    }
}

pub const RECORD_TAG: [u8; 8] = *b"strike01";
pub const RECORD_LEN: usize = 248;

impl Record {
    pub fn pack(&self, out: &mut [u8]) {
        out[..8].copy_from_slice(&RECORD_TAG);
        out[8] = self.bump;
        out[9] = self.status;
        out[10] = self.outcome;
        out[11..13].copy_from_slice(&self.seed_bps.to_le_bytes());
        out[13..16].fill(0);
        out[16..48].copy_from_slice(&self.pm_market);
        out[48..80].copy_from_slice(&self.creator);
        out[80..88].copy_from_slice(&self.market_id.to_le_bytes());
        out[88..96].copy_from_slice(&self.strike.to_le_bytes());
        out[96..104].copy_from_slice(&self.end_ts.to_le_bytes());
        out[104..112].copy_from_slice(&self.created_ts.to_le_bytes());
        out[112..120].copy_from_slice(&self.settle_price.to_le_bytes());
        out[120..128].copy_from_slice(&self.settle_conf.to_le_bytes());
        out[128..136].copy_from_slice(&self.settle_publish_time.to_le_bytes());
        out[136..144].copy_from_slice(&self.settle_slot.to_le_bytes());
        out[144..152].copy_from_slice(&self.resolved_ts.to_le_bytes());
        out[152..184].copy_from_slice(&self.resolver);
        out[184..248].copy_from_slice(&self.settle_sig);
    }

    pub fn unpack(d: &[u8]) -> Option<Record> {
        if d.len() < RECORD_LEN || d[..8] != RECORD_TAG {
            return None;
        }
        let a32 = |o: usize| -> [u8; 32] { d[o..o + 32].try_into().unwrap() };
        let i = |o: usize| i64::from_le_bytes(d[o..o + 8].try_into().unwrap());
        let u = |o: usize| u64::from_le_bytes(d[o..o + 8].try_into().unwrap());
        Some(Record {
            bump: d[8],
            status: d[9],
            outcome: d[10],
            seed_bps: u16::from_le_bytes([d[11], d[12]]),
            pm_market: a32(16),
            creator: a32(48),
            market_id: u(80),
            strike: i(88),
            end_ts: i(96),
            created_ts: i(104),
            settle_price: i(112),
            settle_conf: u(120),
            settle_publish_time: i(128),
            settle_slot: u(136),
            resolved_ts: i(144),
            resolver: a32(152),
            settle_sig: d[184..248].try_into().unwrap(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const FEED: [u8; 32] = [7u8; 32];

    fn account_bytes(level: &[u8], price: i64, conf: u64, expo: i32, publish_time: i64) -> Vec<u8> {
        let mut v = PRICE_UPDATE_V2_DISC.to_vec();
        v.extend_from_slice(&[9u8; 32]); // write authority
        v.extend_from_slice(level);
        v.extend_from_slice(&FEED);
        v.extend_from_slice(&price.to_le_bytes());
        v.extend_from_slice(&conf.to_le_bytes());
        v.extend_from_slice(&expo.to_le_bytes());
        v.extend_from_slice(&publish_time.to_le_bytes());
        v.extend_from_slice(&(publish_time - 1).to_le_bytes());
        v.extend_from_slice(&[0u8; 8 + 8 + 8]);
        v
    }

    #[test]
    fn parses_the_real_devnet_account() {
        // SOL/USD push account 7UVimffx… read from devnet on 1 Dec 2026, 19:13 Sofia ($73.39).
        let b64 = "IvEjY51+9M1gMUcENA3t3zcf1CRyFI8kjp0abRpesqw6zYt/1dayQwHvDYtv2izrpB2hXUCV0do5Kg0vjtDGx7wPTPrIwoC1bbo1dbUBAAAA9woeAAAAAAD4////JwAPawAAAAAmAA9rAAAAAEbyrLQBAAAAlBMhAAAAAACKYn4fAAAAAAA=";
        let data = b64_decode(b64);
        let p = parse_price_update(&data).unwrap();
        assert_eq!(p.expo, -8);
        assert_eq!(p.price, 7_339_324_858);
        assert_eq!(p.publish_time, 1_796_145_191);
        assert_eq!(&hex(&p.feed_id)[..8], "ef0d8b6f");
    }

    #[test]
    fn rejects_partial_verification_and_garbage() {
        let partial = account_bytes(&[0, 5], 100, 1, -8, 10);
        assert_eq!(parse_price_update(&partial), Err(LogicError::NotFullyVerified));
        assert_eq!(parse_price_update(&[0u8; 50]), Err(LogicError::BadPriceAccount));
        let short = &account_bytes(&[1], 100, 1, -8, 10)[..60];
        assert_eq!(parse_price_update(short), Err(LogicError::BadPriceAccount));
    }

    #[test]
    fn settlement_window_edges() {
        let end = 1_000_000;
        let p = |t| parse_price_update(&account_bytes(&[1], 7_350_000_000, 1_000_000, -8, t)).unwrap();
        assert_eq!(settle(&p(end - 1), &FEED, 7_300_000_000, end), Err(LogicError::OutsideWindow));
        assert_eq!(settle(&p(end), &FEED, 7_300_000_000, end), Ok(OUTCOME_YES));
        assert_eq!(settle(&p(end + WINDOW_SECS), &FEED, 7_300_000_000, end), Ok(OUTCOME_YES));
        assert_eq!(settle(&p(end + WINDOW_SECS + 1), &FEED, 7_300_000_000, end), Err(LogicError::OutsideWindow));
        // the window is one minute: about two ~32 s devnet heartbeats, so the settler has little choice of price
        assert_eq!(settle(&p(end + 60), &FEED, 7_300_000_000, end), Ok(OUTCOME_YES));
        assert_eq!(settle(&p(end + 61), &FEED, 7_300_000_000, end), Err(LogicError::OutsideWindow));
    }

    #[test]
    fn strictly_above_wins_and_tie_is_no() {
        let p = parse_price_update(&account_bytes(&[1], 7_350_000_000, 1, -8, 5)).unwrap();
        assert_eq!(settle(&p, &FEED, 7_349_999_999, 5), Ok(OUTCOME_YES));
        assert_eq!(settle(&p, &FEED, 7_350_000_000, 5), Ok(OUTCOME_NO));
        assert_eq!(settle(&p, &FEED, 7_400_000_000, 5), Ok(OUTCOME_NO));
    }

    #[test]
    fn rejects_wrong_feed_exponent_confidence_and_price() {
        let ok = account_bytes(&[1], 10_000, 100, -8, 5); // conf exactly 1%: allowed
        let p = parse_price_update(&ok).unwrap();
        assert_eq!(settle(&p, &FEED, 1, 5), Ok(OUTCOME_YES));
        assert_eq!(settle(&p, &[8u8; 32], 1, 5), Err(LogicError::WrongFeed));
        let wide = parse_price_update(&account_bytes(&[1], 10_000, 101, -8, 5)).unwrap();
        assert_eq!(settle(&wide, &FEED, 1, 5), Err(LogicError::ConfidenceTooWide));
        let expo = parse_price_update(&account_bytes(&[1], 10_000, 1, -6, 5)).unwrap();
        assert_eq!(settle(&expo, &FEED, 1, 5), Err(LogicError::WrongExponent));
        let neg = parse_price_update(&account_bytes(&[1], -5, 0, -8, 5)).unwrap();
        assert_eq!(settle(&neg, &FEED, -10, 5), Err(LogicError::NonPositivePrice));
    }

    #[test]
    fn names_fit_and_read_well() {
        // 2026-12-01 14:00:00 UTC = 1796133600
        assert_eq!(market_name(7_350_000_000, 1_796_133_600), "SOL above $73.50 at 2026-12-01 14:00 UTC");
        assert_eq!(market_name(1_000_000, 0), "SOL above $0.01 at 1970-01-01 00:00 UTC");
        // leap day and year end
        assert_eq!(civil_from_days(20_512), (2026, 2, 28));
        assert_eq!(civil_from_days(20_513), (2026, 3, 1));
        assert_eq!(civil_from_days(19_782), (2024, 2, 29));
        assert_eq!(civil_from_days(20_818), (2026, 12, 31));
        let worst = market_name(i64::MAX / CENT * CENT, 253_402_300_740); // 9999-12-31 23:59
        assert!(worst.len() <= 64, "{} bytes", worst.len());
    }

    #[test]
    fn manual_settlement_waits_15_minutes_and_follows_the_declared_price() {
        let end = 1_000_000;
        let k = 7_300_000_000;
        assert_eq!(settle_manual(7_350_000_000, end + 20, k, end, end + 899), Err(LogicError::TooEarly));
        assert_eq!(settle_manual(7_350_000_000, end + 20, k, end, end + 900), Ok(OUTCOME_YES));
        assert_eq!(settle_manual(k, end + 20, k, end, end + 900), Ok(OUTCOME_NO)); // a tie is NO, as on the oracle path
        assert_eq!(settle_manual(7_350_000_000, end - 1, k, end, end + 900), Err(LogicError::OutsideWindow));
        assert_eq!(settle_manual(0, end + 20, k, end, end + 900), Err(LogicError::NonPositivePrice));
        // the declared update must come from before manual settlement opened, not a later, hand-picked one
        assert_eq!(settle_manual(7_350_000_000, end + 900, k, end, end + 5000), Ok(OUTCOME_YES));
        assert_eq!(settle_manual(7_350_000_000, end + 901, k, end, end + 5000), Err(LogicError::OutsideWindow));
    }

    #[test]
    fn manual_settlement_is_refused_while_the_oracle_path_works() {
        let end = 1_000_000;
        let acc = |t| account_bytes(&[1], 7_350_000_000, 1_000_000, -8, t);
        assert!(oracle_open(&acc(end + 30), &FEED, 7_300_000_000, end)); // a valid price in the window: use Resolve
        assert!(!oracle_open(&acc(end + 61), &FEED, 7_300_000_000, end));
        assert!(!oracle_open(&acc(end - 1), &FEED, 7_300_000_000, end));
        assert!(!oracle_open(&acc(end + 30), &[8u8; 32], 7_300_000_000, end)); // not the SOL/USD feed
        assert!(!oracle_open(&[0u8; 10], &FEED, 7_300_000_000, end));
    }

    #[test]
    fn record_roundtrip() {
        let r = Record {
            bump: 254,
            status: STATUS_ORACLE,
            outcome: OUTCOME_NO,
            seed_bps: 4321,
            pm_market: [1; 32],
            creator: [2; 32],
            market_id: 42,
            strike: 7_350_000_000,
            end_ts: 1_796_133_600,
            created_ts: 1_796_130_000,
            settle_price: 7_300_000_000,
            settle_conf: 1_800_000,
            settle_publish_time: 1_796_133_617,
            settle_slot: 528_000_000,
            resolved_ts: 1_796_133_620,
            resolver: [3; 32],
            settle_sig: [4; 64],
        };
        let mut buf = [0u8; RECORD_LEN];
        r.pack(&mut buf);
        assert_eq!(Record::unpack(&buf), Some(r));
        buf[0] = b'x';
        assert_eq!(Record::unpack(&buf), None);
    }

    fn hex(b: &[u8]) -> String {
        b.iter().map(|x| format!("{:02x}", x)).collect()
    }

    fn b64_decode(s: &str) -> Vec<u8> {
        let t = |c: u8| match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' => 62,
            _ => 63,
        };
        let s: Vec<u8> = s.bytes().filter(|&c| c != b'=').collect();
        let mut out = Vec::new();
        for ch in s.chunks(4) {
            let v: Vec<u32> = ch.iter().map(|&c| t(c) as u32).collect();
            let n = v.iter().enumerate().fold(0u32, |a, (i, x)| a | x << (18 - 6 * i));
            for i in 0..ch.len() - 1 {
                out.push((n >> (16 - 8 * i)) as u8);
            }
        }
        out
    }
}
