// Wallet: a funded browser burner by default (no install, no popups), or Phantom / Solflare switched to devnet.
import { useCallback, useEffect, useMemo, useState } from "react";
import { Keypair } from "@solana/web3.js";
import type { PublicKey, Transaction, VersionedTransaction } from "@solana/web3.js";
import { AnchorProvider } from "@anchor-lang/core";
import { PmAmmClient } from "@pm-amm/sdk";
import { PM_AMM_ID, USDC_MINT, GAS_TOPIC } from "../../shared/strike.ts";
import { createBurnerClient, exportBurner, fundBurner, getBalances, loadOrCreateBurner, resetBurner, ensureFunded } from "../../vendor/pm-amm-kit/burner";
import { conn } from "./chain";

const KEY = "strike-burner";
const MIN_SOL = 0.003;

type Injected = {
  publicKey: PublicKey | null;
  connect(): Promise<unknown>;
  signTransaction<T extends Transaction | VersionedTransaction>(tx: T): Promise<T>;
  signAllTransactions<T extends Transaction | VersionedTransaction>(txs: T[]): Promise<T[]>;
};
type Win = { phantom?: { solana?: Injected }; solflare?: Injected & { isSolflare?: boolean } };

export const injectedWallets = (): { name: "Phantom" | "Solflare"; get: () => Injected }[] => {
  const w = window as unknown as Win;
  const out: { name: "Phantom" | "Solflare"; get: () => Injected }[] = [];
  if (w.solflare?.isSolflare) out.push({ name: "Solflare", get: () => w.solflare! });
  if (w.phantom?.solana) out.push({ name: "Phantom", get: () => w.phantom!.solana! });
  return out;
};

/** Ask the Strike keeper's gas station for a little devnet SOL (used when the pm-AMM faucet has no SOL to give). */
async function requestGas(pk: PublicKey) {
  await fetch(`https://ntfy.sh/${GAS_TOPIC}`, { method: "POST", body: pk.toBase58() }).catch(() => undefined);
}

export type WalletStatus = "loading" | "funding" | "gas" | "ready" | "error";

export function useWallet() {
  const [kind, setKind] = useState<"burner" | "Phantom" | "Solflare">("burner");
  const [client, setClient] = useState<PmAmmClient | null>(null);
  const [status, setStatus] = useState<WalletStatus>("loading");
  const [error, setError] = useState<string | null>(null);
  const [balances, setBalances] = useState<{ sol: number; usdc: number } | null>(null);
  const [nonce, setNonce] = useState(0);

  const publicKey = useMemo(() => (client ? client.walletPubkey() : null), [client]);

  // Burner: create/load, fund mUSDC (+ SOL if the faucet has it), else ask our gas station and wait for SOL.
  useEffect(() => {
    if (kind !== "burner") return;
    let cancelled = false;
    let kp: Keypair;
    try {
      kp = loadOrCreateBurner(KEY);
    } catch {
      kp = Keypair.generate(); // storage blocked (private mode, strict settings): this tab only
    }
    setClient(createBurnerClient(conn, kp));
    (async () => {
      setStatus("funding");
      const { balances: b, fund } = await ensureFunded(conn, kp.publicKey);
      if (cancelled) return;
      setBalances(b);
      if (b.sol < MIN_SOL) {
        setStatus("gas");
        await requestGas(kp.publicKey);
        for (let i = 0; i < 20 && !cancelled; i++) {
          await new Promise((r) => setTimeout(r, 3000));
          const nb = await getBalances(conn, kp.publicKey);
          setBalances(nb);
          if (nb.sol >= MIN_SOL) break;
          // ask again every 15 s: the gas station skips a request that arrives before the faucet's mUSDC has landed
          if (i % 5 === 4) await requestGas(kp.publicKey);
        }
      }
      if (cancelled) return;
      const nb = await getBalances(conn, kp.publicKey);
      setBalances(nb);
      if (nb.sol < MIN_SOL) {
        setError("No devnet SOL for fees yet: the pm-AMM faucet is out of SOL and the Strike gas station did not answer. Try again in a minute.");
        setStatus("error");
      } else if (nb.usdc === 0 && fund && !fund.funded) {
        setError(`Faucet: ${fund.reason}`);
        setStatus("error");
      } else {
        setError(null);
        setStatus("ready");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [kind, nonce]);

  const refresh = useCallback(async () => {
    if (publicKey) setBalances(await getBalances(conn, publicKey));
  }, [publicKey]);

  const connectInjected = useCallback(async (name: "Phantom" | "Solflare") => {
    const w = injectedWallets().find((x) => x.name === name)?.get();
    if (!w) throw new Error(`${name} not found`);
    await w.connect();
    if (!w.publicKey) throw new Error("wallet did not connect");
    const wallet = { publicKey: w.publicKey, signTransaction: w.signTransaction.bind(w), signAllTransactions: w.signAllTransactions.bind(w) };
    setKind(name);
    setClient(PmAmmClient.fromProvider(new AnchorProvider(conn, wallet, { commitment: "confirmed" }), PM_AMM_ID, USDC_MINT));
    setBalances(await getBalances(conn, w.publicKey));
    setStatus("ready");
    setError(null);
  }, []);

  return {
    kind,
    client,
    publicKey,
    status,
    error,
    balances,
    refresh,
    connectInjected,
    useBurner: () => setKind("burner"),
    /** mUSDC from the pm-AMM faucet (1 claim per wallet per hour). */
    faucet: async () => {
      if (!publicKey) return null;
      const r = await fundBurner(conn, publicKey);
      await refresh();
      if (!r.funded) throw new Error(r.reason);
      return r;
    },
    gas: async () => {
      if (publicKey) await requestGas(publicKey);
    },
    exportKey: () => {
      try {
        return exportBurner(KEY);
      } catch {
        return null;
      }
    },
    reset: () => {
      try {
        resetBurner(KEY);
      } catch {
        /* storage blocked: the next load makes a new key anyway */
      }
      setKind("burner");
      setNonce((n) => n + 1);
    },
  };
}
export type WalletApi = ReturnType<typeof useWallet>;
