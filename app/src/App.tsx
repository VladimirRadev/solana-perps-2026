import { useCallback, useEffect, useState } from "react";
import type { ReactNode } from "react";
import type { SwapDirection } from "@pm-amm/sdk";
import type { PublicKey } from "@solana/web3.js";
import { evidenceMatches, fetchTx, inWindow, strikeLabel, timeLabel, usd, STRIKE_PROGRAM_ID, PM_AMM_ID, SOL_USD_PUSH, USDC_MINT, authorityPda, WINDOW_SECS } from "../../shared/strike.ts";
import type { StrikeRecord } from "../../shared/strike.ts";
import { hedgePlan } from "../../shared/pricing.ts";
import { FEE_ATA, HISTORY_RPC, SLIPPAGE_BPS, closeEmpty, conn, errText, loadBoard, loadPositions, quote, settle, short, solscan, swap } from "./chain";
import type { Board, Position, Row } from "./chain";
import { injectedWallets, useWallet } from "./wallet";
import type { WalletApi } from "./wallet";
import { loadStats } from "./stats";
import type { Stats } from "./stats";

type Toast = { id: number; text: string; sig?: string; bad?: boolean };
const TABS = ["Trade", "Portfolio", "Settled", "Hedge", "Stats", "How it works"] as const;
type Tab = (typeof TABS)[number];

const cents = (p: number) => `${Math.round(p * 100)}¢`;
const pct = (p: number) => `${(p * 100).toFixed(0)}%`;
const mmss = (s: number) => (s >= 3600 ? `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m` : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`);
const localTime = (ts: number) => new Date(ts * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

function useNow() {
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    const t = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 1000);
    return () => clearInterval(t);
  }, []);
  return now;
}

export function App() {
  const wallet = useWallet();
  const now = useNow();
  const [tab, setTab] = useState<Tab>(() => (TABS.find((t) => location.hash === "#" + t.toLowerCase().replace(/ /g, "-")) as Tab) ?? "Trade");
  const [board, setBoard] = useState<Board | null>(null);
  const [positions, setPositions] = useState<Position[]>([]);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [amount, setAmount] = useState(10);

  const toast = useCallback((t: Omit<Toast, "id">) => {
    const id = Date.now() + Math.random();
    setToasts((ts) => [...ts.slice(-3), { ...t, id }]);
    setTimeout(() => setToasts((ts) => ts.filter((x) => x.id !== id)), 9000);
  }, []);

  const refresh = useCallback(async () => {
    try {
      const b = await loadBoard();
      setBoard(b);
      if (wallet.publicKey) {
        const p = await loadPositions(wallet.publicKey, b.rows.map((r) => r.rec));
        setPositions(p.positions);
      }
      wallet.refresh();
    } catch (e) {
      console.warn("refresh failed", e);
    }
  }, [wallet.publicKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // Poll every 15 s while the tab is visible (the public devnet RPC rate-limits).
  useEffect(() => {
    refresh();
    const t = setInterval(() => document.visibilityState === "visible" && refresh(), 15_000);
    return () => clearInterval(t);
  }, [refresh]);

  const run = useCallback(
    async (key: string, label: string, fn: () => Promise<string | { sig: string }>) => {
      if (!wallet.client || wallet.status !== "ready") return toast({ text: "Wallet is not ready yet", bad: true });
      setBusy(key);
      try {
        const r = await fn();
        const sig = typeof r === "string" ? r : r.sig;
        toast({ text: label, sig });
        await refresh();
      } catch (e) {
        toast({ text: errText(e), bad: true });
      } finally {
        setBusy(null);
      }
    },
    [wallet.client, wallet.status, toast, refresh],
  );

  const go = (t: Tab) => {
    setTab(t);
    history.replaceState(null, "", "#" + t.toLowerCase().replace(/ /g, "-"));
  };

  return (
    <div className="app">
      <Header board={board} now={now} wallet={wallet} toast={toast} />
      <nav className="tabs">
        {TABS.map((t) => (
          <button key={t} className={t === tab ? "on" : ""} onClick={() => go(t)}>
            {t}
            {t === "Portfolio" && positions.length > 0 && <span className="pill">{positions.length}</span>}
          </button>
        ))}
      </nav>
      <main>
        {!board ? (
          <p className="muted center">Loading markets from devnet…</p>
        ) : tab === "Trade" ? (
          <TradeView board={board} now={now} amount={amount} setAmount={setAmount} busy={busy} positions={positions}
            onTrade={(row, dir) => run(`${row.rec.market}-${dir}`, `Bought ${dir === "usdcToYes" ? "HIGHER" : "LOWER"} · ${amount} mUSDC on SOL ${strikeLabel(row.rec.strike)} at ${timeLabel(row.rec.endTs)}`, () => swap(wallet.client!, row.rec.market, dir, amount * 1e6))}
            onSettle={(row) => run(`settle-${row.rec.market}`, `Settled ${strikeLabel(row.rec.strike)} at ${timeLabel(row.rec.endTs)} from Pyth`, () => settle(wallet.client!, row.rec.market))} />
        ) : tab === "Portfolio" ? (
          <PortfolioView board={board} positions={positions} now={now} busy={busy} wallet={wallet}
            onSell={(p) =>
              run(`sell-${p.tokenAccount}`, `Sold ${p.amount.toFixed(2)} ${p.side === "yes" ? "HIGHER" : "LOWER"}`, async () => {
                const r = await swap(wallet.client!, p.rec.market, p.side === "yes" ? "yesToUsdc" : "noToUsdc", Math.round(p.amount * 1e6));
                await closeEmpty(wallet.client!, p.rec);
                return r;
              })
            }
            onClaim={(p) =>
              run(`claim-${p.tokenAccount}`, `Claimed ${p.amount.toFixed(2)} mUSDC`, async () => {
                const sig = await wallet.client!.send.claimWinnings(p.rec.market);
                await closeEmpty(wallet.client!, p.rec);
                return sig;
              })
            }
            onSettle={(row) => run(`settle-${row.rec.market}`, `Settled from Pyth`, () => settle(wallet.client!, row.rec.market))} />
        ) : tab === "Settled" ? (
          <SettledView board={board} now={now} busy={busy} onSettle={(row) => run(`settle-${row.rec.market}`, `Settled from Pyth`, () => settle(wallet.client!, row.rec.market))} />
        ) : tab === "Hedge" ? (
          <HedgeView board={board} now={now} busy={busy} onBuy={(row, dir, usdc) => run(`hedge-${row.rec.market}`, `Hedge bought: ${usdc.toFixed(2)} mUSDC of ${dir === "usdcToNo" ? "LOWER" : "HIGHER"}`, () => swap(wallet.client!, row.rec.market, dir, Math.floor(usdc * 1e6)))} />
        ) : tab === "Stats" ? (
          <StatsView board={board} />
        ) : (
          <About />
        )}
      </main>
      <footer>
        Devnet only · test money · <a href={solscan("account", STRIKE_PROGRAM_ID.toBase58())} target="_blank" rel="noreferrer">Strike program</a> ·{" "}
        <a href="https://predict-pm-amm.dev/" target="_blank" rel="noreferrer">PREDICT pm-AMM</a> · <a href="https://pyth.network/" target="_blank" rel="noreferrer">Pyth</a>
      </footer>
      <div className="toasts">
        {toasts.map((t) => (
          <div key={t.id} className={"toast" + (t.bad ? " bad" : "")}>
            {t.text}
            {t.sig && (
              <a href={solscan("tx", t.sig)} target="_blank" rel="noreferrer">
                view tx
              </a>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

function Header({ board, now, wallet, toast }: { board: Board | null; now: number; wallet: WalletApi; toast: (t: Omit<Toast, "id">) => void }) {
  const [open, setOpen] = useState(false);
  const age = board ? Math.max(0, now - board.pyth.publishTime) : 0;
  return (
    <header>
      <div className="brand">
        <svg viewBox="0 0 32 32" width="28" height="28" aria-hidden="true">
          <rect width="32" height="32" rx="8" fill="var(--ink)" />
          <path d="M8 21l6-6 4 4 7-8" stroke="var(--up)" strokeWidth="3" fill="none" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        <div>
          <b>Strike</b>
          <small>SOL price markets · settled by Pyth</small>
        </div>
      </div>
      <div className="spot" title="Pyth SOL/USD, read from the on-chain push account">
        <small>SOL / USD</small>
        <b>{board ? `$${board.pyth.price.toFixed(3)}` : "…"}</b>
        <small className="muted">{board ? `Pyth · ${age}s ago` : ""}</small>
      </div>
      <div className="wallet">
        <button className="chip" onClick={() => setOpen(!open)} aria-expanded={open}>
          <span className={"dot " + wallet.status} />
          {wallet.publicKey ? short(wallet.publicKey.toBase58()) : "wallet"}
          {wallet.balances && <span className="muted"> · {wallet.balances.usdc.toFixed(0)} mUSDC</span>}
        </button>
        {wallet.status !== "ready" && <small className="status">{statusText(wallet)}</small>}
        {open && (
          <div className="menu" onMouseLeave={() => setOpen(false)}>
            <p className="muted">
              {wallet.kind === "burner" ? "Browser wallet (devnet burner). The key lives in this browser only." : `${wallet.kind} (switch it to devnet)`}
            </p>
            {wallet.publicKey && (
              <a className="addr-full" href={solscan("account", wallet.publicKey.toBase58())} target="_blank" rel="noreferrer">
                <code>{wallet.publicKey.toBase58()}</code>
              </a>
            )}
            {wallet.balances && (
              <p>
                {wallet.balances.usdc.toFixed(2)} mUSDC · {wallet.balances.sol.toFixed(4)} SOL
              </p>
            )}
            <button onClick={() => wallet.faucet().then(() => toast({ text: "1,000 mUSDC from the pm-AMM faucet" }), (e) => toast({ text: errText(e), bad: true }))}>Get 1,000 test mUSDC</button>
            <button onClick={() => wallet.gas().then(() => toast({ text: "Gas requested; SOL arrives in ~10 s if the keeper is online" }))}>Request devnet SOL for fees</button>
            {wallet.publicKey && (
              <button onClick={() => navigator.clipboard.writeText(wallet.publicKey!.toBase58()).then(() => toast({ text: "Address copied" }))}>Copy address</button>
            )}
            {wallet.kind === "burner" && (
              <button onClick={() => navigator.clipboard.writeText(wallet.exportKey() ?? "").then(() => toast({ text: "Secret key copied (devnet only)" }))}>Export key</button>
            )}
            {injectedWallets().map((w) => (
              <button key={w.name} onClick={() => wallet.connectInjected(w.name).catch((e) => toast({ text: errText(e), bad: true }))}>
                Use {w.name}
              </button>
            ))}
            {wallet.kind !== "burner" && <button onClick={wallet.useBurner}>Back to browser wallet</button>}
            {wallet.kind === "burner" && <button onClick={wallet.reset}>New browser wallet</button>}
          </div>
        )}
      </div>
    </header>
  );
}

const statusText = (w: WalletApi) =>
  w.status === "funding" ? "Funding your test wallet…" : w.status === "gas" ? "Getting devnet SOL for fees…" : w.status === "error" ? w.error ?? "Wallet error" : "Loading…";

function groups(rows: Row[]) {
  const by = new Map<number, Row[]>();
  for (const r of rows) by.set(r.rec.endTs, [...(by.get(r.rec.endTs) ?? []), r]);
  return [...by.entries()].sort((a, b) => a[0] - b[0]);
}

function TradeView(p: {
  board: Board; now: number; amount: number; setAmount: (n: number) => void; busy: string | null; positions: Position[];
  onTrade: (row: Row, dir: SwapDirection) => void; onSettle: (row: Row) => void;
}) {
  const open = p.board.rows.filter((r) => r.rec.status === 0 && r.rec.endTs > p.now && r.m && !r.m.resolved);
  const waiting = p.board.rows.filter((r) => r.rec.status === 0 && r.rec.endTs <= p.now);
  const spot = p.board.pyth.price;
  return (
    <>
      <section className="hero">
        <h1>Will SOL be above the line at the top of the hour?</h1>
        <p>
          Tap <b className="up">Higher</b> or <b className="down">Lower</b>. Each share pays 1 mUSDC if you are right. Prices come from the PREDICT pm-AMM, opened at the
          model fair value; settlement is done on chain by the Strike program from the Pyth SOL/USD price, by anyone, with no admin.
        </p>
        <div className="amounts" role="group" aria-label="Trade size">
          <span className="muted">Trade size</span>
          {[5, 10, 25, 50].map((a) => (
            <button key={a} className={a === p.amount ? "on" : ""} onClick={() => p.setAmount(a)}>
              {a} mUSDC
            </button>
          ))}
        </div>
      </section>
      {waiting.length > 0 && <SettleStrip rows={waiting} board={p.board} now={p.now} busy={p.busy} onSettle={p.onSettle} />}
      {open.length === 0 && <p className="muted center">No open markets right now. The keeper opens a new ladder every hour; check back in a minute.</p>}
      {groups(open).map(([endTs, rows]) => (
        <section key={endTs} className="expiry">
          <div className="expiry-head">
            <h2>
              {timeLabel(endTs)} <span className="muted">({localTime(endTs)} your time)</span>
            </h2>
            <span className="countdown">{mmss(endTs - p.now)} left</span>
          </div>
          <div className="grid">
            {rows.map((row) => {
              const price = row.st!.price;
              const held = p.positions.filter((x) => x.rec.market.equals(row.rec.market));
              const q = (dir: SwapDirection) => {
                try {
                  return quote(row.m!, dir, p.amount * 1e6).out / 1e6;
                } catch {
                  return 0;
                }
              };
              const qy = q("usdcToYes"), qn = q("usdcToNo");
              const diff = spot - usd(row.rec.strike);
              return (
                <article key={row.rec.market.toBase58()} className="card">
                  <div className="card-head">
                    <div>
                      <small className="muted">SOL above</small>
                      <h3>{strikeLabel(row.rec.strike)}</h3>
                    </div>
                    <div className="prob" title="pm-AMM YES price = implied probability">
                      <b>{pct(price)}</b>
                      <small className="muted">chance</small>
                    </div>
                  </div>
                  <div className="bar" aria-hidden="true">
                    <span style={{ width: pct(price) }} />
                  </div>
                  <p className="meta">
                    Spot is <b className={diff >= 0 ? "up" : "down"}>{diff >= 0 ? "+" : "−"}${Math.abs(diff).toFixed(2)}</b> {diff >= 0 ? "above" : "below"} · opened at {pct(row.rec.seedBps / 10_000)}
                  </p>
                  <div className="actions">
                    <button className="buy up" disabled={!!p.busy} onClick={() => p.onTrade(row, "usdcToYes")}>
                      {p.busy === `${row.rec.market}-usdcToYes` ? "…" : <>Higher {cents(price)}</>}
                      <small>{qy ? `win ${qy.toFixed(2)}` : ""}</small>
                    </button>
                    <button className="buy down" disabled={!!p.busy} onClick={() => p.onTrade(row, "usdcToNo")}>
                      {p.busy === `${row.rec.market}-usdcToNo` ? "…" : <>Lower {cents(1 - price)}</>}
                      <small>{qn ? `win ${qn.toFixed(2)}` : ""}</small>
                    </button>
                  </div>
                  {held.length > 0 && (
                    <p className="held">
                      You hold {held.map((h) => `${h.amount.toFixed(2)} ${h.side === "yes" ? "HIGHER" : "LOWER"}`).join(" + ")}
                    </p>
                  )}
                </article>
              );
            })}
          </div>
        </section>
      ))}
    </>
  );
}

function SettleStrip({ rows, board, now, busy, onSettle }: { rows: Row[]; board: Board; now: number; busy: string | null; onSettle: (r: Row) => void }) {
  return (
    <section className="settle">
      <h2>Awaiting settlement</h2>
      {rows.map((row) => {
        const ok = inWindow(board.pyth.publishTime, row.rec.endTs);
        const late = now > row.rec.endTs + WINDOW_SECS;
        return (
          <div key={row.rec.market.toBase58()} className="settle-row">
            <span>
              SOL above {strikeLabel(row.rec.strike)} at {timeLabel(row.rec.endTs)}
            </span>
            {ok ? (
              <button disabled={!!busy} onClick={() => onSettle(row)}>
                {busy === `settle-${row.rec.market}` ? "Settling…" : `Settle now with Pyth $${board.pyth.price.toFixed(3)}`}
              </button>
            ) : late ? (
              <span className="muted">missed the {WINDOW_SECS} s oracle window; the creator settles it by hand from 15 min after expiry (marked manual)</span>
            ) : (
              <span className="muted">waiting for the first Pyth update after expiry (~30 s)</span>
            )}
          </div>
        );
      })}
    </section>
  );
}

function PortfolioView(p: {
  board: Board; positions: Position[]; now: number; busy: string | null; wallet: WalletApi;
  onSell: (x: Position) => void; onClaim: (x: Position) => void; onSettle: (r: Row) => void;
}) {
  const rowOf = (x: Position) => p.board.rows.find((r) => r.rec.market.equals(x.rec.market));
  if (!p.wallet.publicKey) return <p className="muted center">Connecting wallet…</p>;
  if (p.positions.length === 0) return <p className="muted center">No positions yet. Pick a market on the Trade tab.</p>;
  let total = 0;
  const items = p.positions.map((x) => {
    const row = rowOf(x);
    const settled = x.rec.status !== 0;
    const won = settled && ((x.side === "yes" && x.rec.outcome === 1) || (x.side === "no" && x.rec.outcome === 2));
    const open = !settled && x.rec.endTs > p.now;
    // what the shares fetch if sold now: the pm-AMM sell quote (fee and price impact included), not shares x price
    let worth: number | null = settled ? (won ? x.amount : 0) : null;
    if (open && row?.m) {
      try {
        worth = quote(row.m, x.side === "yes" ? "yesToUsdc" : "noToUsdc", Math.round(x.amount * 1e6)).out / 1e6;
      } catch {
        worth = null;
      }
    }
    total += worth ?? 0;
    return (
      <div key={x.tokenAccount.toBase58()} className="pos">
        <div>
          <b className={x.side === "yes" ? "up" : "down"}>{x.side === "yes" ? "HIGHER" : "LOWER"}</b> SOL above {strikeLabel(x.rec.strike)} at {timeLabel(x.rec.endTs)}
          <small className="muted">
            {" "}
            {x.amount.toFixed(2)} shares · {worth === null ? "awaiting settlement" : `${open ? "sells now for" : "worth"} ${worth.toFixed(2)} mUSDC`}
            {open ? ` · pays ${x.amount.toFixed(2)} if right` : ""}
          </small>
        </div>
        <div>
          {open && (
            <button disabled={!!p.busy} onClick={() => p.onSell(x)}>
              Sell
            </button>
          )}
          {won && (
            <button className="up-bg" disabled={!!p.busy} onClick={() => p.onClaim(x)}>
              Claim {x.amount.toFixed(2)}
            </button>
          )}
          {settled && !won && <span className="muted">lost</span>}
          {!settled && x.rec.endTs <= p.now && row && (
            <button disabled={!!p.busy || !inWindow(p.board.pyth.publishTime, x.rec.endTs)} onClick={() => p.onSettle(row)}>
              Settle
            </button>
          )}
        </div>
      </div>
    );
  });
  return (
    <section>
      <h2>
        Your positions <span className="muted">· {total.toFixed(2)} mUSDC if sold now</span>
      </h2>
      {items}
    </section>
  );
}

function SettledView({ board, now, busy, onSettle }: { board: Board; now: number; busy: string | null; onSettle: (r: Row) => void }) {
  const done = board.rows.filter((r) => r.rec.status !== 0).sort((a, b) => b.rec.endTs - a.rec.endTs || Number(a.rec.strike - b.rec.strike));
  const waiting = board.rows.filter((r) => r.rec.status === 0 && r.rec.endTs <= now);
  return (
    <>
      {waiting.length > 0 && <SettleStrip rows={waiting} board={board} now={now} busy={busy} onSettle={onSettle} />}
      <section>
        <h2>Settled markets</h2>
        <p className="muted">
          Settled by the Strike program from the Pyth SOL/USD push account <a href={solscan("account", SOL_USD_PUSH.toBase58())} target="_blank" rel="noreferrer">{short(SOL_USD_PUSH.toBase58())}</a>. The program accepts only a price published within {WINDOW_SECS} s after expiry (about two updates of the devnet feed); the keeper settles on the first one, within seconds. Price, confidence, publish time and settler are written into the market's on-chain record.
        </p>
        {done.length === 0 && <p className="muted">Nothing settled yet.</p>}
        <div className="table">
          {done.map(({ rec }) => (
            <div key={rec.address.toBase58()} className="trow">
              <span>{timeLabel(rec.endTs)}</span>
              <span>above {strikeLabel(rec.strike)}</span>
              <span className={rec.outcome === 1 ? "up" : "down"}>{rec.outcome === 1 ? "YES" : "NO"}</span>
              <span>
                {rec.status === 2 && <b className="down">MANUAL · </b>}Pyth ${usd(rec.settlePrice).toFixed(3)} ± {usd(rec.settleConf).toFixed(3)}
              </span>
              <span className="muted">
                published +{rec.settlePublishTime - rec.endTs}s · {rec.status === 2 ? "declared by the creator" : "settled by"} {short(rec.resolver.toBase58())}
                {rec.settleSig && (
                  <>
                    {" "}· <a href={solscan("tx", rec.settleSig)} target="_blank" rel="noreferrer">Pyth push tx</a> · <Evidence rec={rec} />
                  </>
                )}
              </span>
              <span>
                <button className="link" onClick={() => openSettleTx(rec.address)}>settle tx</button> ·{" "}
                <a href={solscan("account", rec.address.toBase58())} target="_blank" rel="noreferrer">record</a> ·{" "}
                <a href={solscan("account", rec.market.toBase58())} target="_blank" rel="noreferrer">market</a>
              </span>
            </div>
          ))}
        </div>
      </section>
    </>
  );
}

/** The record is written only at creation and at settlement, so its newest signature is the settlement tx. */
async function openSettleTx(record: PublicKey) {
  const w = window.open("", "_blank");
  const [last] = await conn.getSignaturesForAddress(record, { limit: 1 });
  if (w && last) w.location.href = solscan("tx", last.signature);
}

/** Manual settlement: re-read the declared Pyth transaction and say whether the record matches what it wrote. */
function Evidence({ rec }: { rec: StrikeRecord }) {
  const [state, setState] = useState<"checking" | "match" | "mismatch" | "unreadable">("checking");
  useEffect(() => {
    fetchTx(HISTORY_RPC, rec.settleSig!)
      .then((tx) => setState(evidenceMatches(rec, tx) ? "match" : "mismatch"))
      .catch(() => setState("unreadable"));
  }, [rec.settleSig]); // eslint-disable-line react-hooks/exhaustive-deps -- once per record, not per board refresh
  if (state === "match") return <span className="up">evidence matches</span>;
  if (state === "mismatch") return <b className="down">evidence does NOT match</b>;
  return <span className="muted">{state === "checking" ? "checking evidence…" : "evidence not readable now"}</span>;
}

function HedgeView({ board, now, busy, onBuy }: { board: Board; now: number; busy: string | null; onBuy: (row: Row, dir: SwapDirection, usdc: number) => void }) {
  const spot = board.pyth.price;
  const [side, setSide] = useState<"long" | "short">("long");
  const [size, setSize] = useState(10);
  const [entry, setEntry] = useState(() => Number(spot.toFixed(2)));
  const open = board.rows.filter((r) => r.rec.status === 0 && r.rec.endTs > now + 60 && r.st && !r.st.resolved);
  // protect against the move through the nearest strike on the losing side of the entry
  const candidates = open.filter((r) => (side === "long" ? usd(r.rec.strike) < entry : usd(r.rec.strike) > entry));
  // default: the nearest expiry, and the strike closest to the entry on the losing side
  const sorted = [...candidates].sort((a, b) => a.rec.endTs - b.rec.endTs || (side === "long" ? Number(b.rec.strike - a.rec.strike) : Number(a.rec.strike - b.rec.strike)));
  const [pick, setPick] = useState<string>("");
  const row = sorted.find((r) => r.rec.market.toBase58() === pick) ?? sorted[0];
  const dir: SwapDirection = side === "long" ? "usdcToNo" : "usdcToYes";
  const plan = row?.m ? hedgePlan({ side, sizeSol: size, entry, strike: usd(row.rec.strike), quote: (u) => quote(row.m!, dir, Math.floor(u * 1e6)).out / 1e6, slippageBps: SLIPPAGE_BPS }) : null;
  return (
    <section className="hedge">
      <h2>Hedge my perp</h2>
      <p className="muted">
        A perp loses money in a straight line as SOL moves against you. A Strike share pays a fixed 1 mUSDC if SOL finishes past a strike at the hour. Buy enough of them and
        their payout covers the perp's loss at that strike, for a premium you know upfront: a put (for a long) or a call (for a short) sold by the pm-AMM, with no options desk behind it.
      </p>
      <div className="form">
        <label>
          My perp
          <select value={side} onChange={(e) => setSide(e.target.value as "long" | "short")}>
            <option value="long">Long SOL</option>
            <option value="short">Short SOL</option>
          </select>
        </label>
        <label>
          Size (SOL)
          <input type="number" min="0" step="1" value={size} onChange={(e) => setSize(Number(e.target.value))} />
        </label>
        <label>
          Entry price ($)
          <input type="number" min="0" step="0.01" value={entry} onChange={(e) => setEntry(Number(e.target.value))} />
        </label>
        <label>
          Protect through
          <select value={row?.rec.market.toBase58() ?? ""} onChange={(e) => setPick(e.target.value)}>
            {sorted.map((r) => (
              <option key={r.rec.market.toBase58()} value={r.rec.market.toBase58()}>
                {strikeLabel(r.rec.strike)} at {timeLabel(r.rec.endTs)}
              </option>
            ))}
          </select>
        </label>
      </div>
      {!row ? (
        <p className="muted">No open strike on the losing side of your entry. Move the entry or wait for the next ladder.</p>
      ) : !plan ? (
        <p className="muted">Nothing to hedge at this strike.</p>
      ) : plan.tooThin ? (
        <p className="muted">This market's pool cannot pay out enough to cover a ${plan.lossAtStrike.toFixed(2)} loss. Pick a strike nearer your entry or a smaller size.</p>
      ) : (
        <div className="plan">
          <p>
            If SOL ends {side === "long" ? "at or below" : "above"} <b>{strikeLabel(row.rec.strike)}</b> at {timeLabel(row.rec.endTs)}, your perp is down about <b>${plan.lossAtStrike.toFixed(2)}</b>.
            Buy at least <b>{plan.tokens.toFixed(2)} {plan.buy === "NO" ? "LOWER" : "HIGHER"}</b> shares for <b>{plan.cost.toFixed(2)} mUSDC</b> (the pool's exact quote with its fee and price impact, less the 1.5% slippage the swap allows): they pay at least {plan.payoutIfHit.toFixed(2)} mUSDC in that case, which covers the loss after the premium.
          </p>
          <button disabled={!!busy} className={plan.buy === "NO" ? "buy down" : "buy up"} onClick={() => onBuy(row, dir, plan.cost)}>
            Buy hedge · {plan.cost.toFixed(2)} mUSDC
          </button>
          <p className="muted small">The fill is quoted on the live curve with 1.5% slippage; large hedges move the price. Perp positions are not read on chain: enter them by hand.</p>
        </div>
      )}
    </section>
  );
}

function StatsView({ board }: { board: Board }) {
  const [s, setS] = useState<Stats | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    loadStats(board, (x) => setS({ ...x })).catch((e) => setErr(errText(e)));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const recs = board.rows.map((r) => r.rec);
  const tiles: [string, ReactNode][] = [
    ["Markets opened", recs.length],
    ["Settled by Pyth", recs.filter((r) => r.status === 1).length],
    ["Open now", recs.filter((r) => r.status === 0).length],
    ["Trades", s ? s.trades : "…"],
    ["Unique traders", s ? (s.partial ? `${s.traders}+` : s.traders) : "…"],
    ["Volume (mUSDC)", s ? s.volume.toFixed(0) : "…"],
    ["Fees to creator (mUSDC)", s ? s.creatorFees.toFixed(2) : "…"],
    ["Liquidity in open markets", s ? s.openLiquidity.toFixed(0) : "…"],
  ];
  return (
    <section>
      <h2>Live numbers</h2>
      <p className="muted">
        Read from chain on load: Strike records, the pm-AMM vaults of open markets, and every transaction that paid the 1% creator fee into{" "}
        <a href={solscan("account", FEE_ATA.toBase58())} target="_blank" rel="noreferrer">{short(FEE_ATA.toBase58())}</a> (one per buy or sell). Only swaps that the pm-AMM program executed on the keeper's markets count; volume is the sum of each swap's change of the market vault's balance.
      </p>
      <div className="tiles">
        {tiles.map(([k, v]) => (
          <div key={k} className="tile">
            <small className="muted">{k}</small>
            <b>{v}</b>
          </div>
        ))}
      </div>
      {s && s.progress < 1 && <p className="muted">Reading trades… {(s.progress * 100).toFixed(0)}%</p>}
      {err && <p className="down">{err}</p>}
    </section>
  );
}

function About() {
  const addr = (label: string, a: string) => (
    <li>
      {label}: <a href={solscan("account", a)} target="_blank" rel="noreferrer"><code>{a}</code></a>
    </li>
  );
  return (
    <section className="about">
      <h2>How Strike works</h2>
      <ol>
        <li><b>Every hour</b> a keeper opens a ladder of markets "Will SOL be above $K at hh:00 UTC?" for the next two hours, around the live Pyth price.</li>
        <li><b>Each market is a PREDICT pm-AMM pool</b>, opened at the model fair probability P(S<sub>T</sub> &gt; K) = N(d<sub>2</sub>) from realised volatility, and funded with liquidity.</li>
        <li><b>You trade in one tap.</b> Higher buys YES, Lower buys NO; a share pays 1 mUSDC if right. Sell any time before expiry.</li>
        <li><b>Settlement is permissionless.</b> The pm-AMM lets only a market's authority resolve it. For Strike markets that authority is a program address of the Strike program, which resolves only when given the Pyth SOL/USD push account with a fully verified price published within 60 s after expiry (about two updates of the devnet feed): YES if the price is above the strike. Anyone can send that transaction (the keeper does it within seconds; the Settle button does the same). Price, confidence, publish time and the settler are written into the market's record.</li>
        <li><b>Claim</b> 1 mUSDC per winning share.</li>
      </ol>
      <h3>Why the pm-AMM</h3>
      <p>
        The pm-AMM paper (Paradigm, 2024) designs its curve for outcome tokens on "whether some underlying random walk (such as … the price of some asset) will be above some value at a
        particular future expiration time": exactly this market. Its dynamic liquidity L<sub>t</sub> = L<sub>0</sub>√(T−t) keeps the liquidity provider's expected loss to arbitrage
        constant over the life of the market, instead of the total loss a constant-product pool or LMSR suffers at expiry. That is what makes it viable to open fresh markets every hour
        with no market maker: an order book needs someone quoting each strike every hour, parimutuel pools give no price or exit before expiry.
      </p>
      <h3>Trust model</h3>
      <ul>
        <li>On the oracle path no key can choose the outcome. If nobody settles within the 60 s window (keeper and RPC down), that path is closed for good and the market's creator settles it by hand from 15 minutes after expiry, declaring the first Pyth push update after expiry and its transaction. The program cannot re-check that price, so this path trusts the creator; such rows are marked MANUAL on chain and here, with a link to the Pyth transaction.</li>
        <li>The Pyth devnet push feed updates about every 32 s, so the 60 s window holds about two prices and a settler could pick either; the keeper polls every 2 s and settles on the first one.</li>
        <li>Devnet only: test SOL and mock USDC. The pm-AMM program itself is not audited (its authors say so).</li>
      </ul>
      <h3>Addresses (devnet)</h3>
      <ul className="addr">
        {addr("Strike program", STRIKE_PROGRAM_ID.toBase58())}
        {addr("Strike authority (market authority PDA)", authorityPda().toBase58())}
        {addr("pm-AMM program", PM_AMM_ID.toBase58())}
        {addr("Pyth SOL/USD push account", SOL_USD_PUSH.toBase58())}
        {addr("mUSDC (collateral)", USDC_MINT.toBase58())}
      </ul>
      <p className="muted">
        Open source (MIT). Built for the Solana Foundation "Perps and Prediction Markets" hackathon, December 2026. RPC: <code>{conn.rpcEndpoint}</code> (override with <code>?rpc=</code>).
      </p>
    </section>
  );
}
