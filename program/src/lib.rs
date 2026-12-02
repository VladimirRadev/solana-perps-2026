//! Strike: a permissionless Pyth resolver for pm-AMM binary markets on "SOL above $K at time T".
//!
//! The program's PDA ["authority"] is the pm-AMM `market.authority` of every Strike market, so only this
//! program can resolve them, and it does so only from the Pyth SOL/USD price published right after expiry.
//!
//! Instructions (first data byte):
//!   0 CreateMarket  { market_id u64, end_ts i64, strike i64 (1e-8 USD, whole cents), initial_price_bps u16 }
//!   1 Resolve       {}            anyone, with the Pyth SOL/USD push account
//!   2 ResolveFallback { price i64, conf u64, publish_time i64, push_sig [u8; 64] }  creator only, from 15 min after
//!     expiry if nobody resolved by oracle in the 60 s window, and refused while the Pyth push account still holds a
//!     valid price in that window. Outcome = declared price > strike; flagged "manual".

pub mod logic;

use logic::*;
use solana_program::{
    account_info::{next_account_info, AccountInfo},
    clock::Clock,
    instruction::{AccountMeta, Instruction},
    msg,
    program::invoke_signed,
    program_error::ProgramError,
    pubkey,
    pubkey::Pubkey,
    rent::Rent,
    sysvar::Sysvar,
};

solana_program::declare_id!("B44oiLnJpiY5B6V1H7WTY2vKtYnYZZYhvfbh6GEFTckc");

pub const PM_AMM_ID: Pubkey = pubkey!("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
/// Devnet mock USDC (6 decimals) used as pm-AMM collateral.
pub const USDC_MINT: Pubkey = pubkey!("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");
const SYSTEM_PROGRAM_ID: Pubkey = pubkey!("11111111111111111111111111111111");
pub const PYTH_RECEIVER_ID: Pubkey = pubkey!("rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ");
/// Pyth sponsored push account for SOL/USD (shard 0) = PDA([0u16, feed_id], pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT).
pub const SOL_USD_PUSH: Pubkey = pubkey!("7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE");
pub const SOL_USD_FEED_ID: [u8; 32] = [
    0xef, 0x0d, 0x8b, 0x6f, 0xda, 0x2c, 0xeb, 0xa4, 0x1d, 0xa1, 0x5d, 0x40, 0x95, 0xd1, 0xda, 0x39, 0x2a, 0x0d, 0x2f,
    0x8e, 0xd0, 0xc6, 0xc7, 0xbc, 0x0f, 0x4c, 0xfa, 0xc8, 0xc2, 0x80, 0xb5, 0x6d,
];

const AUTHORITY_SEED: &[u8] = b"authority";
const RECORD_SEED: &[u8] = b"strike";
const IX_INITIALIZE_MARKET: [u8; 8] = [35, 35, 189, 193, 155, 48, 170, 203];
const IX_RESOLVE_MARKET: [u8; 8] = [155, 23, 80, 173, 46, 74, 23, 239];
const MAX_DURATION_SECS: i64 = 30 * 86_400;

#[repr(u32)]
pub enum StrikeError {
    BadArgs = 1,
    BadAccount,
    AlreadyResolved,
    TooEarly,
    Price,
    OracleOpen,
}

impl From<StrikeError> for ProgramError {
    fn from(e: StrikeError) -> Self {
        ProgramError::Custom(e as u32)
    }
}

impl From<LogicError> for ProgramError {
    fn from(e: LogicError) -> Self {
        msg!("price rejected: {:?}", e);
        if e == LogicError::TooEarly { StrikeError::TooEarly.into() } else { StrikeError::Price.into() }
    }
}

#[cfg(not(feature = "no-entrypoint"))]
solana_program::entrypoint!(process);

pub fn process(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> Result<(), ProgramError> {
    match data.split_first() {
        Some((0, rest)) => create_market(program_id, accounts, rest),
        Some((1, _)) => resolve(program_id, accounts),
        Some((2, rest)) => resolve_fallback(program_id, accounts, rest),
        _ => Err(ProgramError::InvalidInstructionData),
    }
}

fn authority_pda(program_id: &Pubkey, key: &Pubkey) -> Result<u8, ProgramError> {
    let (pda, bump) = Pubkey::find_program_address(&[AUTHORITY_SEED], program_id);
    if &pda != key {
        return Err(StrikeError::BadAccount.into());
    }
    Ok(bump)
}

fn read_record(program_id: &Pubkey, acc: &AccountInfo) -> Result<Record, ProgramError> {
    if acc.owner != program_id {
        return Err(StrikeError::BadAccount.into());
    }
    Record::unpack(&acc.try_borrow_data()?).ok_or_else(|| StrikeError::BadAccount.into())
}

/// CPI pm-AMM `resolve_market(side)` signed by the authority PDA. Side enum: Yes = 0, No = 1.
fn cpi_resolve<'a>(pm: &AccountInfo<'a>, authority: &AccountInfo<'a>, market: &AccountInfo<'a>, outcome: u8, bump: u8) -> Result<(), ProgramError> {
    let mut data = IX_RESOLVE_MARKET.to_vec();
    data.push(if outcome == OUTCOME_YES { 0 } else { 1 });
    let ix = Instruction {
        program_id: PM_AMM_ID,
        accounts: vec![AccountMeta::new_readonly(*authority.key, true), AccountMeta::new(*market.key, false)],
        data,
    };
    invoke_signed(&ix, &[authority.clone(), market.clone(), pm.clone()], &[&[AUTHORITY_SEED, &[bump]]])
}

fn create_market(program_id: &Pubkey, accounts: &[AccountInfo], args: &[u8]) -> Result<(), ProgramError> {
    if args.len() != 8 + 8 + 8 + 2 {
        return Err(StrikeError::BadArgs.into());
    }
    let market_id = u64::from_le_bytes(args[0..8].try_into().unwrap());
    let end_ts = i64::from_le_bytes(args[8..16].try_into().unwrap());
    let strike = i64::from_le_bytes(args[16..24].try_into().unwrap());
    let seed_bps = u16::from_le_bytes(args[24..26].try_into().unwrap());

    let it = &mut accounts.iter();
    let creator = next_account_info(it)?;
    let authority = next_account_info(it)?;
    let record = next_account_info(it)?;
    let market = next_account_info(it)?;
    let collateral = next_account_info(it)?;
    let yes_mint = next_account_info(it)?;
    let no_mint = next_account_info(it)?;
    let vault = next_account_info(it)?;
    let yes_meta = next_account_info(it)?;
    let no_meta = next_account_info(it)?;
    let metadata_program = next_account_info(it)?;
    let system_program = next_account_info(it)?;
    let token_program = next_account_info(it)?;
    let rent_sysvar = next_account_info(it)?;
    let pm = next_account_info(it)?;

    let now = Clock::get()?.unix_timestamp;
    if !creator.is_signer
        || strike <= 0
        || strike % CENT != 0
        || end_ts % 60 != 0
        || end_ts < now + 300
        || end_ts > now + MAX_DURATION_SECS
        || !(100..=9900).contains(&seed_bps)
    {
        return Err(StrikeError::BadArgs.into());
    }
    if pm.key != &PM_AMM_ID || collateral.key != &USDC_MINT || system_program.key != &SYSTEM_PROGRAM_ID {
        return Err(StrikeError::BadAccount.into());
    }
    let auth_bump = authority_pda(program_id, authority.key)?;
    let (record_pda, record_bump) = Pubkey::find_program_address(&[RECORD_SEED, market.key.as_ref()], program_id);
    if record.key != &record_pda {
        return Err(StrikeError::BadAccount.into());
    }

    // 1) pm-AMM initialize_market(market_id, end_ts, name, initial_price_bps), authority = our PDA (also the rent payer).
    let name = market_name(strike, end_ts);
    let mut data = IX_INITIALIZE_MARKET.to_vec();
    data.extend_from_slice(&market_id.to_le_bytes());
    data.extend_from_slice(&end_ts.to_le_bytes());
    data.extend_from_slice(&(name.len() as u32).to_le_bytes());
    data.extend_from_slice(name.as_bytes());
    data.extend_from_slice(&seed_bps.to_le_bytes());
    let metas = vec![
        AccountMeta::new(*authority.key, true),
        AccountMeta::new(*market.key, false),
        AccountMeta::new_readonly(*collateral.key, false),
        AccountMeta::new(*yes_mint.key, false),
        AccountMeta::new(*no_mint.key, false),
        AccountMeta::new(*vault.key, false),
        AccountMeta::new(*yes_meta.key, false),
        AccountMeta::new(*no_meta.key, false),
        AccountMeta::new_readonly(*metadata_program.key, false),
        AccountMeta::new_readonly(*system_program.key, false),
        AccountMeta::new_readonly(*token_program.key, false),
        AccountMeta::new_readonly(*rent_sysvar.key, false),
    ];
    invoke_signed(
        &Instruction { program_id: PM_AMM_ID, accounts: metas, data },
        &[
            authority.clone(),
            market.clone(),
            collateral.clone(),
            yes_mint.clone(),
            no_mint.clone(),
            vault.clone(),
            yes_meta.clone(),
            no_meta.clone(),
            metadata_program.clone(),
            system_program.clone(),
            token_program.clone(),
            rent_sysvar.clone(),
            pm.clone(),
        ],
        &[&[AUTHORITY_SEED, &[auth_bump]]],
    )?;

    // 2) Our record PDA, paid by the creator. Its address is predictable, so someone may have sent lamports there
    //    first; create_account would then fail, so a funded address is topped up, allocated and assigned instead.
    let lamports = Rent::get()?.minimum_balance(RECORD_LEN);
    let record_seeds: &[&[u8]] = &[RECORD_SEED, market.key.as_ref(), &[record_bump]];
    let sys = |data: Vec<u8>, metas: Vec<AccountMeta>| {
        let ix = Instruction { program_id: SYSTEM_PROGRAM_ID, accounts: metas, data };
        invoke_signed(&ix, &[creator.clone(), record.clone(), system_program.clone()], &[record_seeds])
    };
    if record.lamports() == 0 {
        // SystemInstruction::CreateAccount { lamports, space, owner }
        let metas = vec![AccountMeta::new(*creator.key, true), AccountMeta::new(*record.key, true)];
        sys([&0u32.to_le_bytes()[..], &lamports.to_le_bytes(), &(RECORD_LEN as u64).to_le_bytes(), program_id.as_ref()].concat(), metas)?;
    } else {
        let top_up = lamports.saturating_sub(record.lamports());
        if top_up > 0 {
            // SystemInstruction::Transfer { lamports }
            let metas = vec![AccountMeta::new(*creator.key, true), AccountMeta::new(*record.key, false)];
            sys([&2u32.to_le_bytes()[..], &top_up.to_le_bytes()].concat(), metas)?;
        }
        // SystemInstruction::Allocate { space }, then Assign { owner }, both signed by the record PDA
        sys([&8u32.to_le_bytes()[..], &(RECORD_LEN as u64).to_le_bytes()].concat(), vec![AccountMeta::new(*record.key, true)])?;
        sys([&1u32.to_le_bytes()[..], program_id.as_ref()].concat(), vec![AccountMeta::new(*record.key, true)])?;
    }
    let r = Record {
        bump: record_bump,
        status: STATUS_OPEN,
        outcome: OUTCOME_NONE,
        seed_bps,
        pm_market: market.key.to_bytes(),
        creator: creator.key.to_bytes(),
        market_id,
        strike,
        end_ts,
        created_ts: now,
        ..Record::default()
    };
    r.pack(&mut record.try_borrow_mut_data()?);
    msg!("strike:created market={} id={} strike={} end_ts={} seed_bps={}", market.key, market_id, strike, end_ts, seed_bps);
    Ok(())
}

fn resolve(program_id: &Pubkey, accounts: &[AccountInfo]) -> Result<(), ProgramError> {
    let it = &mut accounts.iter();
    let resolver = next_account_info(it)?;
    let record_acc = next_account_info(it)?;
    let authority = next_account_info(it)?;
    let market = next_account_info(it)?;
    let price_acc = next_account_info(it)?;
    let pm = next_account_info(it)?;

    if !resolver.is_signer || pm.key != &PM_AMM_ID {
        return Err(StrikeError::BadAccount.into());
    }
    let mut r = read_record(program_id, record_acc)?;
    if r.status != STATUS_OPEN {
        return Err(StrikeError::AlreadyResolved.into());
    }
    if market.key.to_bytes() != r.pm_market || price_acc.key != &SOL_USD_PUSH || price_acc.owner != &PYTH_RECEIVER_ID {
        return Err(StrikeError::BadAccount.into());
    }
    let bump = authority_pda(program_id, authority.key)?;
    let p = parse_price_update(&price_acc.try_borrow_data()?)?;
    let outcome = settle(&p, &SOL_USD_FEED_ID, r.strike, r.end_ts)?;

    cpi_resolve(pm, authority, market, outcome, bump)?;

    let clock = Clock::get()?;
    r.status = STATUS_ORACLE;
    r.outcome = outcome;
    r.settle_price = p.price;
    r.settle_conf = p.conf;
    r.settle_publish_time = p.publish_time;
    r.settle_slot = clock.slot;
    r.resolved_ts = clock.unix_timestamp;
    r.resolver = resolver.key.to_bytes();
    r.pack(&mut record_acc.try_borrow_mut_data()?);
    msg!(
        "strike:resolved market={} outcome={} price={} conf={} publish_time={} strike={} end_ts={}",
        market.key,
        if outcome == OUTCOME_YES { "YES" } else { "NO" },
        p.price,
        p.conf,
        p.publish_time,
        r.strike,
        r.end_ts
    );
    Ok(())
}

fn resolve_fallback(program_id: &Pubkey, accounts: &[AccountInfo], args: &[u8]) -> Result<(), ProgramError> {
    let it = &mut accounts.iter();
    let creator = next_account_info(it)?;
    let record_acc = next_account_info(it)?;
    let authority = next_account_info(it)?;
    let market = next_account_info(it)?;
    let price_acc = next_account_info(it)?;
    let pm = next_account_info(it)?;

    if args.len() != 8 + 8 + 8 + 64 {
        return Err(StrikeError::BadArgs.into());
    }
    let price = i64::from_le_bytes(args[0..8].try_into().unwrap());
    let conf = u64::from_le_bytes(args[8..16].try_into().unwrap());
    let publish_time = i64::from_le_bytes(args[16..24].try_into().unwrap());
    let mut r = read_record(program_id, record_acc)?;
    if !creator.is_signer || creator.key.to_bytes() != r.creator || market.key.to_bytes() != r.pm_market || pm.key != &PM_AMM_ID {
        return Err(StrikeError::BadAccount.into());
    }
    if r.status != STATUS_OPEN {
        return Err(StrikeError::AlreadyResolved.into());
    }
    if price_acc.key != &SOL_USD_PUSH || price_acc.owner != &PYTH_RECEIVER_ID {
        return Err(StrikeError::BadAccount.into());
    }
    if oracle_open(&price_acc.try_borrow_data()?, &SOL_USD_FEED_ID, r.strike, r.end_ts) {
        return Err(StrikeError::OracleOpen.into());
    }
    let clock = Clock::get()?;
    let outcome = settle_manual(price, publish_time, r.strike, r.end_ts, clock.unix_timestamp)?;
    let bump = authority_pda(program_id, authority.key)?;
    cpi_resolve(pm, authority, market, outcome, bump)?;
    r.status = STATUS_FALLBACK;
    r.outcome = outcome;
    r.settle_price = price;
    r.settle_conf = conf;
    r.settle_publish_time = publish_time;
    r.settle_sig = args[24..88].try_into().unwrap();
    r.settle_slot = clock.slot;
    r.resolved_ts = clock.unix_timestamp;
    r.resolver = creator.key.to_bytes();
    r.pack(&mut record_acc.try_borrow_mut_data()?);
    msg!("strike:manual market={} outcome={} declared_price={} publish_time={}", market.key, outcome, price, publish_time);
    Ok(())
}
