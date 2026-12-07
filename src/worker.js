import { HTTPFacilitatorClient } from '@x402/core/server';
import { ExactEvmScheme } from '@x402/evm/exact/server';
import { paymentMiddleware, x402ResourceServer } from '@x402/hono';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { cors } from 'hono/cors';

const VERSION = '0.1.0';
const NETWORK = 'eip155:8453';
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const PRICE_USDC = '0.04';
const PRICE_ATOMIC = '40000';
const BASE_RPC = 'https://mainnet.base.org';
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const app = new Hono();
const scheme = new ExactEvmScheme();
const x402Server = new x402ResourceServer(new HTTPFacilitatorClient({ url: 'https://facilitator.payai.network' }))
  .register(NETWORK, scheme);
let payToAtLastSetup;
let paidMiddleware;

app.use('*', cors({ origin: '*', allowMethods: ['GET', 'POST', 'OPTIONS'], allowHeaders: ['Content-Type', 'Payment-Signature'], exposeHeaders: ['Payment-Required', 'Payment-Response'] }));

function jsonError(message, status = 400) {
  return { error: { code: status === 429 ? 'upstream_rate_limited' : 'invalid_request', message } };
}

function parseIssueUrl(value) {
  if (typeof value !== 'string' || value.length > 500) return null;
  let url;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== 'https:' || url.hostname !== 'github.com' || url.username || url.password) return null;
  const match = url.pathname.match(/^\/([A-Za-z0-9_.-]{1,100})\/([A-Za-z0-9_.-]{1,100})\/issues\/([1-9][0-9]{0,8})\/?$/);
  if (!match) return null;
  return { owner: match[1], repo: match[2], number: Number(match[3]), canonical: `https://github.com/${match[1]}/${match[2]}/issues/${match[3]}` };
}

function messageLine(text, pattern) {
  return String(text || '').split(/\r?\n/).map(line => line.trim()).filter(line => line && pattern.test(line)).slice(0, 12);
}

async function githubJson(path) {
  const response = await fetch(`https://api.github.com${path}`, {
    headers: { accept: 'application/vnd.github+json', 'user-agent': `BountyProof/${VERSION}`, 'x-github-api-version': '2022-11-28' },
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) {
    const error = new Error(`GitHub returned HTTP ${response.status}`);
    error.status = response.status;
    throw error;
  }
  return response.json();
}

function issueReferencePattern(owner, repo, number) {
  const escape = value => value.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&');
  const qualified = `${escape(owner)}\\/${escape(repo)}`;
  return new RegExp(`(?:https?:\\/\\/github\\.com\\/${qualified}\\/issues\\/${number}\\b|(?:close[sd]?|fix(?:es|ed)?|resolve[sd]?)\\s+(?:${qualified})?#${number}\\b|(?:${qualified})?#${number}\\b)`, 'i');
}

function extractFundingText(issue, comments) {
  const pattern = /(\b(?:reward|bounty|prize|payment|payout|escrow|funded|funding|deadline|expires?|due date)\b|(?:USDC|USDT|USD|CAD|EUR|BTC|ETH|[€$£]))/i;
  const lines = [...messageLine(issue.body, pattern), ...comments.flatMap(comment => messageLine(comment.body, pattern))];
  return [...new Set(lines)].slice(0, 16);
}

function extractClaimSignals(comments) {
  const pattern = /\b(?:i(?:'m| am) (?:claiming|taking|working on|tackling)|claimed|claim(?:ing)? this|dibs|attempt\s*#?\d+|reserved by|assigned to|starting work on)\b/i;
  return comments.flatMap(comment => {
    const lines = String(comment.body || '').split(/\r?\n/).map(line => line.trim()).filter(line => line && pattern.test(line));
    return lines.slice(0, 2).map(text => ({ author: comment.user?.login || null, url: comment.html_url || null, text: text.slice(0, 500) }));
  }).slice(0, 12);
}

async function verifyFunding(input) {
  if (!input.funding_tx) return { status: 'not_supplied', note: 'No transaction proof was supplied; reward text in an issue is not funding proof.' };
  if (!/^0x[a-fA-F0-9]{64}$/.test(input.funding_tx)) return { status: 'invalid_transaction_hash', note: 'Expected a 32-byte transaction hash.' };
  const escrow = input.escrow_address && /^0x[a-fA-F0-9]{40}$/.test(input.escrow_address) ? input.escrow_address.toLowerCase() : null;
  let receipt;
  try {
    const response = await fetch(BASE_RPC, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getTransactionReceipt', params: [input.funding_tx] }),
      signal: AbortSignal.timeout(8000),
    });
    const payload = await response.json();
    receipt = payload.result;
    if (!response.ok || payload.error) throw new Error('Base RPC request failed');
  } catch {
    return { status: 'rpc_unavailable', tx_hash: input.funding_tx, note: 'Could not verify the supplied hash through the public Base RPC.' };
  }
  if (!receipt) return { status: 'not_found_or_pending', tx_hash: input.funding_tx, note: 'No mined receipt was returned.' };
  if (receipt.status !== '0x1') return { status: 'transaction_reverted', tx_hash: input.funding_tx, note: 'The transaction receipt reports failure.' };
  const transfers = (receipt.logs || []).filter(log => log.address?.toLowerCase() === USDC.toLowerCase()
    && log.topics?.[0]?.toLowerCase() === TRANSFER_TOPIC && log.topics?.length >= 3)
    .map(log => ({
      from: `0x${log.topics[1].slice(-40)}`,
      to: `0x${log.topics[2].slice(-40)}`,
      amount_atomic: BigInt(log.data || '0x0').toString(),
      log_index: Number(BigInt(log.logIndex || '0x0')),
    })).filter(log => BigInt(log.amount_atomic) > 0n);
  const matching = escrow ? transfers.filter(log => log.to.toLowerCase() === escrow) : [];
  if (matching.length) return {
    status: 'usdc_transfer_to_supplied_address_confirmed', tx_hash: input.funding_tx,
    chain: 'Base', token: USDC, escrow_address: escrow, transfers: matching,
    note: 'This confirms a USDC transfer to the supplied address. It does not prove that the address is a valid escrow, that the funds are tied to this task, or that the poster will approve payment.',
  };
  return {
    status: escrow ? 'no_matching_escrow_transfer' : 'successful_transaction_no_escrow_check',
    tx_hash: input.funding_tx, chain: 'Base', token: USDC, escrow_address: escrow,
    usdc_transfers: transfers.slice(0, 10),
    note: escrow ? 'No Base USDC transfer to the supplied address was found in this successful transaction.' : 'The transaction succeeded, but no escrow address was supplied; task-specific funding is unverified.',
  };
}

async function buildReport(input) {
  const parsed = parseIssueUrl(input.issue_url);
  if (!parsed) throw Object.assign(new Error('issue_url must be a public github.com/owner/repo/issues/N URL.'), { status: 400 });
  if (input.funding_tx && !/^0x[a-fA-F0-9]{64}$/.test(input.funding_tx)) throw Object.assign(new Error('funding_tx must be a 32-byte 0x-prefixed transaction hash.'), { status: 400 });
  if (input.escrow_address && !/^0x[a-fA-F0-9]{40}$/.test(input.escrow_address)) throw Object.assign(new Error('escrow_address must be a 20-byte 0x-prefixed address.'), { status: 400 });
  const base = `/repos/${parsed.owner}/${parsed.repo}`;
  let issue, comments, pulls;
  try {
    [issue, comments, pulls] = await Promise.all([
      githubJson(`${base}/issues/${parsed.number}`),
      githubJson(`${base}/issues/${parsed.number}/comments?per_page=100`),
      githubJson(`${base}/pulls?state=open&per_page=100`),
    ]);
  } catch (error) {
    const status = error.status === 403 || error.status === 429 ? 429 : 502;
    throw Object.assign(new Error(error.message || 'GitHub evidence is unavailable.'), { status });
  }
  if (!Array.isArray(comments) || !Array.isArray(pulls)) throw Object.assign(new Error('GitHub returned an unexpected public response.'), { status: 502 });
  const refPattern = issueReferencePattern(parsed.owner, parsed.repo, parsed.number);
  const linkedPullRequests = pulls.filter(pr => refPattern.test(`${pr.title || ''}\n${pr.body || ''}`)).map(pr => ({
    number: pr.number, title: pr.title, url: pr.html_url, updated_at: pr.updated_at,
  })).slice(0, 10);
  const claimSignals = extractClaimSignals(comments);
  const blockerPattern = /(not_available|not submit(?:table|able)|cannot submit|can't submit|submission (?:is )?(?:disabled|closed)|no workaround|unsubmittable|already (?:claimed|assigned|reserved))/i;
  const blockerLines = [...messageLine(issue.body, blockerPattern), ...comments.flatMap(comment => messageLine(comment.body, blockerPattern))].slice(0, 12);
  const issueState = issue.state === 'closed' ? 'closed' : 'open';
  let verdict = 'PUBLIC_STATE_OPEN_BUT_AVAILABILITY_UNPROVEN';
  if (issueState === 'closed') verdict = 'CLOSED_TASK';
  else if (blockerLines.length) verdict = 'SUBMISSION_BLOCKER_REPORTED';
  else if (linkedPullRequests.length) verdict = 'COMPETING_SUBMISSION_FOUND';
  else if (claimSignals.length) verdict = 'CLAIM_SIGNAL_FOUND';
  const fundingEvidence = await verifyFunding(input);
  const moneyPattern = /(\b(?:reward|bounty|prize|payment|payout|escrow|funded|funding|deadline|expires?|due date)\b|(?:USDC|USDT|USD|CAD|EUR|BTC|ETH|[€$£]))/i;
  return {
    product: 'BountyProof', version: VERSION, checked_at: new Date().toISOString(),
    issue: { url: parsed.canonical, title: issue.title, state: issueState, state_reason: issue.state_reason || null, updated_at: issue.updated_at, labels: (issue.labels || []).map(label => label.name) },
    verdict,
    availability: issueState === 'closed' ? 'not_open' : 'not_proven_by_public_data',
    linked_open_pull_requests: linkedPullRequests,
    public_claim_signals: claimSignals,
    reported_blockers: blockerLines,
    funding_terms_excerpt: extractFundingText(issue, comments),
    supplied_onchain_funding_check: fundingEvidence,
    evidence_limits: [
      'An open GitHub issue does not prove that its reward is funded or still available.',
      'A missing linked pull request or claim comment does not prove nobody is working privately or through another platform.',
      'Keyword matches in public text are evidence signals, not authoritative task status.',
      'A USDC transfer to an address is not proof that funds are locked to this task or will be paid to a contributor.',
    ],
    counts: { public_comments_checked: comments.length, open_pull_requests_checked: pulls.length, funding_terms_lines: extractFundingText(issue, comments).filter(line => moneyPattern.test(line)).length },
  };
}

const example = {
  issue_url: 'https://github.com/example/project/issues/42',
  funding_tx: '0x' + '0'.repeat(64),
  escrow_address: '0x' + '0'.repeat(40),
};

app.get('/', c => c.html(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>BountyProof</title><main style="max-width:54rem;margin:3rem auto;padding:0 1.25rem;font:16px/1.55 system-ui"><h1>BountyProof</h1><p>Check the public evidence behind a coding bounty before you spend time on it.</p><p>Each paid report costs <strong>$0.04 USDC on Base</strong>. It checks the GitHub issue, linked open pull requests, public claim signals, stated blockers, reward language, and optional Base USDC transfer evidence.</p><p>A report separates proven facts from claims. Open status alone never means a bounty is available, funded, or guaranteed to pay.</p><h2>Try the sample request shape</h2><pre>${JSON.stringify(example, null, 2)}</pre><p><a href="/example">Synthetic report</a> · <a href="/openapi.json">OpenAPI</a> · <a href="/.well-known/x402">x402 discovery</a></p><p>Paid endpoint: <code>POST /v1/check</code>. Support: <a href="mailto:jeremy@jeremycarter.ca">jeremy@jeremycarter.ca</a>.</p></main></html>`));
app.get('/health', c => c.json({ status: 'ok', product: 'BountyProof', version: VERSION, pay_to_configured: /^0x[a-fA-F0-9]{40}$/.test(c.env.PAY_TO || '') }));
app.get('/example', c => c.json({ synthetic: true, request: example, report: {
  product: 'BountyProof', verdict: 'COMPETING_SUBMISSION_FOUND', availability: 'not_proven_by_public_data',
  issue: { title: 'Example: improve report export', state: 'open' },
  linked_open_pull_requests: [{ number: 99, title: 'Example competing change', url: 'https://github.com/example/project/pull/99' }],
  public_claim_signals: [], reported_blockers: [], funding_terms_excerpt: ['Reward: 5 USDC'],
  supplied_onchain_funding_check: { status: 'not_supplied', note: 'Synthetic illustration only.' },
  evidence_limits: ['Synthetic data. This does not describe a real bounty or prove payment.'],
} }));
app.get('/openapi.json', c => c.json({
  openapi: '3.1.0', info: { title: 'BountyProof', version: VERSION, description: 'Evidence-first public checks for coding bounty availability, competition, blockers, stated terms, and optional Base USDC transfer evidence.', contact: { name: 'Jeremy Carter', email: 'jeremy@jeremycarter.ca' } },
  paths: { '/v1/check': { post: { operationId: 'checkBountyEvidence', summary: 'Create one public bounty evidence report', description: 'Costs 0.04 USDC on Base after a valid x402 payment. Does not prove future payout or availability.', 'x-x402': { network: NETWORK, asset: USDC, amount: PRICE_ATOMIC }, requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', additionalProperties: false, required: ['issue_url'], properties: { issue_url: { type: 'string', format: 'uri' }, funding_tx: { type: 'string', pattern: '^0x[a-fA-F0-9]{64}$' }, escrow_address: { type: 'string', pattern: '^0x[a-fA-F0-9]{40}$' } } } } } }, responses: { '200': { description: 'Evidence report' }, '400': { description: 'Invalid request; rejected before payment' }, '402': { description: 'x402 payment required' }, '429': { description: 'GitHub API rate limit reached' } } } } },
}));
app.get('/.well-known/x402', async c => {
  const resource = { url: new URL('/v1/check', c.req.url).href, method: 'POST', description: 'Check public GitHub bounty state and optional Base USDC transfer evidence before contributing.', network: NETWORK, price_usdc: PRICE_USDC, example_url: new URL('/example', c.req.url).href, probe_body: { issue_url: 'https://github.com/example/project/issues/42' } };
  const recipient = c.env.PAY_TO;
  if (/^0x[a-fA-F0-9]{40}$/.test(recipient || '')) {
    const terms = await scheme.parsePrice(`$${PRICE_USDC}`, NETWORK);
    resource.accepts = [{ scheme: 'exact', network: NETWORK, payTo: recipient, ...terms }];
  }
  return c.json({ x402Version: 2, name: 'BountyProof', resources: [resource] });
});

app.use('/v1/check', bodyLimit({ maxSize: 4096 }));
app.post('/v1/check', async (c, next) => {
  const hasPayment = Boolean(c.req.header('payment-signature'));
  if (hasPayment) {
    let input;
    try { input = await c.req.json(); }
    catch { return c.json(jsonError('Request body must be valid JSON.'), 400); }
    try { c.set('report', await buildReport(input)); }
    catch (error) {
      const status = Number.isInteger(error.status) ? error.status : 502;
      console.info(JSON.stringify({ event: 'bountyproof_check_failed', status }));
      return c.json(jsonError(error.message || 'Evidence sources are temporarily unavailable.', status), status);
    }
  }
  const recipient = c.env.PAY_TO;
  if (!/^0x[a-fA-F0-9]{40}$/.test(recipient || '')) return c.json(jsonError('Payment configuration is unavailable.', 503), 503);
  if (payToAtLastSetup !== recipient) {
    paidMiddleware = paymentMiddleware({ 'POST /v1/check': {
      accepts: { scheme: 'exact', network: NETWORK, payTo: recipient, price: `$${PRICE_USDC}` },
      description: 'Evidence-first coding bounty check', mimeType: 'application/json', serviceName: 'BountyProof',
    } }, x402Server);
    payToAtLastSetup = recipient;
  }
  const response = await paidMiddleware(c, next);
  if (response) return response;
});
app.post('/v1/check', c => {
  const report = c.get('report');
  if (!report) return c.json(jsonError('A valid x402 payment signature is required.', 402), 402);
  console.info(JSON.stringify({ event: 'bountyproof_report_delivered', verdict: report.verdict, tx: c.req.header('payment-signature') ? 'paid_request' : 'unknown' }));
  return c.json(report);
});

export default {
  fetch: app.fetch,
  async scheduled(controller, env) {
    const results = await Promise.allSettled([
      fetch('https://api.github.com/rate_limit', { headers: { accept: 'application/vnd.github+json', 'user-agent': `BountyProof/${VERSION}` }, signal: AbortSignal.timeout(8000) }).then(async response => ({ service: 'github', status: response.status, remaining: response.ok ? (await response.json()).rate?.core?.remaining : null })),
      fetch(BASE_RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }), signal: AbortSignal.timeout(8000) }).then(async response => ({ service: 'base_rpc', status: response.status, chain_id: response.ok ? (await response.json()).result : null })),
    ]);
    console.info(JSON.stringify({ event: 'bountyproof_scheduled_dependency_check', scheduled_at: new Date(controller.scheduledTime).toISOString(), cron: controller.cron, dependencies: results.map(result => result.status === 'fulfilled' ? result.value : { service: 'unknown', status: 'unavailable' }) }));
  },
};
