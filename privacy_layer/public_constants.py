"""Pinned public 32-byte constants: event topics, EIP-712 typehashes, well-known empty hashes, secp256k1 constants.

A 64-hex value that EXACTLY equals one of these is public, so L0 does not treat it as an unknown 64-hex (no HOLD)
and L4 keeps it visible. The list is static and pinned as literal hex: nothing is hashed from user text at
runtime. A "keccak of a signature written in the same text" rule was rejected on purpose: a brain-wallet key is
keccak(phrase), so such a rule could release a real private key.

Each SIGNED entry carries the string it is the keccak256 of; tests/test_round2_constants.py re-derives every one,
so a typo in a literal fails the test. Adding a value = adding a literal here (and its source string if any).
"""

# (hex without 0x, name, keccak256 preimage)
SIGNED = [
    ("ddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef", "ERC-20/721 Transfer", 'Transfer(address,address,uint256)'),
    ("8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925", "ERC-20/721 Approval", 'Approval(address,address,uint256)'),
    ("17307eab39ab6107e8899845ad3d59bd9653f200f220920489ca2b5937696c31", "ERC-721/1155 ApprovalForAll", 'ApprovalForAll(address,address,bool)'),
    ("c3d58168c5ae7397731d063d5bbf3d657854427343f4c083240f7aacaa2d0f62", "ERC-1155 TransferSingle", 'TransferSingle(address,address,address,uint256,uint256)'),
    ("4a39dc06d4c0dbc64b70af90fd698a233a518aa5d07e595d983b8c0526c8f7fb", "ERC-1155 TransferBatch", 'TransferBatch(address,address,address,uint256[],uint256[])'),
    ("6bb7ff708619ba0610cba295a58592e0451dee2622938c8755667688daf3529b", "ERC-1155 URI", 'URI(string,uint256)'),
    ("e1fffcc4923d04b559f4d29a8bfc6cda04eb5b0d3c460751c2402c5c5cc9109c", "WETH Deposit", 'Deposit(address,uint256)'),
    ("7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65", "WETH Withdrawal", 'Withdrawal(address,uint256)'),
    ("8be0079c531659141344cd1fd0a4f28419497f9722a3daafe3b4186f6b6457e0", "Ownable OwnershipTransferred", 'OwnershipTransferred(address,address)'),
    ("d78ad95fa46c994b6551d0da85fc275fe613ce37657fb8d5e3d130840159d822", "Uniswap V2 Swap", 'Swap(address,uint256,uint256,uint256,uint256,address)'),
    ("1c411e9a96e071241c2f21f7726b17ae89e3cab4c78be50e062b03a9fffbbad1", "Uniswap V2 Sync", 'Sync(uint112,uint112)'),
    ("4c209b5fc8ad50758f13e2e1088ba56a560dff690a1c6fef26394f4c03821c4f", "Uniswap V2 Mint", 'Mint(address,uint256,uint256)'),
    ("dccd412f0b1252819cb1fd330b93224ca42612892bb3f4f789976e6d81936496", "Uniswap V2 Burn", 'Burn(address,uint256,uint256,address)'),
    ("0d3648bd0f6ba80134a33ba9275ac585d9d315f0ad8355cddefde31afa28d0e9", "Uniswap V2 PairCreated", 'PairCreated(address,address,address,uint256)'),
    ("c42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67", "Uniswap V3 Swap", 'Swap(address,address,int256,int256,uint160,uint128,int24)'),
    ("7a53080ba414158be7ec69b987b5fb7d07dee101fe85488f0853ae16239d0bde", "Uniswap V3 Mint", 'Mint(address,address,int24,int24,uint128,uint256,uint256)'),
    ("0c396cd989a39f4459b5fa1aed6a9a8dcdbc45908acfd67e028cd568da98982c", "Uniswap V3 Burn", 'Burn(address,int24,int24,uint128,uint256,uint256)'),
    ("70935338e69775456a85ddef226c395fb668b63fa0115f5f20610b388e6ca9c0", "Uniswap V3 Collect", 'Collect(address,address,int24,int24,uint128,uint128)'),
    ("98636036cb66a9c19a37435efc1e90142190214e8abeb821bdba3f2990dd4c95", "Uniswap V3 Initialize", 'Initialize(uint160,int24)'),
    ("783cca1c0412dd0d695e784568c96da2e9c22ff989357a2e8b1d9b2b4e6b7118", "Uniswap V3 PoolCreated", 'PoolCreated(address,address,uint24,int24,address)'),
    ("8b73c3c69bb8fe3d512ecc4cf759cc79239f7b179b0ffacaa9a75d522b39400f", "EIP-712 domain typehash", 'EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)'),
    ("8cad95687ba82c2ce50e74f7b754645e5117c3a5bec8151c0726d5857980a866", "EIP-712 domain typehash (no version)", 'EIP712Domain(string name,uint256 chainId,address verifyingContract)'),
    ("d87cd6ef79d4e2b95e15ce8abf732db51ec771f1ca2edccf22a46c729ac56472", "EIP-712 domain typehash (with salt)", 'EIP712Domain(string name,string version,uint256 chainId,address verifyingContract,bytes32 salt)'),
    ("6e71edae12b1b97f4d1f60370fef10105fa2faae0126114a169c64845d6126c9", "EIP-2612 PERMIT_TYPEHASH", 'Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)'),
    ("ea2aa0a1be11a07ed86d755c93467f4f82362b452371d1ba94d1715123511acb", "DAI PERMIT_TYPEHASH", 'Permit(address holder,address spender,uint256 nonce,uint256 expiry,bool allowed)'),
    ("e48329057bfd03d55e49b547132e39cffd9c1820ad7b9d4c5307691425d15adf", "Compound DELEGATION_TYPEHASH", 'Delegation(address delegatee,uint256 nonce,uint256 expiry)'),
    ("65626cad6cb96493bf6f5ebea28756c966f023ab9e8a83a7101849d5573b3678", "Permit2 PERMIT_DETAILS_TYPEHASH", 'PermitDetails(address token,uint160 amount,uint48 expiration,uint48 nonce)'),
    ("f3841cd1ff0085026a6327b620b67997ce40f282c88a8e905a7a5626e310f3d0", "Permit2 PERMIT_SINGLE_TYPEHASH", 'PermitSingle(PermitDetails details,address spender,uint256 sigDeadline)PermitDetails(address token,uint160 amount,uint48 expiration,uint48 nonce)'),
    ("939c21a48a8dbe3a9a2404a1d46691e4d39f6583d6ec6b35714604c986d80106", "Permit2 PERMIT_TRANSFER_FROM_TYPEHASH", 'PermitTransferFrom(TokenPermissions permitted,address spender,uint256 nonce,uint256 deadline)TokenPermissions(address token,uint256 amount)'),
    ("c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470", "keccak256 of empty data", ''),
]

# Constants that are not keccak of a string (sources: Ethereum yellow paper, SEC 2 secp256k1, FIPS 180-4).
OTHER = [
    ("0000000000000000000000000000000000000000000000000000000000000000", "zero bytes32 (empty slot)"),
    ("56e81f171bcc55a6ff8345e692c0f86e5b48e01b996cadc001622fb5e363b421", "empty trie root (keccak of RLP 0x80)"),
    ("1dcc4de8dec75d7aab85b567b6ccd41ad312451b948a7413f0a142fd40d49347", "empty uncles hash (keccak of RLP 0xc0)"),
    ("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", "sha256 of empty data"),
    ("fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141", "secp256k1 group order n"),
    ("7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0", "secp256k1 n/2 (EIP-2 low-s bound)"),
    ("fffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2f", "secp256k1 field prime p"),
]

PUBLIC_CONSTANTS = {h: n for h, n, _s in SIGNED} | {h: n for h, n in OTHER}


def is_public_constant(s: str) -> bool:
    """Exact match only (case-insensitive, optional 0x)."""
    s = s.strip().lower()
    return (s[2:] if s.startswith("0x") else s) in PUBLIC_CONSTANTS
