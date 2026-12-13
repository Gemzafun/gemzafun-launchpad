import { Keypair, PublicKey } from "@solana/web3.js";
import { NATIVE_MINT, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import {
  DEVNET_PROGRAM_ID,
  LaunchpadConfig,
  TxVersion,
  getPdaLaunchpadConfigId,
} from "@raydium-io/raydium-sdk-v2";
import BN from "bn.js";
import { loadRaydiumForWallet } from "./launchTransaction";

type RaydiumClient = Awaited<ReturnType<typeof loadRaydiumForWallet>>;

type LaunchInput = {
  name: string;
  symbol: string;
  image: string;
  supply: string;
  decimals: number;
  curveAllocationPercent: number;
  fundraisingTargetSol: string;
};

const MAX_U64 = 18446744073709551615n;
const DEVNET_LAUNCHPAD_PLATFORM_ID = new PublicKey("2Jx4KTDrVSdWNazuGpcA8n3ZLTRGGBDxAWhuKe2Xcj2a");
const LAMPORTS_PER_SOL = 1_000_000_000n;

async function uploadLaunchMetadata(
  name: string,
  symbol: string,
  image: string
): Promise<string> {
  const metadata = {
    name,
    symbol,
    description: `${name} token launched on GEMZA.FUN via Raydium LaunchLab.`,
    image,
  };

  const formData = new FormData();
  formData.append(
    "file",
    new Blob([JSON.stringify(metadata)], { type: "application/json" }),
    "launchlab-token-metadata.json"
  );

  const response = await fetch("/.netlify/functions/pinata-upload", {
    method: "POST",
    body: formData,
  });
  const result = await response.json();

  if (!response.ok || !result.success || !result.url) {
    throw new Error(result.error || "Could not upload LaunchLab metadata to Pinata.");
  }

  return result.url;
}

function parseSolToLamports(value: string): bigint {
  const normalized = value.trim();
  if (!/^\d+(\.\d{1,9})?$/.test(normalized)) {
    throw new Error("Fundraising target must be a SOL amount with up to 9 decimal places.");
  }

  const [whole, fraction = ""] = normalized.split(".");
  return BigInt(whole) * LAMPORTS_PER_SOL +
    BigInt((fraction + "000000000").slice(0, 9));
}

export async function createDevnetBondingCurveLaunch(
  raydium: RaydiumClient,
  input: LaunchInput,
  onStatus?: (message: string) => void
) {
  const name = input.name.trim();
  const symbol = input.symbol.trim().toUpperCase();

  if (!name || name.length > 32) {
    throw new Error("Token name must contain 1–32 characters.");
  }
  if (!/^[A-Z0-9]{1,10}$/.test(symbol)) {
    throw new Error("Token symbol must contain 1–10 letters or numbers.");
  }
  if (!input.image.startsWith("https://")) {
    throw new Error("Upload the token image to Pinata first.");
  }
  if (input.decimals !== 6) {
    throw new Error("Raydium LaunchLab requires exactly 6 token decimals.");
  }
  if (!Number.isInteger(input.curveAllocationPercent) ||
      input.curveAllocationPercent < 51 ||
      input.curveAllocationPercent > 80) {
    throw new Error("Raydium curve allocation must be between 51% and 80%.");
  }
  if (!/^[1-9]\d*$/.test(input.supply.trim())) {
    throw new Error("Total supply must be a positive whole number.");
  }

  const supply = BigInt(input.supply.trim()) * (10n ** BigInt(input.decimals));
  if (supply <= 0n || supply > MAX_U64) {
    throw new Error("Token supply is outside the supported on-chain range.");
  }

  const totalSellA =
    (supply * BigInt(input.curveAllocationPercent)) / 100n;
  const totalFundRaisingB = parseSolToLamports(input.fundraisingTargetSol);

  if (totalFundRaisingB <= 0n || totalFundRaisingB > MAX_U64) {
    throw new Error("Fundraising target must be greater than zero and within the on-chain limit.");
  }

  const programId = DEVNET_PROGRAM_ID.LAUNCHPAD_PROGRAM;
  const configId = getPdaLaunchpadConfigId(
    programId,
    NATIVE_MINT,
    0,
    0
  ).publicKey;

  onStatus?.("Verifying LaunchLab configuration...");
  const configAccount = await raydium.connection.getAccountInfo(configId);
  if (!configAccount || !configAccount.owner.equals(programId)) {
    throw new Error("Verified Raydium LaunchLab SOL configuration was not found on Devnet.");
  }

  const configInfo = LaunchpadConfig.decode(configAccount.data);
  if (!new PublicKey(configInfo.mintB).equals(NATIVE_MINT)) {
    throw new Error("The selected LaunchLab configuration does not use SOL as its quote mint.");
  }

  if (supply < BigInt(configInfo.minSupplyA.toString())) {
    throw new Error("Token supply is below Raydium's minimum for this Devnet configuration.");
  }
  if (totalFundRaisingB < BigInt(configInfo.minFundRaisingB.toString())) {
    throw new Error("Fundraising target is below Raydium's minimum for this Devnet configuration.");
  }

  const apiConfigs = await raydium.api.fetchLaunchConfigs();
  const apiConfig = apiConfigs.find(
    (item) => item.key.pubKey === configId.toBase58()
  );
  if (!apiConfig) {
    throw new Error("Raydium's Devnet LaunchLab API does not currently publish this configuration.");
  }

  const platformAccount = await raydium.connection.getAccountInfo(DEVNET_LAUNCHPAD_PLATFORM_ID);
  if (!platformAccount) {
    throw new Error(`Raydium Devnet LaunchLab platform config is missing: ${DEVNET_LAUNCHPAD_PLATFORM_ID.toBase58()}`);
  }
  if (!platformAccount.owner.equals(programId)) {
    throw new Error("Raydium Devnet LaunchLab platform config has an unexpected owner.");
  }

  onStatus?.("Uploading LaunchLab metadata...");
  const metadataUri = await uploadLaunchMetadata(name, symbol, input.image);
  if (metadataUri.length > 200) {
    throw new Error("The uploaded metadata URL is too long for the LaunchLab metadata instruction.");
  }

  // LaunchLab creates and controls a fresh mint during initialization.
  // This is intentionally separate from the standalone Create a Token flow.
  const mintKeypair = Keypair.generate();

  onStatus?.("Building LaunchLab transactions...");
  const { execute, transactions, extInfo } = await raydium.launchpad.createLaunchpad({
    programId,
    platformId: DEVNET_LAUNCHPAD_PLATFORM_ID,
    mintA: mintKeypair.publicKey,
    decimals: input.decimals,
    name,
    symbol,
    uri: metadataUri,
    migrateType: "cpmm",
    configId,
    configInfo,
    mintBDecimals: 9,
    mintBProgram: TOKEN_PROGRAM_ID,
    buyAmount: new BN(0),
    createOnly: true,
    supply: new BN(supply.toString()),
    totalSellA: new BN(totalSellA.toString()),
    totalFundRaisingB: new BN(totalFundRaisingB.toString()),
    extraSigners: [mintKeypair],
    txVersion: TxVersion.V0,
  });

  // Simulate every built transaction before asking Phantom to sign.
  // This catches on-chain instruction/configuration errors before wallet approval.
  onStatus?.(`Simulating ${transactions.length} LaunchLab transaction(s) before Phantom approval...`);
  for (let index = 0; index < transactions.length; index += 1) {
    const simulation = await raydium.connection.simulateTransaction(
      transactions[index],
      {
        commitment: "confirmed",
        sigVerify: false,
        replaceRecentBlockhash: true,
      }
    );

    if (simulation.value.err) {
      const logs = simulation.value.logs ?? [];
      throw new Error([
        `LaunchLab transaction ${index + 1} pre-sign simulation failed: ${JSON.stringify(simulation.value.err)}`,
        ...logs,
      ].join("\n"));
    }
  }
  onStatus?.("Pre-sign simulation passed. Waiting for Phantom approval...");

  // Raydium returns multiple transactions; execute in order so the mint
  // initialization lands before any dependent instruction.
  onStatus?.("Waiting for Phantom approval and transaction submission...");
  const sentInfo = await execute({
    sequentially: true,
    // Enable RPC preflight so Solana returns simulation logs instead of
    // silently accepting a transaction that later fails on-chain.
    skipPreflight: false,
    onTxUpdate: (txUpdates) => {
      // Raydium passes the cumulative list of transaction updates.
      // Show the newest transaction's current status.
      const latestUpdate = txUpdates[txUpdates.length - 1];
      if (!latestUpdate) return;

      const { txId, status } = latestUpdate;
      onStatus?.(
        status === "sent"
          ? `Transaction submitted: ${txId}`
          : status === "success"
            ? `Transaction confirmed: ${txId}`
            : `Transaction reported ${status}: ${txId}`
      );
    },
  }).catch(async (error: unknown) => {
    const candidate = error as {
      message?: unknown;
      logs?: unknown;
      getLogs?: (connection?: typeof raydium.connection) => Promise<string[] | undefined>;
    };
    let logs = Array.isArray(candidate.logs)
      ? candidate.logs.map(String)
      : [];

    if (logs.length === 0 && typeof candidate.getLogs === "function") {
      try {
        logs = (await candidate.getLogs(raydium.connection)) ?? [];
      } catch (logError) {
        logs = [`Could not retrieve simulation logs: ${String(logError)}`];
      }
    }

    const cause = candidate.message ? String(candidate.message) : String(error);
    throw new Error([
      "LaunchLab transaction execution failed.",
      `Cause: ${cause}`,
      ...(logs.length > 0 ? ["Solana simulation logs:", ...logs] : []),
    ].join("\n"));
  });
  const txIds = (sentInfo as { txIds?: string[] }).txIds ?? [];

  return {
    mintAddress: mintKeypair.publicKey.toBase58(),
    poolAddress: extInfo.address.poolId.toBase58(),
    metadataUri,
    fundraisingTargetLamports: totalFundRaisingB.toString(),
    curveAllocationPercent: input.curveAllocationPercent,
    txIds,
    explorerMintUrl: `https://explorer.solana.com/address/${mintKeypair.publicKey.toBase58()}?cluster=devnet`,
    explorerPoolUrl: `https://explorer.solana.com/address/${extInfo.address.poolId.toBase58()}?cluster=devnet`,
    explorerTxUrls: txIds.map(
      (signature) => `https://explorer.solana.com/tx/${signature}?cluster=devnet`
    ),
  };
}
