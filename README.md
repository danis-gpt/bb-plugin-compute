# BB Compute

[Security and signature verification](https://github.com/danis-gpt/bb-plugin-compute/blob/v0.1.3/SECURITY.md) · [Русская инструкция](README.ru.md) · [Releases](https://github.com/danis-gpt/bb-plugin-compute/releases) · [Verification](VERIFICATION.md)

Run a Blender render or a numeric calculation on a connected machine while you work in a BB thread on a Linux server. BB Compute queues the job, checks the returned file and saves it in your project. You can close the tab while it runs. The worker needs the BB machine service. Codex stays on the server.

![A test thread in BB with the completed job and its JSON result open side by side](screenshots/thread.png)

## Install on the BB server

Use **BB 0.52.0 or 0.52.1** on Linux with a connected BB machine. The plugin uses experimental APIs and accepts only these two server versions. The Windows 11 rendering test used BB 0.52.0 and Blender 5.3.1. The statistics demo also works on a Linux worker. The plugin interface and error messages are in Russian.

Use a trusted single-owner BB instance. Plugins have the privileges of the BB service on each machine. Review the code and back up BB state before installing. Run the command as the BB server user with the CLI pointed at that instance.

```bash
bb plugin install git:https://github.com/danis-gpt/bb-plugin-compute.git@v0.1.3
bb compute hosts
bb project list
```

When the [BB Community catalog](https://getbb.app/marketplace) lists **BB Compute**, you can also install it in Extensions. Check the source is `danis-gpt/bb-plugin-compute` before confirming. Choose one installation method.

## Run a first job

1. In BB Compute settings, find **Папки VPS и машины BB**. Add one line per workspace. Use the absolute directory of the thread environment on the primary host, the connected worker ID and the BB project ID. Replace all three example values.

   ```text
   /srv/projects/demo | host_WINDOWS | proj_DEMO
   ```

2. Save and refresh BB. Open a thread in the mapped directory. If the agent does not see the new tools yet, open a new thread in that project.
3. Ask the agent to run the sample.

   > Use BB Compute to probe the connected machine and run data.summary with the built-in sample and a fresh key. Return the job ID right away.

4. Open **Вычисления** in the thread and select `summary.json`. The sample has five numbers, a sum of 15 and a mean of 3. The job is complete when the card says **Готово**.

Empty settings deny job starts. Use exact, existing directories without a trailing slash or symlinks. Give each worktree its own rule. A rule with a project ID requires the matching BB context. For a separate CLI sandbox only, you can omit the final field and run from that exact directory. Do not use this shortcut on a project you want restricted by ID.

## Available profiles

| Profile | Input | Result in the project |
| --- | --- | --- |
| `data.summary` | Optional `compute-input/numbers.json` with 1–16,384 numbers, up to 128 KiB, absolute values up to 10¹². Defaults to `[1,2,3,4,5]`. | `compute-results/<id>/summary.json` with count, min, max, sum, mean and population variance |
| `blender.orbit` | A built-in scene with one planet, 0–6 moons, 1–10 whole seconds, and a color of blue, red, green or purple | `renders/<id>/orbit.mp4` at 640 × 360, 20 fps, H.264 |

For Blender on Windows, install it at `%ProgramFiles%\Blender Foundation\Blender 5.3\blender.exe`. The fixed scene uses two CPU threads. Custom scenes, GPU jobs, AI models and arbitrary shell commands are outside this release.

## CLI

Run from the same BB context and workspace throughout. Start with one of the two examples.

```bash
bb compute probe
bb compute start data.summary --key sample-01
bb compute start blender.orbit --seconds 3 --color purple --moons 2 --key planet-01
bb compute list
```

Use `bb compute status JOB_ID` or `bb compute cancel JOB_ID` with the returned ID. Jobs started outside a thread have separate history. The agent tools are `compute_probe`, `compute_start`, `compute_status` and `compute_cancel`. Reuse the same request key and parameters only for retries. Use a new key to process changed input.

## Data and recovery

- Only the selected profile's parameters or validated numbers go to the worker. A repository checkout and a new inbound port are unnecessary. The server stores a persistent queue and job history. The worker keeps a local job record. Successful transfer releases its working files.
- A machine runs one job at a time. Up to 20 unfinished jobs can queue per instance. The host availability timeout is 30 minutes and the render timeout is 15 minutes.
- Results up to 64 MiB return in 256 KiB blocks with SHA-256 verification. Existing files are never overwritten. Interrupted transfers can resume. Interrupted renders cannot resume partway through a scene.
- **Требуется сверка** means the outcome is uncertain. Check the worker and the same job ID before starting another job. A cancellation request is only final once confirmed. Finish or cancel active jobs before disconnecting a worker or disabling the plugin with `bb plugin disable compute`.
- Treat access to BB itself as trusted. These rules only govern this plugin. Other plugins and terminal access have their own permissions.

## Development

Use Node.js 22.19+ in the 22.x line and the BB 0.52.0 CLI. The Linux integration test needs bubblewrap, a compatible system Node.js under `/usr/bin`, and two free loopback ports. It runs a temporary BB instance with a synthetic thread and no model turn.

```bash
npm ci --ignore-scripts --include=dev
npm run typecheck
npm test
npm run build
npm run test:bb
BB_TEST_VERSION=0.52.1 npm run test:bb
python3 scripts/package.py
```

Set `BB_TEST_GIT_REF=v0.1.3` for a test that downloads the public release through BB. Without it the suite uses local source. For the ZIP fallback, see the [Russian installation guide](README.ru.md). Report issues with versions and redacted steps to reproduce. Leave tokens, personal paths and machine IDs out of reports.

[MIT license](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.txt)
