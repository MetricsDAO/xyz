import type { ActionFunction, DataFunctionArgs } from "@remix-run/server-runtime";
import { unprocessableEntity } from "remix-utils";
import { SiweMessage } from "siwe";
import { createUserSession, getNonce } from "~/services/session.server";
import { createUser, findUserByAddress } from "~/services/user.server";
import chainalysisAbi from "~/abi/chainalysis.json";
import { ethers } from "ethers";
import { nodeProvider } from "~/services/node.server";

export const action: ActionFunction = async (data: DataFunctionArgs) => {
  const { message, signature } = await data.request.json();
  const siweMessage = new SiweMessage(message);
  const fields = await siweMessage.validate(signature);

  if (await isAddressSanctioned(message.address)) {
    return unprocessableEntity({ message: "Sanctioned Address" });
  }
  const nonce = await getNonce(data.request);
  if (fields.nonce !== nonce) {
    return unprocessableEntity({ message: "Invalid nonce" });
  }

  const userAddress = message.address;
  let user = await findUserByAddress(userAddress);
  if (!user) {
    user = await createUser(userAddress);
  }

  return createUserSession({
    request: data.request,
    userId: user.id,
  });
};

const DEFAULT_CHAINALYSIS_ORACLE = "0x40c57923924b5c5c5455c48d93317139addac8fb";
const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const SANCTIONS_API_TIMEOUT_MS = 5_000;

/**
 * Queries an HTTPS sanctions API (`GET <base>/v1/check/<address>?only=sanctions`).
 * Fails closed (throws) on non-HTTPS URLs, embedded credentials, non-2xx responses,
 * timeouts, incomplete coverage, or unrecognized statuses.
 */
export async function checkSanctionedViaApi(
  address: string,
  apiUrl: string,
  apiKey?: string
): Promise<boolean> {
  let base: URL;
  try {
    base = new URL(apiUrl.trim());
  } catch {
    throw new Error("Invalid SANCTIONS_API_URL");
  }
  if (base.protocol !== "https:" || base.username || base.password) {
    throw new Error("SANCTIONS_API_URL must use https without embedded credentials");
  }
  const basePath = base.pathname.replace(/\/+$/, "");
  const endpoint = new URL(base.origin);
  endpoint.pathname = `${basePath}/v1/check/${encodeURIComponent(address)}`;
  endpoint.searchParams.set("only", "sanctions");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SANCTIONS_API_TIMEOUT_MS);
  try {
    const headers: Record<string, string> = { Accept: "application/json" };
    const token = apiKey?.trim();
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(endpoint.toString(), { headers, signal: controller.signal });
    if (!res.ok) throw new Error(`Sanctions API HTTP ${res.status}`);
    const data = (await res.json()) as {
      sanctions?: { complete?: unknown; status?: unknown };
    };
    if (data?.sanctions?.complete !== true) {
      throw new Error("Sanctions API returned incomplete coverage");
    }
    const status = data.sanctions.status;
    if (status === "SANCTIONED") return true;
    if (status === "NONE" || status === "UNSANCTIONED") return false;
    throw new Error("Sanctions API returned unrecognized status");
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Check if a wallet address is sanctioned.
 *
 * Note: Chainalysis stopped updating the public on-chain sanctions oracle
 * (`0x40c57923924b5c5c5455c48d93317139addac8fb`) in March 2026. Set
 * `SANCTIONS_API_URL` (and optional `SANCTIONS_API_KEY`) to check via an HTTPS
 * sanctions API, or `SANCTIONS_ORACLE_ADDRESS` to point at another maintained
 * `isSanctioned(address)` contract.
 *
 * @param {string} address - The wallet address in question.
 * @returns {Promise<boolean>} - True if the address is sanctioned, false otherwise.
 */
async function isAddressSanctioned(address: string): Promise<boolean> {
  const apiUrl = process.env.SANCTIONS_API_URL?.trim();
  if (apiUrl) {
    return checkSanctionedViaApi(address, apiUrl, process.env.SANCTIONS_API_KEY);
  }
  const customOracle = process.env.SANCTIONS_ORACLE_ADDRESS?.trim();
  const contract_address =
    customOracle && EVM_ADDRESS_RE.test(customOracle)
      ? customOracle
      : DEFAULT_CHAINALYSIS_ORACLE;
  const contract = new ethers.Contract(contract_address, chainalysisAbi.abi, nodeProvider);
  const isSanctioned = await contract.isSanctioned(address);
  return isSanctioned;
}
