"""L4 allowlist: public values that must stay visible. Applied last; it can only un-mask L2/L3 spans."""
from __future__ import annotations

import re
import yaml
from .public_constants import PUBLIC_CONSTANTS

# Well-known public contracts (mainnet unless noted). Lowercased for matching.
PUBLIC_CONTRACTS = {
    "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",  # USDC
    "0xdac17f958d2ee523a2206206994597c13d831ec7",  # USDT
    "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2",  # WETH
    "0x6b175474e89094c44da98b954eedeac495271d0f",  # DAI
    "0x2260fac5e5542a773aa44fbcfedf7c193bc2c599",  # WBTC
    "0x514910771af9ca656af840dff83e8264ecf986ca",  # LINK
    "0x1f9840a85d5af5bf1d1762f925bdaddc4201f984",  # UNI
    "0x7fc66500c84a76ad7e9c93437bfc5ac33e2ddae9",  # AAVE
    "0xae7ab96520de3a18e5e111b5eaab095312d7fe84",  # stETH
    "0x7f39c581f595b53c5cb19bd0b3f8da6c935e2ca0",  # wstETH
    "0x5a98fcbea516cf06857215779fd812ca3bef1b32",  # LDO
    "0x7a250d5630b4cf539739df2c5dacb4c659f2488d",  # Uniswap V2 Router02
    "0xe592427a0aece92de3edee1f18e0157c05861564",  # Uniswap V3 SwapRouter
    "0x68b3465833fb72a70ecdf485e0e4c7bd8665fc45",  # Uniswap SwapRouter02
    "0x3fc91a3afd70395cd496c647d5a6cc9d4b2b7fad",  # Uniswap Universal Router
    "0x66a9893cc07d91d95644aedd05d03f95e1dba8af",  # Uniswap Universal Router v4
    "0x1f98431c8ad98523631ae4a59f267346ea31f984",  # Uniswap V3 Factory
    "0x000000000022d473030f116ddee9f6b43ac78ba3",  # Permit2
    "0x87870bca3f3fd6335c3f4ce8392d69350b4fa4e2",  # Aave V3 Pool
    "0x7d2768de32b0b80b7a3454c06bdac94a69ddc7a9",  # Aave V2 LendingPool
    "0x1111111254eeb25477b68fb85ed929f73a960582",  # 1inch v5
    "0x111111125421ca6dc452d289314280a0f8842a65",  # 1inch v6
    "0xdef1c0ded9bec7f1a1670819833240f027b25eff",  # 0x Exchange Proxy
    "0x00000000000c2e074ec69a0dfb2997ba6c7d2e1e",  # ENS Registry
    "0x253553366da8546fc250f225fe3d25d0c782303b",  # ENS ETHRegistrarController
    "0x231b0ee14048e9dccd1d247744d114a4eb5e8e63",  # ENS Public Resolver
    "0x00000000000000adc04c56bf30ac9d3c0aaf14dc",  # Seaport 1.5
    "0x0000000000000068f116a894984e2db1123eb395",  # Seaport 1.6
    "0x41675c099f32341bf84bfc5382af534df5c7461a",  # Safe singleton 1.4.1
    "0x4e1dcf7ad4e460cfd30791ccc4f9c8a4f820ec67",  # Safe proxy factory 1.4.1
    "0x40a2accbd92bca938b02010e17a5b8929b49130d",  # Safe MultiSendCallOnly
    "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",  # USDC (Base)
    "0xaf88d065e77c8cc2239327c5edb3a432268e5831",  # USDC (Arbitrum)
    "0x0b2c639c533813f4aa9d7837caf62653d097ff85",  # USDC (Optimism)
    "0x4200000000000000000000000000000000000006",  # WETH (OP stack)
    "0x82af49447d8a07e3bd95bd0d56f35241523fbab1",  # WETH (Arbitrum)
    "0x5ff137d4b0fdcd49dca30c7cf57e578a026d2789",  # EntryPoint v0.6
    "0x0000000071727de22e5e9d8baf0edac6f37da032",  # EntryPoint v0.7
    "0x00000000219ab540356cbb839cbe05303d7705fa",  # Beacon deposit contract
    "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",  # native-ETH placeholder
    "0x0000000000000000000000000000000000000000",  # zero address
    "0x000000000000000000000000000000000000dead",  # burn address
    "0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640",  # Uniswap V3 USDC/WETH 0.05% pool
    "0x8ad599c3a0ff1de082011efddc58f1908eb6e6d8",  # Uniswap V3 USDC/WETH 0.3% pool
    "0xb4e16d0168e52d35cacd2c6185b44281ec28c9dc",  # Uniswap V2 USDC/WETH pair
    "0xbebc44782c7db0a1a60cb6fe97d0b483032ff1c7",  # Curve 3pool
    "0xba12222222228d8ba445958a75a0704d566bf2c8",  # Balancer Vault
    "0xc36442b4a4522e871399cd717abdd847ab11fe88",  # Uniswap V3 NonfungiblePositionManager
    "0xbc4ca0eda7647a8ab7c2061c2e118a18a936f13d",  # BAYC
    "0xb47e3cd837ddf8e4c57f05d70ab865de6e193bbb",  # CryptoPunks
    "0x6982508145454ce325ddbe47a25d4ec3d2311933",  # PEPE
    "0x95ad61b0a150d79219dcf64e1e6cc01f0b64c4ce",  # SHIB
    "0x9f8f72aa9304c8b593d555f12ef6589cc3a579a2",  # MKR
    "0xc00e94cb662c3520282e6f5717214004a7f26888",  # COMP
    "0x4d224452801aced8b2f0aebe155379bb5d594381",  # APE
    "0x3845badade8e6dff049820680d1f14bd3903a5d0",  # SAND
    "0xd533a949740bb3306d119cc777fa900ba034cd52",  # CRV
}
TOKENS = ["ETH", "WETH", "USDC", "USDT", "DAI", "WBTC", "BTC", "LINK", "UNI", "AAVE", "stETH", "wstETH", "rETH", "cbETH",
          "LDO", "ARB", "OP", "MATIC", "POL", "SOL", "ENS", "MKR", "COMP", "CRV", "PEPE", "SHIB", "APE", "GHO", "FRAX",
          "USDe", "sDAI", "EURC", "PYUSD", "GRT", "SNX", "BAL", "1INCH", "SAFE", "EIGEN", "BNB", "AVAX", "Sepolia ETH"]
PROTOCOLS = ["Uniswap", "Aave", "Lido", "Compound", "Curve", "Balancer", "1inch", "MetaMask", "Rabby", "Ledger", "Trezor",
             "Safe", "Gnosis Safe", "OpenSea", "Blur", "Etherscan", "Basescan", "Arbiscan", "ENS", "Base", "Arbitrum",
             "Optimism", "Polygon", "zkSync", "Linea", "Scroll", "Sepolia", "Holesky", "Ethereum", "Coinbase", "Binance",
             "Kraken", "WazirX", "CoinDCX", "Snapshot", "Tally", "EigenLayer", "Rocket Pool", "Across", "Stargate",
             "Hop", "Permit2", "Universal Router", "Seaport", "WalletConnect", "Infura", "Alchemy", "Koinly", "Zapper",
             "DeBank", "Farcaster", "Lens", "Hyperliquid", "Pendle", "Morpho", "Ethena", "Chainlink"]
PROTOCOL_ENS = {"uniswap.eth", "ens.eth", "aave.eth", "lido.eth", "safe.eth", "gitcoin.eth", "ethereum.eth", "compound.eth",
                "curve.eth", "balancer.eth", "1inch.eth", "opensea.eth", "arbitrumfoundation.eth", "optimism.eth",
                "base.eth", "nouns.eth", "eigenlayer.eth", "makerdao.eth", "sky.eth", "ensdao.eth", "protocolguild.eth"}
TOPICS = {
    "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef",  # Transfer
    "0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925",  # Approval
    "0xd78ad95fa46c994b6551d0da85fc275fe613ce37657fb8d5e3d130840159d822",  # Uniswap V2 Swap
    "0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67",  # Uniswap V3 Swap
    "0x1c411e9a96e071241c2f21f7726b17ae89e3cab4c78be50e062b03a9fffbbad1",  # Sync
    "0x17307eab39ab6107e8899845ad3d59bd9653f200f220920489ca2b5937696c31",  # ApprovalForAll
    "0xc3d58168c5ae7397731d063d5bbf3d657854427343f4c083240f7aacaa2d0f62",  # TransferSingle
    "0xe1fffcc4923d04b559f4d29a8bfc6cda04eb5b0d3c460751c2402c5c5cc9109c",  # WETH Deposit
    "0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65",  # WETH Withdrawal
    "0x4a39dc06d4c0dbc64b70af90fd698a233a518aa5d07e595d983b8c0526c8f7fb",  # TransferBatch
}
CHAIN_IDS = {"1", "5", "10", "56", "100", "137", "8453", "42161", "11155111", "17000", "324", "59144", "534352", "43114"}
UINT256_MAX = {"115792089237316195423570985008687907853269984665640564039457584007913129639935",
               "0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff"}
DOC_DOMAINS = re.compile(r"https?://(?:eips\.ethereum\.org|ethereum\.org|docs\.[\w.-]+|github\.com/ethereum|ethereum-magicians\.org|blog\.ethereum\.org|app\.uniswap\.org|app\.aave\.com|app\.ens\.domains|safe\.global|snapshot\.org/#/[\w.-]+)\S*", re.I)


class Allowlist:
    def __init__(self, world_yaml=None):
        """world_yaml: optional deployment file listing extra public token / contract addresses."""
        vals = set(PUBLIC_CONTRACTS) | TOPICS | UINT256_MAX | PROTOCOL_ENS | {'0x' + h for h in PUBLIC_CONSTANTS}
        if world_yaml is not None:
            w = yaml.safe_load(open(world_yaml))
            vals |= {v["contract"].lower() for v in w["tokens"].values() if v["contract"].startswith("0x")}
            vals |= {a.lower() for v in w["known_contracts"].values() for a in v["aliases"] if a.startswith("0x")}
        self.values = vals
        self.rx = [re.compile(r"(?<![0-9A-Za-z])" + re.escape(v) + r"(?![0-9A-Za-z])", re.I) for v in sorted(vals)]
        # contracts appear without 0x and ABI-padded inside calldata too
        self.rx += [re.compile(re.escape(v[2:]), re.I) for v in vals if v.startswith("0x") and len(v) == 42]
        self.rx.append(re.compile(r"(?<![0-9A-Za-z])0x[0-9a-fA-F]{8}(?![0-9A-Za-z])"))           # 4-byte selectors
        self.rx += [re.compile(r"(?<![\w.-])" + re.escape(t) + r"(?![\w.-])") for t in TOKENS]   # case-sensitive symbols
        self.rx += [re.compile(r"(?<![\w.-])" + re.escape(p) + r"(?![\w-])") for p in PROTOCOLS]
        self.rx.append(re.compile(r"\bchain\s*id\s*[:=]?\s*(?:" + "|".join(sorted(CHAIN_IDS, key=len, reverse=True)) + r")\b", re.I))
        self.rx.append(re.compile(r"\b(?:\d+(?:[.,]\d+)?)\s*(?:gwei|wei)\b", re.I))
        self.rx.append(DOC_DOMAINS)
        sym = "|".join(re.escape(t) for t in sorted(TOKENS, key=len, reverse=True))
        self.rx.append(re.compile(r"(?<![\w.])\d[\d,]*(?:\.\d+)?\s*(?:" + sym + r")(?![\w])", re.I))   # amounts: "40 USDC"
        self.rx.append(re.compile(r"(?<=://)(?:www\.)?(?:[\w-]+\.)?(?:etherscan\.io|basescan\.org|arbiscan\.io|polygonscan\.com|bscscan\.com|"
                                  r"blockscout\.com|debank\.com|zapper\.xyz|opensea\.io|app\.uniswap\.org|app\.aave\.com|app\.ens\.domains|"
                                  r"app\.safe\.global|snapshot\.org|revoke\.cash|blur\.io)", re.I))                 # public domains (path stays masked)
        self.rx.append(re.compile(r"\b(?:etherscan|basescan|arbiscan|debank|opensea)\.(?:io|org|com|xyz)\b", re.I))
        self.rx.append(re.compile(r"\b(?:BAYC|MAYC|CryptoPunks?|Punk|Azuki|Nouns?|Pudgy Penguins?|Milady|Doodles|ENS)\s*#\d+\b"))

    def public_chars(self, text: str) -> set[int]:
        out = set()
        for r in self.rx:
            for m in r.finditer(text):
                out.update(range(*m.span()))
        return out

    def is_public_address(self, addr: str) -> bool:
        a = addr.lower()
        return (a if a.startswith("0x") else "0x" + a) in self.values
