# select

A Blacksmith action that skips a job when an earlier run of it passed on the same files.

> **Beta** The action is under active development; inputs and the record format may change between releases. Please report any issues in the [GitHub repository](https://github.com/useblacksmith/select/issues)

```yaml
jobs:
  test:
    runs-on: blacksmith-4vcpu-ubuntu-2404
    steps:
      - uses: actions/checkout@v6

      - uses: useblacksmith/select@v1
        with:
          paths: |
            src/**
            package.json

      - run: npm test
```

Put it right after the checkout. The steps before it always run.

## How it decides

The action hashes the files of the checked-out commit that each pattern in `paths` selects:
each file's path, mode and git object id. When the job succeeds, it saves a record of those
hashes, one per pattern, to Blacksmith's record store. A later run of the same job computes
the hashes again, and when they equal the record's it skips the job's remaining steps; the
job ends with success.

- A changed file, a changed `paths` list or a failed job leaves no matching record, so the
  job runs.
- The store keeps the latest record of a job. After a change is reverted the job runs once
  more, even though the same files passed before.
- A job with a matrix is skipped only when every leg of one earlier run passed on the same
  files. See [Matrix jobs](#matrix-jobs).
- A re-run always runs: re-running a job is asking for it to run.
- A pull request finds the records of its own branch and of its base branch.
- The workflow file always counts, whatever `paths` selects, so editing the job's steps runs
  the job.
- Only `push` and `pull_request` events are considered. On any other event the job runs.
- A job in a reusable workflow needs the `key` input; without it the action logs a warning
  and the job runs. See [Reusable workflows](#reusable-workflows).
- Records and skipping need a Blacksmith runner. On any other runner the job runs.

## Inputs

| Input    | Default                              | What it does                                                                 |
| -------- | ------------------------------------ | ---------------------------------------------------------------------------- |
| `paths`  | the workflow's `on.<event>.paths`    | Path patterns, one per line, that the job depends on, in GitHub's filter syntax. With neither, every file counts. |
| `key`    | none                                 | Tells apart jobs that share a workflow, job id and matrix leg: a record is only reused by a job with the same key. Required in a reusable workflow. |
| `job-key` | none                                | Tells apart matrix legs beyond their matrix values. See [Matrix jobs](#matrix-jobs). |
| `stable-shards` | `false`                       | Skips a matrix leg on its own earlier pass, whatever the other legs did. See [Matrix jobs](#matrix-jobs). |
| `mode`   | none                                 | `plan` decides for other jobs from a job that runs before them; `save` saves a planned job's record. See [Deciding in a plan job](#deciding-in-a-plan-job). |
| `jobs`   | none                                 | With `mode: plan`, the jobs to decide for: each job id with the path patterns the job depends on. A job id with no list uses the workflow's `on.<event>.paths`, or every file when there is none. |
| `plan`   | none                                 | With `mode: save`, the `plan` output of the plan step. |

## Deciding in a plan job

A job the action skips still starts a runner, on the job's own runner size, to find out that
it has nothing to do. A plan job decides for several jobs on one small runner, and a job it
skips never starts:

```yaml
jobs:
  plan:
    runs-on: blacksmith-2vcpu-ubuntu-2404
    outputs:
      skip: ${{ steps.select.outputs.skip }}
      plan: ${{ steps.select.outputs.plan }}
    steps:
      - uses: actions/checkout@v6
      - id: select
        uses: useblacksmith/select@v1
        with:
          mode: plan
          jobs: |
            test:
              - src/**
              - package.json
            lint:
              - src/**/*.ts

  test:
    needs: plan
    if: ${{ !contains(fromJSON(needs.plan.outputs.skip), 'test') }}
    runs-on: blacksmith-8vcpu-ubuntu-2404
    steps:
      - uses: actions/checkout@v6
      - run: npm test
      - uses: useblacksmith/select@v1
        with:
          mode: save
          plan: ${{ needs.plan.outputs.plan }}
```

- `skip` is a JSON list of the ids of the jobs that an earlier run passed on the same files.
  It is a list whatever happens, so `fromJSON` always reads it.
- `plan` holds the hashes the plan decided on, per job. The job saves them, so its paths are
  written once, and it needs no checkout of its own for the action.
- Put the `mode: save` step last: it saves when it runs, so it must only run once the steps
  before it passed. A step after it that fails does not undo the record.
- GitHub reports a job whose `if` is false as skipped. A required check that is skipped
  passes, and a job that `needs` a skipped job is skipped too unless its own `if` says
  otherwise, for example `if: ${{ !failure() && !cancelled() }}`.
- A job with a matrix is in `skip` only when every leg of one earlier run saved a record on
  the same files. `stable-shards` and `paths` do not apply.
- The plan does not see a job's matrix. List in the job's paths every file that an earlier
  job computes the matrix from: a matrix that changes while those files stay the same is
  skipped on the record of the legs it had before.
- A job that checks out a commit saves only when it is the commit the plan hashed. Without a
  checkout it saves the plan's hashes as they are.
- A planned job and the same job using the action on its own share their records.
- On a re-run, on an event other than `push` and `pull_request`, and when the plan cannot
  decide, `skip` is empty and every job runs.
- The plan and the jobs it names must be in the same workflow file. In a reusable workflow
  the action logs a warning; a plan there skips nothing and a save saves nothing.

## Matrix jobs

Legs of a matrix often split one test suite, and a splitter that balances by timing can give
a leg different tests in each run. A leg that passed then says nothing about the tests it
would run now. So by default a leg is skipped only when all legs of one earlier run, counted
by `strategy.job-total`, passed on the same files. When one leg fails, every leg runs again
on the next run.

- Every leg must hash the same files, so `paths` cannot use a matrix value.
- Legs that passed on a re-run of failed jobs do not complete the first attempt's run.

Set `stable-shards: true` when a leg does the same work whenever the files are the same: a
matrix of operating systems or versions, or shards split by file name or hash, as
`jest --shard` does. Each leg is then skipped on its own record, a failed leg is the only one
that runs again, and `paths` may use matrix values.

A leg is told apart from the others by its matrix values and the number of legs, which is all
the action can see of the matrix. A job split into another number of legs runs every leg.
Pass `job-key` where that is not enough:

- Legs with the same matrix values that split the work by index:
  `job-key: ${{ strategy.job-index }}`. Without it they share one record and always run.
- A matrix computed by an earlier job, when a leg's work depends on which other legs there
  are: `job-key: ${{ needs.plan.outputs.matrix }}`. A changed matrix then runs every leg.

## Reusable workflows

Two calls of a reusable workflow look the same to the action: same calling workflow, same
job id. Pass a `key` that names the call, so one call never reuses another's record:

```yaml
on:
  workflow_call:
    inputs:
      target:
        type: string

jobs:
  test:
    runs-on: blacksmith-4vcpu-ubuntu-2404
    steps:
      - uses: actions/checkout@v6
      - uses: useblacksmith/select@v1
        with:
          key: ${{ toJSON(inputs) }}
      - run: npm test -- "${{ inputs.target }}"
```

- Put in `key` everything that differs between calls and changes what the job does. Secrets
  passed to the call are not part of `inputs`.
- The reusable workflow counts like the workflow file: its file when the checked-out commit
  holds it, and otherwise the commit it was called at. Called at a branch of another
  repository, each new commit there runs the job.
- `paths` still defaults to the calling workflow's `on.<event>.paths`.

The action covers the job that holds the step and two workflow files: the one that triggered
the run and the one that defines the job. A workflow in between, when reusable workflows are
nested, does not count. A reusable workflow is responsible for taking, as
inputs, whatever its callers can change about its jobs, and for passing them in `key`.

## Requirements

- A git checkout of the commit; a blobless or shallow one is enough.
- Node 24 or later in the runner's tool cache. Blacksmith runner images include it.
