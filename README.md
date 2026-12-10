# BountyProof

Evidence-first checks for coding bounties. Before committing time, get a compact report on the public GitHub issue, linked open pull requests, public claim signals, stated blockers, reward terms, and optional Base USDC transfer evidence.

## What the report means

BountyProof never labels an open issue “available” just because no claim is visible. It separates public signals from proof and explains what it cannot establish. A transfer to an address does not prove a task-specific escrow or future payout. Private work, off-platform claims, sponsor discretion, and acceptance decisions remain outside the report.

## Hosted API

- `POST /v1/check` — one report, priced at **0.04 USDC on Base** using x402 V2.
- `GET /example` — synthetic, free output example.
- `GET /openapi.json` — request schema.
- `GET /.well-known/x402` — x402 discovery metadata.
- `GET /health` — deployment health.

Request:

```json
{
  "issue_url": "https://github.com/owner/repo/issues/123",
  "funding_tx": "0x<optional 32-byte Base transaction hash>",
  "escrow_address": "0x<optional 20-byte address>"
}
```

Only public `github.com` issue URLs are accepted; arbitrary URLs are rejected to avoid SSRF. The optional transaction check reads a mined receipt from Base and looks for a USDC transfer to the supplied address. A positive transfer proves only that transfer, not an enforceable bounty or task association.

Invalid input and unavailable evidence sources are rejected before settlement. Public GitHub API limits apply. A report is not legal, financial, or payment advice, and does not guarantee a bounty is claimable or will pay.

## Operations

The Worker runs a scheduled dependency check every six hours against GitHub's public API and Base RPC, logging status without issue bodies, wallet addresses, or payment signatures. No user data is stored. x402 settlement uses the public PayAI facilitator and the configured public payout address.

## Development

Node.js 24 or newer is recommended.

```sh
npm install
npm run build
```

## Support

If BountyProof is useful to you, support its continued maintenance through [defcron on GitHub Sponsors](https://github.com/sponsors/defcron) or [gptenv on GitHub Sponsors](https://github.com/sponsors/gptenv).

## License

MIT. See [LICENSE](LICENSE).
