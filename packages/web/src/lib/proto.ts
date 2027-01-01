// The protocol layer this UI stands on. These modules belong to packages/ui and are imported read-only, never changed: they hold the
// security behaviour that is already tested there (window-token pairing, the orchestrator client, the wallet approval flow, ERC-7730
// decoding, typed-confirmation matching, owner-signed policy changes, budget and schedule arithmetic). This package only draws.
export { createApi, ApiError, ORCH, APPROVAL_ORIGIN, TOKEN_HEADER, type Api, type MemoRow, type ChatDocStatus } from "../../../ui/common/api.ts";
export { pairWindow, parseFragment, fragmentWithoutToken, notPairedHelp } from "../../../ui/common/pairing.ts";
export { openEventStream, type EventStream } from "../../../ui/common/sse.ts";
export { getEthereum, utf8Hex, sameAddr, SEPOLIA, type Eip1193 } from "../../../ui/common/eth.ts";
export {
  announcedWallets, initWallets, knownWallets, selectWallet, selectedProvider, selectedWallet, walletName, walletWarnings, onWalletChange, whenWalletsReady,
  isMetaMaskRdns, isPhoneRdns, MODE_B_ONLY_METAMASK, type Wallet, type WalletInfo,
} from "../../../ui/common/wallets.ts";
export { safeIcon, walletLabel } from "../../../ui/common/walletPicker.ts";
// phone wallets by QR code (MetaMask Mobile V-053, WalletConnect V-055): offered in the approval window only
export { addPhoneWallets, drawPhonePanel, leavePhones, phoneLabel, preparePhone, type PhoneOptions } from "../../../ui/common/walletPicker.ts";
export { grantPermissionTypes, modeBSupport } from "../../../ui/approval/grant.ts";   // Mode B (ERC-7715) only with MetaMask that confirms support
export { confirmMatches, addressDiff, secondsLeft, fmtCountdown, formatBase, parseHuman, parseVerdictEvent, shortAddr } from "../../../ui/common/format.ts";
export { contactText, documentWarnings, sourceText } from "../../../ui/common/docText.ts";
export { submitPolicy } from "../../../ui/common/policyFlow.ts";
export { getCapHuman, setCapHuman, parseSelectors, type CapKind } from "../../../ui/common/policyEdit.ts";
export { checkSchedule, describeSchedule, intervalSeconds, schedulable, formatInterval, UNITS, type IntervalUnit } from "../../../ui/common/scheduleEdit.ts";
export { parseContactLines } from "../../../ui/chat/contactImport.ts";
export { runApproval } from "../../../ui/approval/flow.ts";
export { addToWallet, nftConfirmMatches } from "../../../ui/common/nft.ts";   // V-046
export { renderCalldata } from "../../../ui/approval/erc7730.ts";
export { createIntakeApi, IntakeError, MAX_TEXT, errorText, outcome, precheck, slotFromSearch, type IntakeView } from "../../../ui/intake/logic.ts";
export type {
  ApprovalView, AuditLine, ChatAttachment, ChatResponse, NftImport, ContactRow, DocumentOrigin, PermissionRow, Policy, PolicyResponse, ScheduleRow, Token, VerdictKind, Prov,
  SwapView, TokenInspect,
} from "../../../ui/common/types.ts";
