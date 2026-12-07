/**
 * Sends the request the select action wrote: it saves the job's record to Blacksmith's
 * record store. Runs as the post step of a job that succeeded. A record that cannot be
 * saved is a warning, never a failed job.
 */

import { readFileSync } from 'node:fs'

const ATTEMPTS = 3
const TIMEOUT_MS = 10_000

type SaveRequest = {
	url: string
	headers: Record<string, string>
	body: string
	report?: Record<string, unknown>
}

/** Tells the Blacksmith runner how the save went, as select.mts tells it the decision */
async function postMetric(outcome: Record<string, unknown>): Promise<void> {
	const address = process.env.BLACKSMITH_AGENT_ADDR
	const port = process.env.BLACKSMITH_METRICS_HTTP_PORT
	const token = process.env.BLACKSMITH_VM_TOKEN
	const repository = process.env.GITHUB_REPOSITORY_ID
	if (!address || !port || !token || !repository) return
	try {
		const response = await fetch(`http://${address}:${port}/metrics`, {
			method: 'POST',
			headers: { 'content-type': 'application/json', 'x-blacksmith-vm-token': token },
			body: JSON.stringify({
				Timestamp: new Date().toISOString(),
				Group: 'job_selection',
				Type: 'save',
				Selector: repository,
				Value: outcome.outcome === 'saved' ? 1 : 0,
				JSON: outcome,
			}),
			signal: AbortSignal.timeout(2000),
		})
		await response.body?.cancel()
	} catch {}
}

async function send({ url, headers, body }: SaveRequest): Promise<{ saved?: number }> {
	for (let attempt = 1; ; attempt++) {
		const response = await fetch(url, {
			method: 'POST',
			headers,
			body,
			signal: AbortSignal.timeout(TIMEOUT_MS),
		})
		if (response.ok) return (await response.json()) as { saved?: number }
		await response.body?.cancel().catch(() => {})
		const retry = response.status === 429 || response.status >= 500
		if (!retry || attempt === ATTEMPTS)
			throw new Error(`the record store answered ${response.status}`)
		await new Promise((resolve) => setTimeout(resolve, 250 * attempt))
	}
}

const started = performance.now()
let report: Record<string, unknown> | undefined
let outcome: { outcome: 'saved' | 'refused' | 'failed'; error?: string }
try {
	const request = JSON.parse(readFileSync(process.env.INPUT_REQUEST ?? '', 'utf8')) as SaveRequest
	report = request.report
	const { saved } = await send(request)
	outcome = { outcome: saved ? 'saved' : 'refused' }
	console.log(
		saved ? 'select saved the record of this job' : 'select: this job may not save a record for its ref',
	)
} catch (error) {
	const message = error instanceof Error ? error.message : String(error)
	outcome = { outcome: 'failed', error: message }
	console.log(`::warning::select could not save the record: ${message}`)
}
const line = JSON.stringify({ ...report, ...outcome, save_ms: Math.round(performance.now() - started) })
console.log(`select-save ${line}`)
await postMetric(JSON.parse(line))
