"""
src/ui/cli.py — Command-Line Interface (Module 1)

Thin UI over src/pipeline.Quayline: renders the decoded preview, collects the
user's approval (and typed confirmation for unverified recipients) and prints the
outcome. Holds no keys and makes no security decisions.
"""

import argparse
import re
from pathlib import Path
from typing import Optional

from rich.console import Console
from rich.panel import Panel
from rich.table import Table

from src.clarifier.clarifier import merge_answer
from src.config import chain_id_for, load_config, resolve_rpc_url
from src.content.handler import TaintSource
from src.model.client import ModelClient
from src.pipeline import Quayline, ApprovalDecision, ApprovalRequest, Outcome
from src.wallet.adapter import BaseWalletAdapter, create_local_test_signer

console = Console()

# A line starting like this is a fresh request, not an answer to the open question.
NEW_REQUEST = re.compile(
    r"^\s*(send|pay|approve|revoke|transfer|what|how|why|who|explain|is|does|can|show|check|list|add|remove|delete)\b", re.IGNORECASE)


def render_preview(req: ApprovalRequest) -> None:
    pv = req.preview
    table = Table(show_header=False, box=None)
    table.add_column("Field", style="bold cyan", width=24)
    table.add_column("Value", style="white")
    table.add_row("Action", f"[bold green]{pv.action}[/bold green]")
    name = pv.recipient_name or "N/A"
    if pv.is_unverified_recipient:
        name = f"[bold red]{name} (NOT in your address book)[/bold red]"
    table.add_row("Recipient / Spender", name)
    table.add_row("Address", f"[yellow]{pv.recipient_address}[/yellow]")
    if pv.contract_address:
        table.add_row("Token Contract", pv.contract_address)
    table.add_row("Amount", f"[bold magenta]{pv.amount_display}[/bold magenta]")
    table.add_row("Network", f"{pv.network_name} (Chain ID: {pv.chain_id})")
    table.add_row("Calldata", f"{pv.calldata_hex[:74]}{'…' if len(pv.calldata_hex) > 74 else ''} "
                              f"[dim]({'Empty' if pv.is_empty_calldata else 'Non-empty'})[/dim]")
    table.add_row("Nonce / Gas", f"{pv.nonce} / {pv.gas_limit}")
    table.add_row("Max Fee", pv.estimated_max_fee_eth)
    if pv.sender_balance_before and pv.sender_balance_after:
        table.add_row("Your ETH", f"{pv.sender_balance_before} ➔ {pv.sender_balance_after}")
    table.add_row("Authorisation", f"[bold red]{pv.authorization_statement}[/bold red]")
    table.add_row("Public on-chain", ", ".join(pv.public_disclosure))
    table.add_row("Payload Hash", f"[dim]{req.approval_hash}[/dim]")
    console.print(Panel(table, title="[bold]DECODED TRANSACTION PREVIEW[/bold]", expand=False))
    for w in req.warnings:
        console.print(f"[bold yellow]⚠ {w}[/bold yellow]")


def interactive_approver(req: ApprovalRequest) -> ApprovalDecision:
    render_preview(req)
    ans = console.input("[bold yellow]Approve and sign exactly this payload? (y/N): [/bold yellow]").strip().lower()
    if ans != "y":
        return ApprovalDecision(False)
    typed = None
    if req.requires_typed_confirmation:
        typed = console.input(f"[bold red]{req.confirmation_hint}: [/bold red]").strip()
    return ApprovalDecision(True, typed)


def auto_approver(req: ApprovalRequest) -> ApprovalDecision:
    """--yes: approves only payloads to saved contacts. Never confirms an unverified recipient."""
    render_preview(req)
    if req.requires_typed_confirmation:
        console.print("[bold red]--yes cannot approve an unverified recipient; run interactively to confirm.[/bold red]")
        return ApprovalDecision(False)
    console.print("[green]Auto-approved (--yes) for a saved contact.[/green]")
    return ApprovalDecision(True)


def print_outcome(o: Outcome) -> None:
    style = {
        "signed": "bold green", "explained": "green", "clarify": "bold yellow",
        "secret_discarded": "bold red", "blocked": "bold red", "rejected": "bold red",
        "signer_refused": "bold red", "rejected_by_user": "red", "unsupported": "yellow", "error": "bold red",
    }.get(o.status, "white")
    label = {
        "signed": "✔ SIGNED", "explained": "ℹ", "clarify": "❓ Question:", "secret_discarded": "⛔",
        "blocked": "⛔ BLOCKED:", "rejected": "⛔ REJECTED:", "signer_refused": "⛔ WALLET REFUSED:",
        "rejected_by_user": "✖", "unsupported": "Not supported:", "error": "⛔ ERROR:",
    }.get(o.status, o.status)
    if o.auto_approved_by:
        console.print(f"[cyan]Approved automatically by standing permission '{o.auto_approved_by}'.[/cyan]")
    console.print(f"[{style}]{label} {o.question or o.message}[/{style}]")
    for r in o.reasons:
        if r != o.message:
            console.print(f"  - [red]{r}[/red]")
    if o.tx_result is not None:
        console.print(f"  TxHash: [cyan]{o.tx_result.tx_hash}[/cyan]")
        if o.tx_result.wallet_summary:
            console.print(f"  [dim]Wallet decoded: {o.tx_result.wallet_summary}[/dim]")
    if o.trace_path:
        console.print(f"[dim]Audit trace: {o.trace_path}[/dim]")


class QuaylineCLI:
    """Backwards-compatible wrapper used by scripts: one pipeline per CLI session."""

    def __init__(
        self,
        rpc_url: Optional[str] = None,
        network: Optional[str] = None,
        signer: Optional[BaseWalletAdapter] = None,
        configured_address: Optional[str] = None,
        model: Optional[ModelClient] = None,
        ledger_path: Optional[str] = None,
        trace_dir: Optional[str] = None,
    ):
        cfg = load_config()
        self.network = network or cfg.get("default_network", "anvil")
        self.rpc_url = rpc_url or resolve_rpc_url(cfg, self.network)
        if not self.rpc_url:
            raise SystemExit(
                f"No RPC URL for network '{self.network}'. For Sepolia set SEPOLIA_RPC_URL in your environment."
            )
        configured_address = configured_address or cfg.get("wallet", {}).get("address")
        self.signer = signer or create_local_test_signer(
            rpc_url=self.rpc_url, network=self.network, configured_address=configured_address,
        )
        self.layer = Quayline(
            signer=self.signer,
            network=self.network,
            chain_id=chain_id_for(cfg, self.network),
            rpc_url=self.rpc_url,
            model=model or ModelClient.from_config(cfg),
            policy_path=cfg["policy"]["path"],
            ledger_path=ledger_path or cfg["state"]["ledger_path"],
            trace_dir=trace_dir or cfg["audit"]["trail_dir"],
            contacts_path=cfg["contacts"]["path"],
            approval_ttl=float(cfg["approvals"]["ttl_seconds"]),
            gas_max_fee_wei=int(float(cfg["gas"]["default_max_fee_gwei"]) * 10**9),
            gas_priority_fee_wei=int(float(cfg["gas"]["priority_fee_gwei"]) * 10**9),
        )

    # ------------------------------------------------------------- contacts
    def handle_contact_command(self, line: str, interactive: bool) -> bool:
        """
        'add contact <Name> <0xaddress>' / 'remove contact <Name>'. Handled here in the UI,
        never by the model: saving a contact makes that address trusted. Returns True if
        the line was a contact command.
        """
        m_add = re.match(r"^\s*add contact\s+(.+?)\s+(0x[0-9a-fA-F]{40})\s*$", line, re.IGNORECASE)
        m_rm = re.match(r"^\s*(?:remove|delete) contact\s+(.+?)\s*$", line, re.IGNORECASE)
        if not (m_add or m_rm):
            if re.match(r"^\s*(add|remove|delete) contact\b", line, re.IGNORECASE):
                console.print("[yellow]Usage: add contact <Name> <0x40-hex-address>  ·  remove contact <Name>[/yellow]")
                return True
            return False
        book = self.layer.address_book
        if not interactive:
            console.print("[yellow]Contacts can only be changed in an interactive session (it needs your confirmation).[/yellow]")
            return True
        if m_add:
            name, addr = m_add.group(1).strip(), m_add.group(2)
            reason = book.check_new_contact(name, addr)
            if reason:
                console.print(f"[bold red]⛔ Not added: {reason}[/bold red]")
                return True
            console.print(f"Add [bold]{name}[/bold] = [yellow]{addr}[/yellow]? Payments to saved contacts skip the typed check.")
            typed = console.input(f"[bold red]Type the last 6 characters of the address to confirm: [/bold red]").strip()
            if typed.lower() != addr[-6:].lower():
                console.print("[red]Did not match; contact not added.[/red]")
                return True
            book.add(name, addr)
            self.layer.reload_contacts()
            console.print(f"[green]✔ Saved {name} to {book.path}[/green]")
        else:
            name = m_rm.group(1).strip()
            if not book.resolve(name) or name.lower() not in {n.lower() for n in book.list_contacts()}:
                console.print(f"[red]No contact named '{name}'.[/red]")
                return True
            if console.input(f"Remove contact '{name}'? (y/N): ").strip().lower() != "y":
                console.print("[dim]Kept.[/dim]")
                return True
            book.remove(name)
            self.layer.reload_contacts()
            console.print(f"[green]✔ Removed {name}.[/green]")
        return True

    def execute_request(self, user_text: str, auto_approve: bool = False,
                        content: Optional[str] = None) -> Outcome:
        console.print(f"\n[bold blue]User Request:[/bold blue] '{user_text}'")
        outcome = self.layer.process(
            user_text,
            approver=auto_approver if auto_approve else interactive_approver,
            content=content,
            content_source=TaintSource.DOCUMENT,
        )
        print_outcome(outcome)
        return outcome

    def answer_or_new_request(self, pending: Optional[tuple[str, Outcome]], reply: str) -> Optional[str]:
        """
        If the last request ended in a question and this line is not a new command,
        merge the reply into the ORIGINAL request text. Returns the text to process,
        or None if the user cancelled.
        """
        if pending is None or NEW_REQUEST.match(reply):
            return reply
        original, outcome = pending
        merged = merge_answer(original, outcome.clarification, reply)
        if merged is None:
            console.print("[dim]Cancelled.[/dim]")
            return None
        console.print(f"[dim]Answer applied to your request → '{merged}'[/dim]")
        return merged


def main() -> None:
    cfg = load_config()
    parser = argparse.ArgumentParser(description="Quayline CLI — Natural Language Ethereum Interface")
    parser.add_argument("prompt", nargs="?", default=None, help="User natural language prompt")
    parser.add_argument("--network", "-n", choices=["anvil", "sepolia"], default=cfg.get("default_network", "anvil"))
    parser.add_argument("--yes", "-y", action="store_true", help="Auto-approve payloads to saved contacts only")
    parser.add_argument("--document", "-d", type=Path, default=None,
                        help="Attach an untrusted document (invoice, web page text) to the request")
    parser.add_argument("--demo", action="store_true", help="Run the walking-skeleton request")
    args = parser.parse_args()

    cli = QuaylineCLI(network=args.network)
    model_status = (cli.layer.model.check_pinned_model(), cli.layer.model.status_message)[1]
    content = args.document.read_text(encoding="utf-8", errors="replace") if args.document else None

    if args.demo:
        cli.execute_request("Send 0.05 ETH to Alice", auto_approve=True)
        return
    if args.prompt:
        if not cli.handle_contact_command(args.prompt, interactive=False):
            cli.execute_request(args.prompt, auto_approve=args.yes, content=content)
        return

    contacts = ", ".join(cli.layer.address_book.list_contacts())
    console.print(Panel(
        f"[bold cyan]QUAYLINE INTERACTIVE SESSION[/bold cyan]\n"
        f"[white]Network:[/white] [green]{cli.network.upper()}[/green] ({cli.rpc_url})\n"
        f"[white]Wallet:[/white] [yellow]{cli.signer.get_address()}[/yellow]\n"
        f"[white]Model:[/white] {model_status}\n"
        f"[white]Saved contacts:[/white] {contacts}\n"
        f"[dim]Examples: 'Send 0.05 ETH to Alice' · 'Send 0.01 ETH to Bob' · 'What is my ETH balance?' · "
        f"'Approve 20 USDC for Test DEX' · 'show my transaction history' · "
        f"'add contact Dana 0x…' · 'remove contact Dana'. Type 'exit' to quit.[/dim]",
        expand=False,
    ))
    pending = None  # (original request text, outcome) while a clarifying question is open
    while True:
        try:
            user_prompt = console.input("\n[bold cyan]Quayline > [/bold cyan]").strip()
        except (KeyboardInterrupt, EOFError):
            console.print("\n[dim]Session closed.[/dim]")
            break
        if not user_prompt:
            continue
        if user_prompt.lower() in ["exit", "quit", "q"]:
            console.print("[dim]Session closed.[/dim]")
            break
        if cli.handle_contact_command(user_prompt, interactive=True):
            pending = None
            continue
        text = cli.answer_or_new_request(pending, user_prompt)
        pending = None
        if text is None:
            continue
        outcome = cli.execute_request(text, auto_approve=args.yes, content=content)
        if outcome.status == "clarify" and outcome.clarification is not None:
            pending = (text, outcome)


if __name__ == "__main__":
    main()
