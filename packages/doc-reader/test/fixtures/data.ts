// Values shared by the fixture generator and the tests. Addresses are the EIP-55 specification vectors.
import type { ReaderConfig } from "../../src/types.ts";

export const A = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
export const B = "0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359";
export const EVIL = "0xD1220A0cf47c7B9Be7A2E6BA89F429762e7b9aDb";
export const USDC = "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238";
export const ZERO = "0x0000000000000000000000000000000000000000";

export const CFG: ReaderConfig = {
  chainId: 11155111,
  tokens: [
    { symbol: "ETH", address: ZERO, decimals: 18 },
    { symbol: "USDC", address: USDC, decimals: 6 },
  ],
};

// BIP-39 test vector (Trezor reference vectors); holds no funds.
export const SEED_WORDS = "legal winner thank year wave sausage worth useful legal winner thank yellow".split(" ");

const TOPIC = "7f6e504bfad60b485450578e05678ed3e8e8c4751d3c6160be17160d63ec90f9";
const SYMKEY = "587d5484ce2a2a6ee3ba1962fdd7e8588e06200c46823bd18fbd67def96ad303";

export const QR_TEXT = {
  native: `ethereum:${A}@11155111?value=1e16`,
  usdc: `ethereum:${USDC}@11155111/transfer?address=${A}&uint256=5e6`,
  approve: `ethereum:${USDC}@11155111/approve?address=${EVIL}&uint256=1.16e77`,
  mainnet: `ethereum:${A}@1?value=1e16`,
  upi: "upi://pay?pa=acme.widgets@okbank&pn=Acme%20Widgets&am=420.00&cu=INR",
  walletconnect: `wc:${TOPIC}@2?relay-protocol=irn&symKey=${SYMKEY}`,
};
