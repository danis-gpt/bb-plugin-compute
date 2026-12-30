# Run work on another BB machine

Stay in a Linux project thread while an enrolled computer does the work. Start a job, keep chatting and open the verified result in your project. The thread card shows progress, history and cancellation. No Codex installation is needed on the worker.

## What you can run

- `data.summary` sends an array of numbers and returns a JSON file with count, minimum, maximum, sum, mean and population variance. The built-in sample works without Blender.
- `blender.orbit` renders a planet with up to six moons using a bundled scene. Choose blue, red, green or purple and a duration of 1 to 10 seconds. Output is H.264, 640 × 360 at 20 fps, rendered on two CPU threads.

## First run

Use BB 0.52.0 or 0.52.1 with a Linux server and an already connected machine. For rendering, the tested worker is Windows 11 with Blender 5.3.1 installed at its default location. The plugin UI and error messages are in Russian.

1. Run `bb compute hosts` and `bb project list` on the server.
2. In BB Compute settings, add one line under “Папки VPS и машины BB” with the exact project directory, host ID and project ID separated by vertical bars. Replace the example values.
3. In a thread in that directory, ask the agent to run `data.summary` on the connected machine with a fresh job key. The “Вычисления” card links to the result. The sample mean is 3.

```text
/srv/projects/demo | host_WINDOWS | proj_DEMO
```

## Access and limits

Install only on a trusted single-owner BB instance. The plugin runs code with the permissions of BB on the server and worker. It stores the queue on the server, sends validated numbers or scene parameters to the selected machine and writes results to the project. An empty configuration denies jobs. The two fixed profiles do not accept arbitrary commands or custom scenes.

Each machine runs one job at a time. Results are limited to 64 MiB. If the job state is uncertain, check the same job ID before retrying.

[Setup, CLI examples and troubleshooting](https://github.com/danis-gpt/bb-plugin-compute#readme)

[Инструкция на русском](https://github.com/danis-gpt/bb-plugin-compute/blob/main/README.ru.md)
