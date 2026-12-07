#!/usr/bin/env node
/**
 * Decide whether a job can be skipped because an earlier run of it passed on the same files.
 *
 * Hashes the files of the commit that the `--paths` list selects, or else the workflow's own
 * `on.<event>.paths` (or `paths-ignore`) list: one hash per pattern, over each file's path,
 * mode and git object id. Reads trees only, so a blobless checkout is enough. Asks
 * Blacksmith's record store for the latest record of the job's legs and prints one
 * `select-report {json}` line: the run, the hashes, and whether the records say this leg
 * passed on the same hashes (`would_skip`, with the run that recorded it). A match on a
 * first attempt also writes to the runner's `$BLACKSMITH_SKIP` file, which skips the job's
 * remaining steps. Otherwise it writes to `--save` the request that records this run, which
 * the save step sends when the job succeeds.
 *
 * With `--mode plan` it decides for other jobs instead, from a job that runs before them:
 * `--jobs-file` lists their ids and paths, and it writes the ids that can be skipped and what
 * each would save to `$GITHUB_OUTPUT`, skipping nothing itself. With `--mode save` a planned
 * job saves, as its last step, the hashes the plan decided on.
 *
 * So a record names a run that passed. A missing or unreadable record means "run", never
 * "skip". A workflow with no path filter for the event matches every file.
 *
 * Runs on Node's built-in type stripping: no dependencies and no build step.
 */

import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	writeFileSync,
} from 'node:fs'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

export const VERSION = 'v1'

export class WorkflowError extends Error {}

export type FilterKind = 'paths' | 'paths-ignore'
export type PathFilter = { kind: FilterKind; patterns: string[] }
export type TreeEntry = {
	path: string
	rawPath: Buffer
	mode: string
	oid: string
}

type Child = { index: number; key: string; inline: string }

function indentOf(line: string): number {
	return line.length - line.replace(/^ +/, '').length
}

function isContent(line: string): boolean {
	const stripped = line.trim()
	return stripped !== '' && !stripped.startsWith('#')
}

/** `"src/**"  # why` -> `src/**` */
function scalar(raw: string): string {
	const text = raw.trim()
	const quote = text[0]
	if (quote === "'" || quote === '"') {
		const end = text.indexOf(quote, 1)
		if (end === -1)
			throw new WorkflowError(`unterminated quote in ${JSON.stringify(text)}`)
		const rest = text.slice(end + 1).trim()
		if (rest && !rest.startsWith('#')) {
			throw new WorkflowError(
				`unexpected text after quoted value in ${JSON.stringify(text)}`,
			)
		}
		const value = text.slice(1, end)
		if (quote === '"' && value.includes('\\')) {
			throw new WorkflowError(
				`escape sequences are not supported in ${JSON.stringify(text)}`,
			)
		}
		return value
	}
	return text.replace(/\s+#.*$/s, '').trim()
}

/** `  "on":  # why` -> ["on", ""] */
function keyOf(line: string): [string, string] | undefined {
	const match =
		/^\s*(?:"([^"]+)"|'([^']+)'|([^\s:'"#-][^:]*?))\s*:(?:\s+(.*)|\s*)$/s.exec(
			line,
		)
	if (!match) return undefined
	return [match[1] || match[2] || match[3], (match[4] ?? '').trim()]
}

/** Each direct child key of the mapping that opens at lines[start] */
function children(
	lines: string[],
	start: number,
	parentIndent: number,
): Child[] {
	const found: Child[] = []
	let childIndent: number | undefined
	for (let index = start + 1; index < lines.length; index++) {
		const line = lines[index]
		if (!isContent(line)) continue
		const indent = indentOf(line)
		if (indent <= parentIndent) break
		childIndent ??= indent
		if (indent !== childIndent) continue
		const key = keyOf(line)
		if (key) found.push({ index, key: key[0], inline: key[1] })
	}
	return found
}

/** `[a, "b, c"]  # see [1]` -> ['a', '"b, c"']: the list ends at the first `]` outside quotes */
function flowItems(inline: string, index: number): string[] {
	const items: string[] = []
	let quote: string | undefined
	let start = 1
	for (let i = 1; i < inline.length; i++) {
		const char = inline[i]
		if (quote) {
			if (char === quote) quote = undefined
		} else if (
			(char === "'" || char === '"') &&
			!inline.slice(start, i).trim()
		) {
			// a quote opens a quoted item only at its start; in `[it's/**, b]` it is a plain character
			quote = char
		} else if (char === '#' && /\s/.test(inline[i - 1])) {
			// a comment before the closing bracket: the list goes on to the next line
			break
		} else if (char === ',' || char === ']') {
			items.push(inline.slice(start, i))
			start = i + 1
			if (char === ',') continue
			const rest = inline.slice(start).trim()
			if (rest && !rest.startsWith('#')) {
				throw new WorkflowError(
					`line ${index + 1}: unexpected text after the list in ${JSON.stringify(inline)}`,
				)
			}
			return items.filter((item) => item.trim())
		}
	}
	throw new WorkflowError(
		`line ${index + 1}: a list over several lines is not supported, in ${JSON.stringify(inline)}`,
	)
}

/** The string items of the list at lines[index], block or `[a, b]` style */
function listAt(lines: string[], index: number, inline: string): string[] {
	if (inline && !inline.startsWith('#')) {
		if (!(inline.startsWith('[') && inline.includes(']'))) {
			throw new WorkflowError(
				`line ${index + 1}: expected a list, found ${JSON.stringify(inline)}`,
			)
		}
		return flowItems(inline, index).map(scalar)
	}
	const items: string[] = []
	const keyIndent = indentOf(lines[index])
	for (const line of lines.slice(index + 1)) {
		if (!isContent(line)) continue
		const stripped = line.trim()
		if (indentOf(line) < keyIndent || !stripped.startsWith('- ')) break
		items.push(scalar(stripped.slice(2)))
	}
	return items
}

/** The event's `paths` or `paths-ignore` list; every file when it has no filter */
export function readPathFilter(
	workflowText: string,
	event: string,
): PathFilter {
	const lines = workflowText.split('\n')
	const on = children(lines, -1, -1).find(
		({ key }) => key === 'on' || key === 'true',
	)
	if (!on) throw new WorkflowError('no top-level `on:` key')
	for (const trigger of children(lines, on.index, indentOf(lines[on.index]))) {
		if (trigger.key !== event) continue
		const filters = new Map<FilterKind, string[]>()
		for (const { index, key, inline } of children(
			lines,
			trigger.index,
			indentOf(lines[trigger.index]),
		)) {
			if (key === 'paths' || key === 'paths-ignore')
				filters.set(key, listAt(lines, index, inline))
		}
		if (filters.size > 1)
			throw new WorkflowError(`\`${event}\` has both paths and paths-ignore`)
		for (const [kind, patterns] of filters) {
			if (patterns.length === 0)
				throw new WorkflowError(`\`${event}.${kind}\` is empty`)
			return { kind, patterns }
		}
	}
	return { kind: 'paths', patterns: ['**'] }
}

/**
 * The `jobs` input of a plan: `test:\n  - src/**\nlint:` -> test => ['src/**'], lint => undefined.
 * A job without a list depends on the workflow's own path filter.
 */
export function readPlannedJobs(text: string): Map<string, string[] | undefined> {
	const lines = text.split('\n')
	const jobs = new Map<string, string[] | undefined>()
	for (const { index, key, inline } of children(lines, -1, -1)) {
		const patterns = listAt(lines, index, inline)
		const listed = patterns.length > 0 || (inline !== '' && !inline.startsWith('#'))
		if (listed && patterns.length === 0) throw new WorkflowError(`job \`${key}\` has an empty list`)
		// anything else nested under the job is a list this parser does not read, not a missing one
		const nested = lines.slice(index + 1).find(isContent)
		if (!listed && nested !== undefined && indentOf(nested) > indentOf(lines[index]))
			throw new WorkflowError(`line ${index + 1}: expected a list of paths under \`${key}\``)
		jobs.set(key, listed ? patterns : undefined)
	}
	if (jobs.size === 0) throw new WorkflowError('`jobs` names no job')
	return jobs
}

function escapeRegex(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&')
}

/** GitHub's filter pattern syntax: `docs/**\/*.md` matches `docs/a.md` and `docs/a/b.md` */
export function globToRegex(pattern: string): RegExp {
	let out = ''
	let i = 0
	while (i < pattern.length) {
		const char = pattern[i]
		if (pattern.startsWith('**/', i) && (i === 0 || pattern[i - 1] === '/')) {
			out += '(?:.*/)?'
			i += 3
		} else if (pattern.startsWith('**', i)) {
			out += '.*'
			i += 2
		} else if (char === '*') {
			out += '[^/]*'
			i += 1
		} else if ((char === '?' || char === '+') && out) {
			out += char
			i += 1
		} else if (char === '[') {
			const end = pattern.indexOf(']', i + 2)
			if (end === -1) {
				out += escapeRegex(char)
				i += 1
			} else {
				out += pattern.slice(i, end + 1)
				i = end + 1
			}
		} else if (char === '\\' && i + 1 < pattern.length) {
			out += escapeRegex(pattern[i + 1])
			i += 2
		} else {
			out += escapeRegex(char)
			i += 1
		}
	}
	return new RegExp(`^(?:${out})$`, 's')
}

export function pathMatcher({
	kind,
	patterns,
}: PathFilter): (path: string) => boolean {
	const compiled = patterns.map((pattern) => {
		const negated = pattern.startsWith('!')
		return { negated, regex: globToRegex(negated ? pattern.slice(1) : pattern) }
	})
	// the last pattern that matches decides, so a later `!` pattern undoes an earlier match
	return (path) => {
		let listed = false
		for (const { negated, regex } of compiled) {
			if (regex.test(path)) listed = !negated
		}
		return kind === 'paths-ignore' ? !listed : listed
	}
}

/** Every file in the commit */
export function listTree(commit: string, cwd = '.'): TreeEntry[] {
	const out = execFileSync('git', ['ls-tree', '-r', '-z', commit], {
		cwd,
		maxBuffer: 2 ** 30,
	})
	const entries: TreeEntry[] = []
	let start = 0
	while (start < out.length) {
		const end = out.indexOf(0, start)
		const record = out.subarray(start, end === -1 ? out.length : end)
		start = end === -1 ? out.length : end + 1
		if (record.length === 0) continue
		const tab = record.indexOf(9)
		const [mode, , oid] = record.subarray(0, tab).toString().split(' ')
		const rawPath = record.subarray(tab + 1)
		entries.push({ path: rawPath.toString('utf8'), rawPath, mode, oid })
	}
	return entries
}

/** What tells apart two jobs that share a workflow, job id and matrix leg */
export type Scope = {
	/** the action's `key` input */
	key?: string
	/** the reusable workflow that defines the job, as `owner/repo/path` */
	called?: string
	/** its path when the commit holds it, and otherwise the commit it was called at */
	calledAt?: { path: string } | { sha: string }
}

/** What the job depends on, by name and in order: `['src/**', '3f2a…']` */
export type Hashes = [name: string, hash: string][]

function digestOf(entries: TreeEntry[]): string {
	const digest = createHash('sha256')
	const sorted = [...entries].sort((a, b) => Buffer.compare(a.rawPath, b.rawPath))
	for (const { rawPath, mode, oid } of sorted) {
		digest.update(`${mode} ${oid} `).update(rawPath).update('\0')
	}
	return digest.digest('hex').slice(0, 32)
}

/**
 * One hash per pattern of the filter, over the files the pattern matches and the whole filter
 * selects, so the list also says what the patterns are and in which order. A `!pattern`
 * selects nothing of its own and has no hash; a `paths-ignore` list has one, over every file
 * it leaves. The workflow files always count: they hold the job's steps, whatever the filter
 * selects. Leaves the event out, so a pull request matches what its base branch saved on push.
 */
export function hashFiles(
	workflow: string,
	filter: PathFilter,
	entries: TreeEntry[],
	scope: Scope = {},
): Hashes {
	const selects = pathMatcher(filter)
	const selected = entries.filter((entry) => selects(entry.path))
	const file = (path: string) => digestOf(entries.filter((entry) => entry.path === path))
	const hashes: Hashes = [[`workflow:${workflow}`, file(workflow)]]
	if (scope.called && scope.calledAt) {
		hashes.push([
			`called:${scope.called}`,
			'path' in scope.calledAt ? file(scope.calledAt.path) : scope.calledAt.sha,
		])
	}
	if (filter.kind === 'paths-ignore') {
		hashes.push([`paths-ignore:${JSON.stringify(filter.patterns)}`, digestOf(selected)])
		return hashes
	}
	for (const pattern of filter.patterns) {
		if (pattern.startsWith('!')) {
			hashes.push([pattern, ''])
			continue
		}
		const regex = globToRegex(pattern)
		hashes.push([pattern, digestOf(selected.filter((entry) => regex.test(entry.path)))])
	}
	return hashes
}

/** The names whose hash differs, or `['paths']` when the two lists do not name the same things in the same order */
export function changedNames(saved: Hashes, now: Hashes): string[] {
	const sameNames =
		saved.length === now.length && saved.every(([name], index) => name === now[index][0])
	if (!sameNames) return ['paths']
	return now.filter(([, hash], index) => hash !== saved[index][1]).map(([name]) => name)
}

/** What a job leg saves when it succeeds */
export type JobRecord = {
	version: string
	leg: string
	hashes: Hashes
	commit: string
	ref: string
	run_id: number
	run_attempt: number
	/** how many legs the job had in that run */
	job_total: number
}

/** The record in what the store returned for a leg, or undefined when it is not one this version reads */
export function readRecord(content: Buffer | string, leg: string): JobRecord | undefined {
	let parsed: unknown
	try {
		const text =
			typeof content === 'string'
				? content
				: new TextDecoder('utf-8', { fatal: true }).decode(content)
		parsed = JSON.parse(text)
	} catch {
		return undefined
	}
	if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
		return undefined
	const record = parsed as Record<string, unknown>
	const valid =
		record.version === VERSION &&
		record.leg === leg &&
		Array.isArray(record.hashes) &&
		record.hashes.every(
			(pair) =>
				Array.isArray(pair) &&
				pair.length === 2 &&
				typeof pair[0] === 'string' &&
				typeof pair[1] === 'string',
		) &&
		typeof record.commit === 'string' &&
		typeof record.ref === 'string' &&
		Number.isSafeInteger(record.run_id) &&
		Number.isSafeInteger(record.run_attempt) &&
		Number.isSafeInteger(record.job_total)
	return valid ? (record as JobRecord) : undefined
}

export type Decision =
	| { match: JobRecord }
	| { match?: undefined; reason: string; changed?: string[] }

/**
 * Whether the latest records say this leg passed on these files.
 *
 * With `stableShards` the leg's own record decides: the job states that a leg does the same
 * work whenever the files are the same. Without it a leg's work may differ between runs (a
 * test splitter that balances by timing), so legs that passed in different runs prove
 * nothing together: the leg matches only when every leg of one attempt of one run saved a
 * record on these files.
 */
export function decide(
	records: JobRecord[],
	own: { leg: string; hashes: Hashes; jobTotal: number },
	stableShards: boolean,
): Decision {
	const mine = records.find((record) => record.leg === own.leg)
	if (!mine) return { reason: 'no record of this job' }
	const changed = changedNames(mine.hashes, own.hashes)
	if (changed.length > 0) return { reason: 'changed', changed }
	if (stableShards) return { match: mine }
	if (mine.job_total !== own.jobTotal)
		return { reason: `the job had ${mine.job_total} legs in run ${mine.run_id}, not ${own.jobTotal}` }
	const run = records.filter(
		(record) => record.run_id === mine.run_id && record.run_attempt === mine.run_attempt,
	)
	if (run.length < own.jobTotal)
		return { reason: `${run.length} of ${own.jobTotal} legs passed in run ${mine.run_id}` }
	const differing = run.find((record) => changedNames(record.hashes, own.hashes).length > 0)
	if (differing)
		return {
			reason: `the legs of run ${mine.run_id} ran on different files`,
			changed: changedNames(differing.hashes, own.hashes),
		}
	return { match: mine }
}

/**
 * Whether the latest records say a whole job passed on these files, asked from outside the
 * job: the plan sees neither its matrix nor its legs. So the job matches only when every leg
 * of one attempt of one run saved a record on these files, as many legs as that run had.
 */
export function decidePlan(records: JobRecord[], hashes: Hashes): Decision {
	if (records.length === 0) return { reason: 'no record of this job' }
	const runs = new Map<string, JobRecord[]>()
	for (const record of records) {
		const run = `${record.run_id}/${record.run_attempt}`
		runs.set(run, [...(runs.get(run) ?? []), record])
	}
	const latestFirst = [...runs.values()].sort(
		([a], [b]) => b.run_id - a.run_id || b.run_attempt - a.run_attempt,
	)
	let reason: Decision | undefined
	for (const run of latestFirst) {
		const [first] = run
		const differing = run.find((record) => changedNames(record.hashes, hashes).length > 0)
		const legs = new Set(run.map((record) => record.leg)).size
		const total = Math.max(...run.map((record) => record.job_total))
		if (!differing && legs >= total) return { match: first }
		reason ??= differing
			? { reason: 'changed', changed: changedNames(differing.hashes, hashes) }
			: { reason: `${legs} of ${total} legs passed in run ${first.run_id}` }
	}
	return reason ?? { reason: 'no record of this job' }
}

function sortKeys(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(sortKeys)
	if (typeof value !== 'object' || value === null) return value
	return Object.fromEntries(
		Object.entries(value)
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
			.map(([key, child]) => [key, sortKeys(child)]),
	)
}

/** One value per matrix leg, whatever the key order or spacing: `{"os": "linux"}` -> `1f0c…` */
export function matrixHash(matrixJson: string): string {
	const matrix: unknown = JSON.parse(matrixJson || 'null')
	const sorted = sortKeys(matrix)
	const canonical = JSON.stringify(sorted)
	return createHash('sha256').update(canonical).digest('hex').slice(0, 16)
}

/**
 * The name a leg's record is stored under: its matrix values, the number of legs the job has,
 * and the `job-key` input when given. The number of legs is part of it because a leg of a
 * split does other work once the job is split into more or fewer legs.
 */
export function legId(matrixJson: string, jobTotal: number, jobKey = ''): string {
	const matrix = matrixHash(matrixJson)
	return createHash('sha256')
		.update(`${matrix}\0${jobTotal}\0${jobKey}`)
		.digest('hex')
		.slice(0, 16)
}

/** What the store keeps the legs of one job under: the workflow, the job id and what `Scope` tells apart */
export function suiteId(workflow: string, job: string, scope: Scope = {}): string {
	const digest = createHash('sha256')
	for (const field of [workflow, job, scope.key ?? '', scope.called ?? '']) {
		digest.update(field).update('\0')
	}
	return `select-${VERSION}-${digest.digest('hex').slice(0, 32)}`
}

/** Blacksmith's record store as a job reaches it, and the token the runner gave the job for it */
export type Store = { url: string; token: string }

const TIMEOUT_MS = 10_000
const ATTEMPTS = 3
/** What the store takes as one part of a record */
const PART_BYTES = 350 * 1024

/**
 * Where the runner says the store is: in the job's environment, or else in what the runner
 * booted with. Undefined on a runner that has none.
 */
export async function locateStore(
	env: Readonly<Record<string, string | undefined>> = process.env,
	platform: string = process.platform,
): Promise<Store | undefined> {
	let boot = ''
	if (platform === 'linux') {
		try {
			boot = readFileSync(env.BLACKSMITH_KERNEL_CMDLINE ?? '/proc/cmdline', 'utf8')
		} catch {}
	}
	const parameter = (name: string) =>
		boot
			.split(/\s+/)
			.find((word) => word.startsWith(`${name}=`))
			?.slice(name.length + 1) || undefined
	const host = platform === 'darwin' ? '192.168.64.1' : '192.168.127.1'
	const token = env.BLACKSMITH_VM_TOKEN || parameter('vm_token')
	if (!token) return undefined
	if (env.BLACKSMITH_TEST_RECORDS_URL)
		return { url: env.BLACKSMITH_TEST_RECORDS_URL.replace(/\/+$/, ''), token }
	let port = env.BLACKSMITH_JOB_ADOPTION_REPORTER_PORT
	const metadata = parameter('metadata_port')
	if (!port && metadata && /^\d+$/.test(metadata)) {
		const response = await fetch(`http://${host}:${metadata}/jobAdoptionReporterPort`, {
			headers: { 'x-blacksmith-vm-token': token },
			signal: AbortSignal.timeout(1000),
		})
		port = response.ok ? (await response.text()).trim() : ''
	}
	return port && /^\d+$/.test(port) ? { url: `http://${host}:${port}`, token } : undefined
}

export function storeHeaders(store: Store): Record<string, string> {
	return {
		'x-blacksmith-vm-token': store.token,
		'content-type': 'application/json',
		accept: 'application/json',
		'user-agent': 'useblacksmith/select',
	}
}

/** The store's answer to a request; asks again when the store is busy or failing */
export async function post(
	url: string,
	headers: Record<string, string>,
	body: string,
): Promise<unknown> {
	for (let attempt = 1; ; attempt++) {
		const response = await fetch(url, {
			method: 'POST',
			headers,
			body,
			signal: AbortSignal.timeout(TIMEOUT_MS),
		})
		if (response.ok) return response.json()
		await response.body?.cancel().catch(() => {})
		const retry = response.status === 429 || response.status >= 500
		if (!retry || attempt === ATTEMPTS)
			throw new Error(`the record store answered ${response.status} to ${url}`)
		await new Promise((resolve) => setTimeout(resolve, 250 * attempt))
	}
}

type Row = { scope: string; run: string; parts: number; tests: string[]; data?: string[] }

/**
 * The latest record of each leg of the job, or of `leg` alone, from the nearest ref that has
 * one: the run's own, then its base branch. The store returns the runs that saved them; a
 * record this version does not read is left out.
 */
export async function latestRecords(
	store: Store,
	suite: string,
	leg?: string,
): Promise<JobRecord[]> {
	const ask = (endpoint: string, body: object) =>
		post(`${store.url}/test-records/${endpoint}`, storeHeaders(store), JSON.stringify(body))
	const answer = (await ask('query', { suite, ...(leg ? { tests: [leg] } : {}) })) as {
		runs?: Row[]
	}
	if (!Array.isArray(answer?.runs)) throw new Error('the record store answered without runs')
	const records: JobRecord[] = []
	for (const row of answer.runs) {
		let parts = row.data
		if (!Array.isArray(parts) || parts.length !== row.parts) {
			parts = []
			for (let part = 0; part < row.parts; part++) {
				const { data } = (await ask('run-part', {
					suite,
					scope: row.scope,
					run: row.run,
					part,
				})) as { data: string }
				parts.push(data)
			}
		}
		const content = Buffer.concat(parts.map((part) => Buffer.from(part, 'base64')))
		for (const test of row.tests) {
			const record = readRecord(content, test)
			if (record) records.push(record)
		}
	}
	return records
}

/** The request that saves `record` as the latest of its leg: what the save step sends when the job succeeds */
export function saveRequest(
	store: Store,
	suite: string,
	record: JobRecord,
): { url: string; headers: Record<string, string>; body: string } | undefined {
	const data = Buffer.from(JSON.stringify(record))
	if (data.byteLength > PART_BYTES) return undefined
	return {
		url: `${store.url}/test-records/save`,
		headers: storeHeaders(store),
		body: JSON.stringify({
			suite,
			run: `${Date.now().toString(36)}-${randomBytes(8).toString('hex')}`,
			parts: 1,
			tests: [record.leg],
			data: [data.toString('base64')],
		}),
	}
}

/**
 * Sends the report to the Blacksmith runner the job is on, as the test plugins send theirs.
 * The job neither waits long for it nor learns how it went.
 */
async function postMetric(
	report: string,
	type: 'decision' | 'save' = 'decision',
	env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<void> {
	const address = env.BLACKSMITH_AGENT_ADDR
	const port = env.BLACKSMITH_METRICS_HTTP_PORT
	const token = env.BLACKSMITH_VM_TOKEN
	const repository = env.GITHUB_REPOSITORY_ID
	if (!address || !port || !token || !repository) return
	const decision = JSON.parse(report) as { skipped?: boolean; outcome?: string }
	try {
		const response = await fetch(`http://${address}:${port}/metrics`, {
			method: 'POST',
			headers: { 'content-type': 'application/json', 'x-blacksmith-vm-token': token },
			body: JSON.stringify({
				Timestamp: new Date().toISOString(),
				Group: 'job_selection',
				Type: type,
				Selector: repository,
				Value: decision.skipped || decision.outcome === 'saved' ? 1 : 0,
				JSON: decision,
			}),
			signal: AbortSignal.timeout(2000),
		})
		await response.body?.cancel()
	} catch {}
}

/** The workflow as committed when a sparse checkout left it out of the working tree */
function readWorkflow(workflow: string): string {
	if (existsSync(workflow)) return readFileSync(workflow, 'utf8')
	return execFileSync('git', ['show', `HEAD:${workflow}`], { encoding: 'utf8' })
}

/** `org/repo/.github/workflows/ci.yml@refs/heads/main` -> `.github/workflows/ci.yml` */
export function workflowPath(workflowRef: string): string {
	const match = /^[^/]+\/[^/]+\/(.+?)@/.exec(workflowRef)
	if (!match)
		throw new WorkflowError(
			`cannot read a workflow path from ${JSON.stringify(workflowRef)}`,
		)
	return match[1]
}

/** What a plan hands each job it decided for, through the plan job's output: what the job saves when it passes */
export type Plan = {
	version: string
	workflow: string
	commit: string
	jobs: Record<string, { suite: string; hashes: Hashes }>
}

function readPlan(text: string): Plan | undefined {
	let parsed: unknown
	try {
		parsed = JSON.parse(text)
	} catch {
		return undefined
	}
	if (typeof parsed !== 'object' || parsed === null) return undefined
	const plan = parsed as Record<string, unknown>
	const jobs = plan.jobs
	const valid =
		plan.version === VERSION &&
		typeof plan.workflow === 'string' &&
		typeof plan.commit === 'string' &&
		typeof jobs === 'object' &&
		jobs !== null &&
		Object.values(jobs).every(
			(job) =>
				typeof job?.suite === 'string' &&
				Array.isArray(job.hashes) &&
				job.hashes.every(
					(pair: unknown) =>
						Array.isArray(pair) &&
						pair.length === 2 &&
						typeof pair[0] === 'string' &&
						typeof pair[1] === 'string',
				),
		)
	return valid ? (plan as Plan) : undefined
}

/** The commit checked out in the working directory, or undefined when it holds no checkout */
function headCommit(): string | undefined {
	try {
		return execFileSync('git', ['rev-parse', 'HEAD'], {
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'ignore'],
		}).trim()
	} catch {
		return undefined
	}
}

type Run = {
	workflow: string
	event: string
	pullRequest: number | null
	runId: number
	runAttempt: number
}

/**
 * Decides for each job of `jobs` and writes two outputs: `skip`, the ids of the jobs an
 * earlier run passed on the same files, and `plan`, what each job saves when it passes.
 * Skips nothing itself. A job it cannot decide for is left out of `skip`, so it runs.
 */
async function plan(
	run: Run,
	jobs: Map<string, string[] | undefined>,
	key: string | undefined,
): Promise<void> {
	const started = performance.now()
	const output = (name: string, value: string) => {
		if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`)
	}
	// only these events filter by path; any other one would match on the commit alone
	if (run.event !== 'push' && run.event !== 'pull_request') {
		console.log(`select plans nothing on ${run.event}: every job runs`)
		output('skip', '[]')
		return
	}
	const commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
	const tree = listTree(commit)
	const scope: Scope = { key }
	let store: Store | undefined
	let unreadable: string | undefined
	try {
		store = await locateStore()
	} catch (error) {
		unreadable = `the record store could not be read: ${error instanceof Error ? error.message : error}`
	}
	const planned: Plan = { version: VERSION, workflow: run.workflow, commit, jobs: {} }
	const skip: string[] = []
	let workflowFilter: PathFilter | undefined
	for (const [job, patterns] of jobs) {
		const filter: PathFilter = patterns
			? { kind: 'paths', patterns }
			: (workflowFilter ??= readPathFilter(readWorkflow(run.workflow), run.event))
		const hashes = hashFiles(run.workflow, filter, tree, scope)
		const suite = suiteId(run.workflow, job, scope)
		planned.jobs[job] = { suite, hashes }
		let decision: Decision
		try {
			decision = store
				? decidePlan(await latestRecords(store, suite), hashes)
				: { reason: unreadable ?? 'the runner has no record store' }
		} catch (error) {
			decision = {
				reason: `the record store could not be read: ${error instanceof Error ? error.message : error}`,
			}
		}
		const matched = decision.match
		// A re-run is someone asking for the jobs to run
		const skipped = matched !== undefined && run.runAttempt === 1
		if (skipped) skip.push(job)
		const line = JSON.stringify({
			mode: 'plan',
			workflow: run.workflow,
			job,
			event: run.event,
			pull_request: run.pullRequest,
			commit,
			run_id: run.runId,
			run_attempt: run.runAttempt,
			hashes: Object.fromEntries(hashes),
			would_skip: matched !== undefined,
			matched_run_id: matched?.run_id ?? null,
			matched_ref: matched?.ref ?? null,
			reason: matched ? null : decision.reason,
			changed: matched ? null : (decision.changed ?? null),
			skipped,
			decision_ms: Math.round(performance.now() - started),
		})
		console.log(`select-report ${line}`)
		await postMetric(line)
	}
	output('skip', JSON.stringify(skip))
	output('plan', JSON.stringify(planned))
}

/**
 * Saves what the plan decided on for this job, as the job's leg. Runs as the job's last
 * step, so only when the steps before it passed. A record that cannot be saved is a warning,
 * never a failed job.
 */
async function save(
	run: Run,
	job: string,
	leg: string,
	jobTotal: number,
	ref: string,
	planText: string,
): Promise<void> {
	const started = performance.now()
	if (planText.trim() === '') {
		console.log('select: the plan decided nothing for this run, so there is no record to save')
		return
	}
	const report = { mode: 'save', workflow: run.workflow, job, matrix: leg, run_id: run.runId, run_attempt: run.runAttempt }
	let outcome: { outcome: 'saved' | 'refused' | 'failed'; error?: string }
	try {
		const planned = readPlan(planText)
		if (!planned) throw new Error('the `plan` input is not the `plan` output of a plan step')
		if (planned.workflow !== run.workflow)
			throw new Error(`the plan is of ${planned.workflow}, not of this workflow`)
		const mine = planned.jobs[job]
		if (!mine) throw new Error(`the plan has no job \`${job}\``)
		// the plan hashed its own checkout: a job that checked out another commit ran on other files
		const checkedOut = headCommit()
		if (checkedOut && checkedOut !== planned.commit)
			throw new Error(`the job checked out ${checkedOut}, and the plan decided on ${planned.commit}`)
		const store = await locateStore()
		if (!store) {
			console.log('select: the runner has no record store, so there is no record to save')
			return
		}
		const request = saveRequest(store, mine.suite, {
			version: VERSION,
			leg,
			hashes: mine.hashes,
			commit: planned.commit,
			ref,
			run_id: run.runId,
			run_attempt: run.runAttempt,
			job_total: jobTotal,
		})
		if (!request) throw new Error('the record is too large')
		const { saved } = (await post(request.url, request.headers, request.body)) as { saved?: number }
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
	await postMetric(line, 'save')
}

export async function main(argv: string[]): Promise<void> {
	const started = performance.now()
	const { values } = parseArgs({
		args: argv,
		options: {
			'workflow-ref': { type: 'string' },
			event: { type: 'string' },
			job: { type: 'string' },
			'matrix-file': { type: 'string' },
			'job-key-file': { type: 'string' },
			'job-total': { type: 'string' },
			paths: { type: 'string' },
			key: { type: 'string' },
			repository: { type: 'string' },
			'called-repository': { type: 'string' },
			'called-path': { type: 'string' },
			'called-sha': { type: 'string' },
			ref: { type: 'string' },
			save: { type: 'string' },
			'stable-shards': { type: 'boolean' },
			'run-id': { type: 'string' },
			'run-attempt': { type: 'string' },
			'pull-request': { type: 'string' },
			mode: { type: 'string' },
			'jobs-file': { type: 'string' },
			'plan-file': { type: 'string' },
		},
	})
	const required = (name: keyof typeof values): string => {
		const value = values[name]
		if (typeof value !== 'string') throw new Error(`--${name} is required`)
		return value
	}
	const count = (name: keyof typeof values): number => {
		const value = Number(required(name))
		if (!Number.isSafeInteger(value) || value < 1)
			throw new Error(`--${name} is not a count`)
		return value
	}
	const workflow = workflowPath(required('workflow-ref'))
	const job = required('job')
	const mode = values.mode ?? ''
	if (mode !== '' && mode !== 'plan' && mode !== 'save')
		throw new Error(`--mode is \`plan\` or \`save\`, not ${JSON.stringify(mode)}`)
	// an input reaches its file as a JSON string
	const input = (name: keyof typeof values): string =>
		String(JSON.parse(readFileSync(required(name), 'utf8')))
	const run: Run = {
		workflow,
		event: required('event'),
		pullRequest: values['pull-request'] ? Number(values['pull-request']) : null,
		runId: count('run-id'),
		runAttempt: count('run-attempt'),
	}
	if (mode === 'plan') return plan(run, readPlannedJobs(input('jobs-file')), values.key)
	const jobKeyFile = values['job-key-file']
	const jobTotal = count('job-total')
	const leg = legId(
		readFileSync(required('matrix-file'), 'utf8'),
		jobTotal,
		jobKeyFile ? String(JSON.parse(readFileSync(jobKeyFile, 'utf8'))) : '',
	)
	if (mode === 'save')
		return save(run, job, leg, jobTotal, required('ref'), input('plan-file'))
	const runId = count('run-id')
	const runAttempt = count('run-attempt')
	const savePath = required('save')
	const stableShards = values['stable-shards'] === true

	const patterns = (values.paths ?? '')
		.split('\n')
		.map((line) => line.trim())
		.filter((line) => line !== '')
	const filter: PathFilter =
		patterns.length > 0
			? { kind: 'paths', patterns }
			: readPathFilter(readWorkflow(workflow), required('event'))
	const commit = execFileSync('git', ['rev-parse', 'HEAD'], {
		encoding: 'utf8',
	}).trim()
	const scope: Scope = { key: values.key }
	const calledPath = values['called-path']
	if (calledPath) {
		const calledRepository = required('called-repository')
		const calledSha = required('called-sha')
		scope.called = `${calledRepository}/${calledPath}`
		scope.calledAt =
			calledRepository === required('repository') && calledSha === commit
				? { path: calledPath }
				: { sha: calledSha }
	}
	const hashes = hashFiles(workflow, filter, listTree(commit), scope)
	const suite = suiteId(workflow, job, scope)

	// A store that cannot be reached or read leaves no match, so the job runs
	let store: Store | undefined
	let decision: Decision
	try {
		store = await locateStore()
		decision = store
			? decide(
					await latestRecords(store, suite, stableShards ? leg : undefined),
					{ leg, hashes, jobTotal },
					stableShards,
				)
			: { reason: 'the runner has no record store' }
	} catch (error) {
		decision = {
			reason: `the record store could not be read: ${error instanceof Error ? error.message : error}`,
		}
	}
	const matched = decision.match
	const skipFile = process.env.BLACKSMITH_SKIP
	// A re-run is someone asking for the job to run
	const skipped =
		matched !== undefined &&
		runAttempt === 1 &&
		skipFile !== undefined &&
		skipFile !== ''
	const pullRequest = values['pull-request']
	const line = JSON.stringify({
		workflow,
		job,
		matrix: leg,
		event: required('event'),
		pull_request: pullRequest ? Number(pullRequest) : null,
		commit,
		run_id: runId,
		run_attempt: runAttempt,
		hashes: Object.fromEntries(hashes),
		job_total: jobTotal,
		stable_shards: stableShards,
		would_skip: matched !== undefined,
		matched_run_id: matched?.run_id ?? null,
		matched_ref: matched?.ref ?? null,
		reason: matched ? null : decision.reason,
		changed: matched ? null : (decision.changed ?? null),
		skipped,
		decision_ms: Math.round(performance.now() - started),
	})
	console.log(`select-report ${line}`)
	await postMetric(line)
	if (skipped && skipFile) {
		appendFileSync(skipFile, `${line}\n`)
		return
	}
	// The save step sends this when the job succeeds; a skipped job did no work to record
	const request = store
		? saveRequest(store, suite, {
				version: VERSION,
				leg,
				hashes,
				commit,
				ref: required('ref'),
				run_id: runId,
				run_attempt: runAttempt,
				job_total: jobTotal,
			})
		: undefined
	if (!request) return
	mkdirSync(dirname(savePath), { recursive: true })
	// `report` is what the save step tells its own metric apart by
	const report = { workflow, job, matrix: leg, run_id: runId, run_attempt: runAttempt }
	writeFileSync(savePath, JSON.stringify({ ...request, report }), { mode: 0o600 })
	if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `save=${savePath}\n`)
}

if (
	process.argv[1] &&
	realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
	main(process.argv.slice(2)).catch((error) => {
		console.error(error instanceof Error ? error.message : error)
		process.exit(1)
	})
}
