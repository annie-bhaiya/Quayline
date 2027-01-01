// Approval flows (PDF §4 step 8 / §7). Dependencies injected so the logic is unit-testable without a browser.
import { chainProblem, connectAccount, ensureChain, getEthereum, recheckWallet, sameAddr, SEPOLIA, txToRpc, utf8Hex, watchWallet, type Eip1193 } from "../common/eth.ts";
import type { Api } from "../common/api.ts";
import type { ApprovalView } from "../common/types.ts";
import { grantPermissionTypes, loadGrantClient, modeBSupport, requestGrant, type GrantResult } from "./grant.ts";
import { isNonceError, sendOutcome, walletError, walletHelp } from "./walletErrors.ts";
import { isPhoneRdns } from "../common/wallets.ts";

export interface FlowDeps {
  api: Pick<Api, "approve" | "signed" | "grant" | "policy"> & Partial<Pick<Api, "reject" | "nonceRefused">>;
  eth: Eip1193 | null;
  grant?: (eth: Eip1193, typedData: unknown) => Promise<GrantResult>;
  now?: () => number;
  /** The chosen wallet's name for messages ("Rabby Wallet"). Default: "your wallet". */
  walletName?: string;
  /** The chosen wallet's EIP-6963 rdns; null/absent for a wallet found only as window.ethereum. Mode B needs MetaMask's (grant.ts). */
  walletRdns?: string | null;
  /** How long the wallet's network may take to answer before the payment is stopped (tests). */
  chainTimeoutMs?: number;
}
/** `keep`: money may have moved, so the message must stay on the card instead of fading after a few seconds. "sent": it was sent. "maybe": the
 *  wallet gave no clear answer. */
export type FlowResult = { ok: true; detail: string } | { ok: false; reason: string; keep?: "sent" | "maybe" };

/** `opts.acceptSchedule` (V-033): the user's "pay automatically" tick; only sent for a grant that carries proposed schedule terms
 *  (and then always, true or false: the orchestrator refuses the approval without it).
 *  `opts.typedAmount` (V-018): the typed amount of an "amount+last4" / "amount+segment" confirmation. */
export async function runApproval(view: ApprovalView, typed: string | undefined, deps: FlowDeps, progress: (s: string) => void = () => {}, opts: { acceptSchedule?: boolean; typedAmount?: string } = {}): Promise<FlowResult> {
  const now = deps.now?.() ?? Date.now();
  if (Number(view.expiry) * 1000 <= now) return { ok: false, reason: "approval expired" };
  const eth = deps.eth;
  const name = deps.walletName ?? "your wallet";
  // a phone wallet by QR code (MetaMask Mobile V-053, WalletConnect V-055): every request goes to the phone through a relay
  const phone = isPhoneRdns(deps.walletRdns);
  const onPhone = phone ? " on your phone" : "";
  // MetaMask Mobile signs with the account this page was connected to, whichever account the app shows at the top (seen on Sepolia,
  // 2026-11-24: the app showed Account 2, the payment went from Account 1 as approved). Say so, so the user checks the "From" line.
  const fromNote = (acct: string): string => (phone ? ` It is sent from ${acct}, even if the app shows another account at the top: check the "From" line there.` : "");
  if (!eth) return { ok: false, reason: "No wallet selected or detected. Choose your wallet at the top of this window (or install one), then approve again." };
  // Which wallet request is in flight: a 4001 from "connect" or "switch network" is not a rejected transaction.
  let step = "connect the account";
  let watch: ReturnType<typeof watchWallet> | undefined;
  let approved = false;   // the orchestrator released this approval (api.approve ok): a stop now must cancel it
  let sentHash = "";      // the wallet returned this tx hash: whatever fails later, the payment WAS sent
  // Cancel a released approval because nothing was sent (frees its reserved amount). False: the orchestrator keeps it reserved, e.g. an
  // earlier try of this same approval ended without a clear answer. A failed call only means it is released later by the reconciler.
  const cancel = async (): Promise<boolean> => (await deps.api.reject?.(view.approvalId, true).catch(() => undefined))?.ok === true;
  const STILL_RESERVED = "Its amount still counts towards your daily cap until the app knows what happened to it.";
  try {
    progress(phone ? `Connecting ${name}… If a QR code appears at the top of this window, scan it with the wallet app on your phone.` : `Connecting ${name}…`);
    const account = await connectAccount(eth);
    // Expected signer: the intent's `from` (decoded.from if the orchestrator provides it, else the policy owner).
    let expected = view.decoded.from;
    if (!expected) expected = (await deps.api.policy()).owner;
    if (!expected) return { ok: false, reason: "cannot determine the expected account; refusing" };
    if (!sameAddr(account, expected)) {
      return { ok: false, reason: `connected account ${account} differs from the intent's account ${expected}; switch account in ${name}` };
    }
    if (view.decoded.chainId !== SEPOLIA) return { ok: false, reason: `unsupported chain ${view.decoded.chainId}` };
    progress("Checking network…");
    step = "switch to Sepolia";
    await ensureChain(eth, SEPOLIA);
    step = "";   // orchestrator call, no wallet request
    // From here on, an account or network change in the wallet stops this approval (events where the wallet emits them, and a fresh
    // read of account + chain right before every signature for wallets that do not).
    watch = watchWallet(eth, account, SEPOLIA);
    const w = watch;
    const guard = async (): Promise<FlowResult | null> => {
      const why = w.changed() ?? await recheckWallet(eth, account, SEPOLIA);
      if (!why) return null;
      const back = `Switch ${name} back to account ${account} on Sepolia`;
      if (!approved) return { ok: false, reason: `Stopped: ${why}. Nothing was signed. ${back}, then approve again.` };
      // released by the orchestrator (amount reserved, V-028): cancel it so nothing stays reserved for a tx that is never sent
      const off = await cancel();
      return { ok: false, ...(off ? {} : { keep: "maybe" as const }), reason: `Stopped before signing: ${why}. ${off ? "This approval was cancelled; nothing was signed or sent." : `Nothing was signed or sent now. ${STILL_RESERVED}`} ${back}, then ask again and approve the new request.` };
    };

    if (view.kind === "grant") {
      // Mode B only with MetaMask that confirms ERC-7715 support; checked before the orchestrator releases anything.
      const mb = await modeBSupport(deps.walletRdns, eth, SEPOLIA, grantPermissionTypes(view.typedData));
      if (!mb.ok) return { ok: false, reason: mb.reason };
      // Load the optional signer before releasing the approval, so a failed download leaves it pending.
      if (!deps.grant) await loadGrantClient();
    }
    if (view.kind === "tx" && !phone) {   // MetaMask Mobile: no read goes to the phone (mobileWallet.ts), so there is nothing to ask here
      progress(`Checking that ${name} can reach Sepolia…`);
      const p = await chainProblem(eth, deps.chainTimeoutMs);
      if (p) {
        const pe = walletError(p);
        return { ok: false, reason: `${name} cannot reach Sepolia (${pe.message}). Nothing was approved or sent.${walletHelp(pe, deps.walletRdns)} Then approve again.` };
      }
    }
    const g0 = await guard();
    if (g0) return g0;

    progress("Asking the orchestrator to verify…");
    const acceptSchedule = view.kind === "grant" && view.schedule ? opts.acceptSchedule === true : undefined;
    if (acceptSchedule === false) return { ok: false, reason: 'tick "pay automatically" to approve the scheduled payments, or reject' };
    const res = opts.typedAmount !== undefined ? await deps.api.approve(view.approvalId, typed, acceptSchedule, opts.typedAmount)
      : acceptSchedule === undefined ? await deps.api.approve(view.approvalId, typed) : await deps.api.approve(view.approvalId, typed, acceptSchedule);
    if (!res.ok) return { ok: false, reason: res.reason ?? "approval refused" };
    approved = true;

    if (view.kind === "tx") {
      if (!res.tx) return { ok: false, reason: "orchestrator returned no tx" };
      if (res.tx.chainId !== SEPOLIA) return { ok: false, reason: `tx chain ${res.tx.chainId} != ${SEPOLIA}` };
      const g = await guard();
      if (g) return g;
      progress(`Confirm the transaction in ${name}${onPhone}…${fromNote(account)}`);
      step = "send the transaction";
      const hash = await eth.request({ method: "eth_sendTransaction", params: [txToRpc(res.tx, account)] });
      if (typeof hash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(hash)) throw new Error("the wallet returned no transaction hash");
      sentHash = hash;
      step = "";   // the wallet is done: an error from here on is the orchestrator's
      const sg = await deps.api.signed(view.approvalId, { txHash: hash });
      if (!sg.ok) {
        // V-052: sent in another form than approved (e.g. another recipient or amount), but counted: not a plain failure
        const counted = /counted towards today's daily cap/.test(sg.reason ?? "");
        const what = sg.reason?.match(/\(([^)]*)\)/)?.[1];
        if (counted) return { ok: false, keep: "sent", reason: `Transaction ${hash} was sent${what ? ` with ${what}` : ""}. It differs from what you approved, but it is counted towards your daily cap. Do not pay again.` };
        return { ok: false, keep: "sent", reason: `Transaction ${hash} was sent, but the orchestrator did not accept it: ${sg.reason ?? "mismatch"}` };
      }
      // V-052: only the nonce was changed in the wallet: the approved payment (or swap step) went out
      const changed = sg.changed ? ` with ${sg.changed} (changed in ${name})` : "";
      // V-047: step 1 of a swap (the exact approval) is followed by step 2, which the orchestrator prepared and which now waits here
      if (sg.next) return { ok: true, detail: `Submitted ${hash}${changed}. Step 2 of the swap is waiting in this window.` };
      if (sg.nextError) return { ok: true, detail: `Submitted ${hash}${changed}. Step 2 of the swap could not be prepared: ${sg.nextError}` };
      if (sg.changed) return { ok: true, detail: `Sent ${hash}${changed}. It pays what you approved and counts towards your daily cap.` };
      return { ok: true, detail: `Submitted ${hash}` };
    }
    if (view.kind === "siwe") {
      const msg = view.decoded.siweMessage;
      if (!msg) return { ok: false, reason: "no SIWE message in approval" };
      const g = await guard();
      if (g) return g;
      progress(`Sign the message in ${name}${onPhone}…${fromNote(account)}`);
      step = "sign the message";
      const sig = (await eth.request({ method: "personal_sign", params: [utf8Hex(msg), account] })) as string;
      step = "";
      const sg = await deps.api.signed(view.approvalId, { signature: sig });
      if (!sg.ok) return { ok: false, reason: `Signature was produced, but the orchestrator did not accept it: ${sg.reason ?? "mismatch"}` };
      return { ok: true, detail: "Signed" };
    }
    // grant (Mode B)
    const gg = await guard();
    if (gg) return gg;
    progress(`Grant the permission in ${name}…`);
    step = "grant the permission";
    const g = await (deps.grant ?? requestGrant)(eth, view.typedData);
    const r = await deps.api.grant({
      approvalId: view.approvalId, permissionsContext: g.context, delegationManager: g.delegationManager, grants: g.raw,
    });
    if (!r.ok) return { ok: false, reason: r.reason ?? "orchestrator rejected the grant" };
    if (view.schedule && r.scheduleError) return { ok: false, reason: `Permission granted, but its scheduled payments were NOT set up: ${r.scheduleError}. Nothing will be paid automatically; revoke it in the chat window's settings if you do not want it.` };
    return { ok: true, detail: view.schedule ? `Permission granted; ${view.schedule.amount} will be paid automatically every ${view.schedule.everyDays} day(s) (up to ${view.schedule.payments} payments)` : "Permission granted" };
  } catch (e) {
    const err = walletError(e);
    console.error(`[approval] wallet step "${step || "orchestrator"}" failed`, e);
    const detail = err.message;
    const help = step ? walletHelp(err, deps.walletRdns) : "";
    if (sentHash) return { ok: false, keep: "sent", reason: `Transaction ${sentHash} was sent, but the app could not confirm it (${detail}). Do not pay again; its amount stays counted towards your daily cap.` };
    if (err.code === 4001 && step === "connect the account") {
      return { ok: false, reason: `${name} did not connect an account to this page (${detail}). Open ${name}, connect this site (${typeof location !== "undefined" ? location.host : "the approval page"}) with your account ticked, then approve again.${help}` };
    }
    if (step === "send the transaction") {
      // V-028: the orchestrator released this tx and reserved its amount against the daily cap. Free it now only when the wallet's answer
      // means nothing was sent (walletErrors.ts); otherwise it may be on its way and stays reserved.
      const code = err.code !== undefined ? ` (code ${err.code})` : "";
      // V-054: refused for its nonce (most often: changed in the wallet). The chain decides whether it is cancelled and freed.
      if (isNonceError(err)) {
        const nr = deps.api.nonceRefused ? await deps.api.nonceRefused(view.approvalId, detail).catch(() => undefined) : undefined;
        const tip = `Leave the nonce as ${name} suggests.`;
        if (nr?.ok && nr.outcome === "released") {
          return { ok: false, reason: `Not sent: the network refused this payment's nonce (${name}: "${detail}"). Checked on Sepolia: ${nr.reason ?? "nothing was sent"}. This approval was cancelled and does not count towards your daily cap. Ask again to make a new payment. ${tip}` };
        }
        if (nr?.ok && nr.outcome === "counted") {
          return { ok: false, keep: "sent", reason: `${name} reported a nonce error ("${detail}"), but this payment was found on Sepolia${nr.txHash ? ` (${nr.txHash})` : ""}: it was sent and is counted towards your daily cap. Do not pay again.` };
        }
        return { ok: false, keep: "maybe", reason: `${name} reported a nonce error ("${detail}"): the network most likely refused this payment, but the app could not confirm that yet${nr?.reason ? ` (${nr.reason})` : ""}. ${STILL_RESERVED} If it is not in ${name}'s activity, press "It was not sent"; if it turns up on chain, the app counts it. ${tip}` };
      }
      const outcome = sendOutcome(err, deps.walletRdns);
      if (outcome === "unknown") {
        return { ok: false, keep: "maybe", reason: `${name} reported an error, so this payment MAY have been sent: ${detail}${code}. Before paying again, check the activity list in ${name} and your account on a block explorer. If it is not there and nothing from your account is waiting in ${name}, approve this same card again while it is open, or press "It was not sent". Do not approve it again while a transaction is still pending in ${name}: a copy sent with a changed nonce could still be mined and pay twice. ${STILL_RESERVED}${help}` };
      }
      const off = await cancel();
      const what = outcome === "declined" ? `Rejected in ${name}` : `${name} refused the transaction before signing it`;
      return off
        ? { ok: false, reason: `${what}: nothing was sent and this approval was cancelled. Ask again to make a new one. (${detail})${help}` }
        : { ok: false, keep: "maybe", reason: `${what}: nothing was sent now. ${STILL_RESERVED} (${detail})${help}` };
    }
    if (err.code === 4001) return { ok: false, reason: `Rejected in ${name}${step ? ` (request: ${step})` : ""}: ${detail}${help}` };
    return { ok: false, reason: step ? `${name} could not ${step}: ${detail}${err.code !== undefined ? ` (code ${err.code})` : ""}${help}` : detail };
  } finally {
    watch?.stop();
  }
}

export { getEthereum };
